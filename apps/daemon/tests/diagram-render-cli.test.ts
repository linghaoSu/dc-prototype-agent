import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile, stat, symlink, rename } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { listFiles, readProjectFile, writeProjectFile, type ProjectFileWriteOptions } from '../src/projects.js';
import { createProjectFlowService } from '../src/services/project-flow.js';
import { createSpecSnapshotService } from '../src/services/spec-snapshots.js';
import type { SpecSnapshotRef } from '@open-design/contracts';
import { sealRunActor } from '../src/auth/principal.js';

const exec = promisify(execFile), cli = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
const repository = fileURLToPath(new URL('../../../', import.meta.url));
const archify = path.join(repository, 'skills/prototype-spec-doc/vendor/archify/bin/archify.mjs');
const names = ['docs/diagrams/workflow.html', 'docs/diagrams/lifecycle.html'];
let root: string, directory: string;
const actor = sealRunActor({ hubUserId: 'diagram-owner', username: 'diagram-owner', hubUrl: 'https://fixture.test', runtimeKey: 'fixture-runtime', origin: 'principal' });
const context = () => ({ projectId: 'project', metadata: null, workspace: null, actor });
function source(type: 'workflow' | 'lifecycle') {
  const meta = { title: type === 'workflow' ? 'Submit and approve' : 'Order lifecycle', output: `${type}.html`, visual_preset: 'classic' };
  return type === 'workflow' ? { schema_version: 2, diagram_type: type, meta, lanes: [{ id: 'main', label: 'Main' }],
    nodes: [{ id: 'submit', type: 'frontend', label: 'Submit order', lane: 'main', col: 0 }, { id: 'approve', type: 'backend', label: 'Approve order', lane: 'main', col: 1 }],
    edges: [{ from: 'submit', to: 'approve', label: 'Send' }] }
    : { schema_version: 2, diagram_type: type, meta, lanes: [{ id: 'main', label: 'Main' }],
      states: [{ id: 'created', type: 'start', label: 'Created', lane: 'main', col: 0 }, { id: 'approved', type: 'success', label: 'Approved', lane: 'main', col: 1 }],
      transitions: [{ from: 'created', to: 'approved', label: 'Approve' }] };
}
async function render(type: 'workflow' | 'lifecycle', projectRoot = directory, cwd = directory, title?: string) {
  const input = `docs/diagrams/${type}.${type}.json`, output = `docs/diagrams/${type}.html`;
  await writeFile(path.join(directory, input), JSON.stringify({ ...source(type), meta: { ...source(type).meta, ...(title ? { title } : {}) } }));
  return exec(process.execPath, ['--import', import.meta.resolve('tsx'), cli, 'diagram', 'render', type, path.join(directory, input), path.join(directory, output), '--json'], {
    cwd, timeout: 30_000,
    env: { ...process.env, OD_DATA_DIR: root, OD_PROJECT_ID: 'project', OD_PROJECT_DIR: projectRoot, OD_ARCHIFY_BIN: archify,
      OD_DAEMON_URL: '', OD_TOOL_TOKEN: '', OD_AUTH_PROFILE: '', OD_SESSION_COOKIE_FILE: '' },
  });
}
function flowService(calls: SpecSnapshotRef[]) {
  const snapshots = createSpecSnapshotService({ projectsRoot: root, readProjectFile,
    writeProjectFile: (r, id, name, body, opts, metadata) => writeProjectFile(r, id, name, body, opts as ProjectFileWriteOptions, metadata),
    browserSessions: { create: async () => { throw new Error('Finite capture fixture starts no browser'); }, close: async () => true } as never,
    previewScopes: { mint: () => 'fixture-preview', revoke: () => {} }, daemonUrl: () => 'http://127.0.0.1:1',
    capture: async (_url, ref) => { calls.push(ref); return Buffer.concat([Buffer.from('89504e470d0a1a0a0000000d4948445200000a0000000780', 'hex'), Buffer.from(JSON.stringify(ref))]); } });
  return createProjectFlowService({ projectsRoot: root, provenanceKey: Buffer.alloc(32, 19),
    listFiles: (r, id, opts) => listFiles(r, id, opts as Parameters<typeof listFiles>[2]), readProjectFile, writeProjectFile, specSnapshots: snapshots });
}
beforeEach(async () => {
  root = await mkdtemp(path.join(process.env.OD_DATA_DIR!, 'diagram-cli-'));
  directory = path.join(root, 'project'); await mkdir(path.join(directory, 'docs/diagrams'), { recursive: true });
  await writeFile(path.join(directory, 'orders.html'), '<title>Orders</title><button>Submit</button><section data-od-state="drawer">Drawer</section>');
  await writeFile(path.join(directory, 'docs/diagrams/real-prototype.html'), '<title>Real prototype under diagrams</title><button>Continue</button>');
});
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

describe('real CLI renderer -> filesystem registry -> canonical Flow', () => {
  it('registers both actual rendered outputs and captures only actual prototype tuples', async () => {
    for (const type of ['workflow', 'lifecycle'] as const) {
      const result = await render(type); expect(JSON.parse(result.stdout)).toMatchObject({ ok: true, output: path.join(directory, `docs/diagrams/${type}.html`) });
      const persisted = JSON.parse(await readFile(path.join(directory, `docs/diagrams/${type}.html.artifact.json`), 'utf8'));
      expect(persisted).toMatchObject({ kind: 'diagram', renderer: 'html', entry: `docs/diagrams/${type}.html`, metadata: { generator: 'archify', diagramType: type } });
    }
    const files = await listFiles(root, 'project'); expect(files.filter(file => names.includes(file.name)).map(file => file.artifactKind)).toEqual(['diagram', 'diagram']);
    const calls: SpecSnapshotRef[] = [], flow = flowService(calls), response = await flow.status(context());
    expect(new Set(response.nodes.map(node => node.file))).toEqual(new Set(['orders.html', 'docs/diagrams/real-prototype.html']));
    expect(calls).toEqual([]); await flow.sync(context());
    expect(calls.every(ref => !names.includes(ref.src))).toBe(true);
  });
  it('registers the project-relative entry for an imported root alias from a nested working directory', async () => {
    const alias = path.join(root, 'imported-alias'); await symlink(directory, alias, 'dir');
    await render('workflow', alias, path.join(directory, 'docs'));
    expect(JSON.parse(await readFile(path.join(directory, names[0]! + '.artifact.json'), 'utf8')).entry).toBe(names[0]);
    expect((await listFiles(root, 'project', { baseDir: alias })).find(file => file.name === names[0])?.artifactKind).toBe('diagram');
  });
  it('projects legacy unregistered and previously inferred diagram manifests without writing on reads', async () => {
    await render('workflow'); const name = names[0]!, output = path.join(directory, name), sidecar = output + '.artifact.json';
    const bytes = await readFile(output), before = await stat(output); await rm(sidecar, { force: true });
    expect((await listFiles(root, 'project')).find(file => file.name === name)?.artifactKind).toBe('diagram');
    expect((await readProjectFile(root, 'project', name)).artifactKind).toBe('diagram');
    await expect(readFile(sidecar)).rejects.toMatchObject({ code: 'ENOENT' });
    const old = JSON.stringify({ version: 1, kind: 'html', renderer: 'html', title: 'Old inferred viewer', entry: name, exports: ['html'],
      createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z', metadata: { inferred: true, custom: 'keep' } });
    await writeFile(sidecar, old);
    expect((await readProjectFile(root, 'project', name)).artifactManifest).toMatchObject({ kind: 'diagram', title: 'Old inferred viewer', metadata: { custom: 'keep' } });
    const flow = await flowService([]).status(context()); expect(flow.nodes.some(node => node.file === name)).toBe(false);
    expect(await readFile(sidecar, 'utf8')).toBe(old); expect(await readFile(output)).toEqual(bytes); expect((await stat(output)).mtimeMs).toBe(before.mtimeMs);
  });
  it('projects a renderer with an old inferred deck sidecar while preserving authored deck precedence and bytes', async () => {
    await render('workflow'); const file = 'reports/pitch-workflow.html'; await mkdir(path.join(directory, 'reports'));
    await rename(path.join(directory, names[0]!), path.join(directory, file));
    const sidecar = path.join(directory, file + '.artifact.json');
    const legacy = { version: 1, kind: 'deck', renderer: 'deck-html', title: 'Old filename inference', entry: file, exports: ['html'],
      metadata: { inferred: true, custom: 'preserved' } };
    const raw = JSON.stringify(legacy); await writeFile(sidecar, raw); const before = await stat(sidecar);
    expect((await listFiles(root, 'project')).find(item => item.name === file)?.artifactKind).toBe('diagram');
    expect((await readProjectFile(root, 'project', file)).artifactManifest).toMatchObject({ kind: 'diagram', title: legacy.title, metadata: { custom: 'preserved' } });
    expect((await flowService([]).status(context())).nodes.some(node => node.file === file)).toBe(false);
    expect(await readFile(sidecar, 'utf8')).toBe(raw); expect((await stat(sidecar)).mtimeMs).toBe(before.mtimeMs);
    await writeFile(sidecar, JSON.stringify({ ...legacy, metadata: { inferred: false } }));
    expect((await listFiles(root, 'project')).find(item => item.name === file)?.artifactKind).toBe('deck');
  });
  it('preserves authored manifest fields when this producer explicitly re-renders an existing artifact', async () => {
    await render('workflow'); const sidecar = path.join(directory, names[0]! + '.artifact.json');
    const authored = { version: 1, kind: 'html', renderer: 'html', title: 'Author supplied title', entry: names[0]!, exports: ['svg'], primary: true,
      sourceSkillId: 'author-skill', supportingFiles: ['notes.txt'], createdAt: '2026-01-01T00:00:00.000Z', metadata: { custom: { owner: 'artist' }, generator: 'old', inferred: true } };
    await writeFile(sidecar, JSON.stringify(authored)); await render('workflow');
    const manifest = JSON.parse(await readFile(sidecar, 'utf8'));
    expect(manifest).toMatchObject({ kind: 'diagram', renderer: 'html', title: authored.title, sourceSkillId: authored.sourceSkillId, primary: true,
      supportingFiles: authored.supportingFiles, createdAt: authored.createdAt, metadata: { custom: authored.metadata.custom, generator: 'archify', diagramType: 'workflow', inferred: false } });
    expect(manifest.exports).toEqual(expect.arrayContaining(['svg', 'html', 'pdf', 'zip']));
  });
  it('preserves readable legacy capture and position as retired after a real producer establishes diagram semantics', async () => {
    await render('workflow'); const file = names[0]!, sidecar = path.join(directory, file + '.artifact.json');
    await writeFile(sidecar, JSON.stringify({ version: 1, kind: 'html', renderer: 'html', title: 'Legacy explicit HTML', entry: file, exports: ['html'] }));
    const calls: SpecSnapshotRef[] = [], flow = flowService(calls), initial = await flow.status(context());
    const chart = initial.nodes.find(node => node.file === file)!, orders = initial.nodes.find(node => node.file === 'orders.html')!;
    await flow.addEdge(context(), { from: orders, to: chart, provenance: 'manual', label: 'Legacy link' });
    await flow.sync(context()); const captured = await flow.status(context()), imageName = captured.nodes.find(node => node.id === chart.id)!.capture.imageUrl!.split('/').at(-1)!;
    const oldPng = await flow.image(context(), imageName);
    await flow.saveLayout(context(), { expectedRevision: 0, positions: { [chart.id]: { x: 10, y: 20 } } });
    await render('workflow', directory, directory, 'A genuinely changed workflow after capture'); const next = await flow.status(context()), retired = next.nodes.find(node => node.id === chart.id)!;
    calls.length = 0; const result = await flow.sync(context(), { ids: [chart.id], expectedRevision: next.revision, force: true });
    expect(calls).toEqual([]);
    expect(result.captured).toEqual([]); expect(result.failed).toEqual([expect.objectContaining({ id: chart.id, code: 'SOURCE_NOT_FOUND' })]);
    expect(retired.retired).toBe(true); expect(retired.capture.imageUrl).not.toBeNull();
    expect(next.layout.positions[chart.id]).toEqual({ x: 10, y: 20 }); expect(next.edges.some(edge => edge.from === chart.id || edge.to === chart.id)).toBe(false);
    expect(await flow.image(context(), imageName)).toEqual(oldPng);
    calls.length = 0; await flow.sync(context(), { force: true }); expect(calls.some(ref => ref.src === file)).toBe(false);
    expect(await flow.image(context(), imageName)).toEqual(oldPng);
  });
});
