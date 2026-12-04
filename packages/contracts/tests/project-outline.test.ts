import { describe, expect, it } from 'vitest';
import {
  OUTLINE_LOG_DIR,
  OUTLINE_RANK_STEP,
  OutlineOpError,
  buildProjectOutline,
  classifyProjectFiles,
  compactOutlineWrites,
  encodeOutlineLog,
  encodeOutlineSnapshot,
  parseOutlineLogFile,
  uncoveredOutlineLogFiles,
  winningOutlineWrites,
  OUTLINE_MAX_T,
  foldOutlineWrites,
  isProjectOutlinePath,
  outlineLogFile,
  outlineOpsToWrites,
  parseOutlineLog,
  parseOutlineOps,
  projectModeFileNames,
  rerankSection,
  type OutlineEntry,
  type OutlineWrite,
} from '../src/api/project-outline.js';
import { foldCanvasSnapshotVersions, foldFlowSnapshotChanges } from '../src/runtime/flow-snapshot-fold.js';
import { reviewChangeLayout } from '../src/api/project-review.js';
import type { ProjectFile } from '../src/api/files.js';

function file(name: string, extra: Partial<ProjectFile> = {}): ProjectFile {
  const ext = name.split('.').pop()!.toLowerCase();
  const kind: ProjectFile['kind'] = /^html?$/.test(ext) ? 'html'
    : /^(png|jpe?g|gif|webp|svg)$/.test(ext) ? 'image'
    : ext === 'json' && name.endsWith('.sketch.json') ? 'sketch'
    : /^(md|txt)$/.test(ext) ? 'text'
    : /^(css|js|json)$/.test(ext) ? 'code'
    : ext === 'pdf' ? 'pdf'
    : 'binary';
  return { name, size: 10, mtime: 1, kind, mime: 'application/octet-stream', ...extra };
}

function entry(path: string, patch: Partial<OutlineEntry> = {}): OutlineEntry {
  return { path, pinned: false, archived: false, rank: null, title: null, group: null, note: null, feature: null, ...patch };
}

const w = (p: string, f: string, x: unknown, t: number, i = 'aaaaaa'): OutlineWrite => ({ p, f, x, t, i });


describe('classifyProjectFiles', () => {
  const listing = [
    file('docs/requirements.md'),
    file('docs/requirements/v1.md'),
    file('docs/requirements/v2.md'),
    file('login.html'),
    file('pages/list.html'),
    file('pages/list.variants/empty.html'),
    file('pages/detail.html'),
    file('pages/detail-error.html', { artifactManifest: { version: 1, kind: 'html', title: 'x', entry: 'x', renderer: 'html', exports: [], metadata: { variantOf: { file: 'pages/detail.html' } } } as never }),
    file('ds/components.manifest.json'),
    file('ds/preview/buttons.html'),
    file('ds/tokens.css'),
    file('vendor/acme/preview.html'),
    file('frames/browser-chrome.html'),
    file('docs/project.spec.json'),
    file('docs/project.spec.html'),
    file('docs/diagrams/spec-flow.svg'),
    file('flow.html', { artifactKind: 'diagram' as never }),
    file('sketch-1.sketch.json'),
    file('sketch-1.png'),
    file('attachments/2026-11/brief.png'),
    file('image.png'),
    file('image-3.png'),
    file('clipboard-screenshot-20261118.png'),
    file('assets/logo.png'),
    file('nested/image.png'),
    file('notes.md'),
    file('brief.pdf'),
    file('AGENTS.md'),
    file('od-snapshots/doc/a.png'),
    file('page.html.artifact.json'),
    file('styles.css'),
    file('archive.zip'),
  ];
  const c = classifyProjectFiles(listing);
  it.each([
    ['docs/requirements.md', 'requirements', null],
    ['docs/requirements/v1.md', 'requirements', 'docs/requirements.md'],
    ['login.html', 'page', null],
    ['pages/list.html', 'page', null],
    ['pages/list.variants/empty.html', 'variant', 'pages/list.html'],
    ['pages/detail-error.html', 'variant', 'pages/detail.html'],
    ['ds/preview/buttons.html', 'asset', null],
    ['ds/tokens.css', 'asset', null],
    ['vendor/acme/preview.html', 'system', null],
    ['frames/browser-chrome.html', 'asset', null],
    ['docs/project.spec.json', 'document', null],
    ['docs/project.spec.html', 'document', null],
    ['docs/diagrams/spec-flow.svg', 'flow', null],
    ['flow.html', 'flow', null],
    ['sketch-1.sketch.json', 'sketch', null],
    ['sketch-1.png', 'sketch', 'sketch-1.sketch.json'],
    ['attachments/2026-11/brief.png', 'attachment', null],
    ['image.png', 'attachment', null],
    ['image-3.png', 'attachment', null],
    ['clipboard-screenshot-20261118.png', 'attachment', null],
    ['assets/logo.png', 'asset', null],
    ['nested/image.png', 'asset', null],
    ['notes.md', 'document', null],
    ['brief.pdf', 'document', null],
    ['AGENTS.md', 'system', null],
    ['od-snapshots/doc/a.png', 'system', null],
    ['page.html.artifact.json', 'system', null],
    ['styles.css', 'asset', null],
    ['archive.zip', 'other', null],
  ])('%s → %s', (path, kind, parent) => {
    expect(c.get(path)).toEqual({ kind, parent });
  });

  it('every requirement: drafts are requirements documents, versions hang under their own draft, metadata is system', () => {
    const m = classifyProjectFiles([file('docs/requirements/checkout/requirements.md'), file('docs/requirements/checkout/v2.md'), file('docs/requirements/checkout/requirement.json'), file('docs/requirements/other/v1.md')]);
    expect(m.get('docs/requirements/checkout/requirements.md')).toEqual({ kind: 'requirements', parent: null });
    expect(m.get('docs/requirements/checkout/v2.md')).toEqual({ kind: 'requirements', parent: 'docs/requirements/checkout/requirements.md' });
    expect(m.get('docs/requirements/checkout/requirement.json')).toEqual({ kind: 'system', parent: null });
    expect(m.get('docs/requirements/other/v1.md')).toEqual({ kind: 'requirements', parent: null });
  });

  it('a version without a working draft has no parent', () => {
    expect(classifyProjectFiles([file('docs/requirements/v3.md')]).get('docs/requirements/v3.md')).toEqual({ kind: 'requirements', parent: null });
  });

  it('mode lists agree with the outline: variants, DS previews and archived pages are not prototypes', () => {
    const modes = projectModeFileNames(listing, new Set(['pages/detail.html']));
    expect(modes.interactive).toEqual(['login.html', 'pages/list.html']);
    expect(modes.documents).toEqual(['docs/requirements.md', 'docs/requirements/v1.md', 'docs/requirements/v2.md', 'docs/project.spec.html']);
    expect(modes.documents).not.toContain('ds/preview/buttons.html');
  });

  it('文档 mode lists documents a person wrote, not every Markdown file an agent leaves behind', () => {
    const modes = projectModeFileNames([
      file('README.md'), file('DESIGN.md'), file('notes.md'), file('AGENTS.md'),
      file('docs/plan.md'), file('document.md'), file('document-2.md'), file('brief.docx', { kind: 'document' }),
      file('plan.md', { artifactKind: 'markdown-document' as never }),
    ]);
    expect(modes.documents).toEqual(['docs/plan.md', 'document.md', 'document-2.md', 'brief.docx', 'plan.md']);
  });
});

describe('curation log codec', () => {
  it('round-trips one write per line and ignores the file name', () => {
    const writes = [w('a.html', 'pinned', true, 5), w('b.html', 'rank', 1536, 5), w('a.html', 'x-future', { y: 1 }, 5)];
    const text = encodeOutlineLog(writes);
    expect(text.split('\n').filter((l) => l.startsWith('{"p"'))).toHaveLength(3);
    expect(parseOutlineLog(text)).toEqual(writes);
    expect(text).not.toMatch(/"at"|"by"/);
  });
  it.each(['', 'not json', '[]', '{"v":1}', '{"v":99,"writes":[]}'])('reads %j as no log', (text) => {
    expect(parseOutlineLog(text)).toBeNull();
  });
  it('skips invalid writes and keeps the rest', () => {
    const text = JSON.stringify({ v: 1, writes: [
      { p: '../x', f: 'pinned', x: true, t: 1, i: 'aaaaaa' },
      { p: 'a.html', f: 'pinned', x: 'yes', t: 1, i: 'aaaaaa' },
      { p: 'a.html', f: 'pinned', x: true, t: 1, i: 'BAD ID' },
      { p: 'a.html', f: 'archived', x: true, t: 2, i: 'bbbbbb' },
    ] });
    expect(parseOutlineLog(text)).toEqual([w('a.html', 'archived', true, 2, 'bbbbbb')]);
  });
  it('log files sort by time and live in the hidden log directory', () => {
    expect(outlineLogFile(1763456000000, 'k3x9a2bq1z')).toBe(`${OUTLINE_LOG_DIR}/1763456000000-k3x9a2bq1z.json`);
    expect(outlineLogFile(5, 'abcdef')).toBe(`${OUTLINE_LOG_DIR}/0000000000005-abcdef.json`);
    expect(isProjectOutlinePath(outlineLogFile(5, 'abcdef'))).toBe(true);
    expect(isProjectOutlinePath('od-outline.html')).toBe(false);
  });
});

describe('fold: merge rules', () => {
  it('per field, the later write wins; fields merge independently', () => {
    const state = foldOutlineWrites([w('a.html', 'pinned', true, 1), w('a.html', 'archived', true, 2, 'bbbbbb'), w('a.html', 'pinned', false, 3, 'cccccc')]);
    expect(state.get('a.html')).toEqual(entry('a.html', { archived: true }));
  });
  it('is order-independent (any merge of two lines folds to the same state)', () => {
    const mine = [w('a.html', 'pinned', true, 10, 'mmmmmm'), w('b.html', 'rank', 1536, 10, 'mmmmmm')];
    const theirs = [w('a.html', 'archived', true, 11, 'tttttt'), w('b.html', 'rank', 900, 12, 'tttttt')];
    const ab = foldOutlineWrites([...mine, ...theirs]);
    const ba = foldOutlineWrites([...theirs, ...mine]);
    const byPath = (m: Map<string, OutlineEntry>) => [...m].sort(([a], [b]) => a.localeCompare(b));
    expect(byPath(ab)).toEqual(byPath(ba));
    expect(ab.get('a.html')).toEqual(entry('a.html', { pinned: true, archived: true }));
    expect(ab.get('b.html')!.rank).toBe(900);
  });
  it('the same pin by two people is one pin', () => {
    const state = foldOutlineWrites([w('a.html', 'pinned', true, 7, 'uuuuuu'), w('a.html', 'pinned', true, 7, 'vvvvvv')]);
    expect(state.get('a.html')!.pinned).toBe(true);
  });
  it('an exact tie keeps true over false', () => {
    const state = foldOutlineWrites([w('a.html', 'pinned', false, 7, 'uuuuuu'), w('a.html', 'pinned', true, 7, 'uuuuuu')]);
    expect(state.get('a.html')!.pinned).toBe(true);
  });
  it('entries that say nothing disappear; unknown fields are kept', () => {
    expect(foldOutlineWrites([w('a.html', 'pinned', true, 1), w('a.html', 'pinned', false, 2)]).has('a.html')).toBe(false);
    expect(foldOutlineWrites([w('a.html', 'x-future', 'y', 1)]).get('a.html')!.extra).toEqual({ 'x-future': 'y' });
  });
});

describe('rerankSection', () => {
  it('numbers an unranked section', () => {
    expect([...rerankSection(['a', 'b', 'c'], new Map())]).toEqual([['a', OUTLINE_RANK_STEP], ['b', 2 * OUTLINE_RANK_STEP], ['c', 3 * OUTLINE_RANK_STEP]]);
  });
  it('moving one item changes only that item', () => {
    const ranks = new Map([['a', 1024], ['b', 2048], ['c', 3072], ['d', 4096]]);
    const changed = rerankSection(['a', 'd', 'b', 'c'], ranks);
    expect([...changed.keys()]).toEqual(['d']);
    expect(changed.get('d')!).toBeGreaterThan(1024);
    expect(changed.get('d')!).toBeLessThan(2048);
  });
  it('moves to the front and the back', () => {
    const ranks = new Map([['a', 1024], ['b', 2048], ['c', 3072]]);
    expect(rerankSection(['c', 'a', 'b'], ranks).get('c')!).toBeLessThan(1024);
    expect(rerankSection(['b', 'c', 'a'], ranks).get('a')!).toBeGreaterThan(3072);
  });
  it('renumbers when the gap is exhausted', () => {
    const ranks = new Map([['a', 1], ['b', 1 + 1e-9], ['c', 5]]);
    const changed = rerankSection(['a', 'c', 'b'], ranks);
    const order = ['a', 'c', 'b'].map((p) => changed.get(p) ?? ranks.get(p)!);
    expect(order[0]).toBeLessThan(order[1]!);
    expect(order[1]).toBeLessThan(order[2]!);
  });
});

describe('outlineOpsToWrites + parseOutlineOps', () => {
  const listed = new Set(['a.html', 'b.html', 'c.html', 'new.html', 'pages/x.html', 'screens/x.html']);
  const ctx = { listed, t: 100, i: 'batch1' };
  it('pin, archive, set and move write only changed fields', () => {
    const state = new Map([['a.html', entry('a.html', { title: '首页' })], ['gone.html', entry('gone.html', { pinned: true })]]);
    const { writes, next } = outlineOpsToWrites(state, parseOutlineOps({ ops: [
      { op: 'pin', path: 'b.html', value: true },
      { op: 'archive', path: 'c.html', value: true },
      { op: 'set', path: 'a.html', group: ' 账号 ', note: null },
      { op: 'move', from: 'a.html', to: 'new.html' },
      { op: 'move', from: 'gone.html', to: 'pages/x.html' },
    ] }), ctx);
    expect(next.get('b.html')).toEqual(entry('b.html', { pinned: true }));
    expect(next.get('c.html')).toEqual(entry('c.html', { archived: true }));
    expect(next.has('a.html')).toBe(false);
    expect(next.get('new.html')).toEqual(entry('new.html', { title: '首页', group: '账号' }));
    // A move after a rename finds the old (no longer listed) curation.
    expect(next.get('pages/x.html')).toEqual(entry('pages/x.html', { pinned: true }));
    expect(writes.every((x) => x.t === 100 && x.i === 'batch1')).toBe(true);
    expect(writes.some((x) => x.f === 'note')).toBe(false);
  });
  it('moveFolder carries the curation of every file inside', () => {
    const state = new Map([['pages/x.html', entry('pages/x.html', { archived: true })]]);
    const { next } = outlineOpsToWrites(state, [{ op: 'moveFolder', from: 'pages', to: 'screens' }], ctx);
    expect(next.get('screens/x.html')).toEqual(entry('screens/x.html', { archived: true }));
    expect(next.has('pages/x.html')).toBe(false);
  });
  it('a reorder of a ranked section writes the moved item only', () => {
    const state = new Map(['a.html', 'b.html', 'c.html'].map((p, i) => [p, entry(p, { rank: (i + 1) * 1024 })] as const));
    const { writes } = outlineOpsToWrites(state, [{ op: 'reorder', section: 'pages', paths: ['c.html', 'a.html', 'b.html'] }], ctx);
    expect(writes.map((x) => x.p)).toEqual(['c.html']);
  });
  it('refuses unknown paths and malformed ops', () => {
    expect(() => outlineOpsToWrites(new Map(), [{ op: 'pin', path: 'nope.html', value: true }], ctx)).toThrow(OutlineOpError);
    expect(() => parseOutlineOps({ ops: [] })).toThrow(/non-empty/);
    expect(() => parseOutlineOps({ ops: [{ op: 'pin', path: '../x', value: true }] })).toThrow(/path/);
    expect(() => parseOutlineOps({ ops: [{ op: 'reorder', section: 'nope', paths: ['a'] }] })).toThrow(/section/);
    expect(() => parseOutlineOps({ ops: [{ op: 'reorder', section: 'pages', paths: ['a', 'a'] }] })).toThrow(/repeats/);
    expect(() => parseOutlineOps({ ops: [{ op: 'set', path: 'a.html' }] })).toThrow(/title/);
  });
  it('a burst compacts to the last write per field', () => {
    expect(compactOutlineWrites([w('a', 'rank', 1, 1), w('b', 'pinned', true, 1), w('a', 'rank', 2, 2)])).toEqual([w('b', 'pinned', true, 1), w('a', 'rank', 2, 2)]);
  });
});

describe('buildProjectOutline', () => {
  const files = [
    file('docs/requirements.md'), file('docs/requirements/v1.md'),
    file('b.html'), file('a.html'), file('a.variants/hover.html'), file('old.html'), file('old.variants/x.html'),
    file('image.png'), file('AGENTS.md'),
  ];
  it('sections, pinned first, archive takes the page with its variants, children never loose', () => {
    const entries = new Map([
      ['b.html', entry('b.html', { pinned: true })],
      ['old.html', entry('old.html', { archived: true })],
      ['AGENTS.md', entry('AGENTS.md', { archived: true })],
    ]);
    const { sections, items } = buildProjectOutline(files, entries, {
      pageLinks: new Map([['a.html', 'stale']]),
      annotations: new Map([['a.html', { open: 1, sent: 0, needsReview: 1, failed: 1, resolved: 4, verified: 2 }]]),
    });
    const section = (id: string) => sections.find((s) => s.id === id)!.items;
    expect(section('requirements')).toEqual(['docs/requirements.md']);
    expect(section('pages')).toEqual(['b.html', 'a.html']);
    expect(section('archive')).toEqual(['old.html']);
    expect(items.find((i) => i.path === 'old.variants/x.html')).toMatchObject({ parent: 'old.html', section: 'archive', archived: true });
    expect(section('attachments')).toEqual(['image.png']);
    expect(section('system')).toEqual(['AGENTS.md']);
    const a = items.find((i) => i.path === 'a.html')!;
    expect(a).toMatchObject({ children: ['a.variants/hover.html'], requirementsLink: 'stale', openAnnotations: 3, annotationsNeedingReview: 1 });
    expect(items.find((i) => i.path === 'docs/requirements.md')!.children).toEqual(['docs/requirements/v1.md']);
  });
});

describe('change-list folding', () => {
  it('outline log files are left out of change lists and the review layout', () => {
    const logPath = outlineLogFile(1, 'abcdef');
    const folded = foldFlowSnapshotChanges(['index.html', logPath, 'od-flow/flow.json'], (p) => p);
    expect(folded).toEqual({ files: ['index.html'], snapshots: ['od-flow/flow.json'], curation: [logPath] });
    const layout = reviewChangeLayout([{ path: logPath, status: 'A', kind: 'other' } as never]);
    expect(layout.files.count).toBe(0);
  });
  it('outline-only versions fold into their own row', () => {
    const rows = foldCanvasSnapshotVersions([{ versionId: 'o1', outlineCuration: true }, { versionId: 'p1' }, { versionId: 'o2', outlineCuration: true }]);
    expect(rows.map((r) => r.type === 'snapshots' ? `${r.fold ?? 'canvas'}:${r.versions.length}` : 'version')).toEqual(['outline:2', 'version']);
  });
});

describe('compaction snapshots', () => {
  it('folding a snapshot instead of the files it covers gives the same state, also beside another line\'s files', () => {
    const mine = [w('a.html', 'pinned', true, 1, 'aaaaaa'), w('a.html', 'pinned', false, 5, 'bbbbbb'), w('b.html', 'rank', 1024, 3, 'cccccc')];
    const theirs = [w('a.html', 'pinned', true, 2, 'dddddd'), w('b.html', 'rank', 50, 9, 'eeeeee')];
    const snap = parseOutlineLogFile(encodeOutlineSnapshot(winningOutlineWrites(mine), ['x.json', 'y.json']))!;
    expect(snap.covers).toEqual(['x.json', 'y.json']);
    // The unpin (a winner) is kept, so it still beats their older pin.
    const byPath = (m: Map<string, OutlineEntry>) => [...m].sort(([a], [b]) => a.localeCompare(b));
    expect(byPath(foldOutlineWrites([...snap.writes, ...theirs]))).toEqual(byPath(foldOutlineWrites([...mine, ...theirs])));
  });
  it('coverage is transitive and never hides a file no snapshot names', () => {
    const covers: Record<string, string[]> = { 's2.snapshot.json': ['s1.snapshot.json', 'f3.json'], 's1.snapshot.json': ['f1.json', 'f2.json'] };
    const names = ['f1.json', 'f2.json', 'f3.json', 'late-from-teammate.json', 's1.snapshot.json', 's2.snapshot.json'];
    expect(uncoveredOutlineLogFiles(names, (n) => covers[n] ?? null)).toEqual(['late-from-teammate.json', 's2.snapshot.json']);
  });
  it('a write past 13 digits is refused; file names clamp', () => {
    expect(parseOutlineLog(JSON.stringify({ v: 1, writes: [{ p: 'a', f: 'pinned', x: true, t: OUTLINE_MAX_T + 1, i: 'aaaaaa' }] }))).toEqual([]);
    expect(outlineLogFile(OUTLINE_MAX_T * 10, 'abcdef')).toBe(`${OUTLINE_LOG_DIR}/${OUTLINE_MAX_T}-abcdef.json`);
  });
});
