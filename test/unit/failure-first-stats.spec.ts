import { describe, expect, it } from 'vitest';
import * as utils from '../../src/lib/utils';
import * as validation from '../../scripts/validate-content.js';
import { syncedStats } from '../../scripts/sync-failure-first-stats.mjs';

const canonical = {
  asOf: '2026-08-14',
  upstreamCommit: 'eb0f55da0b5b1b3d1ba7dcd596c93a3a6c73b6d3',
  upstreamArtifact: 'failurefirst/failure-first:site/src/data/stats.ts',
  benchmarkRunsCommit: 'eb0f55da0b5b1b3d1ba7dcd596c93a3a6c73b6d3',
  benchmarkRunsArtifact: 'failurefirst/failure-first:site/src/data/stats.ts',
  models: 277,
  prompts: 143545,
  techniques: 346,
  benchmarkRuns: 38729,
  gradedResults: 172469,
};

describe('Failure-First stat presentation', () => {
  it('derives exact and compact renderings from numeric facts', () => {
    expect(typeof utils.formatNumber).toBe('function');
    expect(typeof utils.formatCompactNumber).toBe('function');
    expect(utils.formatNumber?.(143545)).toBe('143,545');
    expect(utils.formatCompactNumber?.(143545)).toBe('144k');
    expect(utils.formatCompactNumber?.(172469)).toBe('172k');
  });
});

describe('Failure-First project integrity', () => {
  const validProject = `---
description: 'Adversarial evaluation framework: 277 models, 144k prompts, 346 techniques, 172k scored results.'
---

277 distinct models across the corpus. There are 143,545 prompts spanning 346 techniques.
The corpus includes 38,729 benchmark runs and 172,469 scored results.
`;

  it('accepts canonical values independent of prose punctuation and layout', () => {
    expect(typeof validation.validateFailureFirstProject).toBe('function');
    expect(validation.validateFailureFirstProject?.(validProject, canonical)).toEqual([]);
  });

  it('reports the field and expected rendering when a copied value drifts', () => {
    expect(typeof validation.validateFailureFirstProject).toBe('function');
    const stale = validProject.replace('143,545 prompts', '142,068 prompts');
    expect(validation.validateFailureFirstProject?.(stale, canonical)).toEqual([
      'body contains non-canonical prompts value 142,068 (expected 143,545)',
    ]);
  });

  it('accepts a project page that states no corpus counts at all', () => {
    const countless = `---
description: 'Adversarial research into what AI systems actually do when pushed beyond the happy path.'
---

Failure First maintains a large cross-model adversarial research corpus.
`;
    expect(validation.validateFailureFirstProject?.(countless, canonical)).toEqual([]);
  });

  it('still rejects a stale count on a page that otherwise states none', () => {
    const lone = `---
description: 'Adversarial research, 257 models.'
---

Body without counts.
`;
    expect(validation.validateFailureFirstProject?.(lone, canonical)).toEqual([
      'description contains non-canonical models value 257 (expected 277)',
    ]);
  });

  it('rejects stale metric copies even when the canonical rendering is also present', () => {
    const contradictory = `${validProject}\nEarlier draft: 142,068 prompts.`;
    expect(validation.validateFailureFirstProject?.(contradictory, canonical)).toEqual([
      'body contains non-canonical prompts value 142,068 (expected 143,545)',
    ]);
  });

  it('rejects a contradictory compact value in project frontmatter', () => {
    const contradictory = validProject.replace('144k prompts', '144k prompts (formerly 142k prompts)');
    expect(validation.validateFailureFirstProject?.(contradictory, canonical)).toEqual([
      'description contains non-canonical prompts value 142k (expected 144k)',
    ]);
  });
});

describe('Failure-First upstream comparison', () => {
  it('reports metric drift and the exact upstream revision consulted', () => {
    expect(typeof validation.compareFailureFirstStats).toBe('function');
    const local = { ...canonical, models: 258 };
    const upstream = {
      commit: canonical.upstreamCommit,
      committedAt: '2026-08-14T13:39:09Z',
      totals: {
        models_evaluated: 277,
        prompts: 143545,
        techniques: 346,
        results: 172469,
      },
    };

    expect(validation.compareFailureFirstStats?.(local, upstream)).toEqual([
      `models differs: local 258, upstream 277 (${canonical.upstreamCommit})`,
    ]);
  });

  it('rejects a stale pin and a synchronization date masquerading as evidence time', () => {
    const local = { ...canonical, asOf: '2026-05-06', upstreamCommit: 'old-revision' };
    const upstream = {
      commit: canonical.upstreamCommit,
      committedAt: '2026-08-14T13:39:09Z',
      totals: {
        models_evaluated: 277,
        prompts: 143545,
        techniques: 346,
        results: 172469,
      },
    };

    expect(validation.compareFailureFirstStats?.(local, upstream)).toEqual([
      `upstreamCommit differs: local old-revision, upstream ${canonical.upstreamCommit} (${canonical.upstreamCommit})`,
      `asOf differs: local 2026-05-06, upstream evidence date 2026-08-14 (${canonical.upstreamCommit})`,
    ]);
  });

  it('rejects disagreement with the pinned programme stats module', () => {
    const upstream = {
      commit: canonical.upstreamCommit,
      committedAt: '2026-08-14T13:39:09Z',
      totals: { models_evaluated: 277, prompts: 143545, techniques: 346, results: 172469 },
      statsCommit: canonical.benchmarkRunsCommit,
      statsTotals: { models: 277, prompts: 143545, techniques: 346, runs: 38730, results: 172469 },
    };
    expect(validation.compareFailureFirstStats?.(canonical, upstream)).toEqual([
      `benchmarkRuns differs: local 38729, upstream 38730 (${canonical.benchmarkRunsCommit})`,
    ]);
  });

  it('rejects provenance labels that do not identify the consulted artifacts', () => {
    const upstream = {
      commit: canonical.upstreamCommit,
      committedAt: '2026-08-14T13:39:09Z',
      artifact: canonical.upstreamArtifact,
      totals: { models_evaluated: 277, prompts: 143545, techniques: 346, results: 172469 },
    };
    expect(validation.compareFailureFirstStats?.({ ...canonical, upstreamArtifact: 'wrong:path' }, upstream)).toEqual([
      `upstreamArtifact differs: local wrong:path, consulted ${canonical.upstreamArtifact} (${canonical.upstreamCommit})`,
    ]);
  });
});

describe('Failure-First snapshot synchronisation', () => {
  const coherent = {
    commit: canonical.upstreamCommit,
    committedAt: '2026-08-14T13:39:09Z',
    artifact: canonical.upstreamArtifact,
    totals: { models_evaluated: 277, prompts: 143545, techniques: 346, results: 172469 },
    statsCommit: canonical.benchmarkRunsCommit,
    statsArtifact: canonical.benchmarkRunsArtifact,
    statsTotals: { models: 277, prompts: 143545, techniques: 346, runs: 38729, results: 172469 },
  };

  it('records the evidence date and both artifact pins alongside the counts', () => {
    expect(syncedStats(coherent)).toEqual({
      asOf: '2026-08-14',
      upstreamCommit: coherent.commit,
      upstreamArtifact: coherent.artifact,
      benchmarkRunsCommit: coherent.statsCommit,
      benchmarkRunsArtifact: coherent.statsArtifact,
      models: 277,
      prompts: 143545,
      techniques: 346,
      benchmarkRuns: 38729,
      gradedResults: 172469,
    });
  });

  it('produces a snapshot that satisfies the integrity check when the pins agree', () => {
    expect(validation.compareFailureFirstStats?.(syncedStats(coherent), coherent)).toEqual([]);
  });

  it('detects a stale snapshot against the single public stats authority', () => {
    const divergent = {
      ...coherent,
      statsTotals: { models: 258, prompts: 142307, techniques: 346, runs: 38729, results: 140794 },
    };
    expect(validation.compareFailureFirstStats?.(syncedStats(divergent), divergent)).toEqual([
      `models differs: local 277, upstream 258 (${canonical.benchmarkRunsCommit})`,
      `prompts differs: local 143545, upstream 142307 (${canonical.benchmarkRunsCommit})`,
      `gradedResults differs: local 172469, upstream 140794 (${canonical.benchmarkRunsCommit})`,
    ]);
  });
});
