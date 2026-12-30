import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { evaluate, validateExceptions, repoAssumptionChecker, MAX_WINDOW_DAYS } from '../../scripts/audit-gate.mjs';

const root = resolve(import.meta.dirname, '../..');

const advisory = (id: string, severity = 'moderate') => ({
  source: 1,
  name: 'css-what',
  title: `title of ${id}`,
  url: `https://github.com/advisories/${id}`,
  severity,
  range: '<8.1.0',
});

// The shape npm 11 reports: the advisory on its package, dependents by name.
const audit = (over: Record<string, unknown> = {}) => ({
  auditReportVersion: 2,
  vulnerabilities: {
    'css-what': {
      name: 'css-what',
      severity: 'moderate',
      via: [advisory('GHSA-aaaa-aaaa-aaaa')],
      nodes: ['node_modules/css-what'],
    },
    'css-select': { name: 'css-select', severity: 'moderate', via: ['css-what'], nodes: ['node_modules/css-select'] },
    svgo: { name: 'svgo', severity: 'moderate', via: ['css-select', 'css-what'], nodes: ['node_modules/svgo'] },
    ...over,
  },
  metadata: { vulnerabilities: { total: 3 } },
});

const exception = (over: Record<string, unknown> = {}) => ({
  ids: ['GHSA-aaaa-aaaa-aaaa'],
  directory: '.',
  package: 'css-what',
  maxSeverity: 'moderate',
  nodes: ['node_modules/css-what'],
  dependents: ['css-select', 'svgo'],
  accepted: '2026-12-10',
  expires: '2027-03-10',
  issue: 877,
  rationale: 'No path supplies an attacker-chosen selector; see the tracking issue.',
  ...over,
});
const file = (...exceptions: unknown[]) => ({ version: 1, exceptions });
const run = (o: Record<string, unknown> = {}) =>
  evaluate({ audit: audit(), exceptions: file(exception()), directory: '.', today: '2026-12-10', ...o });

describe('audit gate', () => {
  it('passes a clean audit with no exceptions', () => {
    const r = evaluate({
      audit: { vulnerabilities: {}, metadata: { vulnerabilities: { total: 0 } } },
      exceptions: file(),
      today: '2026-12-10',
    });
    expect(r).toMatchObject({ ok: true, failures: [], accepted: [] });
  });

  it('passes an excepted advisory and keeps it visible', () => {
    const r = run();
    expect(r.ok).toBe(true);
    expect(r.accepted).toEqual([
      {
        id: 'GHSA-aaaa-aaaa-aaaa',
        package: 'css-what',
        severity: 'moderate',
        expires: '2027-03-10',
        days: 90,
        issue: 877,
      },
    ]);
  });

  it('fails any advisory with no exception, at any severity', () => {
    const r = run({ exceptions: file() });
    expect(r.ok).toBe(false);
    expect(r.failures).toEqual([
      'new advisory: GHSA-aaaa-aaaa-aaaa (css-what, moderate): title of GHSA-aaaa-aaaa-aaaa',
    ]);
  });

  it('fails a second advisory on an excepted package', () => {
    const r = run({
      audit: audit({
        'css-what': {
          via: [advisory('GHSA-aaaa-aaaa-aaaa'), advisory('GHSA-bbbb-bbbb-bbbb', 'low')],
          nodes: ['node_modules/css-what'],
        },
      }),
    });
    expect(r.ok).toBe(false);
    expect(r.failures.join()).toContain('new advisory: GHSA-bbbb-bbbb-bbbb');
  });

  it('fails an unrelated new advisory alongside an accepted one', () => {
    const r = run({
      audit: audit({
        glob: { via: [{ ...advisory('GHSA-cccc-cccc-cccc', 'high'), name: 'glob' }], nodes: ['node_modules/glob'] },
      }),
    });
    expect(r.ok).toBe(false);
    expect(r.failures).toHaveLength(1);
    expect(r.failures[0]).toContain('new advisory: GHSA-cccc-cccc-cccc (glob, high)');
    expect(r.accepted).toHaveLength(1);
  });

  it('fails the day after expiry and passes on the expiry date', () => {
    expect(run({ today: '2027-03-10' }).ok).toBe(true);
    const r = run({ today: '2027-03-11' });
    expect(r.ok).toBe(false);
    expect(r.failures).toEqual([
      'expired exception: GHSA-aaaa-aaaa-aaaa (css-what, moderate) expired 2027-03-10 (#877)',
    ]);
  });

  it('warns as expiry approaches', () => {
    const r = run({ today: '2027-03-01' });
    expect(r.ok).toBe(true);
    expect(r.warnings.join()).toContain('expires in 9 day(s)');
  });

  it('fails when the advisory is raised above the accepted severity', () => {
    const r = run({
      audit: audit({
        'css-what': { via: [advisory('GHSA-aaaa-aaaa-aaaa', 'high')], nodes: ['node_modules/css-what'] },
      }),
    });
    expect(r.ok).toBe(false);
    expect(r.failures[0]).toContain('severity raised');
  });

  it('fails when the vulnerable package appears at a new install path', () => {
    const r = run({
      audit: audit({
        'css-what': {
          via: [advisory('GHSA-aaaa-aaaa-aaaa')],
          nodes: ['node_modules/css-what', 'node_modules/cheerio/node_modules/css-what'],
        },
      }),
    });
    expect(r.ok).toBe(false);
    expect(r.failures[0]).toContain('now also installed at node_modules/cheerio/node_modules/css-what');
  });

  it('fails when a new package starts depending on the excepted advisory', () => {
    const r = run({ audit: audit({ cheerio: { via: ['css-select'], nodes: ['node_modules/cheerio'] } }) });
    expect(r.ok).toBe(false);
    expect(r.failures).toEqual([
      'expanded exposure: cheerio now depends on GHSA-aaaa-aaaa-aaaa (css-what, moderate), which the exception does not cover',
    ]);
  });

  it('does not apply an exception written for another directory', () => {
    const r = run({ directory: 'worker' });
    expect(r.ok).toBe(false);
    expect(r.failures[0]).toContain('new advisory');
  });

  it('fails when an assumption behind the exception no longer holds', () => {
    const r = run({
      exceptions: file(exception({ assumptions: [{ file: 'astro.config.mjs', absent: 'svgoOptimizer' }] })),
      checkAssumption: () => 'astro.config.mjs now contains "svgoOptimizer"',
    });
    expect(r.ok).toBe(false);
    expect(r.failures[0]).toContain('assumption no longer holds');
  });

  it('warns, without failing, about an exception that matches nothing', () => {
    const r = evaluate({
      audit: { vulnerabilities: {}, metadata: { vulnerabilities: { total: 0 } } },
      exceptions: file(exception()),
      today: '2026-12-10',
    });
    expect(r.ok).toBe(true);
    expect(r.warnings.join()).toContain('matches nothing');
  });

  it.each([
    ['an npm error', { error: { code: 'ENOTFOUND', summary: 'request failed' } }],
    ['no report', {}],
    ['a missing metadata block', { vulnerabilities: {} }],
    ['null', null],
  ])('fails on %s rather than reporting a clean audit', (_label, bad) => {
    const r = evaluate({ audit: bad, exceptions: file(), today: '2026-12-10' });
    expect(r.ok).toBe(false);
    expect(r.failures[0]).toContain('did not produce a report');
  });

  it('rejects exceptions with no expiry, an over-long window or no rationale', () => {
    expect(validateExceptions(file(exception({ expires: undefined })))[0]).toContain('YYYY-MM-DD');
    expect(validateExceptions(file(exception({ expires: '2027-12-10' })))[0]).toContain(
      `maximum is ${MAX_WINDOW_DAYS}`,
    );
    expect(validateExceptions(file(exception({ expires: '2026-12-01' })))[0]).toContain('after accepted');
    expect(validateExceptions(file(exception({ rationale: 'fine' })))[0]).toContain('rationale');
    expect(validateExceptions({ exceptions: [] })[0]).toContain('version');
    expect(run({ exceptions: file(exception({ expires: '2027-12-10' })) }).ok).toBe(false);
  });
});

describe('committed audit exceptions', () => {
  const committed = JSON.parse(readFileSync(resolve(root, '.github/audit-exceptions.json'), 'utf8'));

  it('are well formed', () => {
    expect(validateExceptions(committed)).toEqual([]);
  });

  it('rest on assumptions that hold in this repository', () => {
    const check = repoAssumptionChecker(root);
    // An empty list is the healthy state; an exception that states no assumption is not.
    for (const e of committed.exceptions as { package: string; assumptions?: Parameters<typeof check>[0][] }[]) {
      expect(e.assumptions?.length ?? 0, `${e.package} exception states no assumption`).toBeGreaterThan(0);
      expect(e.assumptions!.map(check)).toEqual(e.assumptions!.map(() => null));
    }
  });

  it('detects a violated assumption', () => {
    const check = repoAssumptionChecker(root);
    expect(check({ file: 'astro.config.mjs', absent: 'defineConfig' })).toContain('now contains');
    expect(check({ importersOf: 'node-html-parser', only: [] })).toContain('scripts/check-hero-images.mjs');
    expect(check({ file: 'no-such-file.mjs', absent: 'x' })).toContain('does not exist');
  });
});
