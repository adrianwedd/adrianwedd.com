import { describe, it, expect } from 'vitest';
import {
  extractDeployMessage,
  currentVersionId,
  latestDeployment,
  snapshot,
} from '../../scripts/wrangler-deployments.mjs';

const sample = [
  { annotations: { 'workers/message': 'gitsha:aaa' }, versions: [{ version_id: 'v-old', percentage: 100 }] },
  {
    annotations: { 'workers/message': 'gitsha:bbb1111111111111111111111111111111111111' },
    versions: [
      { version_id: 'v-new', percentage: 100 },
      { version_id: 'v-canary', percentage: 0 },
    ],
  },
];

describe('extractDeployMessage', () => {
  it('reads the newest deployment message (last element)', () => {
    expect(extractDeployMessage(sample)).toBe('gitsha:bbb1111111111111111111111111111111111111');
  });
  it('returns empty string when there is no message', () => {
    expect(extractDeployMessage([{ versions: [] }])).toBe('');
    expect(extractDeployMessage([])).toBe('');
  });
});

describe('currentVersionId', () => {
  it('picks the 100%-traffic version of the newest deployment', () => {
    expect(currentVersionId(sample)).toBe('v-new');
  });
  it('falls back to the last version when none is at 100%', () => {
    expect(
      currentVersionId([
        {
          versions: [
            { version_id: 'a', percentage: 50 },
            { version_id: 'b', percentage: 50 },
          ],
        },
      ]),
    ).toBe('b');
  });
  it('returns null when there are no versions', () => {
    expect(currentVersionId([{ versions: [] }])).toBeNull();
    expect(currentVersionId([])).toBeNull();
  });
});

describe('latestDeployment', () => {
  const older = { id: 'd1', created_on: '2026-11-12T12:48:09.000Z', versions: [] };
  const newer = { id: 'd2', created_on: '2026-12-11T01:00:00.000Z', versions: [] };
  it('goes by created_on, whichever way the array is ordered', () => {
    expect(latestDeployment([older, newer])?.id).toBe('d2');
    expect(latestDeployment([newer, older])?.id).toBe('d2');
  });
  it('falls back to the last element when timestamps are missing', () => {
    expect(latestDeployment([{ id: 'a' }, { id: 'b' }])?.id).toBe('b');
  });
  it('returns null for an empty or non-array listing', () => {
    expect(latestDeployment([])).toBeNull();
    expect(latestDeployment(undefined)).toBeNull();
  });
});

describe('snapshot', () => {
  const one = (extra = {}) => ({
    id: 'dep-1',
    created_on: '2026-12-11T01:00:00.000Z',
    annotations: { 'workers/message': 'gitsha:abc1234' },
    versions: [{ version_id: 'v1', percentage: 100 }],
    ...extra,
  });
  it('takes deployment, version and message from the same entry', () => {
    expect(snapshot([one()])).toEqual({
      ok: true,
      deploymentId: 'dep-1',
      versionId: 'v1',
      message: 'gitsha:abc1234',
    });
  });
  it('refuses a traffic split rather than naming one side of it', () => {
    const split = one({
      versions: [
        { version_id: 'a', percentage: 50 },
        { version_id: 'b', percentage: 50 },
      ],
    });
    expect(snapshot([split]).ok).toBe(false);
    const canary = one({
      versions: [
        { version_id: 'a', percentage: 100 },
        { version_id: 'b', percentage: 0 },
      ],
    });
    expect(snapshot([canary]).ok).toBe(false);
  });
  it('refuses an empty listing and a deployment with no versions', () => {
    expect(snapshot([]).ok).toBe(false);
    expect(snapshot([one({ versions: [] })]).ok).toBe(false);
  });
  it('flattens a multi-line message to one line', () => {
    const s = snapshot([one({ annotations: { 'workers/message': 'a\n::error::forged\tb' } })]);
    expect(s.message).toBe('a ::error::forged b');
  });
  it('reports an empty message as empty, not missing', () => {
    expect(snapshot([one({ annotations: {} })])).toMatchObject({ ok: true, message: '' });
  });
});
