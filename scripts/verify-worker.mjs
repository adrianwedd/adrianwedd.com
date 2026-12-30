// Post-deploy edge verification. Pure assertion fns + a retrying probe runner.
// CLI: `node scripts/verify-worker.mjs <social|csp|links|mta-sts> [expected-version] [--legacy]` → exit 0 pass / 1 fail.
// --legacy also accepts a response with no version at all, for rolling back to a
// Worker that predates the version header. A different version still fails.

import { pathToFileURL } from 'node:url';

export function assertSocialHealth(status, body) {
  // Liveness/routing probe only — the unauthenticated response is {"ok":true}.
  if (status !== 200) return { ok: false, reason: `expected 200, got ${status}` };
  let json;
  try {
    json = JSON.parse(body);
  } catch {
    return { ok: false, reason: 'body is not valid JSON' };
  }
  if (typeof json !== 'object' || json === null || Array.isArray(json)) {
    return { ok: false, reason: 'JSON body is not an object' };
  }
  // The worker's own claim of health, not merely something JSON-shaped: an
  // error envelope or an empty object from a proxy must not pass.
  if (json.ok !== true) return { ok: false, reason: 'JSON body lacks "ok": true' };
  return { ok: true };
}

const CSP_NONCE_RE = /nonce-([A-Za-z0-9+/=]{20,})/;
export function assertCsp(status, headerValue, body) {
  // The worker keeps the origin's status and still injects nonces, so a
  // nonce-rewritten 404/500 page would otherwise pass. The homepage is a 200.
  if (status !== 200) return { ok: false, reason: `expected 200, got ${status}` };
  if (!headerValue) return { ok: false, reason: 'no Content-Security-Policy response header' };
  const m = CSP_NONCE_RE.exec(headerValue);
  if (!m) return { ok: false, reason: 'CSP header lacks a real nonce-<base64> token' };
  const nonce = m[1];
  // The worker injects the SAME nonce into <script> tags. If the header carries
  // a nonce but the body doesn't, the worker set a header without rewriting the
  // HTML — a broken deploy that a header-only check would miss.
  if (!body || !body.includes(nonce)) {
    return { ok: false, reason: 'header nonce not found in HTML body (worker did not rewrite the page)' };
  }
  return { ok: true };
}

export function assertMtaSts(status, body) {
  if (status !== 200) return { ok: false, reason: `expected 200, got ${status}` };
  if (!/version:\s*STSv1/.test(body)) return { ok: false, reason: 'body missing "version: STSv1"' };
  return { ok: true };
}

export function assertLinks(status, location) {
  const expected = 'https://open.spotify.com/show/033SDw0Swsx8u32z6uoqP1';
  if (status !== 302) return { ok: false, reason: `expected 302, got ${status}` };
  if (location !== expected) return { ok: false, reason: `expected Location ${expected}, got ${location ?? '<none>'}` };
  return { ok: true };
}

/**
 * @param {string | undefined} expected undefined skips the check; an empty string is a caller's mistake and fails
 * @param {string | null} actual
 * @param {{ legacy?: boolean }} [options]
 */
export function assertVersion(expected, actual, { legacy = false } = {}) {
  if (expected === undefined) return { ok: true };
  if (!expected) return { ok: false, reason: 'the expected Worker version is empty' };
  if (actual === expected || (legacy && actual === null)) return { ok: true };
  return { ok: false, reason: `expected Worker version ${expected}, got ${actual ?? '<missing>'}` };
}

export function assertCspRedirect(status, location) {
  const expected = 'https://adrianwedd.com/colophon/?worker_probe=1';
  if (status !== 301 || location !== expected) return { ok: false, reason: 'www canonical redirect failed' };
  return { ok: true };
}

export function assertCspAsset(status, contentType, nosniff, body) {
  if (status !== 200 || !/^image\/svg\+xml\b/i.test(contentType ?? '') || nosniff !== 'nosniff' || !/<svg\b/i.test(body)) {
    return { ok: false, reason: 'favicon SVG pass-through failed' };
  }
  return { ok: true };
}

export function assertCspReportRoute(status, allow) {
  if (status !== 405 || allow !== 'POST') return { ok: false, reason: 'CSP report route did not reject GET with Allow: POST' };
  return { ok: true };
}

// These requests are read-only. Do not emit fabricated CSP violation reports
// into the production logs: valid POST handling is exercised in Worker tests.
async function probeCspRoutes(timeoutMs) {
  const get = (url) => fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(timeoutMs) });
  const redirect = await get('https://www.adrianwedd.com/colophon/?worker_probe=1');
  const redirectResult = assertCspRedirect(redirect.status, redirect.headers.get('location'));
  await redirect.body?.cancel();
  if (!redirectResult.ok) return redirectResult;
  const asset = await get('https://adrianwedd.com/favicon.svg');
  const assetResult = assertCspAsset(asset.status, asset.headers.get('content-type'), asset.headers.get('x-content-type-options'), await asset.text());
  if (!assetResult.ok) return assetResult;
  const report = await get('https://adrianwedd.com/__csp-report');
  const reportResult = assertCspReportRoute(report.status, report.headers.get('allow'));
  await report.body?.cancel();
  return reportResult;
}

const TARGETS = {
  social: {
    url: 'https://social.adrianwedd.com/api/health',
    check: async (res) => assertSocialHealth(res.status, await res.text()),
  },
  csp: {
    url: 'https://adrianwedd.com/',
    check: async (res) => assertCsp(res.status, res.headers.get('content-security-policy'), await res.text()),
  },
  links: {
    url: 'https://spotify.adrianwedd.com/',
    check: async (res) => assertLinks(res.status, res.headers.get('location')),
  },
  'mta-sts': {
    url: 'https://mta-sts.adrianwedd.com/.well-known/mta-sts.txt',
    check: async (res) => assertMtaSts(res.status, await res.text()),
  },
};

// New social/CSP deployments must prove the exact serving version at the
// sampled edge. A rollback may restore a version that predates the header, so it
// passes `legacy`: no version falls back to liveness, the failed version does not.
/**
 * @param {string} key
 * @param {{ attempts?: number, delayMs?: number, timeoutMs?: number, expectedVersion?: string, legacy?: boolean }} [options]
 */
export async function probe(
  key,
  { attempts = 5, delayMs = 10000, timeoutMs = 15000, expectedVersion, legacy = false } = {},
) {
  const t = TARGETS[key];
  if (!t) return { ok: false, reason: `unknown worker key: ${key}` };
  let last = { ok: false, reason: 'no attempts made' };
  for (let i = 1; i <= attempts; i++) {
    try {
      const res = await fetch(t.url, {
        redirect: 'manual',
        cache: 'no-store',
        signal: AbortSignal.timeout(timeoutMs),
      });
      last = assertVersion(expectedVersion, res.headers.get('x-worker-version'), { legacy });
      if (!last.ok) {
        await res.body?.cancel();
      } else {
        last = await t.check(res);
        if (last.ok && key === 'csp') last = await probeCspRoutes(timeoutMs);
      }
    } catch (e) {
      last = { ok: false, reason: `fetch error: ${e.message}` };
    }
    if (last.ok) return last;
    if (i < attempts) await new Promise((r) => setTimeout(r, delayMs));
  }
  return last;
}

async function main() {
  const [key, expectedVersion, flag] = process.argv.slice(2);
  const result = await probe(key, { expectedVersion, legacy: flag === '--legacy' });
  if (result.ok) {
    console.log(`verify ${key}: OK`);
    process.exit(0);
  }
  console.error(`verify ${key}: FAIL — ${result.reason}`);
  process.exit(1);
}

// Compare as URLs: a path needing percent-encoding would otherwise never match,
// and a verifier that silently does nothing exits 0 — which reads as a pass.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
