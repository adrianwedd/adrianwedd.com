// The check-in half of monitor-watchdog.yml, moved to
// .github/scripts/watchdog-checkin.sh so it can be run for real here.
//
// The invariant (#587): a check-in must never assert more liveness than was
// actually verified. monitor-watchdog checks in on the strength of its own run;
// if findings existed and could not be recorded, checking in would tell the
// Cloudflare watchdog that the watch is alive while its findings went nowhere.
// The withhold is deliberately narrow, so these tests pin both directions: the
// lost case withholds, the quiet case (nothing new to post) checks in, and the
// Upptime relay is never suppressed by a failure in this repo's issue write.
import { describe, it, expect, beforeAll, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync, chmodSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

vi.setConfig({ testTimeout: 30_000 });

const ROOT = resolve(__dirname, '../..');
const SCRIPT = join(ROOT, '.github/scripts/watchdog-checkin.sh');
const FIX = join(ROOT, 'test/unit/fixtures');

let BIN = '';
beforeAll(() => {
  BIN = mkdtempSync(join(tmpdir(), 'wd-checkin-bin-'));
  const p = join(BIN, 'curl');
  writeFileSync(p, `#!/bin/sh\nexec node "${join(FIX, 'fake-curl.mjs')}" "$@"\n`);
  chmodSync(p, 0o755);
});

type Post = { name: string; detail: string };

function harness() {
  const dir = mkdtempSync(join(tmpdir(), 'wd-checkin-'));
  const log = join(dir, 'curl.log');
  writeFileSync(log, '');
  return {
    dir,
    run(env: Record<string, string> = {}) {
      const r = spawnSync('bash', [SCRIPT], {
        cwd: dir,
        encoding: 'utf8',
        env: {
          PATH: `${BIN}:${process.env.PATH}`,
          FAKE_CURL_LOG: log,
          FAKE_CURL_STATUS: '200',
          GITHUB_RUN_ID: '4242',
          SOCIAL_WORKER_URL: 'https://social.example.invalid',
          SOCIAL_CRON_SECRET: 'not-a-real-secret',
          ...env,
        },
      });
      const posts: Post[] = readFileSync(log, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((l) => JSON.parse(l));
      return { status: r.status, stdout: r.stdout, stderr: r.stderr, posts };
    },
  };
}

describe('watchdog check-in: when findings were recorded', () => {
  it('checks in for the watchdog run and relays a fresh Upptime', () => {
    const r = harness().run({ FINDING_COUNT: '2', FINDINGS_LOST: 'no', UPPTIME_FRESH: 'yes' });
    expect(r.status, r.stderr).toBe(0);
    expect(r.posts.map((p) => p.name)).toEqual(['monitor-watchdog', 'upptime']);
    expect(r.posts[0].detail).toBe('run 4242: 2 finding(s)');
  });

  it('treats a missing output as recorded only when the issue step succeeded', () => {
    const success = harness().run({ ISSUE_OUTCOME: 'success', FINDING_COUNT: '2' });
    expect(success.posts.map((p) => p.name)).toEqual(['monitor-watchdog']);

    const unknown = harness().run({ ISSUE_OUTCOME: 'failure', FINDING_COUNT: '2' });
    expect(unknown.posts).toEqual([]);
    expect(unknown.stdout).toContain('Findings were NOT recorded');
  });

  it('defaults a missing outcome to withheld, not to fine', () => {
    const r = harness().run({ FINDING_COUNT: '2' });
    expect(r.posts).toEqual([]);
    expect(r.status).toBe(0); // a withhold is a signal, not a job failure
  });
});

describe('watchdog check-in: when findings were NOT recorded', () => {
  it('withholds the watchdog check-in so the Cloudflare cron escalates', () => {
    const r = harness().run({ FINDING_COUNT: '2', FINDINGS_LOST: 'yes', UPPTIME_FRESH: 'yes' });
    expect(r.status, r.stderr).toBe(0);
    expect(r.posts.map((p) => p.name)).toEqual(['upptime']);
    expect(r.stdout).toContain('withholding the monitor-watchdog check-in');
  });

  it('still relays Upptime: a failed issue write says nothing about Upptime', () => {
    const r = harness().run({ FINDINGS_LOST: 'yes', UPPTIME_FRESH: 'yes' });
    expect(r.posts.map((p) => p.name)).toEqual(['upptime']);
  });

  it('withholds the Upptime relay when Upptime itself is stale', () => {
    const r = harness().run({ FINDING_COUNT: '1', FINDINGS_LOST: 'no', UPPTIME_FRESH: 'no' });
    expect(r.posts.map((p) => p.name)).toEqual(['monitor-watchdog']);
    expect(r.stdout).toContain('Upptime has not run recently');
  });
});

describe('watchdog check-in: transport failures', () => {
  it('does nothing, quietly, without the worker URL or secret', () => {
    const r = harness().run({ SOCIAL_WORKER_URL: '', FINDING_COUNT: '1' });
    expect(r.status).toBe(0);
    expect(r.posts).toEqual([]);
    expect(r.stdout).toContain('cannot check in');
  });

  it('warns but does not fail the job on a non-200 check-in', () => {
    const r = harness().run({ FAKE_CURL_STATUS: '503', FINDINGS_LOST: 'no' });
    expect(r.status).toBe(0);
    expect(r.posts).toHaveLength(1); // attempted; the worker decides what a 503 means
    expect(r.stdout).toContain('::warning::Watchdog check-in for monitor-watchdog returned HTTP 503');
  });

  it('never writes a response body into the repository', () => {
    const h = harness();
    h.run({ FINDINGS_LOST: 'no' });
    expect(existsSync(join(h.dir, 'checkin.json'))).toBe(false);
  });
});
