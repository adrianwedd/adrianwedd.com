import { describe, it, expect } from 'vitest';
import {
  desiredBindings,
  liveBindings,
  desiredComparable,
  liveComparable,
  compareState,
  sha256,
  mainModuleBytes,
  unwrapDeploymentsResult,
  unwrapSchedulesResult,
} from '../../scripts/worker-drift.mjs';

describe('worker live-state normalisation', () => {
  it('maps the Wrangler config shapes used by this repo to Cloudflare binding shapes', () => {
    const config = {
      vars: { FOO: 'bar', EMPTY: '' },
      kv_namespaces: [{ binding: 'KV', id: 'kv-id' }],
      durable_objects: { bindings: [{ name: 'LOCK', class_name: 'Lock' }] },
      send_email: [{ name: 'MAIL', destination_address: 'a@example.com' }],
      ratelimits: [{ name: 'LIMIT', namespace_id: '1001', simple: { limit: 30, period: 60 } }],
      version_metadata: { binding: 'VERSION' },
    };
    expect(desiredBindings(config)).toEqual([
      { type: 'durable_object_namespace', name: 'LOCK', class_name: 'Lock' },
      { type: 'kv_namespace', name: 'KV', namespace_id: 'kv-id' },
      { type: 'plain_text', name: 'EMPTY', text: '' },
      { type: 'plain_text', name: 'FOO', text: 'bar' },
      {
        type: 'ratelimit',
        name: 'LIMIT',
        namespace_id: '1001',
        simple: { limit: 30, period: 60 },
      },
      { type: 'send_email', name: 'MAIL', destination_address: 'a@example.com' },
      { type: 'version_metadata', name: 'VERSION' },
    ]);
  });

  it('ignores secret values but refuses to erase unknown non-secret live bindings', () => {
    expect(
      liveBindings([
        { type: 'secret_text', name: 'SECRET' },
        { type: 'kv_namespace', name: 'KV', namespace_id: 'kv-id' },
        { type: 'future_binding', name: 'NEW', value: 1 },
      ]),
    ).toEqual([
      { type: 'future_binding', name: 'NEW', value: 1 },
      { type: 'kv_namespace', name: 'KV', namespace_id: 'kv-id' },
    ]);
  });

  it('normalises config and live schedules independent of ordering', () => {
    const desired = desiredComparable({
      compatibility_date: '2026-01-01',
      compatibility_flags: ['b', 'a'],
      triggers: { crons: ['23 * * * *', '1 2 * * *'] },
      observability: { enabled: true },
      migrations: [{ tag: 'v1', new_sqlite_classes: ['Lock'] }],
    });
    const live = liveComparable(
      {
        compatibility_date: '2026-01-01',
        compatibility_flags: ['a', 'b'],
        observability: { enabled: true },
        migration_tag: 'v1',
        bindings: [],
      },
      [{ cron: '1 2 * * *' }, { cron: '23 * * * *' }],
    );
    expect(desired).toEqual(live);
  });
});

describe('compareState', () => {
  const empty = {
    compatibility_date: null,
    compatibility_flags: [],
    bindings: [],
    migration_tag: null,
    observability_enabled: false,
    schedules: [],
  };

  it('passes identical code and state', () => {
    expect(
      compareState({
        desiredCode: Buffer.from('x'),
        liveCode: Buffer.from('x'),
        desired: empty,
        live: empty,
      }),
    ).toEqual([]);
  });

  it('reports bundle drift with stable hashes', () => {
    const diffs = compareState({
      desiredCode: Buffer.from('a'),
      liveCode: Buffer.from('b'),
      desired: empty,
      live: empty,
    });
    expect(diffs).toHaveLength(1);
    expect(diffs[0]).toContain(sha256(Buffer.from('a')).slice(0, 12));
    expect(diffs[0]).toContain(sha256(Buffer.from('b')).slice(0, 12));
  });

  it('reports configuration and cron drift independently', () => {
    const live = {
      ...empty,
      compatibility_date: '2026-01-01',
      schedules: ['0 * * * *'],
    };
    const diffs = compareState({
      desiredCode: Buffer.from('x'),
      liveCode: Buffer.from('x'),
      desired: empty,
      live,
    });
    expect(diffs.some((d) => d.startsWith('compatibility_date differs'))).toBe(true);
    expect(diffs.some((d) => d.startsWith('schedules differs'))).toBe(true);
  });
});

describe('Cloudflare API wrappers', () => {
  it('unwraps the response objects returned by deployments and schedules endpoints', () => {
    const deployments = [{ id: 'dep-1' }];
    const schedules = [{ cron: '23 * * * *' }];
    expect(unwrapDeploymentsResult({ deployments })).toBe(deployments);
    expect(unwrapSchedulesResult({ schedules })).toBe(schedules);
  });

  it('fails closed when either wrapper is missing its array', () => {
    expect(() => unwrapDeploymentsResult([])).toThrow(/deployments\[\]/);
    expect(() => unwrapSchedulesResult([])).toThrow(/schedules\[\]/);
  });
});

describe('mainModuleBytes', () => {
  it('reads the named ES module from a version response', () => {
    expect(
      mainModuleBytes({
        main_module: 'index.js',
        modules: [
          {
            name: 'index.js',
            content_base64: Buffer.from('export default 1').toString('base64'),
          },
        ],
      }).toString(),
    ).toBe('export default 1');
  });

  it('fails rather than comparing the wrong module', () => {
    expect(() => mainModuleBytes({ main_module: 'missing.js', modules: [] })).toThrow(
      /missing main module/,
    );
  });
});
