import { describe, expect, it } from 'vitest';
import { normalizePrototypeStateReference } from '../../src/api/project-flow.js';
import { parseSpecSnapshotRefs, resolveSpecSnapshotNavigation, SPEC_SNAPSHOT_MAX_REFS } from '../../src/runtime/spec-snapshots.js';

const doc = 'docs/spec.html';
const figure = (attributes = '') => `<figure data-od-snapshot="drawer" data-src="../pages/orders.html" ${attributes}><img data-od-snapshot-img src="saved.png"></figure>`;

describe('strict document state navigation without changing T1 parsing', () => {
  it('resolves the same canonical T0 named state and T1 viewport', () => {
    expect(resolveSpecSnapshotNavigation(figure('data-state="drawer-open" data-viewport="960x640"'), doc, 'drawer'))
      .toEqual(normalizePrototypeStateReference({ file: 'pages/orders.html', state: 'drawer-open', viewport: { width: 960, height: 640 } }));
    const source = figure();
    const ref = parseSpecSnapshotRefs(source, doc)[0]!;
    expect(resolveSpecSnapshotNavigation(source, doc, 'drawer')).toEqual(normalizePrototypeStateReference({ file: ref.src, state: ref.state, viewport: ref.viewport }));
  });
  it.each(['data-state="bad state"', 'data-state=""', 'data-state="  "', 'data-viewport=""', 'data-viewport="  "', 'data-viewport="tablet"', 'data-viewport="960x100"'])('refuses an explicit invalid address without changing the legacy parser: %s', attribute => {
    const source = figure(attribute);
    expect(parseSpecSnapshotRefs(source, doc)).toHaveLength(1);
    expect(resolveSpecSnapshotNavigation(source, doc, 'drawer')).toBeNull();
  });
  it.each(['https://other.example.test/page.html', '../../outside.html', '../.git/page.html', '../pages/%2e%2e/page.html', '../pages/orders.html?od-state=other'])('refuses URL, escaping, hidden, encoded or query-bearing sources: %s', source => {
    const html = figure().replace('../pages/orders.html', source);
    expect(resolveSpecSnapshotNavigation(html, doc, 'drawer')).toBeNull();
  });
  it('refuses unknown/duplicate ids and derives identity without the stored figure id', () => {
    const html = figure('data-state="drawer-open" data-viewport="960x640"');
    expect(resolveSpecSnapshotNavigation(html, doc, 'unknown')).toBeNull();
    expect(resolveSpecSnapshotNavigation(html + html, doc, 'drawer')).toBeNull();
    expect(resolveSpecSnapshotNavigation(html, doc, 'drawer')?.id).not.toBe('drawer');
  });
  it('fails closed when a duplicate or unknown figure is beyond the bounded scan', () => {
    const first = figure('data-state="drawer-open" data-viewport="960x640"');
    const fillers = Array.from({ length: SPEC_SNAPSHOT_MAX_REFS - 1 }, (_, index) => `<figure data-od-snapshot="f${index}" data-src="../pages/orders.html"></figure>`).join('');
    expect(resolveSpecSnapshotNavigation(first + fillers, doc, 'drawer')).not.toBeNull();
    expect(resolveSpecSnapshotNavigation(first + fillers + first, doc, 'drawer')).toBeNull();
    expect(resolveSpecSnapshotNavigation(first + fillers + '<figure data-od-snapshot="last" data-src="../pages/orders.html"></figure>', doc, 'last')).toBeNull();
  });
});
