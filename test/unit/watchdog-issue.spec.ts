// The issue-recording half of monitor-watchdog.yml (#875): watchdog-issue.sh is
// run for real under bash against a fake `gh` (fixtures/fake-gh-issues.mjs)
// that keeps issue state on disk, so a test can run it hour after hour against
// the same issue.
//
// What this guards. The step used to comment "Still degraded" on every hourly
// run: two unapproved deploys produced 24 identical comments a day. It now
// reports CHANGE — a comment when the set of findings differs, one reminder a
// day while it does not, and a full post whenever it cannot read back what it
// last recorded. The dangerous failure is silence: an unreadable state treated
// as "nothing changed" hides real findings, and a check-in taken on the
// strength of it tells the Cloudflare watchdog a lie (#587).
import { describe, it, expect, beforeAll, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

vi.setConfig({ testTimeout: 30_000 });

const ROOT = resolve(__dirname, '../..');
const SCRIPT = join(ROOT, '.github/scripts/watchdog-issue.sh');
const WORKFLOW = join(ROOT, '.github/workflows/monitor-watchdog.yml');
const FIX = join(ROOT, 'test/unit/fixtures');
const REPO = 'adrianwedd/adrianwedd.com';
const TITLE = '🐕 Monitoring watchdog: monitoring is degraded';
const BOT = 'github-actions[bot]';

type Comment = { user: { login: string }; created_at: string; body: string };
type Issue = {
  number: number;
  title: string;
  state: 'open' | 'closed';
  labels: string[];
  user: { login: string };
  created_at: string;
  body: string;
  comments: Comment[];
};
type State = { issues: Issue[]; fail?: string[]; log: string[] };

let BIN = '';
beforeAll(() => {
  BIN = mkdtempSync(join(tmpdir(), 'wd-issue-bin-'));
  const p = join(BIN, 'gh');
  writeFileSync(p, `#!/bin/sh\nexec node "${join(FIX, 'fake-gh-issues.mjs')}" "$@"\n`);
  chmodSync(p, 0o755);
});

const iso = (hoursAgo = 0) => new Date(Date.now() - hoursAgo * 3_600_000).toISOString().replace(/\.\d+Z$/, 'Z');

const K1 = 'schedule-stale|a/a|x.yml';
const K2 = 'awaiting-approval|a/a|123';
const K3 = 'workflow-state|a/a|y.yml|disabled_manually';
const F1 = '- `a/a` → `x.yml` last ran **17h ago** (threshold 24h).';
const F2 = '- `a/a`: run **Worker Deploy** has been `waiting` for **15h**: https://example.invalid/1';
const F3 = '- `a/a` → `y.yml` is **disabled_manually**.';

// Keys are recorded in the script's sorted order, so the helper sorts too.
const marker = (...keys: string[]) => `<!-- watchdog-state:v1 ${[...keys].sort().join(' ')} -->`;

function issue(over: Partial<Issue> = {}): Issue {
  return {
    number: 1,
    title: TITLE,
    state: 'open',
    labels: ['monitoring'],
    user: { login: BOT },
    created_at: iso(0),
    body: 'The watchdog found 2 problem(s) with the monitoring itself.',
    comments: [],
    ...over,
  };
}

function comment(over: Partial<Comment> = {}): Comment {
  return { user: { login: BOT }, created_at: iso(0), body: 'note', ...over };
}

function harness(init: Partial<State> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'wd-issue-'));
  const statePath = join(dir, 'state.json');
  const write = (s: State) => writeFileSync(statePath, JSON.stringify(s, null, 1));
  const read = (): State => JSON.parse(readFileSync(statePath, 'utf8'));
  write({ issues: [], fail: [], log: [], ...init });

  return {
    dir,
    statePath,
    read,
    mutate(fn: (s: State) => void) {
      const s = read();
      fn(s);
      write(s);
    },
    /** Writes the two files the liveness step leaves behind, in step by default. */
    writeFindings(texts: string[], keys: string[] = texts.map((_, i) => `key-${i}`)) {
      writeFileSync(join(dir, 'findings.txt'), texts.length ? `${texts.join('\n')}\n` : '');
      writeFileSync(join(dir, 'finding-keys.txt'), keys.length ? `${keys.join('\n')}\n` : '');
    },
    run(opts: { count?: number; reminderHours?: number } = {}) {
      writeFileSync(join(dir, 'out.txt'), '');
      const r = spawnSync('bash', [SCRIPT], {
        cwd: dir,
        encoding: 'utf8',
        env: {
          PATH: `${BIN}:${process.env.PATH}`,
          FAKE_GH_STATE: statePath,
          GITHUB_OUTPUT: join(dir, 'out.txt'),
          GITHUB_RUN_ID: '4242',
          HOME_REPO: REPO,
          FINDING_COUNT: String(opts.count ?? 0),
          REMINDER_HOURS: String(opts.reminderHours ?? 23),
        },
      });
      const outputs = readFileSync(join(dir, 'out.txt'), 'utf8').split('\n').filter(Boolean);
      return {
        status: r.status,
        stdout: r.stdout,
        stderr: r.stderr,
        outputs,
        /** Every value written for a $GITHUB_OUTPUT key, in order. */
        value: (k: string) => outputs.filter((l) => l.startsWith(`${k}=`)).map((l) => l.slice(k.length + 1)),
      };
    },
  };
}

describe('watchdog issue: the first recording', () => {
  it('opens one labelled issue with the findings and a state marker', () => {
    const h = harness();
    h.writeFindings([F1, F2], [K1, K2]);
    const r = h.run({ count: 2 });

    expect(r.status, r.stderr).toBe(0);
    expect(r.value('findings_lost')).toEqual(['no']);
    expect(r.value('notified')).toEqual(['opened']);

    expect(h.read().issues).toHaveLength(1);
    const [opened] = h.read().issues;
    expect(opened.title).toBe(TITLE);
    expect(opened.labels).toEqual(['monitoring']);
    expect(opened.body).toContain(F1);
    expect(opened.body).toContain(F2);
    expect(opened.body).toContain(marker(K1, K2));
    // An approval is not a failed deployment; the body has to say which it is.
    expect(opened.body).toContain('**1 awaiting approval.** Nothing has failed.');
    expect(opened.body).toContain('**1 fault(s) in the monitoring itself.**');
  });

  it('finds the issue it opened and stays quiet when nothing changed', () => {
    const h = harness();
    h.writeFindings([F1, F2], [K1, K2]);
    expect(h.run({ count: 2 }).value('notified')).toEqual(['opened']);

    // The hourly rerun renders the same faults with moved ages and a new run id.
    h.writeFindings(['- `a/a` → `x.yml` last ran **18h ago** (threshold 24h).', F2], [K1, K2]);
    const second = h.run({ count: 2 });

    expect(second.status, second.stderr).toBe(0);
    expect(second.value('notified')).toEqual(['none']);
    expect(second.value('findings_lost')).toEqual(['no']);
    expect(second.stdout).toContain('Not commenting; the next reminder is due at 23h.');
    expect(h.read().issues).toHaveLength(1);
    expect(h.read().issues[0].comments).toHaveLength(0);
  });

  it('is not fooled by a same-label issue with a different title', () => {
    const h = harness({ issues: [issue({ number: 7, title: 'monitoring: something else' })] });
    h.writeFindings([F1], [K1]);
    const r = h.run({ count: 1 });
    expect(r.value('notified')).toEqual(['opened']);
    expect(h.read().issues.map((i) => i.title)).toEqual(['monitoring: something else', TITLE]);
  });
});

describe('watchdog issue: reports change, not state', () => {
  function recorded() {
    const h = harness({ issues: [issue({ body: `The watchdog found 2 problem(s).\n\n${marker(K1, K2)}` })] });
    h.writeFindings([F1, F2], [K1, K2]);
    return h;
  }

  it('comments with the new, resolved and unchanged findings when the set changes', () => {
    const h = recorded();
    h.writeFindings([F1, F3], [K1, K3]);
    const r = h.run({ count: 2 });

    expect(r.status, r.stderr).toBe(0);
    expect(r.value('notified')).toEqual(['changed']);
    const body = h.read().issues[0].comments.at(-1)!.body;
    expect(body).toContain('Changed — **2** finding(s) now: 1 new, 1 resolved, 1 unchanged.');
    expect(body).toContain('**New**');
    expect(body).toContain(F3);
    expect(body).toContain('**Resolved** (no longer found)');
    expect(body).toContain(`\`${K2}\``);
    expect(body).toContain('**Still standing**');
    expect(body).toContain(F1);
    expect(body).toContain(marker(K1, K3));
  });

  it('ignores the order of keys: the set is what is compared', () => {
    const h = recorded();
    // Same two keys, written in the other order.
    h.writeFindings([F2, F1], [K2, K1]);
    const r = h.run({ count: 2 });
    expect(r.value('notified')).toEqual(['none']);
    expect(h.read().issues[0].comments).toHaveLength(0);
  });

  it('reminds once after REMINDER_HOURS and not before', () => {
    const fresh = recorded();
    fresh.mutate((s) => {
      s.issues[0].created_at = iso(22);
    });
    fresh.writeFindings([F1, F2], [K1, K2]);
    expect(fresh.run({ count: 2 }).value('notified')).toEqual(['none']);

    const aged = recorded();
    aged.mutate((s) => {
      s.issues[0].created_at = iso(24);
    });
    aged.writeFindings([F1, F2], [K1, K2]);
    const r = aged.run({ count: 2 });
    expect(r.value('notified')).toEqual(['reminder']);
    expect(r.value('findings_lost')).toEqual(['no']);
    const body = aged.read().issues[0].comments.at(-1)!.body;
    expect(body).toContain('Daily reminder — unchanged for 24h: **2** finding(s).');
    expect(body).toContain(marker(K1, K2));
  });

  it('reads the newest marker out of the issue body and the recent comments', () => {
    const h = harness({
      issues: [
        issue({
          created_at: iso(48),
          body: `old body\n\n${marker(K1)}`,
          comments: [
            comment({ created_at: iso(30), body: `older\n\n${marker(K2)}` }),
            comment({ created_at: iso(2), body: `newest\n\n${marker(K1, K2)}` }),
          ],
        }),
      ],
    });
    h.writeFindings([F1, F2], [K1, K2]);
    const r = h.run({ count: 2 });
    expect(r.value('notified')).toEqual(['none']);
  });
});

describe('watchdog issue: never quieter than before when the state cannot be trusted', () => {
  it('posts in full when the previously recorded state cannot be read back', () => {
    const h = harness({
      issues: [issue({ body: marker(K1, K2) })],
      fail: [`api repos/${REPO}/issues/1$`],
    });
    h.writeFindings([F1, F2], [K1, K2]);
    const r = h.run({ count: 2 });

    expect(r.status, r.stderr).toBe(0);
    expect(r.value('notified')).toEqual(['unverified']);
    // Nothing was lost: the findings were posted, just without comparing.
    expect(r.value('findings_lost')).toEqual(['no']);
    expect(r.stdout).toContain('Could not establish the previously recorded state');
    const body = h.read().issues[0].comments.at(-1)!.body;
    expect(body).toContain('Still degraded — **2** finding(s):');
    expect(body).toContain('The previously recorded state could not be established');
    // It still records the state it is posting, so the next run can compare.
    expect(body).toContain(marker(K1, K2));
  });

  it('posts in full when the issue reads but its comments do not', () => {
    const h = harness({
      issues: [issue({ body: marker(K1, K2) })],
      fail: [`comments`],
    });
    h.writeFindings([F1, F2], [K1, K2]);
    expect(h.run({ count: 2 }).value('notified')).toEqual(['unverified']);
  });

  it('reports an issue that predates the marker in full, then goes quiet once it has one', () => {
    const h = harness({ issues: [issue({ body: 'opened by the old step, no marker' })] });
    h.writeFindings([F1, F2], [K1, K2]);
    const first = h.run({ count: 2 });
    expect(first.value('notified')).toEqual(['first']);
    expect(first.value('findings_lost')).toEqual(['no']);
    expect(h.read().issues[0].comments.at(-1)!.body).toContain('Still degraded — **2** finding(s):');

    // The comment it just posted carries the marker; the next run may be quiet.
    h.writeFindings([F1, F2], [K1, K2]);
    expect(h.run({ count: 2 }).value('notified')).toEqual(['none']);
  });

  it('does not let a stranger silence it with a pasted marker', () => {
    const h = harness({
      issues: [
        issue({
          body: 'no marker here',
          comments: [comment({ user: { login: 'not-the-bot' }, body: marker(K1, K2) })],
        }),
      ],
    });
    h.writeFindings([F1, F2], [K1, K2]);
    const r = h.run({ count: 2 });
    expect(r.value('notified')).toEqual(['first']);
    expect(r.stdout).not.toContain('Not commenting');
  });

  it('does not suppress on keys that are out of step with the findings', () => {
    const h = harness({ issues: [issue({ body: marker(K1, K2) })] });
    h.writeFindings([F1, F2, F3], [K1, K2]);
    const r = h.run({ count: 3 });

    expect(r.value('notified')).toEqual(['unverified']);
    expect(r.value('findings_lost')).toEqual(['no']);
    expect(r.stdout).toContain('finding-keys.txt is out of step with findings.txt (count 3)');
    // Without trusted identities it must not write a marker it would later
    // believe: the next run has to post in full again, not go quiet.
    expect(h.read().issues[0].comments.at(-1)!.body).not.toContain('watchdog-state');
  });
});

describe('watchdog issue: the check-in signal (#587)', () => {
  it('marks findings lost, and exits red, when the issue lookup fails with findings to record', () => {
    const h = harness({ fail: ['issue list'] });
    h.writeFindings([F1], [K1]);
    const r = h.run({ count: 1 });

    expect(r.status).toBe(1);
    expect(r.value('findings_lost')).toEqual(['yes']);
    expect(r.value('notified')).toEqual(['none']);
    expect(r.stdout).toContain('findings were NOT recorded');
    expect(h.read().issues).toHaveLength(0);
  });

  it('refuses to close anything on a failed lookup, and loses nothing when there was nothing to lose', () => {
    const h = harness({ issues: [issue()], fail: ['issue list'] });
    h.writeFindings([], []);
    const r = h.run({ count: 0 });

    expect(r.status).toBe(1);
    expect(r.value('findings_lost')).toEqual(['no']);
    expect(h.read().issues[0].state).toBe('open');
    expect(h.read().log).not.toContain('issue close');
  });

  it('marks findings lost when the issue cannot be created', () => {
    const h = harness({ fail: ['issue create'] });
    h.writeFindings([F1], [K1]);
    const r = h.run({ count: 1 });
    expect(r.status).toBe(1);
    expect(r.value('findings_lost')).toEqual(['yes']);
  });

  it('marks findings lost when the comment cannot be posted', () => {
    const h = harness({ issues: [issue()], fail: ['issue comment'] });
    h.writeFindings([F1], [K1]);
    const r = h.run({ count: 1 });
    expect(r.status).toBe(1);
    expect(r.value('findings_lost')).toEqual(['yes']);
  });

  it('writes each output exactly once on every exit path', () => {
    const cases = [
      harness(),
      harness({ issues: [issue({ body: marker(K1) })] }),
      harness({ fail: ['issue list'] }),
      harness({ fail: ['issue create'] }),
    ];
    for (const h of cases) {
      h.writeFindings([F1], [K1]);
      const r = h.run({ count: 1 });
      expect(r.value('findings_lost')).toHaveLength(1);
      expect(r.value('notified')).toHaveLength(1);
    }
  });
});

describe('watchdog issue: resolution', () => {
  it('closes the issue when findings reach zero', () => {
    const h = harness({ issues: [issue({ body: marker(K1) })] });
    h.writeFindings([], []);
    const r = h.run({ count: 0 });

    expect(r.status, r.stderr).toBe(0);
    expect(r.value('notified')).toEqual(['closed']);
    expect(r.value('findings_lost')).toEqual(['no']);
    expect(h.read().issues[0].state).toBe('closed');
    expect(h.read().issues[0].comments.at(-1)!.body).toContain('Monitoring healthy again');
  });

  it('fails the step but does not claim a loss when the close fails', () => {
    const h = harness({ issues: [issue()], fail: ['issue close'] });
    h.writeFindings([], []);
    const r = h.run({ count: 0 });
    expect(r.status).toBe(1);
    expect(r.value('findings_lost')).toEqual(['no']);
  });

  it('does nothing when there are no findings and no issue', () => {
    const h = harness();
    h.writeFindings([], []);
    const r = h.run({ count: 0 });
    expect(r.status).toBe(0);
    expect(r.value('notified')).toEqual(['none']);
    expect(h.read().log).toEqual(['issue list']);
  });
});

describe('watchdog issue: the lookup', () => {
  it('finds the watchdog issue behind more than the gh default of 30 open issues', () => {
    const noise = Array.from({ length: 40 }, (_, i) => issue({ number: i + 1, title: `monitoring: unrelated ${i}` }));
    const h = harness({ issues: [...noise, issue({ number: 99, body: marker(K1) })] });
    h.writeFindings([F1], [K1]);
    const r = h.run({ count: 1 });
    expect(r.value('notified')).toEqual(['none']);
    expect(h.read().issues).toHaveLength(41);
  });
});

describe('watchdog issue: workflow wiring', () => {
  const yml = () => readFileSync(WORKFLOW, 'utf8');

  it('runs both scripts from files rather than inline bodies', () => {
    expect(yml()).toContain('run: bash .github/scripts/watchdog-issue.sh');
    expect(yml()).toContain('run: bash .github/scripts/watchdog-checkin.sh');
    expect(yml()).not.toContain('TITLE="🐕 Monitoring watchdog');
  });

  it('passes the issue step the finding count and the reminder threshold', () => {
    const y = yml();
    expect(y).toContain('id: issue');
    expect(y).toContain('FINDING_COUNT: ${{ steps.check.outputs.count }}');
    expect(y).toContain("REMINDER_HOURS: '23'");
  });

  it('gives the check-in step the issue outcome, and keeps it running after a failed issue step', () => {
    const y = yml();
    expect(y).toContain('FINDINGS_LOST: ${{ steps.issue.outputs.findings_lost }}');
    expect(y).toContain('ISSUE_OUTCOME: ${{ steps.issue.outcome }}');
    // `steps.check.outcome == 'success'` alone is skipped once the job fails;
    // that would withhold the Upptime relay and email a false alarm.
    expect(y).toContain("if: ${{ !cancelled() && steps.check.outcome == 'success' }}");
  });
});
