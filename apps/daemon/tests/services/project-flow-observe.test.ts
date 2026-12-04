import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { listFiles, readProjectFile, writeProjectFile, type ProjectFileWriteOptions } from '../../src/projects.js';
import { sealRunActor } from '../../src/auth/principal.js';
import { createProjectFlowService } from '../../src/services/project-flow.js';
import { createSpecSnapshotService, locateProbeUrl, type SpecSnapshotContext } from '../../src/services/spec-snapshots.js';
import type { FlowProbePage } from '../../src/services/project-flow-observer.js';

const BASE = 'http://127.0.0.1:1/api/projects/project/preview/private-preview-token/';
/** A fake browser page: clicking candidate i yields the scripted outcome. */
function fakePage(script: Record<string, Array<{ label: string; navigate?: string; appear?: string }>>, url: string, log: string[]): FlowProbePage {
  const file = decodeURIComponent(new URL(url).pathname.slice(new URL(BASE).pathname.length));
  const controls = script[file] ?? [];
  let pending: string[] = [];
  return {
    evaluate: async expression => {
      if (expression.includes('__odFlowProbe.click(')) {
        const index = Number(/click\((\d+)/.exec(expression)![1]), control = controls[index]!;
        log.push(`${file}#${index}`);
        if (control.navigate) pending.push(new URL(control.navigate, url).href);
        const before = { href: url, states: [], dialogs: [], size: 10 };
        return { before, after: { ...before, states: control.appear ? [control.appear] : [], size: control.appear ? 20 : 10 }, navigations: [] };
      }
      return controls.map((control, index) => ({ index, label: control.label, selector: `button.c${index}` }));
    },
    takeNavigations: () => pending.splice(0),
    reload: async () => { log.push(`reload ${file}`); pending = []; },
    close: async () => undefined,
  };
}

describe('Flow relation editing, entry and runtime observation', () => {
  let root: string, log: string[], histories: string[][], now: number;
  const context = (): SpecSnapshotContext => ({ projectId: 'project', metadata: null, workspace: null, actor: sealRunActor({ hubUserId: 'alice', username: 'alice', hubUrl: 'https://hub.test', runtimeKey: 'runtime-alice', origin: 'principal' }) });
  const rawWrite = (name: string, body: string) => writeFile(path.join(root, 'project', name), body);
  function service(script: Parameters<typeof fakePage>[0] = {}) {
    const snapshots = createSpecSnapshotService({ projectsRoot: root, readProjectFile, writeProjectFile: (r, id, name, body, opts, metadata) => writeProjectFile(r, id, name, body, opts as ProjectFileWriteOptions, metadata),
      browserSessions: { create: async () => { throw new Error('no browser child'); }, close: async () => true } as never,
      previewScopes: { mint: () => 'private-preview-token', revoke: () => undefined }, daemonUrl: () => 'http://127.0.0.1:1',
      capture: async () => { throw new Error('not captured here'); }, probe: async url => fakePage(script, url, log) });
    return createProjectFlowService({ projectsRoot: root, provenanceKey: Buffer.alloc(32, 9), listFiles: (r, id, opts) => listFiles(r, id, opts as never), readProjectFile, writeProjectFile,
      specSnapshots: snapshots, recordHistory: async (_ctx, paths) => { histories.push(paths); }, clock: () => now });
  }
  beforeEach(async () => {
    root = await mkdtemp(path.join(process.env.OD_DATA_DIR!, 'flow-observe-')); log = []; histories = []; now = 1_700_000_000_000;
    await mkdir(path.join(root, 'project'), { recursive: true });
    await rawWrite('index.html', '<title>Home</title><main><a href="list.html">Open</a><a href="list.html">View</a><button id="go">Go</button></main>');
    await rawWrite('list.html', '<title>List</title><main><button>Filter</button><section data-od-state="filtered" hidden></section></main>');
  });
  afterEach(async () => { await rm(root, { recursive: true, force: true }); });

  it('hides, merges, re-kinds and deletes relations by stable id and persists them in flow.json', async () => {
    const flow = service(), initial = await flow.status(context());
    const open = initial.edges.find(edge => edge.label === 'Open')!, view = initial.edges.find(edge => edge.label === 'View')!;
    await flow.editEdge(context(), { action: 'merge', edgeId: view.id, into: open.id });
    let next = await flow.editEdge(context(), { action: 'update', edgeId: open.id, kind: 'global' });
    expect(next.edges.find(edge => edge.id === view.id)).toMatchObject({ mergedInto: open.id });
    expect(next.edges.find(edge => edge.id === open.id)).toMatchObject({ count: 2, kind: 'global' });
    next = await flow.editEdge(context(), { action: 'hide', edgeId: open.id });
    expect(next.edges.find(edge => edge.id === open.id)?.hidden).toBe(true);
    const stored = JSON.parse(await readFile(path.join(root, 'project/od-flow/flow.json'), 'utf8'));
    expect(stored.edgeOverrides).toEqual({ [view.id]: { mergedInto: open.id }, [open.id]: { kind: 'global', hidden: true } });
    await expect(flow.editEdge(context(), { action: 'delete', edgeId: open.id })).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    const from = initial.nodes.find(node => node.file === 'index.html' && node.state === null)!, to = initial.nodes.find(node => node.file === 'list.html' && node.state === 'filtered')!;
    next = await flow.addEdge(context(), { from, to, label: 'Shortcut', provenance: 'manual' });
    const manual = next.edges.find(edge => edge.label === 'Shortcut')!;
    expect(manual).toMatchObject({ provenance: 'manual', kind: 'primary' });
    next = await flow.editEdge(context(), { action: 'update', edgeId: manual.id, label: 'Quick filter' });
    const renamed = next.edges.find(edge => edge.label === 'Quick filter')!;
    expect(renamed.id).not.toBe(manual.id);
    next = await flow.editEdge(context(), { action: 'delete', edgeId: renamed.id });
    expect(next.edges.some(edge => edge.provenance === 'manual')).toBe(false);
    expect(histories.every(paths => paths[0] === 'od-flow/flow.json')).toBe(true);
  });

  it('pins and releases the entry page, refusing anything that is not a prototype page', async () => {
    const flow = service();
    expect((await flow.status(context())).entry).toEqual({ file: 'index.html', source: 'index' });
    expect((await flow.setEntry(context(), { file: 'list.html' })).entry).toEqual({ file: 'list.html', source: 'manual' });
    await expect(flow.setEntry(context(), { file: 'missing.html' })).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expect((await flow.setEntry(context(), { file: null })).entry?.source).toBe('index');
  });

  it('records clicks as observed relations keyed by page content and drops them when the page changes', async () => {
    const flow = service({ 'index.html': [{ label: 'Go', navigate: 'list.html?od-state=filtered&id=7' }], 'list.html': [{ label: 'Filter', appear: 'filtered' }] });
    expect((await flow.status(context())).observation).toEqual({ status: 'none', observedAt: null, pages: [] });
    const result = await flow.observe(context());
    expect(result.observed.sort()).toEqual(['index.html', 'list.html']);
    expect(result.observation).toMatchObject({ status: 'fresh', observedAt: now });
    expect(result.edges).toEqual(expect.arrayContaining([
      expect.objectContaining({ provenance: 'observed', label: 'Go', kind: 'primary', trigger: 'button.c0', to: expect.stringContaining('page=list.html&state=filtered') }),
      expect.objectContaining({ provenance: 'observed', label: 'Filter', kind: 'state', to: expect.stringContaining('page=list.html&state=filtered') }),
    ]));
    // Each click that changed the page is undone before the next control.
    expect(log).toEqual(['index.html#0', 'reload index.html', 'list.html#0', 'reload list.html']);
    log.length = 0;
    expect((await flow.observe(context())).observed).toEqual([]);
    expect(log).toEqual([]);
    await rawWrite('list.html', '<title>List</title><main><p>Rewritten</p></main>');
    const changed = await flow.status(context());
    expect(changed.observation).toMatchObject({ status: 'partial', pages: ['index.html'] });
    expect(changed.edges.some(edge => edge.label === 'Filter')).toBe(false);
  });

  it('maps only URLs under its own preview scope back to pages', () => {
    expect(locateProbeUrl(BASE, `${BASE}orders/detail.html?id=1&od-state=paid`)).toEqual({ file: 'orders/detail.html', state: 'paid' });
    expect(locateProbeUrl(BASE, `${BASE}orders/`)).toEqual({ file: 'orders/index.html', state: null });
    expect(locateProbeUrl(BASE, 'http://127.0.0.1:1/api/projects/other/preview/x/a.html')).toBeNull();
    expect(locateProbeUrl(BASE, 'https://docs.example.test/help')).toEqual({ externalUrl: 'https://docs.example.test/help' });
    expect(locateProbeUrl(BASE, `${BASE}assets/app.css`)).toBeNull();
  });
});
