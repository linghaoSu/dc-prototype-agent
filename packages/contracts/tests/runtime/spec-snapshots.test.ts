import { describe, expect, it } from 'vitest';

import {
  applySpecSnapshotImages,
  classifySpecSnapshots,
  hasSpecSnapshotRefs,
  parseSpecSnapshotLock,
  parseSpecSnapshotRefs,
  relativeProjectPath,
  resolveSpecSnapshotSrc,
  specSnapshotImagePath,
  specSnapshotLockPath,
  type SpecSnapshotLock,
} from '../../src/runtime/spec-snapshots.js';

const DOC = `
<h2>审批</h2>
<figure data-od-snapshot="drawer" data-src="../pages/list.html" data-state="drawer-open"
        data-selector="#detail" data-viewport="1280x800">
  <figcaption>点击审批</figcaption>
</figure>
<figure data-od-snapshot='list' data-src="/pages/list.html"><img data-od-snapshot-img src="old.png"></figure>
<figure data-od-snapshot="drawer" data-src="pages/other.html"></figure>
<figure data-od-snapshot="bad id!" data-src="pages/list.html"></figure>
<figure data-od-snapshot="escape" data-src="../../etc/passwd.html"></figure>
<figure data-od-snapshot="remote" data-src="https://x.test/a.html"></figure>
`;

describe('spec snapshot references', () => {
  it('parses well-formed refs relative to the document and skips the rest', () => {
    const refs = parseSpecSnapshotRefs(DOC, 'docs/spec.html');
    expect(refs).toEqual([
      {
        id: 'drawer',
        src: 'pages/list.html',
        state: 'drawer-open',
        selector: '#detail',
        viewport: { width: 1280, height: 800 },
      },
      { id: 'list', src: 'pages/list.html', state: null, selector: null, viewport: { width: 1440, height: 900 } },
    ]);
    expect(hasSpecSnapshotRefs(DOC)).toBe(true);
    expect(hasSpecSnapshotRefs('<p>none</p>')).toBe(false);
  });

  it('refuses sources that leave the project or point at hidden paths', () => {
    expect(resolveSpecSnapshotSrc('a.html', '../b.html')).toBeNull();
    expect(resolveSpecSnapshotSrc('a.html', '.git/x.html')).toBeNull();
    expect(resolveSpecSnapshotSrc('d/a.html', './b.html?x=1')).toBe('d/b.html');
  });

  it('derives stable storage paths per document', () => {
    expect(specSnapshotImagePath('docs/spec.html', 'drawer')).toBe('od-snapshots/docs__spec/drawer.png');
    expect(specSnapshotLockPath('spec.html')).toBe('od-snapshots/spec/snapshots.lock.json');
    expect(relativeProjectPath('docs/spec.html', 'od-snapshots/docs__spec/a.png')).toBe('../od-snapshots/docs__spec/a.png');
  });

  it('classifies fresh, stale, missing and broken rows', () => {
    const refs = parseSpecSnapshotRefs(DOC, 'docs/spec.html');
    const lock: SpecSnapshotLock = {
      version: 1,
      doc: 'docs/spec.html',
      entries: [
        { ...refs[0]!, image: 'a.png', width: 420, sourceHash: 'h1', capturedAt: 1 },
        { ...refs[1]!, image: 'b.png', sourceHash: 'h0', capturedAt: 1 },
      ],
    };
    const exists = () => true;
    const rows = classifySpecSnapshots(refs, lock, new Map([['pages/list.html', 'h1']]), exists);
    expect(rows.map((r) => r.status)).toEqual(['fresh', 'stale']);
    // A selector crop frozen before crops recorded their width is stale.
    const { width: _width, ...legacyCrop } = lock.entries[0]!;
    const legacy: SpecSnapshotLock = { ...lock, entries: [legacyCrop] };
    expect(classifySpecSnapshots(refs, legacy, new Map([['pages/list.html', 'h1']]), exists)[0]!.status).toBe('stale');
    // Changing the selector invalidates the image even if the page did not move.
    const moved = [{ ...refs[0]!, selector: '#other' }];
    expect(classifySpecSnapshots(moved, lock, new Map([['pages/list.html', 'h1']]), exists)[0]!.status).toBe('missing');
    expect(classifySpecSnapshots(refs, lock, new Map(), exists)[0]!.status).toBe('broken');
    expect(classifySpecSnapshots(refs, lock, new Map([['pages/list.html', 'h1']]), () => false)[0]!.status).toBe('missing');
  });

  it('round-trips the lock and rejects foreign shapes', () => {
    expect(parseSpecSnapshotLock('{"version":2,"entries":[]}', 'd')).toBeNull();
    expect(parseSpecSnapshotLock('not json', 'd')).toBeNull();
    expect(parseSpecSnapshotLock('{"version":1,"entries":[{"id":1}]}', 'd')?.entries).toEqual([]);
  });

  it('rewrites only the snapshot image, inserting one when absent', () => {
    const out = applySpecSnapshotImages(DOC, 'docs/spec.html', new Map<string, string | { image: string; width?: number }>([
      ['drawer', { image: 'od-snapshots/docs__spec/drawer.png', width: 420 }],
      ['list', 'od-snapshots/docs__spec/list.png'],
    ]));
    expect(out).toContain('<img data-od-snapshot-img src="../od-snapshots/docs__spec/drawer.png" width="420" alt="" loading="lazy" style="width:420px;max-width:100%;height:auto">\n  <figcaption>点击审批</figcaption>');
    expect(out).toContain('src="../od-snapshots/docs__spec/list.png"');
    expect(out).not.toContain('old.png');
  });
});

describe('spec document generation prompt', () => {
  it('names the pages, target path and sync step', async () => {
    const { buildSpecDocGenerationPrompt, defaultSpecDocPath } = await import('../../src/runtime/spec-snapshots.js');
    expect(defaultSpecDocPath(['pages/order-list.html'])).toBe('docs/order-list.spec.html');
    const prompt = buildSpecDocGenerationPrompt({ pages: ['a.html', 'b.html'], doc: 'docs/a.spec.html', notes: ' 审批流 ' });
    expect(prompt).toContain('- a.html\n- b.html');
    expect(prompt).toContain('`docs/a.spec.html`');
    expect(prompt).toContain('od doc snapshots sync --doc docs/a.spec.html');
    expect(prompt.endsWith('审批流')).toBe(true);
    const refresh = buildSpecDocGenerationPrompt({ pages: [], doc: 'docs/a.spec.html' });
    expect(refresh).toContain('Refresh the document-style prototype `docs/a.spec.html`');
  });
});
