// W5 — `historyVersionId` swaps the base, keeps URL-load eligibility, and
// forces edit / inspect / palette / draw / tweaks off.

import { describe, expect, it } from 'vitest';

import { normalizeUrlLoadDecision, shouldUrlLoadHtmlPreview } from '../../src/components/file-viewer-render-mode';
import { projectRawUrl } from '../../src/providers/registry';

const V = 'a'.repeat(40);

describe('history version render mode (W5)', () => {
  const base = { mode: 'preview' as const, isDeck: false, commentMode: false, forceInline: false };

  it('keeps URL-load eligibility while pinned', () => {
    expect(shouldUrlLoadHtmlPreview({ ...base, historyVersionId: V })).toBe(true);
  });

  it('forces interactive modes off while pinned', () => {
    const decision = normalizeUrlLoadDecision({ ...base, historyVersionId: V, editMode: true, inspectMode: true, paletteActive: true, drawMode: true, tweaksBridge: true });
    expect(decision).toMatchObject({ editMode: false, inspectMode: false, paletteActive: false, drawMode: false, tweaksBridge: false });
    // Without the pin, edit mode still disqualifies URL-load.
    expect(shouldUrlLoadHtmlPreview({ ...base, editMode: true })).toBe(false);
    expect(shouldUrlLoadHtmlPreview({ ...base, editMode: true, historyVersionId: V })).toBe(true);
  });

  it('swaps the raw base to the version-scoped route', () => {
    expect(projectRawUrl('p1', 'sub/index.html')).toBe('/api/projects/p1/raw/sub/index.html');
    expect(projectRawUrl('p1', 'sub/index.html', null, { versionId: V })).toBe(`/api/projects/p1/history/${V}/raw/sub/index.html`);
  });
});
