// Project outline service: the curation log in `.od-outline/log/` — writes
// land at once, one log file and one history version per editing burst, log
// files are never rewritten after their burst or deleted, a hand-placed log
// file is honoured and survives unrelated pins, symlinked stores are refused,
// and an imported folder stays read-only.

import { mkdtemp, mkdir, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { OUTLINE_LOG_DIR, encodeOutlineLog, parseOutlineLog, type ProjectFile } from '@open-design/contracts';

import { OUTLINE_HISTORY_LABEL, ProjectOutlineError, createProjectOutlineService, type ProjectOutlineContext } from '../../src/services/project-outline/index.js';

const file = (name: string): ProjectFile => ({ name, size: 1, mtime: 1, kind: name.endsWith('.html') ? 'html' : name.endsWith('.png') ? 'image' : 'text', mime: 'x' });

describe('project outline service', () => {
  let root: string;
  let listing: string[];
  let clock: number;
  let versions: Array<{ paths: string[]; label: string; actor: string | null }>;
  const ctx = (actor: string | null = 'u1', metadata: unknown = {}): ProjectOutlineContext => ({
    projectId: 'p1', metadata, actor: actor ? ({ hubUserId: actor } as never) : null, workspace: null,
    annotationSummary: async () => ({ pages: [{ filePath: 'a.html', ...{ open: 1, sent: 0, needsReview: 1, failed: 1, resolved: 4, verified: 2 } }], totals: { open: 1, sent: 0, needsReview: 1, failed: 1, resolved: 4, verified: 2 } }),
  });
  const service = (delayMs = 0) => createProjectOutlineService({
    projectsRoot: root,
    resolveProjectDir: (r, id) => path.join(r, id),
    listFiles: async () => listing.map(file),
    recordHistory: (c, paths, label) => { versions.push({ paths, label, actor: (c.actor as { hubUserId?: string } | null)?.hubUserId ?? null }); },
    requirementsFacts: async () => ({ summary: { status: 'confirmed', current: 2, pending: null }, pageLinks: new Map([['b.html', 'stale' as const]]) }),
    commitDelayMs: delayMs,
    clock: () => clock,
  });
  const logDir = () => path.join(root, 'p1', OUTLINE_LOG_DIR);
  const logFiles = async () => (await readdir(logDir()).catch(() => [] as string[])).sort();

  beforeEach(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), 'od-outline-'));
    await mkdir(path.join(root, 'p1'));
    listing = ['docs/requirements.md', 'a.html', 'b.html', 'c.html', 'image.png', 'AGENTS.md'];
    clock = Date.parse('2026-11-18T08:00:00Z');
    versions = [];
  });
  afterEach(() => rm(root, { recursive: true, force: true }));

  it('shows the outline with derived facts and no store on disk', async () => {
    const out = await service().show(ctx());
    expect(out).toMatchObject({ schema: 1, writable: true, requirements: { status: 'confirmed', current: 2 } });
    expect(out.sections.find((s) => s.id === 'pages')!.items).toEqual(['a.html', 'b.html', 'c.html']);
    // Shared aggregate: unresolved = open + sent + needsReview + failed; 待复核 separately.
    expect(out.items.find((i) => i.path === 'a.html')).toMatchObject({ openAnnotations: 3, annotationsNeedingReview: 1 });
    expect(out.items.find((i) => i.path === 'b.html')!.requirementsLink).toBe('stale');
    await expect(readdir(path.join(root, 'p1'))).resolves.toEqual([]);
  });

  it('one burst is one log file and one labelled version', async () => {
    const out = await service().apply(ctx(), [{ op: 'pin', path: 'c.html', value: true }, { op: 'archive', path: 'b.html', value: true }]);
    expect(out.sections.find((s) => s.id === 'pages')!.items).toEqual(['c.html', 'a.html']);
    expect(out.sections.find((s) => s.id === 'archive')!.items).toEqual(['b.html']);
    const names = await logFiles();
    expect(names).toHaveLength(1);
    const writes = parseOutlineLog(await readFile(path.join(logDir(), names[0]!), 'utf8'))!;
    expect(writes.map((w) => `${w.p}:${w.f}=${String(w.x)}`)).toEqual(['c.html:pinned=true', 'b.html:archived=true']);
    expect(versions).toEqual([{ paths: [`${OUTLINE_LOG_DIR}/${names[0]}`], label: OUTLINE_HISTORY_LABEL, actor: 'u1' }]);
  });

  it('rapid reorders are one log file and one version; the next burst is a new file', async () => {
    const s = service(60_000);
    await s.apply(ctx(), [{ op: 'reorder', section: 'pages', paths: ['c.html', 'a.html', 'b.html'] }]);
    clock += 100;
    await s.apply(ctx(), [{ op: 'reorder', section: 'pages', paths: ['a.html', 'c.html', 'b.html'] }]);
    clock += 100;
    await s.apply(ctx(), [{ op: 'reorder', section: 'pages', paths: ['b.html', 'a.html', 'c.html'] }]);
    expect(versions).toHaveLength(0);
    expect(await logFiles()).toHaveLength(1);
    await s.flush();
    expect(versions).toHaveLength(1);
    expect((await s.show(ctx())).sections.find((sec) => sec.id === 'pages')!.items).toEqual(['b.html', 'a.html', 'c.html']);
    const before = await logFiles();
    const sealed = await readFile(path.join(logDir(), before[0]!), 'utf8');
    clock += 100;
    await s.apply(ctx(), [{ op: 'pin', path: 'c.html', value: true }]);
    const after = await logFiles();
    expect(after).toHaveLength(2);
    // A burst that became a version is never written again.
    expect(await readFile(path.join(logDir(), before[0]!), 'utf8')).toBe(sealed);
  });

  it('two people get separate log files and the later write wins per field', async () => {
    const s = service();
    await s.apply(ctx('u1'), [{ op: 'pin', path: 'a.html', value: true }]);
    clock += 10;
    await s.apply(ctx('u2'), [{ op: 'pin', path: 'a.html', value: false }, { op: 'archive', path: 'c.html', value: true }]);
    expect(await logFiles()).toHaveLength(2);
    const shown = await s.show(ctx('u1'));
    expect(shown.items.find((i) => i.path === 'a.html')!.pinned).toBe(false);
    expect(shown.items.find((i) => i.path === 'c.html')!.archived).toBe(true);
  });

  it('a rename keeps the curation through a move op (the old path is no longer listed)', async () => {
    const s = service();
    await s.apply(ctx(), [{ op: 'pin', path: 'a.html', value: true }, { op: 'set', path: 'c.html', title: '列表' }]);
    listing = listing.filter((p) => p !== 'c.html').concat('list.html');
    expect((await s.show(ctx())).items.some((i) => i.title)).toBe(false);
    await s.apply(ctx(), [{ op: 'move', from: 'c.html', to: 'list.html' }]);
    expect((await s.show(ctx())).items.find((i) => i.path === 'list.html')!.title).toBe('列表');
  });

  it('a log file with any name (by hand, by an agent) is honoured and survives an unrelated pin', async () => {
    await mkdir(logDir(), { recursive: true });
    const handPlaced = path.join(logDir(), 'written-by-hand.json');
    const text = encodeOutlineLog([{ p: 'b.html', f: 'archived', x: true, t: 1, i: 'handwritten' }]);
    await writeFile(handPlaced, text, 'utf8');
    const s = service();
    expect((await s.show(ctx())).items.find((i) => i.path === 'b.html')!.archived).toBe(true);
    await s.apply(ctx(), [{ op: 'pin', path: 'a.html', value: true }]);
    expect(await readFile(handPlaced, 'utf8')).toBe(text);
    const shown = await s.show(ctx());
    expect(shown.items.find((i) => i.path === 'b.html')!.archived).toBe(true);
    expect(shown.items.find((i) => i.path === 'a.html')!.pinned).toBe(true);
  });

  it('a damaged log file is ignored, never deleted', async () => {
    await mkdir(logDir(), { recursive: true });
    await writeFile(path.join(logDir(), 'broken.json'), '<<<<<<< conflict', 'utf8');
    const s = service();
    expect((await s.show(ctx())).items.length).toBe(listing.length);
    await s.apply(ctx(), [{ op: 'pin', path: 'a.html', value: true }]);
    expect(await logFiles()).toContain('broken.json');
  });

  it('refuses unknown paths, a symlinked store and imported folders', async () => {
    const s = service();
    await expect(s.apply(ctx(), [{ op: 'pin', path: 'nope.html', value: true }])).rejects.toMatchObject({ code: 'OUTLINE_PATH_UNKNOWN', status: 400 });
    const elsewhere = await mkdtemp(path.join(os.tmpdir(), 'od-outline-target-'));
    try {
      await symlink(elsewhere, path.join(root, 'p1', '.od-outline'));
      await expect(s.apply(ctx(), [{ op: 'pin', path: 'a.html', value: true }])).rejects.toBeInstanceOf(ProjectOutlineError);
      await expect(readdir(elsewhere)).resolves.toEqual([]);
    } finally {
      await rm(elsewhere, { recursive: true, force: true });
    }
    const imported = ctx('u1', { baseDir: path.join(root, 'p1') });
    await expect(s.apply(imported, [{ op: 'pin', path: 'a.html', value: true }])).rejects.toMatchObject({ code: 'OUTLINE_READ_ONLY', status: 409 });
    expect((await s.show(imported)).writable).toBe(false);
  });

  it('a no-op writes nothing and records no version', async () => {
    const s = service();
    await s.apply(ctx(), [{ op: 'pin', path: 'a.html', value: false }]);
    expect(await logFiles()).toEqual([]);
    expect(versions).toEqual([]);
  });
});

describe('project outline service — compaction and restore', () => {
  let root: string;
  let clock: number;
  let versions: string[][];
  const listing = ['a.html', 'b.html', 'c.html'];
  const ctx = (actor = 'u1'): ProjectOutlineContext => ({ projectId: 'p1', metadata: {}, actor: { hubUserId: actor } as never, workspace: null });
  const service = (delayMs = 0) => createProjectOutlineService({
    projectsRoot: root,
    resolveProjectDir: (r, id) => path.join(r, id),
    listFiles: async () => listing.map(file),
    recordHistory: (_c, paths) => { versions.push(paths); },
    commitDelayMs: delayMs,
    clock: () => clock,
  });
  beforeEach(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), 'od-outline-compact-'));
    await mkdir(path.join(root, 'p1', OUTLINE_LOG_DIR), { recursive: true });
    clock = Date.parse('2026-11-18T08:00:00Z');
    versions = [];
  });
  afterEach(() => rm(root, { recursive: true, force: true }));

  it('past the threshold one snapshot is ADDED; nothing is rewritten or deleted; the state is unchanged', async () => {
    const dir = path.join(root, 'p1', OUTLINE_LOG_DIR);
    // 200 sealed bursts from other people / earlier sessions, alternating pins on a.html.
    for (let n = 0; n < 200; n += 1) {
      const name = `${String(1_000 + n).padStart(13, '0')}-old${String(n).padStart(4, '0')}x.json`;
      await writeFile(path.join(dir, name), encodeOutlineLog([{ p: 'a.html', f: 'pinned', x: n % 2 === 1, t: 1_000 + n, i: `old${String(n).padStart(4, '0')}x` }]), 'utf8');
    }
    const before = (await readdir(dir)).sort();
    const s = service();
    const shownBefore = await s.show(ctx());
    await s.apply(ctx(), [{ op: 'archive', path: 'c.html', value: true }]);
    const after = (await readdir(dir)).sort();
    expect(after.filter((n) => n.endsWith('.snapshot.json'))).toHaveLength(1);
    expect(after.filter((n) => before.includes(n))).toEqual(before);
    for (const n of before) expect(parseOutlineLog(await readFile(path.join(dir, n), 'utf8'))).toHaveLength(1);
    const shownAfter = await s.show(ctx());
    expect(shownAfter.items.find((i) => i.path === 'a.html')!.pinned).toBe(shownBefore.items.find((i) => i.path === 'a.html')!.pinned);
    expect(shownAfter.items.find((i) => i.path === 'c.html')!.archived).toBe(true);
    // The snapshot rides with the burst's version.
    expect(versions.at(-1)!.some((p) => p.endsWith('.snapshot.json'))).toBe(true);
  });

  it('a restore seals the pending burst: the next op starts a new file', async () => {
    const s = service(60_000);
    await s.apply(ctx(), [{ op: 'pin', path: 'a.html', value: true }]);
    expect(versions).toEqual([]);
    await s.sealFor('p1', { hubUserId: 'u1' } as never);
    expect(versions).toHaveLength(1);
    const first = (await readdir(path.join(root, 'p1', OUTLINE_LOG_DIR)))[0]!;
    // The restore removes the sealed file from the work tree; the next op must not write it back.
    await rm(path.join(root, 'p1', OUTLINE_LOG_DIR, first));
    clock += 10;
    await s.apply(ctx(), [{ op: 'pin', path: 'b.html', value: true }]);
    const names = await readdir(path.join(root, 'p1', OUTLINE_LOG_DIR));
    expect(names).not.toContain(first);
    const shown = await s.show(ctx());
    expect(shown.items.find((i) => i.path === 'a.html')!.pinned).toBe(false);
    expect(shown.items.find((i) => i.path === 'b.html')!.pinned).toBe(true);
  });
});
