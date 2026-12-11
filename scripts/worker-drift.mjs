// Compare what Cloudflare is actually serving with what current main would deploy.
// This deliberately does NOT use gitsha: stamps as truth: stamps are useful
// provenance, but can be stale, hand-written or absent after out-of-band changes.
//
// Covered:
//   - bundled main-module bytes (Cloudflare content/v2 vs Wrangler dry-run)
//   - compatibility date/flags
//   - non-secret bindings used by this repo
//   - Durable Object migration tag
//   - observability enabled/disabled
//   - cron schedules
//
// Explicit blind spots:
//   - secret values (Cloudflare never returns them)
//   - zone routes/custom domains (the read-only token has no Zone Routes scope)
// Those are printed on every run rather than silently treated as verified.

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { WORKERS } from './worker-targets.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const API = 'https://api.cloudflare.com/client/v4';

const sorted = (xs) => [...(xs ?? [])].sort();
const stable = (value) => {
  if (Array.isArray(value)) return value.map(stable);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map((k) => [k, stable(value[k])]));
  }
  return value;
};
const json = (value) => JSON.stringify(stable(value));
export const sha256 = (data) => createHash('sha256').update(data).digest('hex');

function compact(obj) {
  return Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined && v !== null));
}

function bindingKey(b) {
  return `${b.type ?? ''}:${b.name ?? ''}`;
}

export function desiredBindings(config) {
  const out = [];
  for (const [name, value] of Object.entries(config.vars ?? {})) {
    out.push({ type: 'plain_text', name, text: String(value) });
  }
  for (const b of config.kv_namespaces ?? []) {
    out.push({ type: 'kv_namespace', name: b.binding, namespace_id: b.id });
  }
  for (const b of config.durable_objects?.bindings ?? []) {
    out.push(
      compact({
        type: 'durable_object_namespace',
        name: b.name,
        class_name: b.class_name,
        script_name: b.script_name,
        environment: b.environment,
      }),
    );
  }
  for (const b of config.send_email ?? []) {
    out.push(
      compact({
        type: 'send_email',
        name: b.name,
        destination_address: b.destination_address,
        allowed_destination_addresses: b.allowed_destination_addresses
          ? sorted(b.allowed_destination_addresses)
          : undefined,
        allowed_sender_addresses: b.allowed_sender_addresses ? sorted(b.allowed_sender_addresses) : undefined,
      }),
    );
  }
  for (const b of config.ratelimits ?? []) {
    out.push({
      type: 'ratelimit',
      name: b.name,
      namespace_id: String(b.namespace_id),
      simple: compact({
        limit: b.simple?.limit,
        period: b.simple?.period,
        mitigation_timeout: b.simple?.mitigation_timeout,
      }),
    });
  }
  if (config.version_metadata?.binding) {
    out.push({ type: 'version_metadata', name: config.version_metadata.binding });
  }
  return out.sort((a, b) => bindingKey(a).localeCompare(bindingKey(b)));
}

export function liveBindings(bindings) {
  const out = [];
  for (const b of bindings ?? []) {
    // Secret names/values are intentionally excluded: the API does not expose
    // enough information to compare them honestly.
    if (b.type === 'secret_text') continue;
    switch (b.type) {
      case 'plain_text':
        out.push({ type: b.type, name: b.name, text: String(b.text) });
        break;
      case 'kv_namespace':
        out.push({ type: b.type, name: b.name, namespace_id: b.namespace_id });
        break;
      case 'durable_object_namespace':
        out.push(
          compact({
            type: b.type,
            name: b.name,
            class_name: b.class_name,
            script_name: b.script_name,
            environment: b.environment,
          }),
        );
        break;
      case 'send_email':
        out.push(
          compact({
            type: b.type,
            name: b.name,
            destination_address: b.destination_address,
            allowed_destination_addresses: b.allowed_destination_addresses
              ? sorted(b.allowed_destination_addresses)
              : undefined,
            allowed_sender_addresses: b.allowed_sender_addresses ? sorted(b.allowed_sender_addresses) : undefined,
          }),
        );
        break;
      case 'ratelimit':
        out.push({
          type: b.type,
          name: b.name,
          namespace_id: String(b.namespace_id),
          simple: compact({
            limit: b.simple?.limit,
            period: b.simple?.period,
            mitigation_timeout: b.simple?.mitigation_timeout,
          }),
        });
        break;
      case 'version_metadata':
        out.push({ type: b.type, name: b.name });
        break;
      default:
        // Unknown live binding types are NOT silently ignored. Keeping their
        // stable payload here makes the comparison fail until the checker is
        // taught what they mean.
        out.push(stable(b));
        break;
    }
  }
  return out.sort((a, b) => bindingKey(a).localeCompare(bindingKey(b)));
}

const desiredMigrationTag = (config) => config.migrations?.at(-1)?.tag ?? null;
const liveMigrationTag = (settings) => settings.migration_tag ?? settings.migrations?.new_tag ?? null;

export function desiredComparable(config) {
  return {
    compatibility_date: config.compatibility_date ?? null,
    compatibility_flags: sorted(config.compatibility_flags ?? []),
    bindings: desiredBindings(config),
    migration_tag: desiredMigrationTag(config),
    observability_enabled: Boolean(config.observability?.enabled),
    schedules: sorted(config.triggers?.crons ?? []),
  };
}

export function liveComparable(settings, schedules) {
  return {
    compatibility_date: settings.compatibility_date ?? null,
    compatibility_flags: sorted(settings.compatibility_flags ?? []),
    bindings: liveBindings(settings.bindings),
    migration_tag: liveMigrationTag(settings),
    observability_enabled: Boolean(settings.observability?.enabled),
    schedules: sorted((schedules ?? []).map((s) => s.cron)),
  };
}

export function compareState({ desiredCode, liveCode, desired, live }) {
  const differences = [];
  if (sha256(desiredCode) !== sha256(liveCode)) {
    differences.push(`bundle differs (main ${sha256(desiredCode).slice(0, 12)}, live ${sha256(liveCode).slice(0, 12)})`);
  }
  for (const key of ['compatibility_date', 'compatibility_flags', 'bindings', 'migration_tag', 'observability_enabled', 'schedules']) {
    if (json(desired[key]) !== json(live[key])) {
      differences.push(`${key} differs (main ${json(desired[key])}, live ${json(live[key])})`);
    }
  }
  return differences;
}

function credentialEnv() {
  const token = process.env.CLOUDFLARE_API_TOKEN;
  const account = process.env.CLOUDFLARE_ACCOUNT_ID;
  if (!token || !account) throw new Error('CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID are required');
  return { token, account };
}

async function cfFetch(worker, suffix, { raw = false } = {}) {
  const { token, account } = credentialEnv();
  const res = await fetch(`${API}/accounts/${account}/workers/scripts/${worker.name}${suffix}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!res.ok) throw new Error(`${worker.name} ${suffix}: HTTP ${res.status} ${(await res.text()).slice(0, 300)}`);
  if (raw) return res;
  const body = await res.json();
  if (!body?.success) throw new Error(`${worker.name} ${suffix}: Cloudflare API returned success=false`);
  return body.result;
}

async function liveMainModule(worker) {
  const res = await cfFetch(worker, '/content/v2', { raw: true });
  const type = res.headers.get('content-type') ?? '';
  if (!type.includes('multipart/form-data')) return Buffer.from(await res.arrayBuffer());

  const form = await res.formData();
  let metadata = {};
  const metaPart = form.get('metadata');
  if (typeof metaPart === 'string') {
    try {
      metadata = JSON.parse(metaPart);
    } catch {
      throw new Error(`${worker.name}: content/v2 metadata is not valid JSON`);
    }
  } else if (metaPart && typeof metaPart.text === 'function') {
    metadata = JSON.parse(await metaPart.text());
  }
  const partName =
    res.headers.get('cf-worker-main-module-part') ||
    metadata.main_module ||
    res.headers.get('cf-worker-body-part') ||
    metadata.body_part;
  if (!partName) throw new Error(`${worker.name}: content/v2 did not identify a main module/body part`);
  const part = form.get(partName);
  if (!part) throw new Error(`${worker.name}: content/v2 missing part ${partName}`);
  if (typeof part === 'string') return Buffer.from(part);
  return Buffer.from(await part.arrayBuffer());
}

async function readConfig(worker) {
  const apiPath = resolve(ROOT, worker.toolDir, 'node_modules/wrangler/wrangler-dist/cli.js');
  const mod = await import(pathToFileURL(apiPath).href);
  if (typeof mod.unstable_readConfig !== 'function') {
    throw new Error(`${worker.name}: installed Wrangler does not export unstable_readConfig`);
  }
  return mod.unstable_readConfig({ config: resolve(ROOT, worker.dir, 'wrangler.toml') });
}

function desiredMainModule(worker) {
  const tool = resolve(ROOT, worker.toolDir, 'node_modules/.bin/wrangler');
  const out = mkdtempSync(join(tmpdir(), `worker-drift-${worker.key}-`));
  const { CLOUDFLARE_API_TOKEN, CLOUDFLARE_API_KEY, ...safeEnv } = process.env;
  try {
    execFileSync(tool, ['deploy', '--dry-run', '--outdir', out], {
      cwd: resolve(ROOT, worker.dir),
      env: safeEnv,
      stdio: 'pipe',
    });
    const js = readdirSync(out).filter((name) => name.endsWith('.js') && !name.endsWith('.js.map'));
    if (js.length !== 1) {
      throw new Error(`${worker.name}: expected one bundled JS module from dry-run, found ${js.length}: ${js.join(', ')}`);
    }
    return readFileSync(join(out, js[0]));
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
}

export async function inspectWorker(worker) {
  const config = await readConfig(worker);
  const desiredCode = desiredMainModule(worker);
  const [liveCode, settings, schedules] = await Promise.all([
    liveMainModule(worker),
    cfFetch(worker, '/settings'),
    cfFetch(worker, '/schedules'),
  ]);
  const desired = desiredComparable(config);
  const live = liveComparable(settings, schedules);
  return {
    differences: compareState({ desiredCode, liveCode, desired, live }),
    desiredCodeHash: sha256(desiredCode),
    liveCodeHash: sha256(liveCode),
    desired,
    live,
    stamp: settings.annotations?.['workers/message'] ?? '',
  };
}

async function main() {
  let drifted = 0;
  let unreadable = 0;
  for (const worker of Object.values(WORKERS)) {
    try {
      const r = await inspectWorker(worker);
      const stamp = r.stamp ? ` [${r.stamp}]` : '';
      if (r.differences.length === 0) {
        console.log(`ok     ${worker.name}: live code/settings/schedules match main${stamp}`);
      } else {
        drifted++;
        console.log(`DRIFT  ${worker.name}${stamp}`);
        for (const d of r.differences) console.log(`       - ${d}`);
      }
    } catch (err) {
      unreadable++;
      console.error(`UNVERIFIED ${worker.name}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  console.log('NOTE   secret values are not comparable; zone routes/custom domains are not checked with the current token.');
  if (drifted || unreadable) {
    console.error(`::error::${drifted} worker(s) drifted; ${unreadable} worker(s) could not be verified`);
    process.exit(1);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
