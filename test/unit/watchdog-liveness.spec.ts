// Section 3 of .github/scripts/watchdog-liveness.sh: runs stuck `waiting` or
// `queued`. The script runs for real under bash, against a fake `gh`
// (fixtures/fake-gh.mjs) that serves fixture runs and jobs, and the tests read
// the findings.txt and notes.txt it writes.
//
// The first case is the #867 incident from captured API data: Worker Deploy for
// #820 sat on the worker-production approval for 26 days, holding the deploy
// job's concurrency group, while the nightly drift-check runs of the same
// workflow executed and convinced the old check that nothing was blocked.
import { describe, it, expect, beforeAll, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

// Every case runs the whole script, about 2 s each and more on a busy runner.
vi.setConfig({ testTimeout: 30_000 });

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
  attempt?: number;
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

/** `zombies`: run ids listed under REPO, or a raw KNOWN_ZOMBIES value, or null to leave it unset. */
function sweep(
  runs: Run[],
  fail: string[] = [],
  hide: number[] = [],
  zombies: number[] | string | null = [],
  workflows?: { repo?: string; id?: number; path: string; state?: string }[],
) {
  const dir = mkdtempSync(join(tmpdir(), 'wd-run-'));
  const fixture = join(dir, 'fixture.json');
  writeFileSync(
    fixture,
    JSON.stringify({ runs, fail, hide_from_repo_listing: hide, ...(workflows ? { workflows } : {}) }),
  );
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
      ...(zombies === null
        ? {}
        : {
            KNOWN_ZOMBIES: typeof zombies === 'string' ? zombies : zombies.map((id) => `${REPO}:${id}`).join('\n'),
          }),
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
    keys: lines('finding-keys.txt'),
    notes: lines('notes.txt'),
    out: readFileSync(join(dir, 'out.txt'), 'utf8'),
    calls: lines('calls.log'),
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
  started_at: null,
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
    expect(out).toMatch(/^count=2$/m);
  });

  it('reports the deploy that sat `pending` behind it for two days', () => {
    // The victim. Its run status is `pending`, which the old check never listed.
    const { findings } = sweep(incident());
    const hit = findings.filter((f) => f.includes('/actions/runs/47771846508'));
    expect(hit).toHaveLength(1);
    expect(hit[0]).toMatch(/`pending` for \*\*4\dh\*\*/);
    expect(hit[0]).toContain('`deploy  social, worker, adrianwedd-social, true `');
    // Nine minutes old at capture: under the threshold.
    expect(findings.join('\n')).not.toContain('48263291907');
  });

  it('still catches it if the run shows as `queued`: the nightly drift-checks do not excuse an unstarted job', () => {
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
    expect(hit[0]).toContain('job(s) `deploy  social, worker, adrianwedd-social, true ` still not started');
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
    expect(findings.filter((f) => f.includes('1 workflow(s)') && f.includes('first: `777`'))).toHaveLength(1);
    expect(findings).toHaveLength(1);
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

describe('watchdog §3: a queued run with an unstarted job is never excused', () => {
  it('exempts a queued run with no jobs only if it is a listed, verified zombie', () => {
    const zombie = run({ hoursAgo: 30, status: 'queued', conclusion: null, jobs: [] });
    const later = run({ hoursAgo: 10, jobs: [ran('build')] });
    const { findings, notes } = sweep([zombie, later], [], [], [zombie.id]);
    expect(findings).toHaveLength(0);
    expect(notes.filter((n) => n.includes(zombie.html_url))).toHaveLength(1);
  });

  // A workflow-level group keyed on an input blocks before any job exists,
  // while a later run for another input executes: the same shape as a zombie.
  it('alerts on a queued run with no jobs that is not listed, even though a later run executed', () => {
    const stuck = run({ hoursAgo: 30, status: 'queued', conclusion: null, jobs: [] });
    const other = run({ hoursAgo: 40, status: 'queued', conclusion: null, jobs: [] });
    const later = run({ hoursAgo: 10, jobs: [ran('build')] });
    const { findings, notes } = sweep([stuck, other, later], [], [], [other.id]);
    const hit = findings.filter((f) => f.includes(stuck.html_url));
    expect(hit).toHaveLength(1);
    expect(hit[0]).toContain(`List it as \`${REPO}:${stuck.id}\` in KNOWN_ZOMBIES`);
    expect(findings).toHaveLength(1);
    expect(notes.filter((n) => n.includes(other.html_url))).toHaveLength(1);
  });

  it('does not exempt a listed zombie when no later run has ever executed', () => {
    const zombie = run({ hoursAgo: 30, status: 'queued', conclusion: null, jobs: [] });
    const { findings } = sweep([zombie], [], [], [zombie.id]);
    expect(findings.filter((f) => f.includes(zombie.html_url) && f.includes('NO later run'))).toHaveLength(1);
  });

  it('applies the built-in list when KNOWN_ZOMBIES is unset, and nothing when it is set empty', () => {
    const zombie = run({ id: 37655537619, hoursAgo: 30, status: 'queued', conclusion: null, jobs: [] });
    const later = run({ hoursAgo: 10, jobs: [ran('build')] });
    const unset = sweep([zombie, later], [], [], null);
    expect(unset.findings).toHaveLength(0);
    expect(unset.notes.filter((n) => n.includes(zombie.html_url))).toHaveLength(1);
    const empty = sweep([zombie, later], [], [], '');
    expect(empty.findings.filter((f) => f.includes(zombie.html_url))).toHaveLength(1);
    expect(empty.notes).toHaveLength(0);
  });

  it('lists exactly the four records verified on 2026-12-10', () => {
    const src = readFileSync(SCRIPT, 'utf8');
    const block = /KNOWN_ZOMBIES="\$\{KNOWN_ZOMBIES-\n([^}]*)\}"/.exec(src);
    expect(block?.[1].trim().split('\n')).toEqual([
      'adrianwedd/adrianwedd.com:37655537619',
      'adrianwedd/adrianwedd.com:37655516725',
      'adrianwedd/status:25906786991',
      'adrianwedd/twitb-status:23797354811',
    ]);
  });

  it('matches a list entry only on the exact repo and run id', () => {
    const stuck = run({ hoursAgo: 30, status: 'queued', conclusion: null, jobs: [] });
    const later = run({ hoursAgo: 10, jobs: [ran('build')] });
    const near = [
      `adrianwedd/status:${stuck.id}`, // right id, wrong repo
      `${REPO}:${stuck.id}0`, // id is a prefix of the entry
      `${REPO}:${String(stuck.id).slice(0, -1)}`, // entry is a prefix of the id
      `${REPO}:${stuck.id} `, // trailing space
      `${stuck.id}`, // bare id
    ].join('\n');
    const { findings, notes } = sweep([stuck, later], [], [], near);
    expect(findings.filter((f) => f.includes(stuck.html_url))).toHaveLength(1);
    expect(notes).toHaveLength(0);
  });

  it('does not exempt a listed run that has acquired an unstarted job', () => {
    const stuck = run({ hoursAgo: 30, status: 'queued', conclusion: null, jobs: [unstarted('deploy')] });
    const later = run({ hoursAgo: 10, jobs: [ran('deploy')] });
    const { findings, notes } = sweep([stuck, later], [], [], [stuck.id]);
    expect(findings.filter((f) => f.includes(stuck.html_url) && f.includes('still not started'))).toHaveLength(1);
    expect(notes).toHaveLength(0);
  });

  // Guards the `unnamed` placeholder in the jobs projection. It cannot tell a
  // count-based gate from a string-based one: with the placeholder, both agree.
  it('reports an unstarted job with an empty name as `unnamed`, on a listed run too', () => {
    const stuck = run({ hoursAgo: 30, status: 'queued', conclusion: null, jobs: [unstarted('')] });
    const later = run({ hoursAgo: 10, jobs: [ran('build')] });
    const { findings, notes } = sweep([stuck, later], [], [], [stuck.id]);
    const hit = findings.filter((f) => f.includes(stuck.html_url));
    expect(hit).toHaveLength(1);
    expect(hit[0]).toContain('job(s) `unnamed` still not started');
    expect(notes).toHaveLength(0);
  });

  it('counts jobs across pages', () => {
    const jobs = Array.from({ length: 131 }, (_, i) => ran(`shard ${i}`));
    const stuck = run({ hoursAgo: 30, status: 'queued', conclusion: null, jobs });
    const later = run({ hoursAgo: 10, jobs: [ran('build')] });
    const hit = sweep([stuck, later]).findings.filter((f) => f.includes(stuck.html_url));
    expect(hit).toHaveLength(1);
    expect(hit[0]).toContain('It has 131 job(s) in its latest attempt');
  });

  it('does not exempt a listed run that has jobs, even if none is unstarted', () => {
    const stuck = run({ hoursAgo: 30, status: 'queued', conclusion: null, jobs: [ran('detect'), ran('build')] });
    const later = run({ hoursAgo: 10, jobs: [ran('build')] });
    const { findings, notes } = sweep([stuck, later], [], [], [stuck.id]);
    const hit = findings.filter((f) => f.includes(stuck.html_url));
    expect(hit).toHaveLength(1);
    expect(hit[0]).toContain('It has 2 job(s) in its latest attempt and none of them is waiting to start');
    expect(hit[0]).not.toContain('KNOWN_ZOMBIES');
    expect(notes).toHaveLength(0);
  });

  // A job's concurrency group can be keyed on something its displayed name
  // doesn't carry (`group: deploy-${{ inputs.environment }}` under
  // `name: deploy`), so a later job of the same name proves nothing.
  it('alerts even though a later job of the same name ran on the same branch and event', () => {
    const stuck = run({
      hoursAgo: 30,
      status: 'queued',
      conclusion: null,
      jobs: [ran('detect'), unstarted('deploy (social)')],
    });
    const later = run({ hoursAgo: 10, jobs: [ran('detect'), ran('deploy (social)', 'failure')] });
    const { findings, notes } = sweep([stuck, later]);
    const hit = findings.filter((f) => f.includes(stuck.html_url));
    expect(hit).toHaveLength(1);
    expect(hit[0]).toContain('job(s) `deploy  social ` still not started');
    expect(hit[0]).not.toContain('detect');
    expect(notes).toHaveLength(0);
  });

  it('alerts for each unstarted status the API reports', () => {
    const stuck = ['queued', 'waiting', 'pending', 'requested'].map((st) =>
      run({ hoursAgo: 30, status: 'queued', conclusion: null, jobs: [unstarted('deploy', st)] }),
    );
    const later = run({ hoursAgo: 10, jobs: [ran('deploy')] });
    const { findings } = sweep([...stuck, later]);
    for (const r of stuck) expect(findings.filter((f) => f.includes(r.html_url))).toHaveLength(1);
  });

  it('reads only the latest attempt’s jobs', () => {
    const stuck = run({
      hoursAgo: 30,
      status: 'queued',
      conclusion: null,
      jobs: [
        { ...unstarted('first-attempt-only'), attempt: 1 },
        { ...ran('deploy'), attempt: 1 },
        { ...unstarted('deploy'), attempt: 2 },
      ],
    });
    const later = run({ hoursAgo: 10, jobs: [ran('deploy')] });
    const hit = sweep([stuck, later]).findings.filter((f) => f.includes(stuck.html_url));
    expect(hit).toHaveLength(1);
    expect(hit[0]).toContain('job(s) `deploy` still not started');
    expect(hit[0]).not.toContain('first-attempt-only');
  });

  it('discovers aged runs in the `pending` and `requested` statuses, with or without jobs', () => {
    const stuck = ['pending', 'requested'].flatMap((status) => [
      run({ hoursAgo: 30, status, conclusion: null, jobs: [unstarted('deploy', 'pending')] }),
      run({ hoursAgo: 30, status, conclusion: null, jobs: [] }),
    ]);
    const later = run({ hoursAgo: 10, jobs: [ran('deploy')] });
    const { findings, notes } = sweep([...stuck, later]);
    for (const r of stuck) expect(findings.filter((f) => f.includes(r.html_url))).toHaveLength(1);
    expect(findings).toHaveLength(4);
    expect(notes).toHaveLength(0);
  });

  it('reports many failed workflow listings as one finding per status', () => {
    const runs = [1, 2, 3].map((n) => run({ hoursAgo: 3, workflow_id: 800 + n, path: `.github/workflows/w${n}.yml` }));
    const { findings } = sweep(runs, ['workflows/80\\d/runs \\{"status":"(queued|waiting)"']);
    expect(findings).toHaveLength(2);
    expect(findings.filter((f) => f.includes('`queued` runs for 3 workflow(s)'))).toHaveLength(1);
    expect(findings.filter((f) => f.includes('`waiting` runs for 3 workflow(s)'))).toHaveLength(1);
  });

  it('does not let a URL in a job name become a link', () => {
    const stuck = run({
      hoursAgo: 30,
      status: 'waiting',
      conclusion: null,
      jobs: [unstarted('deploy https://evil.example/x @team', 'waiting')],
    });
    const [finding] = sweep([stuck]).findings;
    expect(finding).toContain('`deploy https //evil.example/x  team`');
  });

  it('finds an unstarted job on the second page of a run’s jobs', () => {
    const jobs = Array.from({ length: 130 }, (_, i) => ran(`shard ${i}`));
    jobs.push(unstarted('deploy'));
    const stuck = run({ hoursAgo: 30, status: 'queued', conclusion: null, jobs });
    const later = run({ hoursAgo: 10, jobs: [ran('deploy')] });
    const hit = sweep([stuck, later]).findings.filter((f) => f.includes(stuck.html_url));
    expect(hit).toHaveLength(1);
    expect(hit[0]).toContain('`deploy`');
  });

  it('still reports a later run that was cancelled as no proof at all (run-level probe unchanged)', () => {
    const stuck = run({ hoursAgo: 30, status: 'queued', conclusion: null, jobs: [unstarted('deploy')] });
    const later = run({ hoursAgo: 10, conclusion: 'cancelled', jobs: [ran('deploy')] });
    const hit = sweep([stuck, later]).findings.filter((f) => f.includes(stuck.html_url));
    expect(hit).toHaveLength(1);
    expect(hit[0]).toContain('NO later run');
  });

  it('reports UNVERIFIED when the stuck run’s jobs cannot be read', () => {
    const stuck = run({ hoursAgo: 30, status: 'queued', conclusion: null, jobs: [unstarted('deploy')] });
    const later = run({ hoursAgo: 10, jobs: [ran('deploy')] });
    const { findings, notes } = sweep([stuck, later], [`runs/${stuck.id}/jobs`]);
    const hit = findings.filter((f) => f.includes(stuck.html_url));
    expect(hit).toHaveLength(1);
    // The reason passes through safe() (no colon, no parentheses) into a code span.
    expect(hit[0]).toContain('(its jobs could not be read: `gh  HTTP 502  Bad Gateway  fake `). This is UNVERIFIED');
    expect(notes).toHaveLength(0);
  });

  it('costs the same number of API calls however many later runs there are', () => {
    const stuck = () => run({ hoursAgo: 30, status: 'queued', conclusion: null, jobs: [unstarted('deploy')] });
    const few = sweep([stuck(), run({ hoursAgo: 10, jobs: [ran('deploy')] })]);
    const many = sweep([stuck(), ...Array.from({ length: 120 }, () => run({ hoursAgo: 10, jobs: [ran('deploy')] }))]);
    expect(many.findings).toHaveLength(1);
    expect(many.calls.length).toBe(few.calls.length);
  });
});

describe('watchdog §3: listing shapes', () => {
  it('finds the oldest stuck run behind more than a page of younger queued runs', () => {
    const old = run({ hoursAgo: 300, status: 'waiting', conclusion: null, jobs: [unstarted('deploy', 'waiting')] });
    const young = Array.from({ length: 230 }, () =>
      run({ hoursAgo: 0.5, status: 'waiting', conclusion: null, jobs: [unstarted('deploy', 'waiting')] }),
    );
    const { findings } = sweep([...young, old]);
    expect(findings).toHaveLength(1);
    expect(findings[0]).toContain(old.html_url);
  });

  it('keeps its columns when a run has an empty name or no branch', () => {
    const stuck = run({
      hoursAgo: 30,
      name: '',
      head_branch: '',
      status: 'waiting',
      conclusion: null,
      jobs: [unstarted('deploy', 'waiting')],
    });
    const { findings } = sweep([stuck]);
    expect(findings).toHaveLength(1);
    expect(findings[0]).toContain('run **unnamed** has been `waiting` for **30h** (job(s) `deploy`)');
    expect(findings[0]).toContain(stuck.html_url);
  });
});

describe('watchdog §3: baseline', () => {
  it('reports nothing when nothing is stuck', () => {
    const { findings, notes } = sweep([run({ hoursAgo: 3, jobs: [ran('build')] })]);
    expect(findings).toHaveLength(0);
    expect(notes).toHaveLength(0);
  });
});

// The key is the fault's identity for the change-notification logic in
// watchdog-issue.sh (#875). It must name the fault and the thing it is about,
// and carry nothing that moves while the fault stands still — otherwise every
// hourly run looks like a change and the issue goes back to 24 comments a day.
describe('watchdog §3: finding keys (#875)', () => {
  it('writes one key per finding, in a character set an HTML comment can carry', () => {
    const { findings, keys } = sweep(incident());
    expect(findings).toHaveLength(2);
    expect(keys).toHaveLength(2);
    for (const k of keys) expect(k).toMatch(/^[A-Za-z0-9_.:|/-]+$/);
    // The #867 incident's two faults are an approval wait and the deploy behind it.
    expect(keys).toContain(`awaiting-approval|${REPO}|43335753701`);
    expect(keys).toContain(`stuck-pending|${REPO}|47771846508`);
  });

  it('keeps a fault’s key stable while its rendered age moves', () => {
    const stuck = (hoursAgo: number) =>
      run({ id: 4321, hoursAgo, status: 'waiting', conclusion: null, jobs: [unstarted('deploy', 'waiting')] });
    const first = sweep([stuck(30)]);
    const later = sweep([stuck(45)]);
    expect(first.findings[0]).not.toEqual(later.findings[0]);
    expect(first.keys).toEqual([`awaiting-approval|${REPO}|4321`]);
    expect(later.keys).toEqual(first.keys);
  });

  it('keeps a stuck run’s key when its jobs stop being readable', () => {
    const stuck = run({ id: 4322, hoursAgo: 30, status: 'queued', conclusion: null, jobs: [unstarted('deploy')] });
    const later = run({ hoursAgo: 10, jobs: [ran('deploy')] });
    const readable = sweep([stuck, later]);
    const blind = sweep([stuck, later], [`runs/4322/jobs`]);
    expect(readable.keys).toEqual([`stuck-queued|${REPO}|4322`]);
    expect(blind.keys).toEqual(readable.keys);
    expect(blind.findings[0]).not.toEqual(readable.findings[0]);
  });

  it('changes key when a queued run starts waiting for an approval', () => {
    const base = run({ id: 4323, hoursAgo: 30, status: 'queued', conclusion: null, jobs: [unstarted('deploy')] });
    const later = run({ hoursAgo: 10, jobs: [ran('deploy')] });
    expect(sweep([base, later]).keys).toEqual([`stuck-queued|${REPO}|4323`]);
    const waiting = { ...base, status: 'waiting', jobs: [unstarted('deploy', 'waiting')] };
    expect(sweep([waiting, later]).keys).toEqual([`awaiting-approval|${REPO}|4323`]);
  });

  it('replaces characters that would close the HTML comment the key is embedded in', () => {
    // `-->` would end the marker early; `-` stays because keys need it.
    const { keys, findings } = sweep(
      [],
      [],
      [],
      [],
      [{ repo: REPO, id: 901, path: '.github/workflows/a-->b.yml', state: 'disabled_manually' }],
    );
    expect(keys).toEqual([`workflow-state|${REPO}|.github/workflows/a--_b.yml|disabled_manually`]);
    // The message keeps the real name; only the identity is restricted.
    expect(findings[0]).toContain('`.github/workflows/a-->b.yml`');
  });
});
