// .github/scripts/docs-only.sh, run against real shallow checkouts shaped like
// the ones Actions makes (#907). The old detection failed because its commits
// were missing, so each case fetches from an origin at a set depth instead of
// running in a full clone. Only the deployments API is faked.
import { describe, it, expect, afterAll, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

vi.setConfig({ testTimeout: 30_000 });

const ROOT = resolve(__dirname, '../..');
const SCRIPT = join(ROOT, '.github/scripts/docs-only.sh');
mkdirSync(join(ROOT, 'tmp'), { recursive: true });
const WORK = mkdtempSync(join(ROOT, 'tmp/docs-only-'));
afterAll(() => rmSync(WORK, { recursive: true, force: true }));

const BIN = join(WORK, 'bin');
mkdirSync(BIN);
// Answers with GitHub's response shape and applies the script's own --jq
// expression to it, so choosing the live deployment is tested too.
writeFileSync(
  join(BIN, 'gh'),
  `#!/bin/sh
[ -n "$FAKE_API_DOWN" ] && { echo "HTTP 503" >&2; exit 1; }
while [ $# -gt 0 ] && [ "$1" != --jq ]; do shift; done
printf '%s' "$FAKE_DEPLOYMENTS" | jq -r "$2"
`,
  { mode: 0o755 },
);
/** Deployments newest first, as [state, commit]. */
const deployments = (...list: [string, string | null][]) => ({
  FAKE_DEPLOYMENTS: JSON.stringify({
    data: { repository: { deployments: { nodes: list.map(([state, commitOid]) => ({ state, commitOid })) } } },
  }),
});
const NEVER_LIVE = 'b'.repeat(40);

const env = {
  ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT'))),
  PATH: `${BIN}:${process.env.PATH}`,
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 't',
  GIT_AUTHOR_EMAIL: 't@example.invalid',
  GIT_COMMITTER_NAME: 't',
  GIT_COMMITTER_EMAIL: 't@example.invalid',
};
const sh = (cwd: string, cmd: string) => {
  const r = spawnSync('sh', ['-ec', cmd], { cwd, encoding: 'utf8', env });
  if (r.status !== 0) throw new Error(`${cmd}\n${r.stderr}`);
  return r.stdout.trim();
};

const SOURCE = 'echo changed >> src/page.astro';
const DOCS = 'echo more >> docs/a.md; echo more >> README.md';
const MOVE = 'git mv src/page.astro docs/page.md';

/** An origin with one deployed commit on main. `commit` adds one and returns its sha. */
function origin() {
  const dir = mkdtempSync(join(WORK, 'origin-'));
  sh(
    dir,
    `git init -q -b main; git config uploadpack.allowAnySHA1InWant true
     mkdir src docs; seq 40 > src/page.astro; echo a > docs/a.md; echo r > README.md
     git add .; git commit -qm base`,
  );
  const commit = (cmd: string) => sh(dir, `${cmd}; git add .; git commit -qm c; git rev-parse HEAD`);
  return { dir, commit, live: sh(dir, 'git rev-parse HEAD') };
}

function decide(from: string, ref: string, depth: number, vars: Record<string, string>) {
  const dir = mkdtempSync(join(WORK, 'checkout-'));
  sh(
    dir,
    `git init -q; git remote add origin 'file://${from}'; git fetch -q --no-tags --depth=${depth} origin '${ref}'`,
  );
  sh(dir, 'git checkout -q --detach FETCH_HEAD');
  const output = join(dir, '.git/output');
  writeFileSync(output, '');
  const r = spawnSync(SCRIPT, {
    cwd: dir,
    encoding: 'utf8',
    env: { ...env, GITHUB_OUTPUT: output, GITHUB_REPOSITORY: 'o/r', ...vars },
  });
  expect(r.status, r.stderr).toBe(0);
  return { result: readFileSync(output, 'utf8').trim(), log: r.stdout };
}

describe('pull requests', () => {
  // GitHub checks out a test merge of the head into the base branch.
  function pullRequest(change: string[], { depth = 2, headSha = '', baseMoves = '' } = {}) {
    const o = origin();
    sh(o.dir, 'git switch -q -c topic');
    const head = change.map(o.commit).pop() as string;
    sh(o.dir, 'git switch -q main');
    if (baseMoves) o.commit(baseMoves);
    sh(o.dir, 'git switch -q --detach; git merge -q --no-ff -m merge topic; git update-ref refs/pull/1/merge HEAD');
    return decide(o.dir, 'refs/pull/1/merge', depth, {
      EVENT_NAME: 'pull_request',
      PR_HEAD_SHA: headSha || head,
    });
  }

  it.each([
    ['docs only', [DOCS], 'true'],
    ['docs only, several commits', [DOCS, DOCS], 'true'],
    ['source only', [SOURCE], 'false'],
    ['docs and source', [`${DOCS}; ${SOURCE}`], 'false'],
    ['source moved into docs', [MOVE], 'false'],
    ['docs moved into source', ['git mv docs/a.md src/a.md'], 'false'],
    ['source deleted', ['git rm -q src/page.astro'], 'false'],
    ['a file merely named like docs', ['echo x > docs-page.astro'], 'false'],
    ['a docs folder inside source', ['mkdir src/docs; echo x > src/docs/x.astro'], 'false'],
    ['CHANGELOG.md, which the site renders', ['echo x > CHANGELOG.md'], 'false'],
    ['a non-ASCII source name', ['echo x > "src/é.astro"'], 'false'],
  ])('%s', (_, change, expected) => {
    expect(pullRequest(change).result).toBe(`docs_only=${expected}`);
  });

  it('ignores source that landed on the base branch meanwhile', () => {
    expect(pullRequest([DOCS], { baseMoves: SOURCE }).result).toBe('docs_only=true');
  });

  it('builds when the parents were not fetched, as in #907', () => {
    const r = pullRequest([DOCS], { depth: 1 });
    expect(r.result).toBe('docs_only=false');
    expect(r.log).toContain('parents were not fetched');
  });

  it("builds when the checkout is not this head's test merge", () => {
    expect(pullRequest([DOCS], { headSha: '0'.repeat(40) }).result).toBe('docs_only=false');
  });
});

describe('pushes', () => {
  function push(change: string[], vars: Record<string, string> = {}) {
    const o = origin();
    change.forEach(o.commit);
    return decide(o.dir, 'main', 2, { EVENT_NAME: 'push', ...deployments(['ACTIVE', o.live]), ...vars });
  }

  it.each([
    ['docs only', [DOCS], 'true'],
    ['docs only, deeper than the checkout', [DOCS, DOCS, DOCS, DOCS], 'true'],
    ['source first, docs last', [SOURCE, DOCS, DOCS, DOCS], 'false'],
    ['source moved into docs', [MOVE], 'false'],
    ['source moved into docs, then edited', [MOVE, 'echo x >> docs/page.md', DOCS], 'false'],
    ['nothing since the live commit (a re-run)', [], 'false'],
  ])('%s', (_, change, expected) => {
    expect(push(change).result).toBe(`docs_only=${expected}`);
  });

  it('builds when an earlier source push never went live', () => {
    // Its deploy failed or was superseded, so `live` is still the commit before it
    // even though this push added documentation alone.
    const o = origin();
    o.commit(SOURCE);
    o.commit(DOCS);
    const r = decide(o.dir, 'main', 2, { EVENT_NAME: 'push', ...deployments(['ACTIVE', o.live]) });
    expect(r.result).toBe('docs_only=false');
    expect(r.log).toContain('src/page.astro');
  });

  it.each([
    ['the deployments API is down', { FAKE_API_DOWN: '1' }, 'could not read the live deployment'],
    ['nothing is deployed', deployments(), 'no single live deployment found'],
    ['no deployment is live', deployments(['FAILURE', NEVER_LIVE]), 'no single live deployment found'],
    ['the live deployment has no commit', deployments(['ACTIVE', null]), 'no single live deployment found'],
    ['the API returns something else', { FAKE_DEPLOYMENTS: '{"data":null}' }, 'could not read the live deployment'],
    ['the live commit cannot be fetched', deployments(['ACTIVE', NEVER_LIVE]), 'could not fetch the live commit'],
  ])('builds when %s', (_, vars, reason) => {
    const r = push([DOCS], vars);
    expect(r.result).toBe('docs_only=false');
    expect(r.log).toContain(reason);
  });
});

describe('choosing the live deployment', () => {
  // Source, then docs. Only the older commit shows that source is unpublished.
  function push(list: (older: string, newer: string) => [string, string][]) {
    const o = origin();
    const newer = o.commit(SOURCE);
    o.commit(DOCS);
    return decide(o.dir, 'main', 2, { EVENT_NAME: 'push', ...deployments(...list(o.live, newer)) });
  }

  it('skips past newer deployments that are not live', () => {
    const r = push((older, newer) => [
      ['FAILURE', newer],
      ['ACTIVE', older],
      ['INACTIVE', older],
    ]);
    expect(r.result).toBe('docs_only=false');
    expect(r.log).toContain('src/page.astro');
  });

  it('accepts the same commit deployed twice', () => {
    const r = push((_, newer) => [
      ['ACTIVE', newer],
      ['ACTIVE', newer],
    ]);
    expect(r.result).toBe('docs_only=true');
  });

  it.each([['newer first'], ['older first']])('builds when two commits are marked live, %s', (order) => {
    const r = push((older, newer) =>
      order === 'newer first'
        ? [
            ['ACTIVE', newer],
            ['ACTIVE', older],
          ]
        : [
            ['ACTIVE', older],
            ['ACTIVE', newer],
          ],
    );
    expect(r.result).toBe('docs_only=false');
    expect(r.log).toContain('no single live deployment found');
  });
});

it('always builds a manual run', () => {
  const o = origin();
  o.commit(DOCS);
  const r = decide(o.dir, 'main', 2, { EVENT_NAME: 'workflow_dispatch', ...deployments(['ACTIVE', o.live]) });
  expect(r.result).toBe('docs_only=false');
});
