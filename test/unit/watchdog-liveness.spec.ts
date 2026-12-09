// Section 3 of .github/scripts/watchdog-liveness.sh: runs stuck `waiting` or
// `queued`. The script runs for real under bash, against a fake `gh`
// (fixtures/fake-gh.mjs) that serves fixture runs and jobs, and the tests read
// the findings.txt and notes.txt it writes.
//
// The first case is the #867 incident from captured API data: Worker Deploy for
// #820 sat on the worker-production approval for 26 days, holding the deploy
// job's concurrency group, while the nightly drift-check runs of the same
// workflow executed and convinced the old check that nothing was blocked.
import { describe, it, expect, beforeAll } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const ROOT = resolve(__dirname, '../..');
const SCRIPT = join(ROOT, '.github/scripts/watchdog-liveness.sh');
const FIX = join(ROOT, 'test/unit/fixtures');
const REPO = 'adrianwedd/adrianwedd.com';

type Job = {
  name: string;
  status: string;
  conclusion: string | null;
  started_at: string | null;
  runner_name: string | null;
};
type Run = {
  id: number;
  repo: string;
  workflow_id: number;
  path: string;
  name: string;
  status: string;
  conclusion: string | null;
  created_at: string;
  head_branch: string;
  event: string;
  html_url: string;
  jobs: Job[];
};

let BIN = '';
beforeAll(() => {
  BIN = mkdtempSync(join(tmpdir(), 'wd-bin-'));
  const shim = (name: string, target: string) => {
    const p = join(BIN, name);
    writeFileSync(p, `#!/bin/sh\nexec node "${target}" "$@"\n`);
    chmodSync(p, 0o755);
  };
  shim('gh', join(FIX, 'fake-gh.mjs'));
  // BSD date (macOS) has no -d; CI's GNU date does, and is used as is.
  if (spawnSync('date', ['-u', '-d', '2020-01-01T00:00:00Z', '+%s']).status !== 0) {
    shim('date', join(FIX, 'gnu-date.mjs'));
  }
});

function sweep(runs: Run[], fail: string[] = [], hide: number[] = []) {
  const dir = mkdtempSync(join(tmpdir(), 'wd-run-'));
  const fixture = join(dir, 'fixture.json');
  writeFileSync(fixture, JSON.stringify({ runs, fail, hide_from_repo_listing: hide }));
  writeFileSync(join(dir, 'out.txt'), '');
  const r = spawnSync('bash', [SCRIPT], {
    cwd: dir,
    encoding: 'utf8',
    env: {
      PATH: `${BIN}:${process.env.PATH}`,
      FAKE_GH_FIXTURE: fixture,
      FAKE_GH_LOG: join(dir, 'calls.log'),
      GITHUB_OUTPUT: join(dir, 'out.txt'),
      GITHUB_RUN_ID: '999',
      HOME_REPO: REPO,
      STUCK_PENDING_HOURS: '2',
      STUCK_RUNNING_HOURS: '6',
      UPPTIME_FRESH_MINUTES: '90',
    },
  });
  expect(r.status, r.stderr).toBe(0);
  const lines = (f: string) =>
    readFileSync(join(dir, f), 'utf8')
      .split('\n')
      .filter((l) => l.trim());
  return {
    findings: lines('findings.txt'),
    notes: lines('notes.txt'),
    out: readFileSync(join(dir, 'out.txt'), 'utf8'),
  };
}

const iso = (hoursAgo: number) => new Date(Date.now() - hoursAgo * 3_600_000).toISOString().replace(/\.\d+Z$/, 'Z');

/** Replays the captured incident with every timestamp moved so that the
 * captured moment is now. */
function incident(): Run[] {
  const fx = JSON.parse(readFileSync(join(FIX, 'watchdog-867-incident.json'), 'utf8'));
  const shift = Date.now() - Date.parse(fx.captured_at);
  const mv = (t: string | null) => (t ? new Date(Date.parse(t) + shift).toISOString().replace(/\.\d+Z$/, 'Z') : t);
  return fx.runs.map((r: Run) => ({
    ...r,
    created_at: mv(r.created_at),
    jobs: r.jobs.map((j) => ({ ...j, started_at: mv(j.started_at) })),
  }));
}

let nextId = 5000;
function run(p: Partial<Run> & { hoursAgo: number; jobs?: Job[] }): Run {
  const id = nextId++;
  return {
    id,
    repo: REPO,
    workflow_id: 777,
    path: '.github/workflows/synthetic.yml',
    name: 'Synthetic',
    status: 'completed',
    conclusion: 'success',
    head_branch: 'main',
    event: 'push',
    html_url: `https://github.com/${REPO}/actions/runs/${id}`,
    created_at: iso(p.hoursAgo),
    ...p,
    jobs: p.jobs ?? [],
  } as Run;
}
const ran = (name: string, conclusion = 'success'): Job => ({
  name,
  status: 'completed',
  conclusion,
  started_at: iso(1),
  runner_name: 'GitHub Actions 1',
});
const unstarted = (name: string, status = 'queued'): Job => ({
  name,
  status,
  conclusion: null,
  started_at: iso(1),
  runner_name: null,
});

describe('watchdog §3: the #867 incident, replayed from captured API data', () => {
  it('reports the 26-day approval wait as a finding, not a zombie', () => {
    const { findings, notes, out } = sweep(incident());
    const hit = findings.filter((f) => f.includes('/actions/runs/43335753701'));
    expect(hit).toHaveLength(1);
    expect(hit[0]).toMatch(/`waiting` for \*\*6\d\dh\*\*/);
    // safe() strips markdown metacharacters, parentheses included, from names it displays.
    expect(hit[0]).toContain('`deploy  social, worker, adrianwedd-social, true `');
    expect(notes.join('\n')).not.toContain('43335753701');
    expect(out).toMatch(/^count=1$/m);
  });

  it('still catches it if the run shows as `queued`: the job-aware proof refuses the nightly drift-checks', () => {
    const runs = incident().map((r) =>
      r.id === 43335753701
        ? {
            ...r,
            status: 'queued',
            jobs: r.jobs.map((j) => (j.name.startsWith('deploy') ? { ...j, status: 'queued' } : j)),
          }
        : r,
    );
    const { findings, notes } = sweep(runs);
    const hit = findings.filter((f) => f.includes('/actions/runs/43335753701'));
    expect(hit).toHaveLength(1);
    expect(hit[0]).toContain('no later job named `deploy  social, worker, adrianwedd-social, true `');
    expect(notes.join('\n')).not.toContain('43335753701');
  });
});

describe('watchdog §3: discovery', () => {
  it('finds a waiting run the repo-wide status listing omits, via its workflow listing', () => {
    // Observed 2026-12-09: runs?status=waiting returned one of two waiting
    // Worker Deploy runs; workflows/{id}/runs?status=waiting returned both.
    const { findings } = sweep(incident(), [], [43335753701]);
    expect(findings.filter((f) => f.includes('/actions/runs/43335753701'))).toHaveLength(1);
  });

  it('reports a run found by both listings once', () => {
    const stuck = run({ hoursAgo: 30, status: 'waiting', conclusion: null, jobs: [unstarted('deploy', 'waiting')] });
    expect(sweep([stuck]).findings.filter((f) => f.includes(stuck.html_url))).toHaveLength(1);
  });

  it('reports UNVERIFIED discovery when a workflow listing fails', () => {
    const { findings } = sweep([run({ hoursAgo: 3 })], ['workflows/777/runs \\{"status":"waiting"']);
    expect(findings.filter((f) => f.includes('workflow `777`') && f.includes('UNVERIFIED'))).toHaveLength(1);
  });
});

describe('watchdog §3: waiting runs get no exemption', () => {
  it('alerts on an aged waiting run even though later runs of the same job executed', () => {
    const stuck = run({ hoursAgo: 30, status: 'waiting', conclusion: null, jobs: [unstarted('deploy', 'waiting')] });
    const later = run({ hoursAgo: 10, jobs: [ran('deploy')] });
    const { findings, notes } = sweep([stuck, later]);
    expect(findings.filter((f) => f.includes(stuck.html_url))).toHaveLength(1);
    expect(notes).toHaveLength(0);
  });

  it('leaves a waiting run younger than STUCK_PENDING_HOURS alone', () => {
    const fresh = run({ hoursAgo: 1, status: 'waiting', conclusion: null, jobs: [unstarted('deploy', 'waiting')] });
    expect(sweep([fresh]).findings).toHaveLength(0);
  });
});

describe('watchdog §3: queued runs need job-aware proof', () => {
  it('keeps the zombie exemption for a queued run with no jobs once a later run executed', () => {
    const zombie = run({ hoursAgo: 30, status: 'queued', conclusion: null, jobs: [] });
    const later = run({ hoursAgo: 10, jobs: [ran('build')] });
    const { findings, notes } = sweep([zombie, later]);
    expect(findings).toHaveLength(0);
    expect(notes.filter((n) => n.includes(zombie.html_url))).toHaveLength(1);
  });

  it('exempts a queued job when a later job of the same name ran on the same branch and event', () => {
    const stuck = run({
      hoursAgo: 30,
      status: 'queued',
      conclusion: null,
      jobs: [ran('detect'), unstarted('deploy (social)')],
    });
    const later = run({ hoursAgo: 10, jobs: [ran('detect'), ran('deploy (social)', 'failure')] });
    const { findings, notes } = sweep([stuck, later]);
    expect(findings).toHaveLength(0);
    expect(notes.filter((n) => n.includes(stuck.html_url))).toHaveLength(1);
  });

  it('does not accept a same-named job from a different matrix entry', () => {
    const stuck = run({ hoursAgo: 30, status: 'queued', conclusion: null, jobs: [unstarted('deploy (social)')] });
    const later = run({ hoursAgo: 10, jobs: [ran('deploy (csp)')] });
    const { findings } = sweep([stuck, later]);
    expect(findings.filter((f) => f.includes(stuck.html_url))).toHaveLength(1);
    expect(findings[0]).toContain('`deploy  social `');
  });

  it('does not accept a later job from a different event', () => {
    const stuck = run({ hoursAgo: 30, status: 'queued', conclusion: null, jobs: [unstarted('deploy')] });
    const later = run({ hoursAgo: 10, event: 'schedule', jobs: [ran('deploy')] });
    expect(sweep([stuck, later]).findings.filter((f) => f.includes(stuck.html_url))).toHaveLength(1);
  });

  it('does not accept a later job that has started_at but never got a runner', () => {
    const stuck = run({ hoursAgo: 30, status: 'queued', conclusion: null, jobs: [unstarted('deploy')] });
    const later = run({
      hoursAgo: 10,
      jobs: [
        ran('detect'),
        { name: 'deploy', status: 'completed', conclusion: 'success', started_at: iso(9), runner_name: null },
      ],
    });
    expect(sweep([stuck, later]).findings.filter((f) => f.includes(stuck.html_url))).toHaveLength(1);
  });

  it('accepts a later job that is running right now', () => {
    const stuck = run({ hoursAgo: 30, status: 'queued', conclusion: null, jobs: [unstarted('deploy')] });
    const later = run({
      hoursAgo: 1,
      status: 'in_progress',
      conclusion: null,
      jobs: [
        {
          name: 'deploy',
          status: 'in_progress',
          conclusion: null,
          started_at: iso(1),
          runner_name: 'GitHub Actions 2',
        },
      ],
    });
    expect(sweep([stuck, later]).findings).toHaveLength(0);
  });

  it('never gets quieter than the run-level probe: a job that ran inside a later cancelled run is not enough', () => {
    const stuck = run({ hoursAgo: 30, status: 'queued', conclusion: null, jobs: [unstarted('deploy')] });
    const later = run({ hoursAgo: 10, conclusion: 'cancelled', jobs: [ran('deploy')] });
    expect(sweep([stuck, later]).findings.filter((f) => f.includes(stuck.html_url))).toHaveLength(1);
  });

  it('reports UNVERIFIED when the stuck run’s jobs cannot be read', () => {
    const stuck = run({ hoursAgo: 30, status: 'queued', conclusion: null, jobs: [unstarted('deploy')] });
    const later = run({ hoursAgo: 10, jobs: [ran('deploy')] });
    const { findings } = sweep([stuck, later], [`runs/${stuck.id}/jobs`]);
    const hit = findings.filter((f) => f.includes(stuck.html_url));
    expect(hit).toHaveLength(1);
    expect(hit[0]).toContain('UNVERIFIED');
  });

  it('reports UNVERIFIED when a later run’s jobs cannot be read', () => {
    const stuck = run({ hoursAgo: 30, status: 'queued', conclusion: null, jobs: [unstarted('deploy')] });
    const later = run({ hoursAgo: 10, jobs: [ran('deploy')] });
    const { findings } = sweep([stuck, later], [`runs/${later.id}/jobs`]);
    expect(findings.filter((f) => f.includes(stuck.html_url) && f.includes('UNVERIFIED'))).toHaveLength(1);
  });
});

describe('watchdog §3: baseline', () => {
  it('reports nothing when nothing is stuck', () => {
    const { findings, notes } = sweep([run({ hoursAgo: 3, jobs: [ran('build')] })]);
    expect(findings).toHaveLength(0);
    expect(notes).toHaveLength(0);
  });
});
