// scripts/content-pipeline.sh, discovery step, run for real against a stand-in for
// the bibliography tool. That tool prints a warning for a failed OpenAlex query and
// exits 0, so the script has to tell "nothing found" from "could not look".
import { describe, it, expect, afterAll, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

vi.setConfig({ testTimeout: 30_000 });

const ROOT = resolve(__dirname, '../..');
mkdirSync(join(ROOT, 'tmp'), { recursive: true });
const WORK = mkdtempSync(join(ROOT, 'tmp/content-pipeline-'));
afterAll(() => rmSync(WORK, { recursive: true, force: true }));

// The script looks for the tool in a sibling repository.
const SITE = join(WORK, 'site');
const TOOLS = join(WORK, 'failure-first-embodied-ai/tools');
mkdirSync(join(SITE, 'scripts'), { recursive: true });
mkdirSync(TOOLS, { recursive: true });
for (const f of ['content-pipeline.sh', 'topics']) {
  cpSync(join(ROOT, 'scripts', f), join(SITE, 'scripts', f), { recursive: true });
}
// Stand-ins for PyYAML, which a runner may not have, and for the export step,
// which is not under test.
writeFileSync(join(WORK, 'yaml.py'), 'def safe_load(_): return {"queries": ["q"]}\n');
writeFileSync(join(SITE, 'scripts/export_astro.py'), '');

const PAPER = JSON.stringify({ title: 'A paper', cited_by_count: 1, publication_year: 2026, doi: '' });
const FAILED = "[warn] OpenAlex query failed: 'q': HTTPError: HTTP Error 429: Too Many Requests";

function discover({ papers, failures = 0 }: { papers: string[] | null; failures?: number }) {
  writeFileSync(
    join(TOOLS, 'build_top_cited_bibliography.py'),
    `import json, os, sys
out = sys.argv[sys.argv.index("--out-dir") + 1]
os.makedirs(out, exist_ok=True)
for _ in range(${failures}): print(${JSON.stringify(FAILED)}, file=sys.stderr)
papers = json.loads(${JSON.stringify(JSON.stringify(papers))})
if papers is not None: open(os.path.join(out, "works.jsonl"), "w").write("".join(p + "\\n" for p in papers))
`,
  );
  const r = spawnSync(
    'bash',
    [join(SITE, 'scripts/content-pipeline.sh'), '--topic', 'ai-security', '--dry-run', '--skip-research'],
    {
      encoding: 'utf8',
      env: { ...process.env, TMPDIR: WORK, PYTHONPATH: WORK },
    },
  );
  return { status: r.status, out: r.stdout + r.stderr };
}

describe('content pipeline discovery', () => {
  it.each([
    ['an empty result file', []],
    ['no result file', null],
  ])('fails when queries failed and left %s', (_, papers) => {
    const r = discover({ papers, failures: 3 });
    expect(r.status).toBe(1);
    expect(r.out).toContain('HTTP Error 429');
    expect(r.out).toContain('This is an outage, not an empty result');
  });

  it.each([
    ['an empty result file', []],
    ['no result file', null],
  ])('passes when every query worked and left %s', (_, papers) => {
    expect(discover({ papers }).status).toBe(0);
  });

  it('carries on with the papers it has, and says some queries failed', () => {
    const r = discover({ papers: [PAPER], failures: 1 });
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain('Some OpenAlex queries failed');
    expect(r.out).toContain('Discovered 1 papers');
  });
});
