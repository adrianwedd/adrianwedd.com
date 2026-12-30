import { describe, it, expect, vi } from 'vitest';
import {
  assertSocialHealth,
  assertCsp,
  assertMtaSts,
  assertLinks,
  assertVersion,
  assertCspRedirect,
  assertCspAsset,
  assertCspReportRoute,
  probe,
} from '../../scripts/verify-worker.mjs';

describe('assertSocialHealth (liveness)', () => {
  it('passes on 200 + the unauth {"ok":true} body', () => {
    expect(assertSocialHealth(200, '{"ok":true}').ok).toBe(true);
  });
  it('fails on non-200', () => {
    expect(assertSocialHealth(503, '{"ok":true}').ok).toBe(false);
  });
  it('fails on a 200 JSON object that does not say ok:true', () => {
    expect(assertSocialHealth(200, '{}').ok).toBe(false);
    expect(assertSocialHealth(200, '{"ok":false}').ok).toBe(false);
    expect(assertSocialHealth(200, '{"ok":"true"}').ok).toBe(false);
    expect(assertSocialHealth(200, '{"error":"upstream"}').ok).toBe(false);
  });
  it('fails on a JSON array', () => {
    expect(assertSocialHealth(200, '[]').ok).toBe(false);
    expect(assertSocialHealth(200, '[{"ok":true}]').ok).toBe(false);
  });
  it('fails on non-JSON body', () => {
    expect(assertSocialHealth(200, '<html>error</html>').ok).toBe(false);
  });
});

describe('assertCsp', () => {
  const nonce = 'X0PqfxDjWOOHu7gxnySUAQ';
  it('passes when header nonce is real AND present in the body (worker rewrote HTML)', () => {
    const header = `script-src 'nonce-${nonce}' 'strict-dynamic'`;
    const body = `<html><script nonce="${nonce}">x()</script></html>`;
    expect(assertCsp(200, header, body).ok).toBe(true);
  });
  it('fails on a nonce-rewritten error page (worker keeps the origin status)', () => {
    const header = `script-src 'nonce-${nonce}' 'strict-dynamic'`;
    const body = `<html><script nonce="${nonce}">x()</script></html>`;
    expect(assertCsp(404, header, body).ok).toBe(false);
    expect(assertCsp(500, header, body).ok).toBe(false);
    expect(assertCsp(301, header, body).ok).toBe(false);
  });
  it('fails when there is no CSP header at all', () => {
    expect(assertCsp(200, null, '<html></html>').ok).toBe(false);
  });
  it('fails on a degenerate empty nonce literal', () => {
    expect(assertCsp(200, "script-src 'nonce-' 'strict-dynamic'", '<html></html>').ok).toBe(false);
  });
  it('fails when the header has a nonce but the body was NOT rewritten', () => {
    const header = `script-src 'nonce-${nonce}' 'strict-dynamic'`;
    const body = '<html><script>x()</script></html>'; // no nonce in body
    expect(assertCsp(200, header, body).ok).toBe(false);
  });
});

describe('assertMtaSts', () => {
  it('passes on 200 + version: STSv1', () => {
    expect(assertMtaSts(200, 'version: STSv1\nmode: enforce\n').ok).toBe(true);
  });
  it('fails when the body lacks the version line', () => {
    expect(assertMtaSts(200, 'mode: enforce\n').ok).toBe(false);
  });
});

describe('assertLinks', () => {
  it('passes only on the expected Spotify vanity redirect', () => {
    expect(assertLinks(302, 'https://open.spotify.com/show/033SDw0Swsx8u32z6uoqP1').ok).toBe(true);
    expect(assertLinks(301, 'https://open.spotify.com/show/033SDw0Swsx8u32z6uoqP1').ok).toBe(false);
    expect(assertLinks(302, 'https://evil.example/').ok).toBe(false);
    expect(assertLinks(302, null).ok).toBe(false);
  });
});

describe('serving version', () => {
  it('requires an exact version when requested, and supports legacy liveness-only probes', () => {
    expect(assertVersion('new-version', 'new-version').ok).toBe(true);
    expect(assertVersion('new-version', 'old-version').ok).toBe(false);
    expect(assertVersion('new-version', null).ok).toBe(false);
    expect(assertVersion(undefined, null).ok).toBe(true);
  });

  it('fails when the caller passes an empty version, instead of skipping the check', () => {
    expect(assertVersion('', 'any-version').ok).toBe(false);
    expect(assertVersion('', null, { legacy: true }).ok).toBe(false);
  });

  it('after a rollback accepts a Worker with no version header, but not the failed version', () => {
    expect(assertVersion('old-version', null, { legacy: true }).ok).toBe(true);
    expect(assertVersion('old-version', 'old-version', { legacy: true }).ok).toBe(true);
    expect(assertVersion('old-version', 'failed-version', { legacy: true }).ok).toBe(false);
  });

  it('does not accept a healthy response from the previous version', async () => {
    const response = new Response('{"ok":true}', { headers: { 'X-Worker-Version': 'old-version' } });
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(response);
    try {
      const r = await probe('social', { attempts: 1, expectedVersion: 'new-version' });
      expect(r.ok).toBe(false);
      expect(r.reason).toContain('old-version');
    } finally {
      fetchMock.mockRestore();
    }
  });
});

describe('read-only CSP route checks', () => {
  it('requires www redirect to preserve path and query', () => {
    const expected = 'https://adrianwedd.com/colophon/?worker_probe=1';
    expect(assertCspRedirect(301, expected).ok).toBe(true);
    expect(assertCspRedirect(200, expected).ok).toBe(false);
    expect(assertCspRedirect(301, 'https://adrianwedd.com/').ok).toBe(false);
  });

  it('requires a real SVG response with the pass-through nosniff header', () => {
    expect(assertCspAsset(200, 'image/svg+xml', 'nosniff', '<svg></svg>').ok).toBe(true);
    expect(assertCspAsset(200, 'text/html', 'nosniff', '<svg></svg>').ok).toBe(false);
    expect(assertCspAsset(200, 'image/svg+xml', null, '<svg></svg>').ok).toBe(false);
    expect(assertCspAsset(404, 'image/svg+xml', 'nosniff', '<svg></svg>').ok).toBe(false);
  });

  it('checks collector routing without sending a fabricated violation', () => {
    expect(assertCspReportRoute(405, 'POST').ok).toBe(true);
    expect(assertCspReportRoute(404, null).ok).toBe(false);
    expect(assertCspReportRoute(405, null).ok).toBe(false);
  });
});
