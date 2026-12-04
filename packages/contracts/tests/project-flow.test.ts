import { describe, expect, it } from 'vitest';
import { normalizePrototypeStateReference, normalizePrototypeTabStates, prototypeStateId } from '../src/api/project-flow.js';

describe('shared prototype state identity', () => {
  it('revives open tab addresses without forged IDs, unknown fields, closed files or duplicates', () => {
    const valid = normalizePrototypeStateReference({ file: 'orders.html', state: 'confirm', viewport: { width: 960, height: 640 } });
    expect(normalizePrototypeTabStates([
      { ...valid, id: 'forged', origin: 'https://example.test', scope: 'secret' }, valid,
      { ...valid, file: 'closed.html' }, { ...valid, file: '../outside.html' },
      { ...valid, file: 'bad.html', state: 'invalid/state' }, { ...valid, file: 'size.html', viewport: { width: 960.5, height: 640 } },
      { ...valid, file: 'type.html', state: 1 }, null,
    ], ['orders.html', '../outside.html', 'bad.html', 'size.html', 'type.html'])).toEqual([valid]);
    expect(normalizePrototypeTabStates({}, ['orders.html'])).toEqual([]);
  });
  const reference = { file: 'pages/orders.html', state: null, viewport: { width: 1440, height: 900 } };
  it('keeps file, named state and viewport identities distinct and normalizes the default state', () => {
    expect(prototypeStateId(reference)).toBe(prototypeStateId({ ...reference, state: '   ' }));
    const ids = [reference, { ...reference, state: 'drawer-open' }, { ...reference, file: 'pages/other.html' }, { ...reference, viewport: { width: 900, height: 1440 } }].map(prototypeStateId);
    expect(new Set(ids).size).toBe(4);
    expect(normalizePrototypeStateReference({ ...reference, state: ' drawer-open ' }).state).toBe('drawer-open');
  });
  it.each(['../secret.html', '.git/config.html', 'pages/../other.html', '/pages/orders.html', 'pages/%2e%2e/secret.html', 'pages/orders.html?od-state=drawer', 'pages\\orders.html', 'pages/orders.js'])('rejects noncanonical file %s', file => {
    expect(() => prototypeStateId({ ...reference, file })).toThrow(RangeError);
  });
  it.each([NaN, Infinity, -1, 239, 3841, 900.5])('rejects invalid viewport dimension %s', width => {
    expect(() => prototypeStateId({ ...reference, viewport: { width, height: 900 } })).toThrow(RangeError);
  });
  it('rejects invalid states and owns a copied viewport', () => {
    expect(() => prototypeStateId({ ...reference, state: 'drawer&other=1' })).toThrow(RangeError);
    const normalized = normalizePrototypeStateReference(reference);
    reference.viewport.width = 1200;
    expect(normalized.viewport.width).toBe(1440);
  });
});
