import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { SceneGraph } from '@open-pencil/scene-graph';
import { exportFigFile } from '@open-pencil/core/io/formats/fig';
import { initCodec } from '@open-pencil/kiwi/fig/codec';
import { openDatabase, closeDatabase } from '../../src/db.js';
import * as assets from '../../src/services/fig-prototype/sketch-source.js';
import {
  activeLibraryAsset,
  currentLibrary,
  figLibrary,
} from '../../src/services/fig-prototype/library-store.js';
import {
  openLibrary,
  reviewLibrary,
  librarySha,
  focusMaster,
  catalogue,
} from '../../src/services/fig-prototype/library-graph.js';
import { syncProjectLibrary } from '../../src/services/fig-prototype/library-impact.js';
import { libraryFingerprint, paints } from '../../src/services/fig-prototype/codec.js';

const archive = async (graph: SceneGraph) => Buffer.from(await exportFigFile(graph));

it('reopens a verified publication after a catalogue change without rewriting its audit record', async () => {
  const { bytes } = await createFixture();
  const dir = mkdtempSync(join(tmpdir(), 'loom-library-revision-'));
  const db = openDatabase(dir, { dataDir: dir });
  try {
    const sha256 = librarySha(bytes);
    const revision = libraryFingerprint(sha256);
    const published = {
      id: 'published',
      revision: '001122334455',
      sha256,
      createdAt: 1234,
      repositoryCommit: 'b'.repeat(40),
    };
    const summary = JSON.stringify(published);
    db.prepare(
      'INSERT INTO workbench_fig_library_releases(id,summary,affected,document) VALUES(?,?,?,?)',
    ).run(published.id, summary, '[]', bytes);
    const current = currentLibrary(db);
    expect(current).toEqual({ ...published, revision });
    expect(activeLibraryAsset(db, current)).toEqual({ bytes, revision });
    const store = figLibrary(db);
    const list = await store.list();
    expect(list.current).toEqual(current);
    expect(list.releases[0]).toEqual(current);
    expect(list.masters.length).toBeGreaterThan(0);
    expect(db.prepare('SELECT summary FROM workbench_fig_library_releases').pluck().get()).toBe(summary);
    db.prepare('UPDATE workbench_fig_library_releases SET document=?').run(Buffer.from('damaged'));
    await expect(store.open({ expected: current.id })).rejects.toMatchObject({ status: 503 });
    expect(() => activeLibraryAsset(db, current)).toThrow(/library\.fig/);
    db.prepare('UPDATE workbench_fig_library_releases SET document=?,summary=?').run(
      bytes,
      JSON.stringify({ ...published, id: 'mismatched' }),
    );
    expect(() => currentLibrary(db)).toThrow(/发布记录/);
  } finally {
    closeDatabase();
    rmSync(dir, { recursive: true, force: true });
  }
});

async function createFixture() {
  await initCodec();
  const graph = new SceneGraph();
  const page = graph.getPages()[0]!;
  const pluginData = [
    {
      pluginId: 'design-loom',
      key: 'dce6',
      value: JSON.stringify({ symbolID: 'demo-example', designKey: 'core/table', component: 'dao-table' }),
    },
  ];
  const master = graph.createNode('COMPONENT', page.id, {
    name: 'Header',
    width: 150,
    height: 30,
    pluginData,
    clipsContent: true,
    fills: [],
  });
  const label = graph.createNode('TEXT', master.id, {
    name: 'Title',
    fontFamily: 'Nunito',
    text: 'Title',
    fontSize: 13,
    fontWeight: 700,
    fontStyle: 'Bold',
    width: 130,
    height: 20,
  });
  const table = graph.createNode('COMPONENT', page.id, { name: 'Table', width: 300, height: 150, x: 300 });
  const header = graph.createInstance(master.id, table.id);
  if (!header) throw Error('Failed to create the original table header');
  graph.updateNode(header.id, { clipsContent: false, fills: paints('#ffffff') });
  const bytes = await archive(graph);
  return { bytes, master: master.id, table: table.id, label: label.id, header: header.id };
}

it('opens an actual master and keeps local backgrounds and clipping when the editor resyncs text instances', async () => {
  const { bytes, master, table, label, header } = await createFixture();
  const base = await openLibrary(bytes);
  expect(catalogue(base).find((m) => m.id === master)).toMatchObject({ kind: 'symbol', owners: [table] });
  const focused = await openLibrary(await focusMaster(base, master));
  expect(focused.getPages()[0]?.childIds).toEqual([master]);
  focused.updateNode(label, { fontWeight: 600, fontStyle: 'SemiBold' });
  focused.updateNode(header, { clipsContent: true, fills: [] });
  const reviewed = await reviewLibrary(bytes, await archive(focused), table);
  const saved = await openLibrary(reviewed.bytes);
  expect(saved.getNode(header)).toMatchObject({ clipsContent: false, fills: paints('#ffffff') });
  expect(saved.getNode(label)?.fontWeight).toBe(600);
  expect(
    reviewed.changes
      .filter((c) => !c.inherited)
      .map((c) => c.property)
      .sort(),
  ).toEqual(['fontStyle', 'fontWeight']);
  expect(saved.getPages()).toHaveLength(1);
  expect(reviewed.affected).toContain(table);
  expect(reviewed.before.svg).not.toEqual(reviewed.after.svg);
}, 30000);

it('matches re-expanded nested slots by instance path after focusing a composite on the first page', async () => {
  const initial = await createFixture();
  const lib = await openLibrary(initial.bytes);
  const other = lib.createNode('COMPONENT', lib.getPages()[0]!.id, {
    name: 'Second table',
    width: 300,
    height: 150,
    x: 750,
  });
  const second = lib.createInstance(initial.master, other.id);
  if (!second) throw Error('Failed to instantiate the reused header');
  const source = await archive(lib);
  const before = await openLibrary(source);
  const previousChild = before.getChildren(second.id)[0]!;
  const focused = await openLibrary(await focusMaster(before, other.id));
  const newChild = focused.getChildren(second.id)[0]!;
  expect(newChild.componentId).toBe(initial.label);
  expect(newChild.id).not.toBe(previousChild.id);
  focused.updateNode(initial.label, { fontWeight: 600, fontStyle: 'SemiBold' });
  const byComponent = await reviewLibrary(source, await archive(focused), other.id);
  const plain = await openLibrary(source);
  plain.updateNode(initial.label, { fontWeight: 600, fontStyle: 'SemiBold' });
  const byMaster = await reviewLibrary(source, await archive(plain), initial.master);
  expect(byComponent.sha256).toBe(byMaster.sha256);
  const reopened = await openLibrary(byComponent.bytes);
  for (const instance of [initial.header, second.id]) {
    expect(reopened.getChildren(instance)[0]).toMatchObject({ componentId: initial.label, fontWeight: 600 });
  }
}, 30000);

it('refuses hidden, resized, renamed, unbound and additional layers even alongside a valid edit', async () => {
  const { bytes, master, label } = await createFixture();
  for (const patch of [{ visible: false }, { width: 400 }, { text: 'new content' }, { name: 'Other' }]) {
    const graph = await openLibrary(bytes);
    graph.updateNode(label, { ...patch, fontWeight: 600 });
    await expect(reviewLibrary(bytes, await archive(graph))).rejects.toMatchObject({ status: 409 });
  }
  const next = await openLibrary(bytes);
  next.updateNode(master, { pluginData: [] });
  await expect(reviewLibrary(bytes, await archive(next))).rejects.toMatchObject({ status: 409 });
  const extra = await openLibrary(bytes);
  extra.createNode('RECTANGLE', master, { name: 'Extra' });
  await expect(reviewLibrary(bytes, await archive(extra))).rejects.toMatchObject({ status: 409 });
});

it('requires verified bytes, fails closed on a registry outage and records an exact rollback without reusing a release id', async () => {
  const { bytes, label, master } = await createFixture();
  const dir = mkdtempSync(join(tmpdir(), 'loom-library-test-'));
  const db = openDatabase(dir, { dataDir: dir });
  const file = vi.spyOn(assets, 'loadFigLibrary').mockResolvedValue(Uint8Array.from(bytes).buffer);
  try {
    const store = figLibrary(db);
    const first = currentLibrary(db);
    const initial = await store.open({ expected: first.id, master });
    const graph = await openLibrary(Buffer.from(initial.fileBase64, 'base64'));
    graph.updateNode(label, { fontWeight: 600, fontStyle: 'SemiBold' });
    const review = await store.review({
      expected: first.id,
      master,
      fileBase64: (await archive(graph)).toString('base64'),
    });
    const request = {
      expected: first.id,
      master,
      fileBase64: review.fileBase64,
      approvedSha256: review.sha256,
    };
    const push = vi.fn(async () => 'a'.repeat(40));
    expect(currentLibrary(db)).toEqual(first);
    await expect(
      store.publish({ ...request, approvedSha256: '0'.repeat(64) }, 'author', push),
    ).rejects.toMatchObject({ status: 409 });
    expect(push).not.toHaveBeenCalled();
    await expect(
      store.publish(request, 'author', async () => {
        throw Error('refused');
      }),
    ).rejects.toThrow('refused');
    expect(currentLibrary(db)).toEqual(first);
    const committed = await store.publish(request, 'author', push);
    expect(committed.sha256).toBe(review.sha256);
    expect((await store.list()).current.id).toBe(committed.id);
    await expect(store.publish(request, 'author', push)).rejects.toMatchObject({ status: 409 });
    await expect(syncProjectLibrary(db, 'unknown', { expected: first.id, items: [] })).rejects.toMatchObject({
      status: 409,
    });
    const restore = { expected: committed.id, restore: first.id };
    const compare = await store.review(restore);
    expect(compare.sha256).toEqual(librarySha(bytes));
    const undo = await store.publish({ ...restore, approvedSha256: compare.sha256 }, 'author', push);
    expect(undo.id).not.toEqual(first.id);
    expect(undo.restoredFrom).toBe(first.id);
    expect(Buffer.from((await store.open({ expected: undo.id })).fileBase64, 'base64')).toEqual(bytes);
    expect(push).toHaveBeenCalledTimes(2);
    expect((await store.list()).releases.map((r) => r.id)).toEqual([undo.id, committed.id, first.id]);
    await expect(store.open({ expected: first.id })).rejects.toMatchObject({ status: 409 });
    await expect(store.review({ expected: undo.id, fileBase64: 'not-fig' })).rejects.toMatchObject({
      status: 400,
    });
  } finally {
    file.mockRestore();
    closeDatabase();
    rmSync(dir, { recursive: true, force: true });
  }
}, 45000);
