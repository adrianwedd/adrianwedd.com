import { describe, it, expect } from 'vitest';
import * as entry from '../index';

// workerd treats every named export of the entry module as an entrypoint and
// accepts only a function (class) or an ExportedHandler (an object with handler
// methods). Anything else, such as a constant, stops `wrangler dev` from starting
// with "Incorrect type for map entry" (#864). A plain helper function does start,
// but it becomes a spurious entrypoint, so this guard rejects those too, on
// purpose: helpers belong in their own module. The tests run in Node, so they
// would never see the startup failure on their own; this test checks for it.
const HANDLER_METHODS = ['fetch', 'scheduled', 'queue', 'email', 'tail', 'trace'];

describe('worker entry module exports', () => {
  it('exports only entrypoint classes and handler objects', () => {
    const bad = Object.entries(entry)
      .filter(([name]) => name !== 'default')
      .filter(([, value]) => {
        // A Durable Object / entrypoint class is fine; a plain helper function is
        // rejected by policy (workerd would accept it as a spurious entrypoint).
        if (typeof value === 'function') return !/^class\b/.test(Function.prototype.toString.call(value));
        if (value && typeof value === 'object') {
          return !HANDLER_METHODS.some((m) => typeof (value as Record<string, unknown>)[m] === 'function');
        }
        return true;
      })
      .map(([name]) => name);
    expect(bad).toEqual([]);
  });

  it('default export is an ExportedHandler with fetch and scheduled', () => {
    expect(typeof entry.default.fetch).toBe('function');
    expect(typeof entry.default.scheduled).toBe('function');
  });
});
