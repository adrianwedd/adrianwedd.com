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
//   FAKE_LIST    ok | fail | fail-after-deploy
//   FAKE_DEPLOY  ok | fail-clean | fail-partial | ok-unstamped | ok-noop
//   FAKE_ROLLBACK ok | fail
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
    annotations: message === null ? {} : { 'workers/message': message },
    versions: [{ version_id, percentage: 100 }],
  });
  write(d);
};
const deployed = fs.existsSync(path.join(dir, 'deploy-attempted'));
if (args[0] === 'deployments') {
  const mode = process.env.FAKE_LIST || 'ok';
  if (mode === 'fail' || (mode === 'fail-after-deploy' && deployed)) {
    process.stderr.write('Authentication error [code: 10000]\\n');
    process.exit(1);
  }
  process.stdout.write(fs.readFileSync(file, 'utf8'));
} else if (args[0] === 'deploy') {
  fs.writeFileSync(path.join(dir, 'deploy-attempted'), '');
  const mode = process.env.FAKE_DEPLOY || 'ok';
  if (mode === 'ok') push('v-new', flag('--message'));
  else if (mode === 'ok-unstamped') push('v-other', 'deployed by hand');
  else if (mode === 'ok-noop') {
    /* exits 0, changes nothing */
  } else if (mode === 'fail-partial') {
    push('v-new', flag('--message'));
    process.exit(1);
  } else process.exit(1);
} else if (args[0] === 'rollback') {
  if ((process.env.FAKE_ROLLBACK || 'ok') === 'fail') process.exit(1);
  push(args[1], flag('--message'));
} else {
  process.exit(64);
}
`;

type Deployment = {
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
    verify?: 'pass' | 'fail' | 'fail-once';
    initial?: Deployment[];
  } = {},
) {
  const state = mkdtempSync(join(tmpdir(), 'deploy-step-'));
  const wrangler = join(state, 'wrangler');
  writeFileSync(wrangler, FAKE_WRANGLER);
  chmodSync(wrangler, 0o755);
  writeFileSync(
    join(state, 'deployments.json'),
    JSON.stringify(
      initial ?? [
        {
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
echo "$1" >> "${state}/verify.log"
case "${verify}" in
  pass) exit 0 ;;
  fail) exit 1 ;;
  fail-once) [ "$(wc -l < "${state}/verify.log")" -gt 1 ] ;;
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
  return {
    status: r.status,
    out: r.stdout + r.stderr,
    calls,
    did: (verb: string) => calls.filter((c) => c[0] === verb),
    liveVersion: live.versions[0]?.version_id ?? '',
    liveMessage: live.annotations['workers/message'] ?? '',
    verifies: existsSync(verifyLog) ? readFileSync(verifyLog, 'utf8').trim().split('\n').length : 0,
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
    const r = run('deploy', { initial: [{ annotations: {}, versions: [] }] });
    expect(r.status).toBe(1);
    expect(r.did('deploy')).toEqual([]);
  });
});

describe('deploy phase: a non-zero wrangler deploy', () => {
  it('reports production unchanged when the old version is still live', () => {
    const r = run('deploy', { env: { FAKE_DEPLOY: 'fail-clean' } });
    expect(r.status).toBe(1);
    expect(r.out).toContain('production unchanged');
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
  });
  it('demands manual action when the state afterwards cannot be read', () => {
    const r = run('deploy', { env: { FAKE_DEPLOY: 'fail-partial', FAKE_LIST: 'fail-after-deploy' } });
    expect(r.status).toBe(1);
    expect(r.out).toContain('MANUAL INTERVENTION REQUIRED');
    expect(r.out).toContain('UNKNOWN');
    expect(r.did('rollback')).toEqual([]);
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
    const r = run('deploy', { env: { FAKE_DEPLOY: 'ok-noop' } });
    expect(r.status).toBe(1);
    expect(r.verifies).toBe(0);
  });
  it('fails when the state after a clean exit cannot be read', () => {
    const r = run('deploy', { env: { FAKE_LIST: 'fail-after-deploy' } });
    expect(r.status).toBe(1);
    expect(r.out).toContain('UNKNOWN');
    expect(r.verifies).toBe(0);
  });
});

describe('deploy phase: rollback', () => {
  it('rolls back to the captured version when verification fails, and fails the run', () => {
    const r = run('deploy', { verify: 'fail-once' });
    expect(r.status).toBe(1);
    expect(r.did('rollback')).toHaveLength(1);
    expect(r.did('rollback')[0].slice(0, 3)).toEqual(['rollback', 'v-old', '--yes']);
    expect(r.liveVersion).toBe('v-old');
    expect(r.verifies).toBe(2);
    expect(r.out).not.toContain('post-rollback verify still failing');
  });
  it('keeps the restored version’s gitsha stamp, so drift still knows what is live', () => {
    const r = run('deploy', { verify: 'fail-once' });
    const stamps = r.liveMessage.match(/gitsha:[0-9a-f]{7,40}/g);
    // Exactly one stamp, and it is the restored version's — not the failed sha.
    expect(stamps).toEqual([`gitsha:${OLD_SHA}`]);
    expect(r.liveMessage).toContain(NEW_SHA.slice(0, 12));
    expect(r.liveMessage.length).toBeLessThanOrEqual(100);
  });
  it('rolls back an unstamped predecessor without inventing a stamp', () => {
    const r = run('deploy', {
      verify: 'fail-once',
      initial: [{ annotations: { 'workers/message': 'manual' }, versions: [{ version_id: 'v-old', percentage: 100 }] }],
    });
    expect(r.status).toBe(1);
    expect(r.liveVersion).toBe('v-old');
    expect(r.liveMessage).not.toContain('gitsha:');
  });
  it('says so when the rolled-back version does not verify either', () => {
    const r = run('deploy', { verify: 'fail' });
    expect(r.status).toBe(1);
    expect(r.out).toContain('post-rollback verify still failing');
  });
  it('demands manual action when rollback itself fails', () => {
    const r = run('deploy', { verify: 'fail', env: { FAKE_ROLLBACK: 'fail' } });
    expect(r.status).toBe(1);
    expect(r.out).toContain('MANUAL INTERVENTION REQUIRED');
    expect(r.liveVersion).toBe('v-new');
  });
});

describe('test phase and token scope', () => {
  it('refuses to run with the Cloudflare token in its environment', () => {
    const r = run('test', { env: { CLOUDFLARE_API_TOKEN: 'not-a-real-token' } });
    expect(r.status).toBe(1);
    expect(r.out).toContain('must not run with CLOUDFLARE_API_TOKEN');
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
  it('the workflow gives the deploy token to exactly one step, and to no job', () => {
    const yml = readFileSync(WORKFLOW, 'utf8');
    const uses = yml.split('\n').filter((l) => l.includes('secrets.CLOUDFLARE_API_TOKEN }}'));
    expect(uses).toHaveLength(1);
    // Step-level env sits at 10 spaces; job-level env would sit at 6.
    expect(uses[0]).toMatch(/^ {10}CLOUDFLARE_API_TOKEN:/);
    expect(yml).not.toMatch(/^ {6}CLOUDFLARE_API_TOKEN/m);
    const deployStep = yml.slice(yml.indexOf(uses[0]));
    expect(deployStep).toContain('worker-deploy-step.sh deploy');
    expect(yml.indexOf('worker-deploy-step.sh test')).toBeLessThan(yml.indexOf(uses[0]));
  });
});
