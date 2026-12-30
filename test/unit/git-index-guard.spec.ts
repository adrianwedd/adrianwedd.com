// scripts/git-hooks/reference-transaction, run by real git in a disposable repo (#905).
//
// The failure: a shell exports GIT_INDEX_FILE for some scratch work and later
// merges or switches. Files, HEAD and the scratch index move; the real index
// does not. Checks run in that shell read the scratch index and see nothing.
// So every assertion here reads the real index with the export removed, and the
// first two tests show the failure happening without the hook.
import { describe, it, expect, afterAll, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, chmodSync } from 'node:fs';
import { join, resolve } from 'node:path';

vi.setConfig({ testTimeout: 30_000 });

const ROOT = resolve(__dirname, '../..');
const HOOK = join(ROOT, 'scripts/git-hooks/reference-transaction');
mkdirSync(join(ROOT, 'tmp'), { recursive: true });
const WORK = mkdtempSync(join(ROOT, 'tmp/index-guard-'));
afterAll(() => rmSync(WORK, { recursive: true, force: true }));

// The suite may itself be started from a shell with the export this guards against.
const clean = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_')));

function repo({ hook = true } = {}) {
  const dir = mkdtempSync(join(WORK, 'r-'));
  const run = (cmd: string, env: Record<string, string> = {}) => {
    const r = spawnSync('sh', ['-c', cmd], {
      cwd: dir,
      encoding: 'utf8',
      env: {
        ...clean,
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_AUTHOR_NAME: 't',
        GIT_AUTHOR_EMAIL: 't@example.invalid',
        GIT_COMMITTER_NAME: 't',
        GIT_COMMITTER_EMAIL: 't@example.invalid',
        ...env,
      },
    });
    return { code: r.status, out: r.stdout.trim(), err: r.stderr };
  };
  const ok = (cmd: string) => {
    const r = run(cmd);
    if (r.code !== 0) throw new Error(`${cmd}\n${r.err}`);
    return r.out;
  };
  ok(`git init -q -b main
    echo one > essay; echo keep > notes; echo old > retired; git add essay notes retired; git commit -qm base
    git switch -q -c incoming
    echo two > essay; echo new > added; git rm -q retired; git add essay added; git commit -qm incoming
    git switch -q main; echo 'local edit' >> notes; echo mine > untracked`);
  const scratch = join(dir, '.git/scratch-index');
  ok(
    `GIT_INDEX_FILE='${scratch}' git read-tree HEAD && GIT_INDEX_FILE='${scratch}' git update-index -q --refresh || true`,
  );
  if (hook) {
    copyFileSync(HOOK, join(dir, '.git/hooks/reference-transaction'));
    chmodSync(join(dir, '.git/hooks/reference-transaction'), 0o755);
  }
  return {
    ok,
    run,
    exported: (cmd: string, index = scratch) => run(cmd, { GIT_INDEX_FILE: index }),
    head: () => ok('git symbolic-ref -q --short HEAD || git rev-parse HEAD'),
    subject: () => ok('git log -1 --format=%s'),
    staged: () => ok('git diff --cached --name-status'),
    read: (f: string) => readFileSync(join(dir, f), 'utf8'),
    write: (f: string, s: string) => writeFileSync(join(dir, f), s, { mode: 0o755 }),
    dir,
  };
}

describe('without the hook: the #905 failure', () => {
  it.each([
    ['fast-forward merge', 'git merge --ff-only incoming'],
    ['branch switch', 'git switch incoming'],
  ])('%s leaves a staged reversal the exporting shell cannot see', (_, cmd) => {
    const r = repo({ hook: false });
    expect(r.exported(cmd).code).toBe(0);
    expect(r.subject()).toBe('incoming');
    expect(r.exported('git diff --cached --name-status').out).toBe('');
    expect(r.staged()).toBe('D\tadded\nM\tessay\nA\tretired');
  });
});

describe('with the hook: moving HEAD under a scratch index is refused', () => {
  it.each([
    ['fast-forward merge', 'git merge --ff-only incoming'],
    ['true merge', 'git merge --no-ff -m m incoming'],
    ['pull', 'git pull -q --ff-only . incoming'],
    ['commit', 'git commit --allow-empty -m c'],
    ['update-ref on the current branch', 'git update-ref refs/heads/main incoming'],
  ])('%s changes nothing', (_, cmd) => {
    const r = repo();
    const res = r.exported(cmd);
    expect(res.code).not.toBe(0);
    expect(res.err).toContain('refused: GIT_INDEX_FILE is');
    expect([r.head(), r.subject(), r.staged()]).toEqual(['main', 'base', '']);
    expect(r.ok('git status --porcelain')).toBe('M notes\n?? untracked');
  });

  it('catches a relative path and a command run from a subdirectory', () => {
    const r = repo();
    expect(r.exported('git merge --ff-only incoming', '.git/scratch-index').code).not.toBe(0);
    expect(r.exported('mkdir sub && cd sub && git merge --ff-only incoming').code).not.toBe(0);
    expect([r.subject(), r.staged()]).toEqual(['base', '']);
  });

  it('catches a hard link to the real index, which stops being it on the first write', () => {
    const r = repo();
    r.ok('ln .git/index .git/hard-link');
    expect(r.exported('git merge --ff-only incoming', join(r.dir, '.git/hard-link')).code).not.toBe(0);
    expect([r.subject(), r.staged()]).toEqual(['base', '']);
    expect(r.ok('git status --porcelain')).toBe('M notes\n?? untracked');
  });

  it.each([
    ['reset --hard', 'git reset --hard incoming'],
    ['cherry-pick', 'git cherry-pick incoming'],
    ['checkout -B', 'git checkout -B main incoming'],
  ])('%s has written files already, and the message says to look', (_, cmd) => {
    const r = repo();
    const res = r.exported(cmd);
    expect(res.code).not.toBe(0);
    expect([r.head(), r.subject(), r.staged()]).toEqual(['main', 'base', '']);
    expect(r.read('essay')).toBe('two\n');
    expect(res.err).toContain('then check git status before repeating');
    expect(res.err).not.toContain('read-tree');
  });

  it.each([
    ['on a branch', 'true'],
    ['on a detached HEAD', 'git switch -q --detach'],
  ])('a commit %s never prints the switch recovery, which would discard its changes', (_, setup) => {
    const r = repo();
    r.ok(setup);
    const res = r.exported('git commit -qam c');
    expect(res.code).not.toBe(0);
    expect(res.err).toContain('refused: GIT_INDEX_FILE is');
    expect(res.err).not.toContain('read-tree');
    expect([r.subject(), r.staged(), r.read('notes')]).toEqual(['base', '', 'keep\nlocal edit\n']);
  });

  it.each([
    ['branch', 'git switch incoming'],
    ['detached', 'git checkout -q --detach incoming'],
  ])('%s switch keeps HEAD, and the printed command restores the files', (_, cmd) => {
    const r = repo();
    const res = r.exported(cmd);
    expect(res.code).not.toBe(0);
    expect([r.head(), r.subject(), r.staged()]).toEqual(['main', 'base', '']);

    const undo = res.err.match(/^ {2}(git read-tree .*)$/m)?.[1] ?? 'false';
    expect(r.exported(undo).code).toBe(0);
    expect(r.ok('git status --porcelain')).toBe('M notes\n?? untracked');

    r.ok(cmd);
    expect([r.subject(), r.staged(), r.read('notes')]).toEqual(['incoming', '', 'keep\nlocal edit\n']);
  });
});

it('prints a safe recovery command for a branch name containing shell syntax', () => {
  const r = repo();
  r.ok("git branch 'x;touch${IFS}pwned' incoming");
  const undo = r.exported("git switch 'x;touch${IFS}pwned'").err.match(/^ {2}(git read-tree .*)$/m)?.[1];
  expect(undo).toBe(`git read-tree -m -u ${r.ok('git rev-parse incoming')} HEAD`);
});

describe('with the hook: legitimate work still runs', () => {
  it('builds a commit on another branch from a scratch index', () => {
    const r = repo();
    const res = r.exported(`set -e
      h=$(echo draft | git hash-object -w --stdin)
      git update-index --add --cacheinfo 100644 $h draft
      git update-ref refs/heads/other $(git commit-tree $(git write-tree) -p HEAD -m draft)
      git fetch -q . incoming:refs/remotes/o/incoming
      git show other:draft`);
    expect(res).toMatchObject({ code: 0, out: 'draft' });
    expect([r.subject(), r.staged()]).toEqual(['base', '']);
  });

  it.each([
    'git merge --ff-only incoming',
    'git switch incoming',
    'git commit -qam all',
    'git commit -qm path notes',
    'yes | git commit -qp -m hunk',
    'git stash -q && git stash pop -q',
    'git rebase -q --autostash incoming',
    'GIT_INDEX_FILE=.git/index git merge --ff-only incoming',
    'GIT_INDEX_FILE="$PWD/.git/index" git switch incoming',
  ])('%s', (cmd) => {
    const r = repo();
    expect(r.run(cmd)).toMatchObject({ code: 0 });
    expect(r.staged()).toBe('');
  });

  it('allows a commit when git hands its own index to a pre-commit hook', () => {
    const r = repo();
    r.write('.git/hooks/pre-commit', '#!/bin/sh\ntest -n "$GIT_INDEX_FILE" && git update-ref ORIG_HEAD HEAD\n');
    expect(r.run('git add notes && git commit -qm hooked')).toMatchObject({ code: 0 });
    expect(r.subject()).toBe('hooked');
  });

  it('accepts the real index reached through a symlinked directory', () => {
    const r = repo();
    r.ok('ln -s "$PWD" ../alias-$(basename "$PWD")');
    const alias = join(r.dir, `../alias-${r.dir.split('/').at(-1)}`, '.git/index');
    expect(r.exported('git merge -q --ff-only incoming', alias).code).toBe(0);
    expect([r.subject(), r.staged()]).toEqual(['incoming', '']);
  });

  it('treats a linked worktree as having its own index', () => {
    const r = repo();
    r.ok('git worktree add -q linked incoming && cd linked && git commit -q --allow-empty -m linked');
    expect(r.ok('git log -1 --format=%s incoming')).toBe('linked');
  });
});
