// scripts/worker-deploy-step.sh run for real under bash against a fake
// `wrangler` that keeps Cloudflare's deployment list on disk, so each test can
// say what the control plane does and then read back what the script did to it.
//
// What this guards: the script must fail closed. It must not deploy without a
// rollback target, must not take wrangler's exit code as the truth about
// production, and must leave the drift stamp intact when it rolls back.
import { describe, it, expect, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync, chmodSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

vi.setConfig({ testTimeout: 30_000 });

const ROOT = resolve(__dirname, '../..');
const SCRIPT = join(ROOT, 'scripts/worker-deploy-step.sh');
const WORKFLOW = join(ROOT, '.github/workflows/worker-deploy.yml');

const OLD_SHA = 'a'.repeat(40);
const NEW_SHA = 'b'.repeat(40);

// Modes are read from the environment:
//   FAKE_LIST     ok | fail | fail-after-deploy | lag (first read after a
//                 deploy still shows the pre-deploy listing) | lag-then-fail
//                 (that stale read, then every later read fails)
//   FAKE_DEPLOY   ok | fail-clean | fail-partial | fail-foreign | ok-unstamped | ok-noop
//   FAKE_ROLLBACK ok | fail | noop (exits 0, changes nothing) | fail-after-change
//                 (restores the version, then exits non-zero)
const FAKE_WRANGLER = `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const dir = process.env.FAKE_STATE;
const file = path.join(dir, 'deployments.json');
const read = () => JSON.parse(fs.readFileSync(file, 'utf8'));
const write = (d) => fs.writeFileSync(file, JSON.stringify(d));
const args = process.argv.slice(2);
fs.appendFileSync(path.join(dir, 'calls.log'), JSON.stringify(args) + '\\n');
const flag = (name) => args[args.indexOf(name) + 1];
const push = (version_id, message) => {
  const d = read();
  d.push({
    id: 'dep-' + (d.length + 1),
    created_on: new Date(Date.UTC(2026, 11, 11, 0, 0, d.length)).toISOString(),
    annotations: message === null ? {} : { 'workers/message': message },
    versions: [{ version_id, percentage: 100 }],
  });
  write(d);
};
const deployed = fs.existsSync(path.join(dir, 'deploy-attempted'));
if (args[0] === 'deployments') {
  const mode = process.env.FAKE_LIST || 'ok';
  const stalePath = path.join(dir, 'stale.json');
  const staleServed = deployed && !fs.existsSync(stalePath);
  if (
    mode === 'fail' ||
    (mode === 'fail-after-deploy' && deployed) ||
    (mode === 'lag-then-fail' && staleServed)
  ) {
    process.stderr.write('Authentication error [code: 10000]\\n');
    process.exit(1);
  }
  const stale = path.join(dir, 'stale.json');
  if ((mode === 'lag' || mode === 'lag-then-fail') && fs.existsSync(stale)) {
    process.stdout.write(fs.readFileSync(stale, 'utf8'));
    fs.unlinkSync(stale);
  } else process.stdout.write(fs.readFileSync(file, 'utf8'));
} else if (args[0] === 'deploy') {
  fs.writeFileSync(path.join(dir, 'deploy-attempted'), '');
  fs.copyFileSync(file, path.join(dir, 'stale.json'));
  const mode = process.env.FAKE_DEPLOY || 'ok';
  if (mode === 'ok') push('v-new', flag('--message'));
  else if (mode === 'ok-unstamped') push('v-other', 'deployed by hand');
  else if (mode === 'ok-noop') {
    /* exits 0, changes nothing */
  } else if (mode === 'fail-partial') {
    push('v-new', flag('--message'));
    process.exit(1);
  } else if (mode === 'fail-foreign') {
    push('v-other', 'deployed by hand');
    process.exit(1);
  } else process.exit(1);
} else if (args[0] === 'rollback') {
  const mode = process.env.FAKE_ROLLBACK || 'ok';
  if (mode === 'fail') process.exit(1);
  if (mode !== 'noop') push(args[1], flag('--message'));
  if (mode === 'fail-after-change') process.exit(1);
} else {
  process.exit(64);
}
`;

type Deployment = {
  id?: string;
  created_on?: string;
  annotations: Record<string, string>;
  versions: { version_id: string; percentage: number }[];
};

function run(
  phase: string,
  {
    env = {},
    verify = 'pass',
    initial,
  }: {
    env?: Record<string, string>;
    verify?: 'pass' | 'fail' | 'fail-once' | 'foreign-then-fail';
    initial?: Deployment[];
  } = {},
) {
  const state = mkdtempSync(join(tmpdir(), 'deploy-step-'));
  const wrangler = join(state, 'wrangler.cjs'); // uses require(), wherever the temp folder is
  writeFileSync(wrangler, FAKE_WRANGLER);
  chmodSync(wrangler, 0o755);
  writeFileSync(
    join(state, 'deployments.json'),
    JSON.stringify(
      initial ?? [
        {
          id: 'dep-1',
          created_on: '2026-11-12T12:48:09.000Z',
          annotations: { 'workers/message': `gitsha:${OLD_SHA}` },
          versions: [{ version_id: 'v-old', percentage: 100 }],
        },
      ],
    ),
  );
  // The verifier stand-in: records each call; fail-once fails the first only
  // (a bad deploy that verifies again once rolled back).
  const verifier = join(state, 'verify.sh');
  writeFileSync(
    verifier,
    `#!/usr/bin/env bash
echo "$*" >> "${state}/verify.log"
case "${verify}" in
  pass) exit 0 ;;
  fail) exit 1 ;;
  fail-once) [ "$(wc -l < "${state}/verify.log")" -gt 1 ] ;;
  foreign-then-fail)
    node -e 'const fs = require("node:fs"); const p = process.argv[1]; const d = JSON.parse(fs.readFileSync(p)); d.push({id:"dep-foreign",created_on:"2026-12-12T00:00:00.000Z",annotations:{"workers/message":"manual"},versions:[{version_id:"v-other",percentage:100}]}); fs.writeFileSync(p, JSON.stringify(d));' "${state}/deployments.json"
    exit 1 ;;
esac
`,
  );
  chmodSync(verifier, 0o755);
  const workerDir = join(state, 'worker');
  spawnSync('mkdir', ['-p', workerDir]);

  const r = spawnSync('bash', [SCRIPT, phase], {
    encoding: 'utf8',
    env: {
      PATH: process.env.PATH ?? '',
      HOME: process.env.HOME ?? '',
      GITHUB_WORKSPACE: ROOT,
      WRANGLER_BIN: wrangler,
      VERIFY_CMD: verifier,
      FAKE_STATE: state,
      WORKER_DIR: workerDir,
      WORKER_KEY: 'social',
      WORKER_NAME: 'adrianwedd-social',
      GIT_SHA: NEW_SHA,
      READBACK_DELAY: '0',
      ...env,
    },
  });
  const log = join(state, 'calls.log');
  const calls: string[][] = existsSync(log)
    ? readFileSync(log, 'utf8')
        .trim()
        .split('\n')
        .map((l) => JSON.parse(l))
    : [];
  const deployments: Deployment[] = JSON.parse(readFileSync(join(state, 'deployments.json'), 'utf8'));
  const live = deployments.at(-1)!;
  const verifyLog = join(state, 'verify.log');
  const verifyArgs = existsSync(verifyLog) ? readFileSync(verifyLog, 'utf8').trim().split('\n') : [];
  return {
    status: r.status,
    out: r.stdout + r.stderr,
    calls,
    did: (verb: string) => calls.filter((c) => c[0] === verb),
    liveVersion: live.versions[0]?.version_id ?? '',
    liveMessage: live.annotations['workers/message'] ?? '',
    verifyArgs,
    verifies: verifyArgs.length,
  };
}

describe('deploy phase: the happy path', () => {
  it('deploys with this run’s stamp, confirms it with the control plane, verifies', () => {
    const r = run('deploy');
    expect(r.status).toBe(0);
    expect(r.did('deploy')).toEqual([['deploy', '--message', `gitsha:${NEW_SHA}`]]);
    expect(r.liveVersion).toBe('v-new');
    expect(r.verifies).toBe(1);
    expect(r.did('rollback')).toEqual([]);
  });
  it('waits out a control plane that still shows the old deployment on first read', () => {
    const r = run('deploy', { env: { FAKE_LIST: 'lag' } });
    expect(r.status).toBe(0);
    expect(r.verifies).toBe(1);
    expect(r.did('rollback')).toEqual([]);
  });
});

describe('deploy phase: which version the edge must report', () => {
  it.each([
    ['social', ['social v-new', 'social v-old --legacy']],
    ['csp', ['csp v-new', 'csp v-old --legacy']],
    ['links', ['links', 'links']],
    ['mta-sts', ['mta-sts', 'mta-sts']],
  ])('%s: the new version after a deploy, the old one after a rollback', (key, expected) => {
    const r = run('deploy', { env: { WORKER_KEY: key }, verify: 'fail-once' });
    expect(r.status).toBe(1);
    expect(r.liveVersion).toBe('v-old');
    expect(r.verifyArgs).toEqual(expected);
  });
});

describe('deploy phase: no rollback target, no deploy', () => {
  it('refuses to deploy when the live deployment cannot be listed', () => {
    const r = run('deploy', { env: { FAKE_LIST: 'fail' } });
    expect(r.status).toBe(1);
    expect(r.did('deploy')).toEqual([]);
    expect(r.out).toContain('refusing to deploy');
    expect(r.liveVersion).toBe('v-old');
  });
  it('refuses to deploy when the list is readable but names no version', () => {
    const r = run('deploy', { initial: [{ id: 'dep-1', annotations: {}, versions: [] }] });
    expect(r.status).toBe(1);
    expect(r.did('deploy')).toEqual([]);
  });
  it('refuses to deploy over a traffic split it could not restore', () => {
    const r = run('deploy', {
      initial: [
        {
          id: 'dep-1',
          annotations: { 'workers/message': `gitsha:${OLD_SHA}` },
          versions: [
            { version_id: 'v-a', percentage: 50 },
            { version_id: 'v-b', percentage: 50 },
          ],
        },
      ],
    });
    expect(r.status).toBe(1);
    expect(r.did('deploy')).toEqual([]);
    expect(r.out).toContain('traffic split');
  });
  it('refuses to deploy with an empty or abbreviated GIT_SHA', () => {
    for (const sha of ['', 'abc1234', 'g'.repeat(40), NEW_SHA.toUpperCase()]) {
      const r = run('deploy', { env: { GIT_SHA: sha } });
      expect(r.status).toBe(1);
      expect(r.calls).toEqual([]);
    }
  });
});

describe('deploy phase: a non-zero wrangler deploy', () => {
  it('reports the version unchanged, and claims nothing about routes', () => {
    const r = run('deploy', { env: { FAKE_DEPLOY: 'fail-clean' } });
    expect(r.status).toBe(1);
    expect(r.out).toContain('the live version is still v-old');
    expect(r.out).toContain('were not checked');
    expect(r.out).not.toContain('production unchanged');
    expect(r.did('rollback')).toEqual([]);
    expect(r.verifies).toBe(0);
    expect(r.liveVersion).toBe('v-old');
  });
  it('rolls back when the upload went live before wrangler failed', () => {
    const r = run('deploy', { env: { FAKE_DEPLOY: 'fail-partial' } });
    expect(r.status).toBe(1);
    expect(r.out).toContain('partial deploy');
    expect(r.did('rollback')).toHaveLength(1);
    expect(r.did('rollback')[0][1]).toBe('v-old');
    expect(r.liveVersion).toBe('v-old');
    expect(r.out).toContain('confirmed live');
  });
  it('still finds the partial deploy when the first read lags', () => {
    const r = run('deploy', { env: { FAKE_DEPLOY: 'fail-partial', FAKE_LIST: 'lag' } });
    expect(r.out).toContain('partial deploy');
    expect(r.liveVersion).toBe('v-old');
  });
  it('does not roll back a new deployment that is not this run’s', () => {
    const r = run('deploy', { env: { FAKE_DEPLOY: 'fail-foreign' } });
    expect(r.status).toBe(1);
    expect(r.out).toContain('MANUAL INTERVENTION REQUIRED');
    expect(r.did('rollback')).toEqual([]);
    expect(r.liveVersion).toBe('v-other');
  });
  it('does not call the version unchanged on the strength of one stale read', () => {
    // Read 1 after the deploy still shows the old deployment; every later read
    // fails. The old deployment was seen, but nothing is known about now.
    const r = run('deploy', {
      env: { FAKE_DEPLOY: 'fail-partial', FAKE_LIST: 'lag-then-fail', READBACK_ATTEMPTS: '3' },
    });
    expect(r.status).toBe(1);
    expect(r.out).not.toContain('the live version is still');
    expect(r.out).toContain('MANUAL INTERVENTION REQUIRED');
    expect(r.did('rollback')).toEqual([]);
  });
  it('does not attempt rollback when ownership cannot be read after a failed deploy', () => {
    const r = run('deploy', {
      env: { FAKE_DEPLOY: 'fail-partial', FAKE_LIST: 'fail-after-deploy', READBACK_ATTEMPTS: '2' },
    });
    expect(r.status).toBe(1);
    expect(r.out).toContain('MANUAL INTERVENTION REQUIRED');
    expect(r.out).toContain('UNKNOWN');
    expect(r.did('rollback')).toEqual([]);
    expect(r.liveVersion).toBe('v-new');
    expect(r.out).not.toContain('confirmed live');
  });
});

describe('deploy phase: exit 0 is not evidence', () => {
  it('fails when the live deployment is not stamped with this run’s sha', () => {
    const r = run('deploy', { env: { FAKE_DEPLOY: 'ok-unstamped' } });
    expect(r.status).toBe(1);
    expect(r.out).toContain('MANUAL INTERVENTION REQUIRED');
    // Somebody else's deployment: not ours to roll back, not ours to bless.
    expect(r.did('rollback')).toEqual([]);
    expect(r.verifies).toBe(0);
  });
  it('fails when wrangler exits 0 having deployed nothing', () => {
    const r = run('deploy', { env: { FAKE_DEPLOY: 'ok-noop', READBACK_ATTEMPTS: '2' } });
    expect(r.status).toBe(1);
    expect(r.out).toContain('no new deployment appeared');
    expect(r.verifies).toBe(0);
  });
  it('does not accept the previous deployment because it carries the same sha', () => {
    // A re-run of an already-deployed sha that deploys nothing must not pass on
    // the strength of the old deployment's identical stamp.
    const r = run('deploy', {
      env: { FAKE_DEPLOY: 'ok-noop', READBACK_ATTEMPTS: '2' },
      initial: [
        {
          id: 'dep-1',
          created_on: '2026-11-12T12:48:09.000Z',
          annotations: { 'workers/message': `gitsha:${NEW_SHA}` },
          versions: [{ version_id: 'v-old', percentage: 100 }],
        },
      ],
    });
    expect(r.status).toBe(1);
    expect(r.verifies).toBe(0);
  });
  it('reports unknown, not "nothing deployed", after one stale read and then silence', () => {
    const r = run('deploy', { env: { FAKE_LIST: 'lag-then-fail', READBACK_ATTEMPTS: '3' } });
    expect(r.status).toBe(1);
    expect(r.out).not.toContain('no new deployment appeared');
    expect(r.out).toContain('UNKNOWN');
    expect(r.verifies).toBe(0);
  });
  it('fails, without rolling back, when the state after a clean exit cannot be read', () => {
    const r = run('deploy', { env: { FAKE_LIST: 'fail-after-deploy', READBACK_ATTEMPTS: '2' } });
    expect(r.status).toBe(1);
    expect(r.out).toContain('UNKNOWN');
    expect(r.verifies).toBe(0);
    expect(r.did('rollback')).toEqual([]);
  });
});

describe('deploy phase: rollback', () => {
  it('does not overwrite a foreign deployment that appeared during verification', () => {
    const r = run('deploy', { verify: 'foreign-then-fail' });
    expect(r.status).toBe(1);
    expect(r.out).toContain('MANUAL INTERVENTION REQUIRED');
    expect(r.did('rollback')).toEqual([]);
    expect(r.liveVersion).toBe('v-other');
  });
  it('rolls back to the captured version when verification fails, and fails the run', () => {
    const r = run('deploy', { verify: 'fail-once' });
    expect(r.status).toBe(1);
    expect(r.did('rollback')).toHaveLength(1);
    expect(r.did('rollback')[0].slice(0, 2)).toEqual(['rollback', 'v-old']);
    expect(r.liveVersion).toBe('v-old');
    expect(r.verifies).toBe(2);
    expect(r.out).toContain('confirmed live');
    expect(r.out).not.toContain('post-rollback verify still failing');
  });
  it('keeps the restored version’s gitsha stamp, so drift still knows what is live', () => {
    const r = run('deploy', { verify: 'fail-once' });
    const stamps = r.liveMessage.match(/gitsha:[0-9a-f]{7,40}/g);
    // Exactly one stamp, and it is the restored version's — not the failed sha.
    expect(stamps).toEqual([`gitsha:${OLD_SHA}`]);
    expect(r.liveMessage).toContain(NEW_SHA.slice(0, 12));
    // 120 is the figure wrangler's own rollback prompt gives.
    expect(r.liveMessage.length).toBeLessThanOrEqual(120);
  });
  it('rolls back an unstamped predecessor without inventing a stamp', () => {
    const r = run('deploy', {
      verify: 'fail-once',
      initial: [
        {
          id: 'dep-1',
          created_on: '2026-11-12T12:48:09.000Z',
          annotations: { 'workers/message': 'manual' },
          versions: [{ version_id: 'v-old', percentage: 100 }],
        },
      ],
    });
    expect(r.status).toBe(1);
    expect(r.liveVersion).toBe('v-old');
    expect(r.liveMessage).not.toContain('gitsha:');
  });
  it('does not say "rolled back" when wrangler exits 0 but nothing was restored', () => {
    const r = run('deploy', {
      verify: 'fail',
      env: { FAKE_ROLLBACK: 'noop', READBACK_ATTEMPTS: '2' },
    });
    expect(r.status).toBe(1);
    expect(r.out).toContain('MANUAL INTERVENTION REQUIRED');
    expect(r.out).toContain('UNKNOWN');
    expect(r.out).not.toContain('confirmed live');
    expect(r.liveVersion).toBe('v-new');
  });
  it('warns that rollback leaves cron schedules unverified', () => {
    const r = run('deploy', { verify: 'fail-once' });
    expect(r.out).toContain('reapplies the worker version plus routes/domains');
    expect(r.out).toContain('cron schedules are separate trigger state and were not restored or checked here');
  });
  it('says so when the rolled-back version does not verify either', () => {
    const r = run('deploy', { verify: 'fail' });
    expect(r.status).toBe(1);
    expect(r.out).toContain('post-rollback verify still failing');
  });
  it('reads the result back even when wrangler rollback exits non-zero', () => {
    const r = run('deploy', { verify: 'fail-once', env: { FAKE_ROLLBACK: 'fail-after-change' } });
    expect(r.status).toBe(1);
    expect(r.liveVersion).toBe('v-old');
    expect(r.out).toContain('confirmed live');
    expect(r.out).not.toContain('MANUAL INTERVENTION REQUIRED');
  });
  it('demands manual action when rollback itself fails', () => {
    const r = run('deploy', {
      verify: 'fail',
      env: { FAKE_ROLLBACK: 'fail', READBACK_ATTEMPTS: '2' },
    });
    expect(r.status).toBe(1);
    expect(r.out).toContain('MANUAL INTERVENTION REQUIRED');
    expect(r.liveVersion).toBe('v-new');
  });
});

describe('test phase and token scope', () => {
  it('refuses to run with a Cloudflare credential in its environment', () => {
    for (const name of ['CLOUDFLARE_API_TOKEN', 'CLOUDFLARE_API_KEY']) {
      const r = run('test', { env: { [name]: 'not-a-real-credential' } });
      expect(r.status).toBe(1);
      expect(r.out).toContain('must not run with');
    }
  });
  it('is a no-op for a worker with no package.json, and never calls wrangler', () => {
    const r = run('test');
    expect(r.status).toBe(0);
    expect(r.calls).toEqual([]);
  });
  it('rejects an unknown phase rather than defaulting to a deploy', () => {
    const r = run('');
    expect(r.status).toBe(2);
    expect(r.calls).toEqual([]);
  });
  it('the workflow gives Cloudflare credentials to steps, never to a job', () => {
    const yml = readFileSync(WORKFLOW, 'utf8');
    // Step-level env sits at 10 spaces; job-level env would sit at 6.
    expect(yml).not.toMatch(/^ {0,8}CLOUDFLARE_[A-Z_]+:/m);
    // Split into steps; each credentialed step must be the one that needs it.
    const steps = yml.split(/\n {6}- /).slice(1);
    const withSecret = (name: string) => steps.filter((st) => st.includes(`secrets.${name} }}`));
    const deploy = withSecret('CLOUDFLARE_API_TOKEN');
    expect(deploy).toHaveLength(1);
    expect(deploy[0]).toContain('run: bash scripts/worker-deploy-step.sh deploy');
    const drift = withSecret('CLOUDFLARE_API_TOKEN_READONLY');
    expect(drift).toHaveLength(1);
    expect(drift[0]).toContain('run: node scripts/worker-drift.mjs');
    // Account id travels with a token, nowhere else.
    expect(withSecret('CLOUDFLARE_ACCOUNT_ID')).toEqual([deploy[0], drift[0]]);
    // The install/test step exists, comes first, and is credential-free.
    const test = steps.filter((st) => st.includes('worker-deploy-step.sh test'));
    expect(test).toHaveLength(1);
    expect(test[0]).not.toContain('secrets.');
    expect(steps.indexOf(test[0])).toBeLessThan(steps.indexOf(deploy[0]));
  });
});
