import { createHash } from 'node:crypto';
import { readBoundedProjectSourceBytes } from '../../src/services/design-runtime/preview-source.js';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FLOW_INTERNAL_ACCESS, listFiles, readProjectFile, writeProjectFile, type ProjectFileWriteOptions } from '../../src/projects.js';
import { sealRunActor } from '../../src/auth/principal.js';
import { createProjectFlowService, type ProjectFlowServiceDeps } from '../../src/services/project-flow.js';
import { loadProjectFlowProvenanceKey } from '../../src/services/project-flow-provenance-key.js';
import { createSpecSnapshotService, type SpecSnapshotContext } from '../../src/services/spec-snapshots.js';
import { normalizePrototypeStateReference, type SpecSnapshotRef } from '@open-design/contracts';

const sealKey = Buffer.alloc(32, 17), png = (text: string) => Buffer.concat([Buffer.from('89504e470d0a1a0a0000000d4948445200000a0000000780', 'hex'), Buffer.from(text)]);
const recordFor = (metadata: { captures: Record<string, { ref: { id: string }; capturedAt: number }> }, id: string) => Object.values(metadata.captures).find(fact => fact.ref.id === id)!;
const deferred = () => { let resolve!: () => void; const promise = new Promise<void>(r => { resolve = r; }); return { promise, resolve }; };
describe('project Flow service', () => {
  let root: string, calls: Array<{ url: string; ref: SpecSnapshotRef }>, revoked: string[], histories: string[][];
  const context = (user = 'alice'): SpecSnapshotContext => ({ projectId: 'project', metadata: null, workspace: null, actor: sealRunActor({ hubUserId: user, username: user, hubUrl: 'https://hub.test', runtimeKey: `runtime-${user}`, origin: 'principal' }) });
  const rawWrite = (name: string, body: string | Buffer) => writeFile(path.join(root, 'project', name), body);
  function service(options: { key?: Buffer; capture?: (url: string, ref: SpecSnapshotRef) => Promise<Buffer>; writer?: ProjectFlowServiceDeps['writeProjectFile']; reader?: ProjectFlowServiceDeps['readProjectFile'] } = {}) {
    const snapshots = createSpecSnapshotService({ projectsRoot: root, readProjectFile, writeProjectFile: (r, id, name, body, opts, metadata) => writeProjectFile(r, id, name, body, opts as ProjectFileWriteOptions, metadata), browserSessions: { create: async () => { throw new Error('test capture uses no browser child'); }, close: async () => true } as never, previewScopes: { mint: () => 'private-preview-token', revoke: scope => { revoked.push(scope); } }, daemonUrl: () => 'http://127.0.0.1:1', capture: async (url, ref) => { calls.push({ url, ref }); return options.capture ? options.capture(url, ref) : png(JSON.stringify([ref.src, ref.state, ref.viewport])); } });
    return createProjectFlowService({ projectsRoot: root, provenanceKey: options.key ?? sealKey, listFiles: (r, id, opts) => listFiles(r, id, opts as never), readProjectFile: options.reader ?? readProjectFile, writeProjectFile: options.writer ?? writeProjectFile, specSnapshots: snapshots, recordHistory: async (_ctx, paths) => { histories.push(paths); }, clock: () => 1_700_000_000_000 });
  }
  beforeEach(async () => { root = await mkdtemp(path.join(process.env.OD_DATA_DIR!, 'flow-service-')); calls = []; revoked = []; histories = []; await mkdir(path.join(root, 'project/pages'), { recursive: true }); await mkdir(path.join(root, 'project/assets')); await mkdir(path.join(root, 'project/docs')); await rawWrite('pages/main.html', '<title>Main</title><link rel="stylesheet" href="../assets/app.css"><script src="../assets/app.js"></script><img src="../assets/logo.svg"><a href="next.html">Continue</a><section data-od-state="drawer">Drawer</section>'); await rawWrite('pages/next.html', '<title>Next</title>'); await rawWrite('assets/app.css', 'body{color:red}'); await rawWrite('assets/app.js', 'const version = 1;'); await rawWrite('assets/logo.svg', '<svg/>'); });
  afterEach(async () => { await rm(root, { recursive: true, force: true }); });
  it('reads common prototype dependencies once per status but observes changes on the next request', async () => {
    await rawWrite('pages/next.html', '<title>Next</title><link rel="stylesheet" href="../assets/app.css"><script src="../assets/app.js"></script>');
    const reads: string[] = [], flow = service({ reader: async (...args) => { reads.push(args[2]); return readProjectFile(...args); } });
    const before = await flow.status(context());
    expect(reads.filter(name => name === 'assets/app.css')).toHaveLength(1);
    expect(reads.filter(name => name === 'assets/app.js')).toHaveLength(1);
    reads.length = 0;
    await rawWrite('assets/app.css', 'body{color:blue}');
    const after = await flow.status(context());
    expect(reads.filter(name => name === 'assets/app.css')).toHaveLength(1);
    expect(after.nodes.every(node => node.sourceDigest !== before.nodes.find(old => old.id === node.id)?.sourceDigest)).toBe(true);
    expect(calls).toHaveLength(0);
  });
  it('allows an actor-bound host status source reader without replacing internal metadata or PNG reads', async () => {
    const sourceReads: string[] = [], internalReads: string[] = [];
    const binary = Buffer.alloc(9 * 1024 * 1024, 0xff);
    await rawWrite('assets/original.png', binary);
    await rawWrite('pages/main.html', (await readFile(path.join(root, 'project/pages/main.html'), 'utf8')) + '<img src="../assets/original.png">');
    const flow = service({ reader: async (...args) => { internalReads.push(args[2]); return readProjectFile(...args); } });
    const initial = await flow.status(context());
    await flow.sync(context(), { ids: [initial.nodes[0]!.id] });
    const ordinary = await flow.status(context());
    await rawWrite('docs/project.flow-summary.json', JSON.stringify({ version: 1, sourceDigest: ordinary.sourceDigest, relations: [] }));
    sourceReads.length = 0; internalReads.length = 0;
    const result = await flow.status(context(), { readSource: async name => {
      sourceReads.push(name);
      try { return await readBoundedProjectSourceBytes(path.join(root, 'project', name), path.join(root, 'project'), 16 * 1024 * 1024); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; }
    } });
    expect(result.sourceDigest).toBe(ordinary.sourceDigest);
    expect(result.semanticSummary).toMatchObject({ status: 'ready', sourceDigest: ordinary.sourceDigest });
    expect(createHash('sha256').update(await readBoundedProjectSourceBytes(path.join(root, 'project/assets/original.png'), path.join(root, 'project'), 16 * 1024 * 1024)).digest('hex')).toBe(createHash('sha256').update(binary).digest('hex'));
    expect(result.nodes.some(node => node.capture.status === 'fresh')).toBe(true);
    expect(sourceReads).toContain('docs/project.flow-summary.json');
    expect(sourceReads.every(name => !name.startsWith('od-flow/'))).toBe(true);
    expect(internalReads).toContain('od-flow/flow.json');
    expect(internalReads.some(name => name.startsWith('od-flow/images/'))).toBe(true);
    expect(internalReads.every(name => name.startsWith('od-flow/'))).toBe(true);
  });
  it('GET is read-only; discovery preserves stable tuples, navigation, document viewport and missing source', async () => {
    await rawWrite('docs/spec.html', '<figure data-od-snapshot="mobile" data-src="../pages/main.html" data-state="drawer" data-viewport="390x844"></figure><figure data-od-snapshot="gone" data-src="../pages/gone.html"></figure>');
    const response = await service().status(context());
    expect(response.nodes).toHaveLength(5); expect(response.nodes.find(node => node.viewport.width === 390)?.state).toBe('drawer'); expect(response.nodes.find(node => node.file.includes('gone'))?.capture.status).toBe('broken');
    expect(response.edges).toEqual(expect.arrayContaining([expect.objectContaining({ label: 'Continue', provenance: 'inferred' })])); expect(response.layout).toEqual({ revision: 0, positions: {} }); expect(calls).toHaveLength(0); expect(histories).toHaveLength(0);
    await expect(readFile(path.join(root, 'project/od-flow/flow.json'))).rejects.toMatchObject({ code: 'ENOENT' });
  });
  it('keeps saved skill-labelled and standard project business documents out of prototype states without requiring snapshot references', async () => {
    await writeProjectFile(root, 'project', 'docs/business.html', '<!doctype html><html><head><title>Business requirements</title></head><body><h1>Order approval</h1><p>The requester submits an order. The approver checks the submitted items and approves or returns it with an explanation. These are business requirements, not another prototype screen.</p></body></html>', {
      actor: context().actor, artifactManifest: { version: 1, kind: 'html', renderer: 'html', title: 'Business requirements', entry: 'docs/business.html', exports: ['html'], sourceSkillId: 'prototype-spec-doc' },
    });
    await rawWrite('docs/project.spec.html', '<!doctype html><html><body><h1>Project requirements</h1><p>Business context with no screenshot references yet.</p></body></html>');
    const flow = service(), response = await flow.status(context());
    expect(new Set(response.nodes.map(node => node.file))).toEqual(new Set(['pages/main.html', 'pages/next.html']));
    expect(calls).toHaveLength(0);
    const result = await flow.sync(context());
    expect(result.captured).toEqual(response.nodes.map(node => node.id));
    expect(calls.every(call => call.ref.src === 'pages/main.html' || call.ref.src === 'pages/next.html')).toBe(true);
  });
  it('existing per-page specifications enter Files document candidates and stay out of captured prototype nodes', async () => {
    const name = 'docs/jenkinsfile-editor.spec.html', body = '<html><body><h1>Jenkinsfile editor business rules</h1><p>Only maintainers can save changes to the pipeline definition.</p></body></html>';
    await rawWrite(name, body);
    await rawWrite('pages/main.html', (await readFile(path.join(root, 'project/pages/main.html'), 'utf8')) + '<a href="../docs/jenkinsfile-editor.spec.html">Business rules</a>');
    await rawWrite('docs/referrer.spec.html', '<figure data-od-snapshot="business" data-src="jenkinsfile-editor.spec.html"></figure>');
    const files = await listFiles(root, 'project', { metadata: null, actor: context().actor });
    expect(files.find(file => file.name === name)?.artifactManifest).toMatchObject({ sourceSkillId: 'prototype-spec-doc' });
    const flow = service(), response = await flow.status(context());
    expect(response.nodes.some(node => node.file === name)).toBe(false);
    const from = response.nodes.find(node => node.file === 'pages/main.html' && node.state === null)!;
    const edged = await flow.addEdge(context(), { from, to: normalizePrototypeStateReference({ file: name, state: null, viewport: from.viewport }), label: 'Business rules', provenance: 'manual' });
    expect(edged.nodes.some(node => node.file === name)).toBe(false);
    expect(new Set(edged.nodes.map(node => node.file))).toEqual(new Set(['pages/main.html', 'pages/next.html']));
    const result = await flow.sync(context());
    expect(result.failed).toEqual([]); expect(result.captured).toEqual(edged.nodes.map(node => node.id));
    expect(calls.every(call => call.ref.src === 'pages/main.html' || call.ref.src === 'pages/next.html')).toBe(true);
    expect(await readFile(path.join(root, 'project', name), 'utf8')).toBe(body);
    await expect(readFile(path.join(root, 'project', name + '.artifact.json'))).rejects.toMatchObject({ code: 'ENOENT' });
  });
  it('keeps a newly classified business document capture retired and broken despite authored navigation, without recapturing it', async () => {
    const name = 'docs/legacy-business.html', body = '<html><body><h1>Business rules</h1><p>Requirements saved before document metadata existed.</p></body></html>';
    await rawWrite(name, body);
    const flow = service(), initial = await flow.status(context()), node = initial.nodes.find(item => item.file === name)!;
    const from = initial.nodes.find(item => item.file === 'pages/main.html' && item.state === null)!;
    await flow.addEdge(context(), { from, to: node, provenance: 'manual', label: 'Business rules' });
    await flow.saveLayout(context(), { expectedRevision: 0, positions: { [node.id]: { x: 44, y: 55 } } });
    const captured = await flow.sync(context(), { ids: [node.id] });
    const filename = captured.nodes.find(item => item.id === node.id)!.capture.imageUrl!.split('/').at(-1)!;
    const metadata = await readFile(path.join(root, 'project/od-flow/flow.json')), historicalPng = await flow.image(context(), filename), before = calls.length;
    await writeProjectFile(root, 'project', name, body, { actor: context().actor, artifactManifest: {
      version: 1, kind: 'html', renderer: 'html', title: 'Business rules', entry: name, exports: ['html'], sourceSkillId: 'prototype-spec-doc',
    } });
    const changed = await flow.status(context());
    expect(changed.nodes.find(item => item.id === node.id)).toMatchObject({ retired: true, sourceDigest: null, capture: { status: 'broken' } });
    expect(changed.layout.positions[node.id]).toEqual({ x: 44, y: 55 });
    expect(changed.nodes.filter(item => item.file !== name).every(item => !item.retired && item.sourceDigest !== null)).toBe(true);
    expect(changed.edges.every(edge => edge.from !== node.id && edge.to !== node.id)).toBe(true);
    expect((await flow.status(context('bob'))).nodes.find(item => item.id === node.id)).toMatchObject({ retired: true, sourceDigest: null, capture: { status: 'broken' } });
    const result = await flow.sync(context(), { ids: [node.id], force: true });
    expect(result.captured).toEqual([]); expect(result.failed).toEqual([{ id: node.id, code: 'SOURCE_NOT_FOUND', message: 'The prototype page or state is missing.' }]);
    expect(calls).toHaveLength(before); expect(await readFile(path.join(root, 'project/od-flow/flow.json'))).toEqual(metadata);
    expect(await flow.image(context(), filename)).toEqual(historicalPng);
  });
  it('layout is durable, uses an independent CAS revision and ignores changing CSS/title bytes for node identity', async () => {
    const flow = service(), initial = await flow.status(context()), id = initial.nodes.find(node => node.file === 'pages/main.html' && node.state === null)!.id;
    expect(await flow.saveLayout(context(), { expectedRevision: 0, positions: { [id]: { x: 55, y: -90 } } })).toEqual({ revision: 1, positions: { [id]: { x: 55, y: -90 } } });
    await expect(flow.saveLayout(context(), { expectedRevision: 0, positions: {} })).rejects.toMatchObject({ code: 'CONFLICT', status: 409 });
    await expect(flow.saveLayout(context(), { expectedRevision: 1, positions: { nonexistent: { x: 0, y: 0 } } })).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    await rawWrite('assets/app.css', 'body{color:blue}'); const reloaded = await service().status(context());
    expect(reloaded.layout).toEqual({ revision: 1, positions: { [id]: { x: 55, y: -90 } } }); expect(reloaded.sourceDigest).not.toBe(initial.sourceDigest); expect(reloaded.nodes.some(node => node.id === id)).toBe(true); expect(calls).toHaveLength(0);
  });
  it('selectively captures exact file/state/viewport PNGs through the shared scoped lifecycle and serves sealed bytes to every reader of the content', async () => {
    await rawWrite('docs/spec.html', '<figure data-od-snapshot="mobile" data-src="../pages/main.html" data-state="drawer" data-viewport="390x844"></figure>');
    const flow = service(), initial = await flow.status(context()), id = initial.nodes.find(node => node.viewport.width === 390)!.id;
    const result = await flow.sync(context(), { ids: [id], expectedRevision: initial.revision });
    expect(result.captured).toEqual([id]); expect(calls).toHaveLength(1); expect(calls[0]!.url).toContain('pages/main.html?od-state=drawer'); expect(calls[0]!.ref.viewport).toEqual({ width: 390, height: 844 }); expect(revoked).toEqual(['private-preview-token']);
    const node = result.nodes.find(node => node.id === id)!; expect(node.capture.status).toBe('fresh'); expect(node.capture.imageUrl).toMatch(/^\/api\/projects\/project\/flow\/images\/[a-f0-9]{64}\.png$/);
    const filename = node.capture.imageUrl!.split('/').at(-1)!; expect(await flow.image(context(), filename)).toEqual(png(JSON.stringify(['pages/main.html', 'drawer', { width: 390, height: 844 }])));
    expect((await flow.status(context('bob'))).nodes.find(node => node.id === id)?.capture).toMatchObject({ status: 'fresh', imageUrl: node.capture.imageUrl }); expect(await flow.image(context('bob'), filename)).toEqual(png(JSON.stringify(['pages/main.html', 'drawer', { width: 390, height: 844 }])));
    const metadata = await readFile(path.join(root, 'project/od-flow/flow.json'), 'utf8'); for (const secret of ['private-preview-token', 'runtime-alice', 'https://hub.test', 'http://127.0.0.1:1', 'imageUrl']) expect(metadata).not.toContain(secret);
    expect(histories).toEqual([['od-flow/flow.json', `od-flow/images/${filename}`]]);
  });
  it.each(['assets/app.css', 'assets/app.js', 'assets/logo.svg'])('marks dependency %s changes stale and only refreshes affected nodes', async name => {
    const flow = service(); await flow.sync(context()); const before = calls.length; await rawWrite(name, name.endsWith('css') ? 'body{color:green}' : name.endsWith('js') ? 'const version = 2;' : '<svg><path/></svg>');
    const state = await flow.status(context()); expect(state.nodes.filter(node => node.file === 'pages/main.html').every(node => node.capture.status === 'stale')).toBe(true); expect(state.nodes.find(node => node.file === 'pages/next.html')?.capture.status).toBe('fresh');
    const synced = await flow.sync(context()); expect(synced.captured).toHaveLength(2); expect(calls.length - before).toBe(2); expect(synced.nodes.every(node => node.capture.status === 'fresh')).toBe(true);
  });
  it('an older generation finishing after a new capture cannot publish PNG/metadata', async () => {
    const entered = deferred(), release = deferred(); let index = 0;
    const flow = service({ capture: async () => { index += 1; if (index === 1) { entered.resolve(); await release.promise; return png('old'); } return png('new'); } });
    const id = (await flow.status(context())).nodes[0]!.id, pending = flow.sync(context(), { ids: [id], force: true }); const rejected = expect(pending).rejects.toMatchObject({ code: 'CONFLICT' });
    await entered.promise; const newResult = await flow.sync(context(), { ids: [id], force: true }); const durable = await readFile(path.join(root, 'project/od-flow/flow.json')); release.resolve(); await rejected;
    expect(await readFile(path.join(root, 'project/od-flow/flow.json'))).toEqual(durable); const filename = newResult.nodes.find(node => node.id === id)!.capture.imageUrl!.split('/').at(-1)!; expect(await flow.image(context(), filename)).toEqual(png('new')); expect((await readdir(path.join(root, 'project/od-flow/images')))).toEqual([filename]);
  });
  it('revocation while rendering fails closed with no image, metadata, or history publication', async () => {
    const entered = deferred(), release = deferred(); let authorized = true; const ctx = context(); ctx.assertAuthorized = async () => { if (!authorized) throw Object.assign(new Error('fixed authority refused'), { code: 'FORBIDDEN' }); };
    const flow = service({ capture: async () => { entered.resolve(); await release.promise; return png('late'); } }); const pending = flow.sync(ctx, { ids: [(await flow.status(ctx)).nodes[0]!.id] }); const rejected = expect(pending).rejects.toMatchObject({ code: 'FORBIDDEN' }); await entered.promise; authorized = false; release.resolve(); await rejected;
    await expect(readFile(path.join(root, 'project/od-flow/flow.json'))).rejects.toMatchObject({ code: 'ENOENT' }); expect(histories).toHaveLength(0); expect(revoked).toEqual(['private-preview-token']);
  });
  it('the actual final writer boundary rechecks CSS bytes after the last fresh-authority await', async () => {
    const flow = service({ writer: async (r, id, name, body, opts, metadata) => writeProjectFile(r, id, name, body, { ...opts, beforeCommit: async () => { await opts.beforeCommit?.(); await rawWrite('assets/app.css', 'body{color:purple}'); } }, metadata) });
    const id = (await flow.status(context())).nodes.find(node => node.file === 'pages/main.html')!.id; await expect(flow.sync(context(), { ids: [id] })).rejects.toMatchObject({ code: 'CONFLICT' });
    await expect(readFile(path.join(root, 'project/od-flow/flow.json'))).rejects.toMatchObject({ code: 'ENOENT' }); expect(await readdir(path.join(root, 'project/od-flow/images'))).toEqual([]); expect(histories).toHaveLength(0);
  });
  it('single-user restart reuses sealed PNGs without recapture or resigning and still rejects tampered facts', async () => {
    const ctx: SpecSnapshotContext = { projectId: 'project', metadata: null, workspace: null, actor: null };
    const first = await service({ key: await loadProjectFlowProvenanceKey(root) }).sync(ctx);
    const saved = await readFile(path.join(root, 'project/od-flow/flow.json')), before = calls.length;
    const restarted = service({ key: await loadProjectFlowProvenanceKey(root) }), result = await restarted.status(ctx);
    expect(result.nodes.every(node => node.capture.status === 'fresh')).toBe(true);
    expect(result.nodes.map(node => node.capture)).toEqual(first.nodes.map(node => node.capture));
    expect((await restarted.sync(ctx)).captured).toEqual([]); expect(calls).toHaveLength(before);
    expect((await readFile(path.join(root, 'project/od-flow/flow.json'))).equals(saved)).toBe(true);
    const node = result.nodes[0]!, filename = node.capture.imageUrl!.split('/').at(-1)!;
    expect((await restarted.image(ctx, filename)).equals(png(JSON.stringify([node.file, node.state, node.viewport])))).toBe(true);
    const forged = JSON.parse(saved.toString('utf8')); recordFor(forged, node.id).capturedAt += 1;
    await rawWrite('od-flow/flow.json', JSON.stringify(forged));
    expect((await restarted.status(ctx)).nodes.find(value => value.id === node.id)?.capture.error?.code).toBe('CAPTURE_PROVENANCE_UNVERIFIED');
    await expect(restarted.image(ctx, filename)).rejects.toMatchObject({ code: 'FILE_NOT_FOUND' });
  });
  it('key rotation makes persisted provenance stale without losing authored layout and never silently recaptures', async () => {
    const flow = service(), id = (await flow.status(context())).nodes[0]!.id; await flow.saveLayout(context(), { expectedRevision: 0, positions: { [id]: { x: 10, y: 20 } } }); const first = await flow.sync(context(), { ids: [id] }); const filename = first.nodes.find(node => node.id === id)!.capture.imageUrl!.split('/').at(-1)!;
    const rotated = service({ key: Buffer.alloc(32, 18) }), before = calls.length, result = await rotated.status(context()); expect(result.layout.positions[id]).toEqual({ x: 10, y: 20 }); expect(result.nodes.find(node => node.id === id)?.capture).toMatchObject({ status: 'stale', imageUrl: null, error: { code: 'CAPTURE_PROVENANCE_UNVERIFIED' } }); expect(calls).toHaveLength(before); await expect(rotated.image(context(), filename)).rejects.toMatchObject({ code: 'FILE_NOT_FOUND' });
    expect((await rotated.sync(context(), { ids: [id] })).nodes.find(node => node.id === id)?.capture.status).toBe('fresh');
  });
  it('forged on-disk facts and changed PNG bytes cannot claim fresh or be served', async () => {
    const flow = service(), id = (await flow.status(context())).nodes[0]!.id, first = await flow.sync(context(), { ids: [id] }), filename = first.nodes.find(node => node.id === id)!.capture.imageUrl!.split('/').at(-1)!;
    const metadata = JSON.parse(await readFile(path.join(root, 'project/od-flow/flow.json'), 'utf8')); recordFor(metadata, id).capturedAt += 1; await rawWrite('od-flow/flow.json', JSON.stringify(metadata)); expect((await flow.status(context())).nodes.find(node => node.id === id)?.capture.status).toBe('stale'); await expect(flow.image(context(), filename)).rejects.toMatchObject({ code: 'FILE_NOT_FOUND' });
    await flow.sync(context(), { ids: [id] }); await rawWrite(`od-flow/images/${filename}`, png('tampered')); expect((await flow.status(context())).nodes.find(node => node.id === id)?.capture.status).toBe('missing'); await expect(flow.image(context(), filename)).rejects.toMatchObject({ code: 'FILE_NOT_FOUND' });
  });
  it('capture failures are fixed per-node results and preserve the prior image; invalid ids/revision do not invoke the capturer', async () => {
    let fail = false; const flow = service({ capture: async () => { if (fail) throw new Error('provider secret must not escape'); return png('valid'); } }); const id = (await flow.status(context())).nodes[0]!.id; await flow.sync(context(), { ids: [id] }); const previous = await readFile(path.join(root, 'project/od-flow/flow.json'));
    fail = true; const result = await flow.sync(context(), { ids: [id], force: true }); expect(result.failed).toEqual([{ id, code: 'CAPTURE_FAILED', message: 'The prototype could not be captured.' }]); expect(result.captured).toEqual([]); expect(await readFile(path.join(root, 'project/od-flow/flow.json'))).toEqual(previous);
    const before = calls.length; await expect(flow.sync(context(), { ids: ['caller-invented'] })).rejects.toMatchObject({ code: 'BAD_REQUEST' }); await expect(flow.sync(context(), { expectedRevision: 'obsolete' })).rejects.toMatchObject({ code: 'CONFLICT' }); expect(calls).toHaveLength(before);
  });
  it('a removed named state retires only its current response while preserving layout and same-actor historical PNGs', async () => {
    const flow = service(), node = (await flow.status(context())).nodes.find(node => node.state === 'drawer')!;
    await flow.saveLayout(context(), { expectedRevision: 0, positions: { [node.id]: { x: 44, y: 55 } } }); const captured = await flow.sync(context(), { ids: [node.id] });
    const filename = captured.nodes.find(item => item.id === node.id)!.capture.imageUrl!.split('/').at(-1)!;
    const metadata = await readFile(path.join(root, 'project/od-flow/flow.json')), historicalPng = await flow.image(context(), filename);
    await rawWrite('pages/main.html', '<title>Main</title>Default only');
    const changed = await flow.status(context()); expect(changed.nodes.find(item => item.id === node.id)).toMatchObject({ retired: true, sourceDigest: null, capture: { status: 'broken' } }); expect(changed.layout.positions[node.id]).toEqual({ x: 44, y: 55 });
    expect((await flow.status(context('bob'))).nodes.find(item => item.id === node.id)).toMatchObject({ retired: true, sourceDigest: null, capture: { status: 'broken' } });
    const before = calls.length, result = await flow.sync(context(), { ids: [node.id] }); expect(result.captured).toEqual([]); expect(result.failed).toEqual([{ id: node.id, code: 'SOURCE_NOT_FOUND', message: 'The prototype page or state is missing.' }]); expect(calls).toHaveLength(before);
    expect(await readFile(path.join(root, 'project/od-flow/flow.json'))).toEqual(metadata); expect(await flow.image(context(), filename)).toEqual(historicalPng);
    await rawWrite('pages/main.html', '<title>Main</title><section data-od-state="drawer">Restored drawer</section>');
    const restored = await flow.status(context()); expect(restored.nodes.find(item => item.id === node.id)?.retired).toBeUndefined(); expect(restored.nodes.find(item => item.id === node.id)?.capture.status).toBe('stale'); expect(calls).toHaveLength(before);
    expect(await readFile(path.join(root, 'project/od-flow/flow.json'))).toEqual(metadata); expect(await flow.image(context(), filename)).toEqual(historicalPng);
  });
  it('a document reference keeps a missing captured state current and changes the revision when only retirement changes', async () => {
    const flow = service(), node = (await flow.status(context())).nodes.find(node => node.state === 'drawer')!;
    await flow.sync(context(), { ids: [node.id] });
    const metadata = await readFile(path.join(root, 'project/od-flow/flow.json')), before = calls.length;
    await rm(path.join(root, 'project/pages/main.html'));
    const retired = await flow.status(context()); expect(retired.nodes.find(item => item.id === node.id)?.retired).toBe(true);
    await rawWrite('docs/spec.html', '<figure data-od-snapshot="missing-drawer" data-src="../pages/main.html" data-state="drawer" data-viewport="1280x960"></figure>');
    const referenced = await flow.status(context()), current = referenced.nodes.find(item => item.id === node.id)!;
    expect(current.capture.status).toBe('broken'); expect(current.sourceDigest).toBeNull(); expect(current.retired).toBeUndefined();
    expect(referenced.nodes.map(item => item.id)).toEqual(retired.nodes.map(item => item.id));
    expect(referenced.sourceDigest).not.toBe(retired.sourceDigest); expect(referenced.revision).not.toBe(retired.revision);
    const failed = await flow.sync(context(), { ids: [node.id] }); expect(failed.captured).toEqual([]); expect(failed.failed).toEqual([{ id: node.id, code: 'SOURCE_NOT_FOUND', message: 'The prototype page or state is missing.' }]);
    expect(calls).toHaveLength(before); expect(await readFile(path.join(root, 'project/od-flow/flow.json'))).toEqual(metadata);
    await rm(path.join(root, 'project/docs/spec.html'));
    expect((await flow.status(context())).nodes.find(item => item.id === node.id)?.retired).toBe(true);
  });
  it('a current navigation to a removed named state remains broken instead of retiring the reference', async () => {
    const flow = service(), node = (await flow.status(context())).nodes.find(node => node.state === 'drawer')!;
    await flow.sync(context(), { ids: [node.id] }); const before = calls.length;
    await rawWrite('pages/main.html', '<title>Main</title><a href="?od-state=drawer">Open missing drawer</a>');
    const referenced = await flow.status(context()), current = referenced.nodes.find(item => item.id === node.id)!;
    expect(current.capture.status).toBe('broken'); expect(current.sourceDigest).toBeNull(); expect(current.retired).toBeUndefined();
    expect(referenced.edges.some(edge => edge.to === node.id)).toBe(true);
    const failed = await flow.sync(context(), { ids: [node.id] }); expect(failed.captured).toEqual([]); expect(failed.failed).toEqual([{ id: node.id, code: 'SOURCE_NOT_FOUND', message: 'The prototype page or state is missing.' }]); expect(calls).toHaveLength(before);
    await rawWrite('pages/main.html', '<title>Main</title>Default only');
    expect((await flow.status(context())).nodes.find(item => item.id === node.id)?.retired).toBe(true);
  });
  it('an explicit dynamic state edge can be captured, and tampered cached bytes can be repaired using a file CAS', async () => {
    const flow = service(), from = (await flow.status(context())).nodes[0]!;
    const to = { file: 'pages/main.html', state: 'dynamic', viewport: { width: 390, height: 844 }, id: 'caller-value-is-not-authority' };
    const edged = await flow.addEdge(context(), { from, to, provenance: 'observed' }); const node = edged.nodes.find(item => item.state === 'dynamic')!;
    const first = await flow.sync(context(), { ids: [node.id] }); const filename = first.nodes.find(item => item.id === node.id)!.capture.imageUrl!.split('/').at(-1)!;
    await rawWrite('od-flow/images/' + filename, png('tampered')); expect((await flow.status(context())).nodes.find(item => item.id === node.id)?.capture.status).toBe('missing');
    const repaired = await flow.sync(context(), { ids: [node.id] }); expect(repaired.nodes.find(item => item.id === node.id)?.capture.status).toBe('fresh'); expect(await flow.image(context(), filename)).toEqual(png(JSON.stringify(['pages/main.html', 'dynamic', { width: 390, height: 844 }])));
  });

  it('retains 256 captured deleted-state references and layout within the cap, but rejects a 257th merged node with a typed limit', async () => {
    await rawWrite('pages/main.html', '<title>Main</title>' + Array.from({ length: 254 }, (_, i) => '<section data-od-state="s' + i + '"></section>').join(''));
    const flow = service(), initial = await flow.status(context()); expect(initial.nodes).toHaveLength(256);
    const id = initial.nodes.find(node => node.state === 's0')!.id;
    await flow.saveLayout(context(), { expectedRevision: 0, positions: { [id]: { x: 11, y: 22 } } });
    const captures = await flow.sync(context()); expect(captures.captured).toHaveLength(256);
    await rawWrite('pages/main.html', '<title>Main</title>Only default state');
    const removed = await flow.status(context()); expect(removed.nodes).toHaveLength(256); expect(removed.nodes.find(node => node.id === id)?.capture.status).toBe('broken'); expect(removed.layout.positions[id]).toEqual({ x: 11, y: 22 });
    const durable = await readFile(path.join(root, 'project/od-flow/flow.json')), before = calls.length;
    await rawWrite('pages/new.html', '<title>New page</title>');
    await expect(flow.status(context())).rejects.toMatchObject({ code: 'BAD_REQUEST', status: 400, message: 'Flow state count exceeds the limit.' });
    expect(calls).toHaveLength(before); expect(await readFile(path.join(root, 'project/od-flow/flow.json'))).toEqual(durable);
  });

  it('a teammate reading the same content sees the capture fresh, and captures for other content never delete their records', async () => {
    const flow = service(), initial = await flow.status(context()), main = initial.nodes.find(node => node.file === 'pages/main.html' && node.state === null)!, next = initial.nodes.find(node => node.file === 'pages/next.html')!;
    const byAlice = await flow.sync(context());
    expect(byAlice.nodes.every(node => node.capture.status === 'fresh')).toBe(true);
    const seenByBob = await flow.status(context('bob'));
    expect(seenByBob.nodes.map(node => node.capture)).toEqual(byAlice.nodes.map(node => node.capture));
    expect((await flow.sync(context('bob'))).captured).toEqual([]);
    const aliceImage = byAlice.nodes.find(node => node.id === next.id)!.capture.imageUrl!.split('/').at(-1)!;
    expect(await flow.image(context('bob'), aliceImage)).toEqual(png(JSON.stringify(['pages/next.html', null, { width: 1280, height: 960 }])));
    // Bob recaptures one node of the same content: it replaces that node only.
    const forced = await flow.sync(context('bob'), { ids: [main.id], force: true });
    expect(forced.captured).toEqual([main.id]);
    expect(forced.nodes.find(node => node.id === next.id)!.capture.imageUrl).toBe(byAlice.nodes.find(node => node.id === next.id)!.capture.imageUrl);
    expect((await flow.status(context())).nodes.every(node => node.capture.status === 'fresh')).toBe(true);
    // Different content: Bob's capture is recorded beside Alice's, not over it.
    const original = await readFile(path.join(root, 'project/pages/next.html'), 'utf8');
    await rawWrite('pages/next.html', '<title>Next v2</title>');
    expect((await flow.status(context())).nodes.find(node => node.id === next.id)!.capture.status).toBe('stale');
    await flow.sync(context('bob'), { ids: [next.id] });
    expect((await flow.status(context())).nodes.find(node => node.id === next.id)!.capture.status).toBe('fresh');
    const before = calls.length;
    await rawWrite('pages/next.html', original);
    const restored = await flow.status(context('carol'));
    expect(restored.nodes.find(node => node.id === next.id)!.capture).toMatchObject({ status: 'fresh', imageUrl: byAlice.nodes.find(node => node.id === next.id)!.capture.imageUrl });
    expect(calls).toHaveLength(before);
  });
  it('loads projects with up to 256 HTML pages', async () => {
    for (let i = 0; i < 180; i++) await rawWrite(`pages/p${i}.html`, `<title>P${i}</title>`);
    const flow = service(), result = await flow.status(context());
    expect(result.nodes.filter(node => node.state === null)).toHaveLength(182);
  });
});
