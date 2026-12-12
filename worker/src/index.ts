import { Hono } from 'hono';
import type { Env } from './env';
import { verifyBearer } from './auth';
import { createPlatform, getConfiguredPlatforms } from './platforms/factory';
import type { SocialPost, IdempotencyRecord, Platform } from './platforms/types';
import { processComments } from './cron/comments';
import { sendCrisisAlert, sweepCrisisAlerts, countUnnotifiedCrisisFlags } from './email';
import { CronLock } from './cron-lock';
import { recordHeartbeat, readHeartbeats } from './heartbeat';
import { recordExternalHeartbeat, readExternalHeartbeats, runWatchdogSweep } from './watchdog';
import {
  CRON_PUBLISH_BATCH_CAP,
  countKeysCapped,
  isQueueStalled,
  scanQueuedKeys,
  type DueQueueState,
} from './queue-health';

export { CronLock };

const app = new Hono<{ Bindings: Env }>();

// ── Auth helpers ──────────────────────────────────────────────────────────────

function unauthorized(): Response {
  return new Response(JSON.stringify({ error: 'Unauthorized' }), {
    status: 401,
    headers: { 'Content-Type': 'application/json' },
  });
}

function json(body: Record<string, unknown>, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

const VALID_PLATFORMS = new Set<string>(['facebook', 'instagram', 'bluesky', 'twitter']);

// `body.type` was previously cast straight to PostType — an arbitrary string
// (e.g. "video") would flow into the platform adapters and hit whichever
// default branch each one happens to have. Validate at the boundary instead.
const VALID_POST_TYPES = new Set<string>(['text', 'photo', 'link']);

function validatePostType(raw: string | undefined): SocialPost['type'] | null {
  return raw !== undefined && VALID_POST_TYPES.has(raw) ? (raw as SocialPost['type']) : null;
}


function validatePlatform(raw: string | undefined, fallback = 'facebook'): Platform | null {
  const name = raw ?? fallback;
  return VALID_PLATFORMS.has(name) ? (name as Platform) : null;
}

// CronLock DO stub shape. The cast lived in three places before; extracted
// here so an interface change is a one-line edit.
type CronLockStub = DurableObjectStub & {
  tryAcquire(name: string, ttlMs: number): Promise<{ acquired: boolean; token: string | null }>;
  release(name: string, token: string): Promise<void>;
};

function lockStubFor(env: Env, name: string): CronLockStub {
  return env.CRON_LOCK.get(env.CRON_LOCK.idFromName(name)) as CronLockStub;
}

// H7 — idempotencyKey is typed as required but had no runtime check. Missing
// or empty values yielded shared lock/KV names like `publish:undefined` and
// `idempotent:undefined`, so unrelated authenticated publishes could collide
// or suppress each other. Reject anything that isn't a non-empty string under
// 256 bytes (KV keys cap at 512 incl. the prefix, leave headroom for the
// `idempotent:` prefix + future suffixes).
function validateIdempotencyKey(key: unknown): string | null {
  if (typeof key !== 'string') return null;
  if (key.length === 0 || key.length > 256) return null;
  // URL-safe alphabet plus common separators (commit hashes, ISO dates, paths
  // like "blog/foo"). Excludes spaces, control chars, and `..` (the latter is
  // not exploitable against KV but signals a malformed key — better to reject
  // and surface the bug than accept a footgun).
  if (!/^[A-Za-z0-9._:/-]+$/.test(key)) return null;
  if (key.includes('..')) return null;
  return key;
}

// ── Rate limiting (#473, defense-in-depth) ────────────────────────────────────
// 30 req/min per IP+path via the Workers ratelimit binding (wrangler.toml).
// A zone-level WAF rule would drop abuse before worker code ran, but applying
// one needs WAF-write access; the binding enforces the same budget from inside
// the worker. Auth is the primary control — this only caps volumetric abuse
// against it. Fails open when the binding is absent (tests, misconfig): losing
// throttling must not take down publishing.

app.use('/api/*', async (c, next) => {
  const limiter = c.env.API_RATE_LIMITER;
  if (limiter) {
    const ip = c.req.header('CF-Connecting-IP') ?? 'unknown';
    const path = new URL(c.req.url).pathname;
    const { success } = await limiter.limit({ key: `${ip}:${path}` });
    if (!success) return json({ error: 'rate_limited' }, 429);
  }
  await next();
});

// ── POST /api/publish ─────────────────────────────────────────────────────────

app.post('/api/publish', async (c) => {
  const env = c.env;
  const authOk =
    (await verifyBearer(c.req.header('Authorization') ?? null, env.PUBLISH_SECRET)) ||
    (await verifyBearer(c.req.header('Authorization') ?? null, env.CLI_SECRET));
  if (!authOk) return unauthorized();

  const body = await c.req.json<{
    platform?: string;
    type: string;
    message: string;
    link?: string;
    imageUrl?: string;
    videoUrl?: string;
    youtubeUrl?: string;
    backdatedTime?: string;
    idempotencyKey: string;
    forceRetry?: boolean;
    replyTo?: string;
  }>();

  const platform = validatePlatform(body.platform);
  if (!platform) return json({ error: `Unsupported platform: ${body.platform}` }, 400);

  const postType = validatePostType(body.type);
  if (!postType) return json({ error: `Unsupported post type: ${body.type} (must be text|photo|link)` }, 400);

  const idempotencyKey = validateIdempotencyKey(body.idempotencyKey);
  if (!idempotencyKey) {
    return json({ error: 'idempotencyKey must be a non-empty string under 256 chars, URL-safe alphabet' }, 400);
  }

  // Serialise the read-decide-publish sequence per idempotency key via the
  // CronLock DO. Without this, two concurrent forceRetry calls for the same
  // key can both observe the failed record, both delete it, and both publish.
  //
  // TTL: 300s (5 minutes). Bluesky video pipeline polls up to 25s + media
  // fetch + encoding can push close to a minute. The earlier 60s TTL gave a
  // realistic race window where the lock expired mid-publish and a concurrent
  // forceRetry could re-enter. Matches the cron-wide lock TTL.
  const publishLockName = `publish:${idempotencyKey}`;
  const publishLockStub = lockStubFor(env, publishLockName);
  const { acquired: publishAcquired, token: publishToken } = await publishLockStub.tryAcquire(publishLockName, 300_000);
  if (!publishAcquired || !publishToken) {
    return json({ error: 'A publish is already in progress for this idempotencyKey' }, 409);
  }

  try {
    // Check durable idempotency record. `published` records always block a
    // retry (prevents double-posting); `failed` records can be bypassed with
    // forceRetry.
    const existingRaw = await env.SOCIAL.get(`idempotent:${idempotencyKey}`);
    if (existingRaw) {
      const existing: IdempotencyRecord = JSON.parse(existingRaw);
      if (existing.status === 'published') {
        return json({ alreadyPublished: true, platformPostId: existing.platformPostId });
      }
      if (!body.forceRetry) {
        return json({ alreadyFailed: true, error: existing.error });
      }
      // forceRetry: clear the failed record so the publish below can proceed
      // and write a fresh idempotency entry on completion.
      await env.SOCIAL.delete(`idempotent:${idempotencyKey}`);
    }

    const adapter = createPlatform(platform, env);

    const post: SocialPost = {
      id: idempotencyKey,
      platform,
      type: postType,
      message: body.message,
      link: body.link,
      imageUrl: body.imageUrl,
      videoUrl: body.videoUrl,
      youtubeUrl: body.youtubeUrl,
      backdatedTime: body.backdatedTime,
      scheduledAt: new Date().toISOString(),
      scheduledAtEpoch: Date.now(),
      status: 'queued',
      publishedId: null,
      publishedAt: null,
      error: null,
    };

    // The adapter call is wrapped so a throw can't lose the idempotency
    // record. forceRetry deletes the failed record above; if the platform
    // call then throws (network error, adapter bug), an unguarded 500 would
    // leave NO record behind — a subsequent non-forceRetry publish of the
    // same key would sail through and double-post. Re-write a failed record
    // before letting the error propagate.
    let result;
    try {
      result = body.replyTo
        ? await adapter.replyToComment(body.replyTo, body.message)
        : await adapter.publishPost(post);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const failedRecord: IdempotencyRecord = {
        key: idempotencyKey,
        status: 'failed',
        platformPostId: null,
        completedAt: new Date().toISOString(),
        error: message,
      };
      await env.SOCIAL.put(`idempotent:${idempotencyKey}`, JSON.stringify(failedRecord), {
        expirationTtl: 7 * 24 * 60 * 60,
      }).catch((kvErr) =>
        console.error(
          `Failed to persist failed idempotency record for ${idempotencyKey}: ${kvErr instanceof Error ? kvErr.message : String(kvErr)}`,
        ),
      );
      throw err;
    }

    // Write durable idempotency record. H5: failed records carry a shorter
    // (7d) TTL than published (30d) so a misclassified transient error
    // auto-expires instead of blocking the post for a month.
    const record: IdempotencyRecord = {
      key: idempotencyKey,
      status: result.success ? 'published' : 'failed',
      platformPostId: result.platformPostId ?? null,
      completedAt: new Date().toISOString(),
      error: result.error ?? null,
    };
    await env.SOCIAL.put(`idempotent:${idempotencyKey}`, JSON.stringify(record), {
      expirationTtl: result.success ? 30 * 24 * 60 * 60 : 7 * 24 * 60 * 60,
    });

    if (result.success) {
      return json({ published: true, platformPostId: result.platformPostId });
    }

    const status = result.isAuthError ? 503 : result.isTransient ? 502 : 422;
    return json({ published: false, error: result.error, isTransient: result.isTransient }, status);
  } finally {
    await publishLockStub
      .release(publishLockName, publishToken)
      .catch((e) =>
        console.error(
          `Publish lock release failed for ${idempotencyKey}: ${e instanceof Error ? e.message : String(e)}`,
        ),
      );
  }
});

// ── POST /api/queue ───────────────────────────────────────────────────────────

app.post('/api/queue', async (c) => {
  const env = c.env;
  const authOk =
    (await verifyBearer(c.req.header('Authorization') ?? null, env.PUBLISH_SECRET)) ||
    (await verifyBearer(c.req.header('Authorization') ?? null, env.CLI_SECRET));
  if (!authOk) return unauthorized();

  const body = await c.req.json<{
    platform?: string;
    type: string;
    message: string;
    scheduledAt: string;
    link?: string;
    imageUrl?: string;
    videoUrl?: string;
    youtubeUrl?: string;
  }>();

  const platform = validatePlatform(body.platform);
  if (!platform) return json({ error: `Unsupported platform: ${body.platform}` }, 400);

  const queuedType = validatePostType(body.type);
  if (!queuedType) return json({ error: `Unsupported post type: ${body.type} (must be text|photo|link)` }, 400);

  const epoch = new Date(body.scheduledAt).getTime();
  if (!Number.isFinite(epoch) || epoch <= 0) {
    return json({ error: 'Invalid scheduledAt — must be valid ISO 8601 datetime' }, 400);
  }
  const randomSuffix = Math.random().toString(36).slice(2, 8);
  const id = `adhoc-${new Date().toISOString().slice(0, 10).replace(/-/g, '')}-${randomSuffix}`;

  const post: SocialPost = {
    id,
    platform,
    type: queuedType,
    message: body.message,
    link: body.link,
    imageUrl: body.imageUrl,
    videoUrl: body.videoUrl,
    youtubeUrl: body.youtubeUrl,
    scheduledAt: body.scheduledAt,
    scheduledAtEpoch: epoch,
    status: 'queued',
    publishedId: null,
    publishedAt: null,
    error: null,
  };

  const kvKey = `post:queued:${epoch}:${id}`;
  await env.SOCIAL.put(kvKey, JSON.stringify(post));

  return json({ id, scheduledAt: body.scheduledAt, kvKey });
});

// ── POST /api/queue/sync ──────────────────────────────────────────────────────

app.post('/api/queue/sync', async (c) => {
  const env = c.env;
  const authOk =
    (await verifyBearer(c.req.header('Authorization') ?? null, env.PUBLISH_SECRET)) ||
    (await verifyBearer(c.req.header('Authorization') ?? null, env.CLI_SECRET));
  if (!authOk) return unauthorized();

  const body = await c.req.json<{
    hash: string;
    posts: Array<{
      id: string;
      platform?: string;
      type: string;
      message: string;
      link?: string;
      imageUrl?: string;
      videoUrl?: string;
      youtubeUrl?: string;
      scheduledAt: string;
      scheduledAtEpoch: number;
    }>;
  }>();

  // Validate platforms in incoming posts
  for (const p of body.posts) {
    if (p.platform && !validatePlatform(p.platform)) {
      return json({ error: `Unsupported platform: ${p.platform}` }, 400);
    }
  }

  // Validate scheduledAtEpoch exactly like /api/queue validates scheduledAt.
  // A NaN/zero/negative epoch would build a `post:queued:NaN:${id}` key —
  // never due (NaN <= Date.now() is false), so the post is stuck queued
  // forever, and non-numeric segments break lexicographic key ordering.
  const invalidEpochIds = body.posts
    .filter((p) => typeof p.scheduledAtEpoch !== 'number' || !Number.isFinite(p.scheduledAtEpoch) || p.scheduledAtEpoch <= 0)
    .map((p) => p.id);
  if (invalidEpochIds.length > 0) {
    return json(
      { error: `Invalid scheduledAtEpoch — must be a positive epoch-ms number. Bad ids: ${invalidEpochIds.join(', ')}` },
      400,
    );
  }

  const existingHash = await env.SOCIAL.get('queue-hash');
  if (existingHash === body.hash) {
    return json({ unchanged: true, hash: body.hash });
  }

  // Build map of incoming posts by ID
  const incomingById = new Map(body.posts.map((p) => [p.id, p]));

  // Scan all queued posts in KV
  const kvQueued = new Map<string, { key: string; post: SocialPost }>();
  let cursor: string | undefined;
  do {
    const list = await env.SOCIAL.list({ prefix: 'post:queued:', limit: 100, ...(cursor ? { cursor } : {}) });
    for (const key of list.keys) {
      const raw = await env.SOCIAL.get(key.name);
      if (!raw) continue;
      try {
        const post: SocialPost = JSON.parse(raw);
        kvQueued.set(post.id, { key: key.name, post });
      } catch {
        /* skip corrupt */
      }
    }
    cursor = list.list_complete ? undefined : list.cursor;
  } while (cursor);

  let created = 0;
  let updated = 0;
  let cancelled = 0;
  let skippedTerminal = 0;

  // Create or update from incoming
  for (const [id, incoming] of incomingById) {
    const existing = kvQueued.get(id);

    if (!existing) {
      // Check if this post already reached terminal state
      const idempotent = await env.SOCIAL.get(`idempotent:${id}`);
      if (idempotent) {
        skippedTerminal++;
        continue;
      }
      // Create new queued post
      const post: SocialPost = {
        id,
        platform: validatePlatform(incoming.platform) ?? ('facebook' as Platform),
        type: incoming.type as SocialPost['type'],
        message: incoming.message,
        link: incoming.link,
        imageUrl: incoming.imageUrl,
        videoUrl: incoming.videoUrl,
        youtubeUrl: incoming.youtubeUrl,
        scheduledAt: incoming.scheduledAt,
        scheduledAtEpoch: incoming.scheduledAtEpoch,
        status: 'queued',
        publishedId: null,
        publishedAt: null,
        error: null,
      };
      await env.SOCIAL.put(`post:queued:${incoming.scheduledAtEpoch}:${id}`, JSON.stringify(post));
      created++;
    } else {
      // Update queued post (only if still queued)
      const updatedPost: SocialPost = {
        ...existing.post,
        message: incoming.message,
        type: incoming.type as SocialPost['type'],
        link: incoming.link,
        imageUrl: incoming.imageUrl,
        videoUrl: incoming.videoUrl,
        youtubeUrl: incoming.youtubeUrl,
        scheduledAt: incoming.scheduledAt,
        scheduledAtEpoch: incoming.scheduledAtEpoch,
      };
      // If epoch changed, need to move the key
      const newKey = `post:queued:${incoming.scheduledAtEpoch}:${id}`;
      if (newKey !== existing.key) {
        await env.SOCIAL.delete(existing.key);
      }
      await env.SOCIAL.put(newKey, JSON.stringify(updatedPost));
      updated++;
    }
  }

  // Cancel queued posts missing from incoming
  for (const [id, { key }] of kvQueued) {
    if (!incomingById.has(id)) {
      await env.SOCIAL.delete(key);
      cancelled++;
    }
  }

  await env.SOCIAL.put('queue-hash', body.hash);

  return json({ created, updated, cancelled, skippedTerminal, hash: body.hash });
});

// ── POST /api/cron/publish ────────────────────────────────────────────────────

app.post('/api/cron/publish', async (c) => {
  const env = c.env;
  const authOk = await verifyBearer(c.req.header('Authorization') ?? null, env.CRON_SECRET);
  if (!authOk) return unauthorized();

  // Cron lock — atomic via Durable Object (prevents KV TOCTOU race)
  const lockStub = lockStubFor(env, 'publish');
  const { acquired, token: lockToken } = await lockStub.tryAcquire('publish', 300_000);
  if (!acquired || !lockToken) return json({ skipped: true, reason: 'locked' });

  try {
    // Token health — check all configured platforms; skip unhealthy ones rather than halting all
    const tokenExpiryByPlatform: Record<string, number> = {};
    const blockedPlatforms = new Set<Platform>();
    for (const platformName of getConfiguredPlatforms(env)) {
      const adapter = createPlatform(platformName, env);
      const tokenHealth = await adapter.debugAuth();
      tokenExpiryByPlatform[platformName] = tokenHealth.daysUntilExpiry;
      if (!tokenHealth.valid || tokenHealth.permissionsVerified === false || tokenHealth.missingPermissions?.includes('pages_manage_posts')) {
        console.error(`${platformName} auth invalid — skipping posts for this platform`);
        blockedPlatforms.add(platformName);
      } else if (tokenHealth.daysUntilExpiry <= 0) {
        console.warn(`${platformName} data-access timestamp passed but token remains valid — continuing posts`);
      }
    }

    // Discover queued posts
    const duePosts: Array<{ key: string; post: SocialPost }> = [];
    let cursor: string | undefined;
    do {
      const list = await env.SOCIAL.list({ prefix: 'post:queued:', limit: 100, ...(cursor ? { cursor } : {}) });
      for (const key of list.keys) {
        const raw = await env.SOCIAL.get(key.name);
        if (!raw) continue;
        try {
          const post: SocialPost = JSON.parse(raw);
          if (post.scheduledAtEpoch <= Date.now()) {
            duePosts.push({ key: key.name, post });
          }
        } catch {
          continue;
        }
      }
      cursor = list.list_complete ? undefined : list.cursor;
    } while (cursor);

    duePosts.sort((a, b) => a.post.scheduledAtEpoch - b.post.scheduledAtEpoch);

    // Filter out posts for blocked platforms BEFORE applying the 5-post batch cap, so a
    // single expired platform can't starve healthy ones out of their share of the batch.
    const skippedBlocked = duePosts.filter(({ post }) => blockedPlatforms.has(post.platform));
    for (const { post } of skippedBlocked) {
      console.warn(`Skipping post ${post.id} — ${post.platform} auth is invalid`);
    }
    const processable = duePosts.filter(({ post }) => !blockedPlatforms.has(post.platform));

    let published = 0;
    let failed = 0;
    // Set when the catch block fails to restore queue state. Forces a non-2xx
    // response so monitoring catches the KV outage instead of seeing 'healthy cron'.
    let restoreFailures = 0;
    // Set when a post-success KV write fails. We intentionally leave the
    // `post:publishing:` orphan in place rather than risk double-publishing.
    let orphanedAfterSuccess = 0;

    // Batch cap per cron run (CRON_PUBLISH_BATCH_CAP, declared at module scope
    // so the stuck-queue drain allowance in /api/health uses the same number).
    // Sized for a multi-part series × 3 platforms (a 3-part series = 9 entries)
    // with headroom, so a same-day-staggered series publishes in one ordered run
    // instead of splintering across hours. The work is I/O-bound (CDN video
    // fetch + platform upload; Bluesky polls up to 25s but that's fetch wait,
    // not CPU), so a 12-post run stays well under the Workers Paid fetch CPU
    // limit. The caller (social-cron.yml) sets --max-time to outlast a full
    // batch so curl doesn't drop the connection and abort the run mid-publish.
    for (const { key, post } of processable.slice(0, CRON_PUBLISH_BATCH_CAP)) {
      // C1 — Per-post publish lock. The cron run and an ad-hoc /api/publish call
      // can race on the same post.id (e.g. a manual retry triggered while cron
      // is mid-run). /api/publish takes `publish:<idempotencyKey>` where the
      // caller is REQUIRED to use the post's id as the key when retrying queued
      // posts (the social-autopublish workflow and CLI `fb-post.sh` both do).
      // Cron takes `publish:${post.id}`, so both paths serialise on the same DO
      // instance. If the lock is held, skip — the holder is publishing it.
      //
      // TTL: 5 minutes. Bluesky's video pipeline alone polls for up to 25s
      // (bluesky.ts uploadVideo deadline) plus media fetch + encoding. 60s
      // gave a realistic race window where the lock could expire mid-publish
      // and let a concurrent forceRetry double-post. 300s comfortably covers
      // the worst case and matches the cron-wide lock TTL.
      const perPostLockName = `publish:${post.id}`;
      const perPostLockStub = lockStubFor(env, perPostLockName);
      const { acquired: perPostAcquired, token: perPostToken } = await perPostLockStub.tryAcquire(
        perPostLockName,
        300_000,
      );
      if (!perPostAcquired || !perPostToken) {
        console.warn(`Skipping post ${post.id} — concurrent publisher holds per-post lock`);
        continue;
      }

      // C2 — Phase-tracked orphan recovery. The catch below restores `post:queued:`
      // ONLY if the external publish hasn't yet succeeded. Without phase tracking,
      // a post-success KV write failure (e.g. transient KV outage between
      // platform.publishPost returning success and `post:published:` write)
      // would restore the queued key and the next cron tick would re-publish
      // the same content to the platform — exactly the duplicate the lock was
      // supposed to prevent. Cross-confirmed by codex/gemini/hermes.
      let externalPublishSucceeded = false;
      try {
        // Check idempotency
        const existing = await env.SOCIAL.get(`idempotent:${post.id}`);
        if (existing) {
          await env.SOCIAL.delete(key); // Clean up stale queued key
          continue;
        }

        // Move to publishing state (optimistic lock)
        await env.SOCIAL.put(
          `post:publishing:${post.scheduledAtEpoch}:${post.id}`,
          JSON.stringify({ ...post, status: 'publishing' }),
        );
        await env.SOCIAL.delete(key);

        const postAdapter = createPlatform(post.platform, env);
        const result = await postAdapter.publishPost(post);
        externalPublishSucceeded = result.success;

        if (result.success) {
          // Write the durable `idempotent:` record FIRST so that even if the
          // `post:published:` write or the `post:publishing:` cleanup throws,
          // any subsequent retry sees `alreadyPublished` and bails out.
          await env.SOCIAL.put(
            `idempotent:${post.id}`,
            JSON.stringify({
              key: post.id,
              status: 'published',
              platformPostId: result.platformPostId ?? null,
              completedAt: new Date().toISOString(),
              error: null,
            }),
            { expirationTtl: 30 * 24 * 60 * 60 },
          );
          const publishedPost: SocialPost = {
            ...post,
            status: 'published',
            publishedId: result.platformPostId ?? null,
            publishedAt: new Date().toISOString(),
          };
          await env.SOCIAL.put(`post:published:${post.scheduledAtEpoch}:${post.id}`, JSON.stringify(publishedPost), {
            expirationTtl: 180 * 24 * 60 * 60,
          });
          await env.SOCIAL.delete(`post:publishing:${post.scheduledAtEpoch}:${post.id}`);
          published++;
        } else if (result.isAuthError) {
          // Revert to queued
          await env.SOCIAL.put(key, JSON.stringify({ ...post, status: 'queued' }));
          await env.SOCIAL.delete(`post:publishing:${post.scheduledAtEpoch}:${post.id}`);
          console.error(`${post.platform} token invalid — halting run`);
          return json({ error: 'Token invalid', published, failed, tokenExpiresInDays: tokenExpiryByPlatform }, 503);
        } else if (result.isTransient) {
          // Revert to queued
          await env.SOCIAL.put(key, JSON.stringify({ ...post, status: 'queued' }));
          await env.SOCIAL.delete(`post:publishing:${post.scheduledAtEpoch}:${post.id}`);
          console.warn(`Transient error for ${post.id}: ${result.error} — skipping remaining`);
          break; // Spec: skip remaining posts on transient error
        } else {
          const failedPost: SocialPost = { ...post, status: 'failed', error: result.error ?? 'Unknown' };
          // TTL matches published records (180d). Previously these were written
          // with NO expiry while every other record type expired, so they
          // accumulated forever — and /api/health counts this prefix on every
          // probe, so years of dead records would eventually make each Upptime
          // ping walk 25 pages of KV list just to count them. Nothing reads these
          // for logic (only the health count), so expiring them is safe; 180 days
          // is a generous forensic window.
          await env.SOCIAL.put(`post:failed:${post.id}`, JSON.stringify(failedPost), {
            expirationTtl: 180 * 24 * 60 * 60,
          });
          // H5 — Failed records previously held the queue for 30 days (same TTL
          // as published records). A misclassified transient error (e.g.
          // worker treated a rate-limit-adjacent 422 as permanent) blocked any
          // re-publish for a month without forceRetry. 7d is long enough to
          // catch the obvious retry attempts but short enough to auto-expire.
          await env.SOCIAL.put(
            `idempotent:${post.id}`,
            JSON.stringify({
              key: post.id,
              status: 'failed',
              platformPostId: null,
              completedAt: new Date().toISOString(),
              error: result.error ?? 'Unknown',
            }),
            { expirationTtl: 7 * 24 * 60 * 60 },
          );
          await env.SOCIAL.delete(`post:publishing:${post.scheduledAtEpoch}:${post.id}`);
          failed++;
        }
      } catch (err) {
        console.error(`Unhandled error publishing ${post.id}: ${err instanceof Error ? err.message : String(err)}`);
        if (externalPublishSucceeded) {
          // The external publish ALREADY HAPPENED. Restoring the queued key
          // would cause the next cron tick to publish the same content again
          // (the `idempotent:` write may also have failed, so we can't rely on
          // that to dedupe). Leave the `post:publishing:` key as an orphan;
          // a future recovery sweep can reconcile it from the platform's API.
          // Bumping `orphanedAfterSuccess` flips the response to 500 so this
          // doesn't silently look like a healthy cron run.
          orphanedAfterSuccess++;
          console.error(
            `Post ${post.id} published externally but state persistence failed — leaving publishing key for manual reconciliation`,
          );
        } else {
          // Pre-publish failure — safe to restore queued state for retry.
          try {
            await env.SOCIAL.put(key, JSON.stringify({ ...post, status: 'queued' }));
            await env.SOCIAL.delete(`post:publishing:${post.scheduledAtEpoch}:${post.id}`);
          } catch (restoreErr) {
            restoreFailures++;
            console.error(
              `Post-restore failed for ${post.id}: ${restoreErr instanceof Error ? restoreErr.message : String(restoreErr)}`,
            );
          }
        }
        // Don't rethrow — let the loop continue with subsequent posts. The
        // outer try/finally will still release the cron-wide lock.
      } finally {
        await perPostLockStub
          .release(perPostLockName, perPostToken)
          .catch((e) =>
            console.error(`Per-post lock release failed for ${post.id}: ${e instanceof Error ? e.message : String(e)}`),
          );
      }
    }

    const remaining = Math.max(0, processable.length - CRON_PUBLISH_BATCH_CAP) + skippedBlocked.length;
    if (remaining > 10) console.error(`Post queue backlog: ${remaining}`);
    else if (remaining > 0) console.warn(`${remaining} posts still queued`);

    // Surface infrastructure failures as 5xx so monitoring catches them.
    // restoreFailures = catch-path KV write failed (post is lost).
    // orphanedAfterSuccess = external publish succeeded but state persistence
    // failed (intentionally not retried to avoid double-publish; needs
    // manual reconciliation of the `post:publishing:` orphan).
    const responseBody = {
      published,
      failed,
      remaining,
      tokenExpiresInDays: tokenExpiryByPlatform,
      restoreFailures,
      orphanedAfterSuccess,
    };
    if (restoreFailures > 0 || orphanedAfterSuccess > 0) {
      // Failure path — deliberately no heartbeat. The 500 is the alert; writing
      // a heartbeat here would let a cron that fails every run still read as
      // "alive" on /api/health.
      return json(responseBody, 500);
    }
    await recordHeartbeat(env.SOCIAL, 'publish');
    return json(responseBody);
  } finally {
    await lockStub
      .release('publish', lockToken)
      .catch((e) => console.error(`Cron publish lock release failed: ${e instanceof Error ? e.message : String(e)}`));
  }
});

// ── POST /api/cron/comments ───────────────────────────────────────────────────

app.post('/api/cron/comments', async (c) => {
  const env = c.env;
  const authOk = await verifyBearer(c.req.header('Authorization') ?? null, env.CRON_SECRET);
  if (!authOk) return unauthorized();

  const commentsLockStub = lockStubFor(env, 'comments');
  const { acquired: commentsAcquired, token: commentsToken } = await commentsLockStub.tryAcquire('comments', 300_000);
  if (!commentsAcquired || !commentsToken) return json({ skipped: true, reason: 'locked' });

  try {
    // Process comments for each configured platform
    const platformResults: Record<string, unknown> = {};

    for (const platformName of getConfiguredPlatforms(env)) {
      const adapter = createPlatform(platformName, env);
      const tokenHealth = await adapter.debugAuth();
      if (!tokenHealth.valid || tokenHealth.permissionsVerified === false ||
          tokenHealth.missingPermissions?.some((scope) => scope === 'pages_read_engagement' || scope === 'pages_manage_engagement')) {
        // Do not mark comments as seen when the Page cannot read or reply to them.
        console.error(`${platformName} comment access unavailable — skipping comments for this platform`);
        platformResults[platformName] = {
          error: 'comment access unavailable',
          tokenExpiresInDays: tokenHealth.daysUntilExpiry,
        };
        continue;
      }

      const result = await processComments(adapter, env.SOCIAL, (c) => sendCrisisAlert(env, c));
      platformResults[platformName] = { ...result, tokenExpiresInDays: tokenHealth.daysUntilExpiry };
    }

    // Retry pass for crisis alerts whose email send failed transiently on a
    // previous run (the comment is marked seen, so the inline alert path
    // never re-fires for it).
    const crisisAlertsRetried = await sweepCrisisAlerts(env);

    // For backward compatibility, spread Facebook results at the top level
    const fbResult = platformResults.facebook as Record<string, unknown> | undefined;
    await recordHeartbeat(env.SOCIAL, 'comments');
    return json({ ...fbResult, platforms: platformResults, crisisAlertsRetried });
  } finally {
    await commentsLockStub
      .release('comments', commentsToken)
      .catch((e) => console.error(`Cron comments lock release failed: ${e instanceof Error ? e.message : String(e)}`));
  }
});

// ── GET /api/diagnostics/failed-posts ─────────────────────────────────────────

// Bounded, authenticated access to failure metadata. Messages and media URLs
// stay in KV; operators need the errors and dates to distinguish old residue
// from an active publishing fault.
app.get('/api/diagnostics/failed-posts', async (c) => {
  if (!(await verifyBearer(c.req.header('Authorization') ?? null, c.env.CLI_SECRET))) return unauthorized();
  const cursor = c.req.query('cursor');
  if (cursor && cursor.length > 2048) return json({ error: 'Invalid cursor' }, 400);

  const page = await c.env.SOCIAL.list({ prefix: 'post:failed:', limit: 25, ...(cursor ? { cursor } : {}) });
  const failures = await Promise.all(page.keys.map(async (key) => {
    const raw = await c.env.SOCIAL.get(key.name);
    if (!raw) return null;
    try {
      const post = JSON.parse(raw) as SocialPost;
      return {
        id: post.id,
        platform: post.platform,
        scheduledAt: post.scheduledAt,
        error: post.error,
        // Newer failures have a 180-day TTL; older records have no usable
        // failure timestamp, so do not present scheduledAt as the failure date.
        failedAtApprox: key.expiration ? new Date((key.expiration - 180 * 24 * 60 * 60) * 1000).toISOString() : null,
      };
    } catch {
      return { id: key.name.slice('post:failed:'.length), error: 'Unreadable record', failedAtApprox: null };
    }
  }));
  return json({ failures: failures.filter((failure) => failure !== null), cursor: page.list_complete ? null : page.cursor });
});

// ── GET /api/health ───────────────────────────────────────────────────────────

app.get('/api/health', async (c) => {
  const env = c.env;
  const authOk =
    (await verifyBearer(c.req.header('Authorization') ?? null, env.CRON_SECRET)) ||
    (await verifyBearer(c.req.header('Authorization') ?? null, env.PUBLISH_SECRET)) ||
    (await verifyBearer(c.req.header('Authorization') ?? null, env.CLI_SECRET));

  if (!authOk) {
    const response = json({ ok: true });
    response.headers.set('Cache-Control', 'no-store');
    if (env.CF_VERSION_METADATA?.id) response.headers.set('X-Worker-Version', env.CF_VERSION_METADATA.id);
    return response;
  }

  // Check auth status for each configured platform
  const platformsHealth: Record<string, unknown> = {};
  for (const platformName of getConfiguredPlatforms(env)) {
    const adapter = createPlatform(platformName, env);
    const authStatus = await adapter.debugAuth();
    platformsHealth[platformName] = {
      tokenValid: authStatus.valid,
      tokenExpiresAt: authStatus.expiresAt,
      dataAccessExpiresAt: authStatus.dataAccessExpiresAt,
      daysUntilExpiry: authStatus.daysUntilExpiry,
      ...(authStatus.permissionsVerified !== undefined ? { permissionsVerified: authStatus.permissionsVerified } : {}),
      ...(authStatus.missingPermissions !== undefined ? { missingPermissions: authStatus.missingPermissions } : {}),
    };
  }

  // Count posts by status (bounded — see countKeysCapped). Capture the first
  // queued key's name on its first page so the next-scheduled lookup is a
  // single extra get rather than another scan.
  let nextScheduled: string | null = null;
  let truncated = false;
  let firstQueuedKeyName: string | null = null;

  // Accumulate due-post state while walking the queued pages we already have to
  // paginate — the scheduled epoch is in the key name, so this needs no extra
  // reads.
  //
  // The `keys[0]` shortcut for nextScheduled (pre-existing) relies on KV's
  // lexicographic order matching time order. That holds because epoch-ms is 13
  // digits for every date between 2001-09-09 and 2286; a post backdated before
  // 2001 would sort wrong. Nothing in this system schedules that far back, and
  // the due-post scan below is order-independent regardless.
  const healthNow = Date.now();
  const dueState: DueQueueState = { due: 0, oldestDueEpoch: null };

  const queuedResult = await countKeysCapped(env.SOCIAL, 'post:queued:', (keys, pageIndex) => {
    if (pageIndex === 0 && keys.length > 0) firstQueuedKeyName = keys[0].name;
    scanQueuedKeys(keys, healthNow, dueState);
  });
  const publishedResult = await countKeysCapped(env.SOCIAL, 'post:published:');
  const failedResult = await countKeysCapped(env.SOCIAL, 'post:failed:');
  const flaggedResult = await countKeysCapped(env.SOCIAL, 'fb-flag:');
  // Crisis-classified comments live under their own prefix with a 90-day TTL
  // (see cron/comments.ts) — surface them separately so monitoring can alert
  // on a non-zero count instead of losing them in the generic flag pool.
  const crisisResult = await countKeysCapped(env.SOCIAL, 'flag-crisis:');
  // …but alert on the unnotified subset, not the raw count: see
  // countUnnotifiedCrisisFlags for why the raw count would sit red for 90 days.
  const unnotifiedCrisis = await countUnnotifiedCrisisFlags(env.SOCIAL);
  truncated =
    queuedResult.truncated ||
    publishedResult.truncated ||
    failedResult.truncated ||
    flaggedResult.truncated ||
    crisisResult.truncated ||
    unnotifiedCrisis.truncated;

  if (firstQueuedKeyName) {
    const raw = await env.SOCIAL.get(firstQueuedKeyName);
    if (raw) {
      try {
        nextScheduled = JSON.parse(raw).scheduledAt;
      } catch {}
    }
  }

  // Cron liveness. A worker whose scheduled caller has died keeps serving 200s
  // forever, so heartbeat staleness is its own degradation reason.
  const { crons } = await readHeartbeats(env.SOCIAL);

  // Degradation reasons. Any non-empty list is a 503 so uptime monitors alert
  // on the status code alone; consumers parsing the body
  // (social-token-alert.yml) accept 200 and 503.
  const degraded: string[] = [];

  const invalidPlatforms = Object.entries(platformsHealth)
    .filter(([, p]) => (p as { tokenValid: boolean }).tokenValid === false)
    .map(([name]) => name);
  if (invalidPlatforms.length > 0) degraded.push(`invalid platform token: ${invalidPlatforms.join(', ')}`);

  for (const [name, status] of Object.entries(platformsHealth)) {
    const auth = status as { permissionsVerified?: boolean; missingPermissions?: string[] };
    if (auth.permissionsVerified === false) degraded.push(`unverifiable platform permissions: ${name}`);
    if (auth.missingPermissions?.length) degraded.push(`missing platform permissions: ${name} (${auth.missingPermissions.join(', ')})`);
  }

  // Split "measured stale" from "couldn't measure": both alert, but they point
  // at different systems (GitHub Actions vs KV), and the reason string is what
  // an operator reads first at 3am.
  const staleCrons = Object.entries(crons)
    .filter(([, s]) => s.stale && !s.unverifiable)
    .map(([name]) => name);
  if (staleCrons.length > 0) degraded.push(`stale cron heartbeat: ${staleCrons.join(', ')}`);

  const unverifiableCrons = Object.entries(crons)
    .filter(([, s]) => s.unverifiable)
    .map(([name]) => name);
  if (unverifiableCrons.length > 0) {
    degraded.push(`unverifiable cron heartbeat (KV read failed): ${unverifiableCrons.join(', ')}`);
  }

  // A crisis comment nobody could be told about. Crisis email is best-effort by
  // design (email.ts swallows send failures so they can't fail the comments
  // cron), which leaves this endpoint as the only backstop — and Upptime only
  // reads status codes, so it has to be a 503 rather than a number in the body.
  //
  // Two distinct causes, distinguished because they need different fixes: the
  // email path is failing, versus there is no email path at all. The second
  // cannot self-clear (no sweep can ever mark these notified), so saying so in
  // the reason string is the difference between an actionable alert and one that
  // looks stuck for no reason.
  if (unnotifiedCrisis.count > 0) {
    degraded.push(
      env.CRISIS_EMAIL
        ? `unnotified crisis flags: ${unnotifiedCrisis.count}`
        : `crisis flags with NO alerting channel configured: ${unnotifiedCrisis.count} (set the CRISIS_EMAIL binding)`,
    );
  } else if (unnotifiedCrisis.unverifiable) {
    // The count came back 0 because the KV read threw, not because there is
    // nothing there. Same reasoning as the unverifiable cron heartbeats above:
    // "could not measure" alerts, and says so, rather than reading as all-clear.
    degraded.push('unverifiable crisis flag count (KV read failed)');
  }

  // The queue has stopped draining even though the cron is alive. Measured
  // against grace + the drain time the backlog implies, so a large legitimate
  // burst doesn't page anyone (see isQueueStalled).
  //
  // Suppressed ONLY when EVERY configured platform has an invalid token. In that
  // case the cron skips every post, so the stall is fully explained by the tokens
  // and reporting it too would be two alerts for one root cause with one fix.
  //
  // The suppression is deliberately that narrow. Suppressing whenever ANY token
  // is invalid would hide a genuinely independent stall: a dead Facebook token
  // would mask a Twitter queue that had stopped draining for an unrelated
  // reason, and the second fault would only surface after the first was fixed.
  // The stall state stays in the body either way.
  const stalled = isQueueStalled(dueState, healthNow);
  const allPlatformsBlocked =
    invalidPlatforms.length > 0 && invalidPlatforms.length === Object.keys(platformsHealth).length;
  const oldestDueMinutes =
    dueState.oldestDueEpoch === null ? null : Math.round((healthNow - dueState.oldestDueEpoch) / 60_000);
  if (stalled && !allPlatformsBlocked) {
    degraded.push(`queue stalled: ${dueState.due} post(s) due, oldest ${oldestDueMinutes}m overdue`);
  }

  return json(
    {
      platforms: platformsHealth,
      crons,
      ...(degraded.length > 0 ? { degraded } : {}),
      queue: {
        // These prefixes contain posts from every configured platform.
        all: {
          queued: queuedResult.count,
          published: publishedResult.count,
          failed: failedResult.count,
          nextScheduled,
          // Posts whose scheduled time has passed and which are still queued,
          // plus how far behind the oldest one is. `failed` is deliberately NOT
          // a degradation reason: those records accumulate as history, so an
          // alert on them would never clear.
          due: dueState.due,
          oldestDueMinutes,
          stalled,
        },
      },
      recentActivity: {
        flaggedComments: flaggedResult.count,
        crisisFlags: crisisResult.count,
        crisisFlagsUnnotified: unnotifiedCrisis.count,
      },
      // Honest signal that a count is a floor, not silently truncated.
      ...(truncated ? { countsTruncated: true } : {}),
    },
    degraded.length > 0 ? 503 : 200,
  );
});

// ── POST /api/watchdog/heartbeat ──────────────────────────────────────────────
//
// Check-in endpoint for external pipelines (GitHub Actions workflows). See
// watchdog.ts for why the watchman lives on Cloudflare rather than in Actions.

app.post('/api/watchdog/heartbeat', async (c) => {
  const env = c.env;
  const authOk = await verifyBearer(c.req.header('Authorization') ?? null, env.CRON_SECRET);
  if (!authOk) return unauthorized();

  let body: { name?: unknown; detail?: unknown };
  try {
    body = await c.req.json();
  } catch {
    return json({ error: 'Invalid JSON body' }, 400);
  }

  if (typeof body.name !== 'string' || body.name.length === 0) {
    return json({ error: 'name is required' }, 400);
  }
  // Cap the echoed detail: it lands in an alert email body, and an unbounded
  // string would be both a KV-size and a readability problem.
  const detail = typeof body.detail === 'string' ? body.detail.slice(0, 500) : undefined;

  // Reject unknown names rather than accepting them. A silent typo in a workflow
  // would otherwise write a heartbeat nothing ever reads, and the source it was
  // meant to cover would look like it had never checked in — a false alarm whose
  // cause is invisible from either side.
  const recorded = await recordExternalHeartbeat(env.SOCIAL, body.name, detail);
  if (!recorded) {
    return json(
      { error: `Unknown watchdog source '${body.name}' — add it to EXTERNAL_SOURCES in worker/src/watchdog.ts` },
      400,
    );
  }

  return json({ ok: true, name: body.name });
});

// ── GET /api/watchdog/status ──────────────────────────────────────────────────

app.get('/api/watchdog/status', async (c) => {
  const env = c.env;
  const authOk =
    (await verifyBearer(c.req.header('Authorization') ?? null, env.CRON_SECRET)) ||
    (await verifyBearer(c.req.header('Authorization') ?? null, env.PUBLISH_SECRET)) ||
    (await verifyBearer(c.req.header('Authorization') ?? null, env.CLI_SECRET));
  if (!authOk) return json({ ok: true });

  const sources = await readExternalHeartbeats(env.SOCIAL);
  const stale = sources.filter((s) => s.stale).map((s) => s.name);

  // 503 so this is monitorable by status code like /api/health. Note the
  // asymmetry: GitHub going dark is caught by the Cloudflare cron's email, not
  // by this endpoint — whatever polls this would be dark too. This exists so
  // the state is inspectable and gradeable, not as the primary alert path.
  return json({ sources, ...(stale.length > 0 ? { stale } : {}) }, stale.length > 0 ? 503 : 200);
});

// ── Scheduled handler (Cloudflare cron trigger) ───────────────────────────────
//
// Deliberately Cloudflare's scheduler, not GitHub Actions: this is the check
// that has to keep working when GitHub Actions is the thing that stopped.

export default {
  fetch: app.fetch,
  async scheduled(_event: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(
      runWatchdogSweep(env)
        .then((result) => {
          console.log(`Watchdog sweep: ${JSON.stringify(result)}`);
        })
        .catch((e) => {
          console.error(`Watchdog sweep failed: ${e instanceof Error ? e.message : String(e)}`);
        }),
    );
  },
};

// Named export retained so tests and any importer can keep using the Hono app
// directly (app.fetch(request, env)) without going through the default export.
export { app };
