import { describe, it, expect } from 'vitest';
import { WORKERS, selectTargets } from '../../scripts/worker-targets.mjs';

describe('selectTargets', () => {
  it('dispatch "all" returns every worker', () => {
    expect(
      selectTargets({ dispatchTarget: 'all' })
        .map((w) => w.key)
        .sort(),
    ).toEqual(['csp', 'links', 'mta-sts', 'social']);
  });
  it('dispatch of a single worker returns just that one', () => {
    expect(selectTargets({ dispatchTarget: 'csp' })).toEqual([WORKERS.csp]);
  });
  it('push maps changed files to their worker dirs', () => {
    expect(selectTargets({ changedFiles: ['worker-csp/src/index.ts', 'README.md'] }).map((w) => w.key)).toEqual([
      'csp',
    ]);
  });
  it('push matches the dir prefix but not a lookalike sibling', () => {
    expect(selectTargets({ changedFiles: ['worker/src/index.ts'] }).map((w) => w.key)).toEqual(['social']);
  });
  it('push with no worker changes returns nothing', () => {
    expect(selectTargets({ changedFiles: ['src/pages/index.astro'] })).toEqual([]);
  });
  it('registers the links worker and per-target toolchains', () => {
    expect(WORKERS.links.dir).toBe('worker-links');
    expect(WORKERS.links.toolDir).toBe('worker-links');
    expect(WORKERS.csp.toolDir).toBe('worker-csp');
    expect(WORKERS.social.toolDir).toBe('worker');
  });
  it('mta-sts is package-less and deliberately borrows the social Wrangler toolchain', () => {
    expect(WORKERS['mta-sts'].hasPkg).toBe(false);
    expect(WORKERS['mta-sts'].toolDir).toBe('worker');
    expect(WORKERS.social.hasPkg).toBe(true);
  });
});
