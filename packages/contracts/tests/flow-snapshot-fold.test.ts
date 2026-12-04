import { describe, expect, it } from 'vitest';
import { foldCanvasSnapshotVersions, foldFlowSnapshotChanges, isFlowInternalFilePath, reviewChangeLayout, type ReviewChange } from '../src/index.js';

const png = (n: number) => `od-flow/images/${String(n).repeat(64).slice(0, 64)}.png`;

describe('Flow snapshot folding', () => {
  it('recognizes only the Flow file and its content-addressed images', () => {
    expect(isFlowInternalFilePath('od-flow/flow.json')).toBe(true);
    expect(isFlowInternalFilePath(png(1))).toBe(true);
    for (const path of ['od-flow/notes.json', 'od-flow/images/x.png', 'pages/od-flow/flow.json', 'index.html', 42]) expect(isFlowInternalFilePath(path)).toBe(false);
  });

  it('9 canvas-snapshot versions and 2 page versions list as 2 versions and 1 folded row', () => {
    const versions = Array.from({ length: 11 }, (_, i) => ({ versionId: `v${i}`, ...(i === 3 || i === 8 ? {} : { canvasSnapshot: true as const }) }));
    const rows = foldCanvasSnapshotVersions(versions);
    expect(rows.map((row) => row.type)).toEqual(['snapshots', 'version', 'version']);
    expect(rows[0]).toMatchObject({ type: 'snapshots', key: 'snapshots:v0' });
    expect(rows[0]!.type === 'snapshots' && rows[0]!.versions.map((v) => v.versionId)).toEqual(['v0', 'v1', 'v2', 'v4', 'v5', 'v6', 'v7', 'v9', 'v10']);
    expect(rows.slice(1).map((row) => row.type === 'version' && row.version.versionId)).toEqual(['v3', 'v8']);
    expect(foldCanvasSnapshotVersions([{ versionId: 'only' }])).toEqual([{ type: 'version', version: { versionId: 'only' } }]);
  });

  it('splits a change list into files and Flow snapshots, keeping order', () => {
    const { files, snapshots } = foldFlowSnapshotChanges(['index.html', 'od-flow/flow.json', 'app.css', png(2)], (p) => p);
    expect(files).toEqual(['index.html', 'app.css']);
    expect(snapshots).toEqual(['od-flow/flow.json', png(2)]);
  });

  it('the review layout folds Flow files out of the file count into one snapshots group', () => {
    const change = (path: string, kind: ReviewChange['kind']): ReviewChange => ({ path, kind, status: 'M', compare: { from: null, to: null } });
    const layout = reviewChangeLayout([change('index.html', 'page'), change('app.css', 'code'), change('od-flow/flow.json', 'asset'), change(png(3), 'asset')]);
    expect(layout.files.count).toBe(1);
    expect(layout.files.resources).toEqual([]);
    expect(layout.snapshots.map((s) => s.path)).toEqual(['od-flow/flow.json', png(3)]);
  });
});
