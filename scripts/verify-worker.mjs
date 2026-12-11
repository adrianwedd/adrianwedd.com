// Post-deploy edge verification. Pure assertion fns + a retrying probe runner.
// CLI: `node scripts/verify-worker.mjs <social|csp|links|mta-sts>` → exit 0 pass / 1 fail.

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

// What the probe cannot show: that the answer came from the version just
// deployed rather than the previous one still serving at this edge. Neither
// worker reports its version, so the deploy step confirms the new version with
// the control plane (worker-deploy-step.sh) and this confirms the edge answers.
export async function probe(key, { attempts = 5, delayMs = 10000, timeoutMs = 15000 } = {}) {
  const t = TARGETS[key];
  if (!t) return { ok: false, reason: `unknown worker key: ${key}` };
  let last = { ok: false, reason: 'no attempts made' };
  for (let i = 1; i <= attempts; i++) {
    try {
      const res = await fetch(t.url, {
        redirect: 'manual',
        signal: AbortSignal.timeout(timeoutMs),
      });
      last = await t.check(res);
    } catch (e) {
      last = { ok: false, reason: `fetch error: ${e.message}` };
    }
    if (last.ok) return last;
    if (i < attempts) await new Promise((r) => setTimeout(r, delayMs));
  }
  return last;
}

async function main() {
  const key = process.argv[2];
  const result = await probe(key);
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
