import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import {
  classifyProjectFiles, normalizePrototypeStateReference, parseSpecSnapshotRefs, SPEC_DOC_SKILL_ID,
  type ProjectFlowResponse, type ProjectFlowLayout, type ProjectFlowLayoutRequest,
  type ProjectFlowSyncRequest, type ProjectFlowSyncResponse, type ProjectFlowEdgeRequest,
  type PrototypeStateReference, type ProjectFlowNode, type SpecSnapshotRef,
  type ProjectFlowEdgeEditRequest, type ProjectFlowEntryRequest, type ProjectFlowObserveRequest, type ProjectFlowObserveResponse,
  type ProjectFlowObservationStatus, isProjectFlowEdgeKind,
} from '@open-design/contracts';
import { FLOW_INTERNAL_ACCESS, type ProjectFileWriteOptions } from '../projects.js';
import { discoverProjectFlow, FLOW_DEFAULT_VIEWPORT, FLOW_MAX_HTML_FILES, FLOW_MAX_NODES, flowEdgeIdForRequest, normalizeFlowEdgeRequest, type FlowEdgeOverride, type FlowSourcePage } from './project-flow-discovery.js';
import { clampFlowObserveBudget, observeProjectFlow } from './project-flow-observer.js';
import { createPrototypeFingerprinter, fingerprintPrototype, type PrototypeDependencyFingerprint } from './prototype-dependencies.js';
import { SpecSnapshotError, type SpecSnapshotContext, type SpecSnapshotService } from './spec-snapshots.js';
import { readProjectFlowSemanticSummary } from './project-flow-semantics.js';

const FLOW_FILE = 'od-flow/flow.json';
const MAX_METADATA_BYTES = 2 * 1024 * 1024;
const MAX_PAGE_BYTES = 2 * 1024 * 1024;
const MAX_PNG_BYTES = 64 * 1024 * 1024;
const HEX = /^[a-f0-9]{64}$/;
/** Content fingerprints remembered per node, so a capture of content another
 * line still shows survives a capture of different content. */
const MAX_FINGERPRINTS_PER_NODE = 4;
const MAX_CAPTURE_RECORDS = FLOW_MAX_NODES * MAX_FINGERPRINTS_PER_NODE;
const hash = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
/** One record per (node, content fingerprint); the node id already carries file, state and viewport. */
const captureKey = (id: string, sourceDigest: string) => `${id}#${sourceDigest}`;
type FlowContext = SpecSnapshotContext;
export interface ProjectFlowStatusOptions {
  /** In-process, actor-bound source reader. Internal metadata/PNG keep their own reader and budgets. */
  readSource?: (name: string) => Promise<Buffer | null>;
}
/** A sealed capture of one node's content. `actorHash` is provenance only:
 * validity is the content fingerprint, so any reader of the project whose line
 * shows the same page bytes, state and viewport sees the capture. */
interface CaptureFact {
  version: 1; actorHash: string; ref: PrototypeStateReference; sourceDigest: string;
  pngHash: string; image: string; capturedAt: number; seal: string;
}
/** Runtime click-probe result for one page's exact content fingerprint. */
interface ObservationRecord { version: 1; sourceDigest: string; observedAt: number; edges: ProjectFlowEdgeRequest[] }
interface FlowDocument {
  version: 1;
  layout: ProjectFlowLayout;
  edges: ProjectFlowEdgeRequest[];
  captures: Record<string, CaptureFact>;
  /** Manual hide/merge/kind overrides keyed by stable relation id. */
  edgeOverrides: Record<string, FlowEdgeOverride>;
  /** User-pinned entry page, or null for automatic. */
  entry: string | null;
  observations: Record<string, ObservationRecord>;
}
const EDGE_ID = /^edge-[a-f0-9]{24}$/;
const MAX_OBSERVED_EDGES_PER_PAGE = 64;
export class ProjectFlowError extends Error {
  constructor(readonly code: 'BAD_REQUEST' | 'CONFLICT' | 'FORBIDDEN' | 'CAPTURE_UNAVAILABLE' | 'FILE_NOT_FOUND', readonly status: 400 | 409 | 403 | 503 | 404, message: string) { super(message); }
}
export interface ProjectFlowServiceDeps {
  projectsRoot: string;
  /** Domain-separated provenance key, never a credential or an authority source. */
  provenanceKey: Buffer;
  listFiles: (root: string, id: string, opts?: { metadata?: unknown; actor?: unknown }) => Promise<Array<{ name: string; kind?: string; artifactKind?: string; artifactManifest?: { sourceSkillId?: string; kind?: string } }>>;
  readProjectFile: (root: string, id: string, name: string, metadata?: unknown, opts?: unknown) => Promise<{ buffer: Buffer }>;
  writeProjectFile: (root: string, id: string, name: string, body: string | Buffer, opts: ProjectFileWriteOptions, metadata?: unknown) => Promise<unknown>;
  specSnapshots: Pick<SpecSnapshotService, 'captureAvailable' | 'withCapturer'> & Partial<Pick<SpecSnapshotService, 'withProber'>>;
  /** The existing history/own-line writer receives only the files just committed. */
  recordHistory?: (ctx: FlowContext, paths: string[]) => Promise<void>;
  clock?: () => number;
}
const badRequest = (message = 'Invalid Flow request.') => new ProjectFlowError('BAD_REQUEST', 400, message);
const conflict = () => new ProjectFlowError('CONFLICT', 409, 'The project Flow changed. Reload before saving or capturing.');
const emptyDocument = (): FlowDocument => ({ version: 1, layout: { revision: 0, positions: {} }, edges: [], captures: {}, edgeOverrides: {}, entry: null, observations: {} });
const isPageFile = (file: unknown): file is string => {
  if (typeof file !== 'string') return false;
  try { normalizePrototypeStateReference({ file, state: null, viewport: FLOW_DEFAULT_VIEWPORT }); return true; } catch { return false; }
};
/** Unknown or malformed optional sections are dropped, never fatal: an older
 * or newer daemon on a teammate's line must not make the whole Flow unreadable. */
function decodeOverrides(value: unknown): FlowDocument['edgeOverrides'] {
  const result: FlowDocument['edgeOverrides'] = {};
  if (!value || typeof value !== 'object' || Array.isArray(value)) return result;
  for (const [id, raw] of Object.entries(value).slice(0, 1024)) {
    if (!EDGE_ID.test(id) || !raw || typeof raw !== 'object') continue;
    const { hidden, mergedInto, kind } = raw as Record<string, unknown>;
    const override: FlowEdgeOverride = {
      ...(hidden === true ? { hidden: true as const } : {}),
      ...(typeof mergedInto === 'string' && EDGE_ID.test(mergedInto) && mergedInto !== id ? { mergedInto } : {}),
      ...(isProjectFlowEdgeKind(kind) ? { kind } : {}),
    };
    if (Object.keys(override).length) result[id] = override;
  }
  return result;
}
function decodeObservations(value: unknown): FlowDocument['observations'] {
  const result: FlowDocument['observations'] = {};
  if (!value || typeof value !== 'object' || Array.isArray(value)) return result;
  for (const [file, raw] of Object.entries(value).slice(0, FLOW_MAX_HTML_FILES)) {
    const record = raw as Partial<ObservationRecord> | null;
    if (!isPageFile(file) || !record || record.version !== 1 || !HEX.test(String(record.sourceDigest)) || !Number.isSafeInteger(record.observedAt)
      || (record.observedAt as number) <= 0 || !Array.isArray(record.edges) || record.edges.length > MAX_OBSERVED_EDGES_PER_PAGE) continue;
    const edges: ProjectFlowEdgeRequest[] = [];
    for (const edge of record.edges) {
      try { const normalized = normalizeFlowEdgeRequest(edge); if (normalized.provenance === 'observed' && normalized.from.file === file) edges.push(normalized); }
      catch { /* An unverifiable observation never becomes a relation. */ }
    }
    result[file] = { version: 1, sourceDigest: record.sourceDigest!, observedAt: record.observedAt!, edges };
  }
  return result;
}
function positions(value: unknown): ProjectFlowLayout['positions'] {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length > 256) throw badRequest();
  const result: ProjectFlowLayout['positions'] = {};
  for (const [id, point] of Object.entries(value)) {
    if (!id.startsWith('page=') || id.length > 8192 || !point || typeof point !== 'object') throw badRequest();
    const { x, y } = point as { x?: unknown; y?: unknown };
    if (typeof x !== 'number' || typeof y !== 'number' || !Number.isFinite(x) || !Number.isFinite(y) || Math.abs(x) > 1e7 || Math.abs(y) > 1e7) throw badRequest();
    result[id] = { x, y };
  }
  return result;
}
function decodeDocument(buffer: Buffer | null): FlowDocument {
  if (!buffer) return emptyDocument();
  if (buffer.length > MAX_METADATA_BYTES) throw badRequest('Flow metadata exceeds the limit.');
  try {
    const value = JSON.parse(buffer.toString('utf8'));
    if (value?.version !== 1 || !Number.isSafeInteger(value.layout?.revision) || value.layout.revision < 0 || !Array.isArray(value.edges) || value.edges.length > 1024) throw badRequest();
    const document: FlowDocument = { version: 1, layout: { revision: value.layout.revision, positions: positions(value.layout.positions) }, edges: value.edges.map(normalizeFlowEdgeRequest), captures: {},
      edgeOverrides: decodeOverrides(value.edgeOverrides), entry: isPageFile(value.entry) ? value.entry : null, observations: decodeObservations(value.observations) };
    if (value.captures && typeof value.captures === 'object' && !Array.isArray(value.captures) && Object.keys(value.captures).length <= MAX_CAPTURE_RECORDS) {
      for (const [id, raw] of Object.entries(value.captures)) {
        try {
          const fact = raw as CaptureFact, ref = normalizePrototypeStateReference(fact.ref);
          // Records written before captures were content-keyed use the bare node id.
          if (id !== ref.id && id !== captureKey(ref.id, String(fact.sourceDigest)) || fact.version !== 1 || !HEX.test(fact.actorHash) || !HEX.test(fact.sourceDigest) || !HEX.test(fact.pngHash) || !HEX.test(fact.image) || !HEX.test(fact.seal) || !Number.isSafeInteger(fact.capturedAt) || fact.capturedAt <= 0) continue;
          document.captures[captureKey(ref.id, fact.sourceDigest)] = { version: 1, ref, actorHash: fact.actorHash, sourceDigest: fact.sourceDigest, pngHash: fact.pngHash, image: fact.image, capturedAt: fact.capturedAt, seal: fact.seal };
        } catch { /* Unverifiable cache facts never gain access or become fresh. */ }
      }
    }
    return document;
  } catch { throw badRequest('Flow metadata is invalid.'); }
}
/** Bounds retention: the newest fingerprints per node, then the newest records overall. */
function pruneCaptures(captures: FlowDocument['captures']): FlowDocument['captures'] {
  const newest = Object.entries(captures).sort(([, a], [, b]) => b.capturedAt - a.capturedAt);
  const perNode = new Map<string, number>(), kept: FlowDocument['captures'] = {};
  for (const [key, fact] of newest) {
    const count = perNode.get(fact.ref.id) ?? 0;
    if (count >= MAX_FINGERPRINTS_PER_NODE || Object.keys(kept).length >= MAX_CAPTURE_RECORDS) continue;
    perNode.set(fact.ref.id, count + 1); kept[key] = fact;
  }
  return kept;
}

/** All readers close over the fixed actor/clone supplied by the route. GET is
 * read-only; the seal proves a capture fact was written by this daemon, the
 * content fingerprint decides whether it shows the line being read, and
 * authority remains the existing project policy rechecked independently
 * before and after awaits. */
export function createProjectFlowService(deps: ProjectFlowServiceDeps) {
  if (!Buffer.isBuffer(deps.provenanceKey) || deps.provenanceKey.length !== 32) throw new Error('Flow provenance key must be 32 bytes.');
  const sealKey = createHmac('sha256', deps.provenanceKey).update('design-loom:project-flow:capture-provenance:v1').digest();
  const generations = new Map<string, number>();
  const actorHash = (ctx: FlowContext) => hash(JSON.stringify(ctx.actor ? [ctx.actor.hubUrl, ctx.actor.hubUserId] : ['local']));
  const keyFor = (ctx: FlowContext) => hash(JSON.stringify([ctx.projectId, actorHash(ctx)]));
  const authorize = async (ctx: FlowContext) => { await ctx.assertAuthorized?.(); };
  async function read(ctx: FlowContext, name: string, internal = false, readSource?: ProjectFlowStatusOptions['readSource']): Promise<Buffer | null> {
    if (!internal && readSource) return readSource(name);
    try { return (await deps.readProjectFile(deps.projectsRoot, ctx.projectId, name, ctx.metadata, { actor: ctx.actor, ...(internal ? { [FLOW_INTERNAL_ACCESS]: true } : {}) })).buffer; }
    catch (error) { if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return null; throw error; }
  }
  function signature(ctx: FlowContext, fact: Omit<CaptureFact, 'seal'>): string {
    return createHmac('sha256', sealKey).update(JSON.stringify([fact.version, ctx.projectId, fact.actorHash, fact.ref.id, fact.ref.file, fact.ref.state, fact.ref.viewport.width, fact.ref.viewport.height, fact.sourceDigest, fact.pngHash, fact.image, fact.capturedAt])).digest('hex');
  }
  const imageId = (owner: string, id: string, pngHash: string) => hash(JSON.stringify([owner, id, pngHash]));
  function verified(ctx: FlowContext, fact: CaptureFact): boolean {
    return fact.image === imageId(fact.actorHash, fact.ref.id, fact.pngHash)
      && timingSafeEqual(Buffer.from(signature(ctx, fact), 'hex'), Buffer.from(fact.seal, 'hex'));
  }
  /** The record to show for a node: the one whose fingerprint matches the
   * content being read, else the newest sealed one (stale or retired). */
  function recordFor(ctx: FlowContext, document: FlowDocument, id: string, digest: string | null): { fact: CaptureFact | null; unverified: boolean } {
    const facts = Object.values(document.captures).filter(fact => fact.ref.id === id);
    const sealed = facts.filter(fact => verified(ctx, fact)).sort((a, b) => b.capturedAt - a.capturedAt);
    return { fact: sealed.find(fact => digest !== null && fact.sourceDigest === digest) ?? sealed[0] ?? null, unverified: sealed.length === 0 && facts.length > 0 };
  }
  async function load(ctx: FlowContext, options: ProjectFlowStatusOptions = {}) {
    await authorize(ctx);
    const metadata = await read(ctx, FLOW_FILE, true), document = decodeDocument(metadata);
    const files = await deps.listFiles(deps.projectsRoot, ctx.projectId, { metadata: ctx.metadata, actor: ctx.actor });
    const pages: FlowSourcePage[] = [], docs: FlowSourcePage[] = [];
    const outline = classifyProjectFiles(files);
    const excluded = new Set<string>(Array.from(outline).filter(([, entry]) =>
      entry.kind === 'asset' || entry.kind === 'attachment' || entry.kind === 'system').map(([name]) => name));
    const htmlFiles = files.filter(file => /\.html?$/i.test(file.name) && !excluded.has(file.name))
      .sort((a, b) => a.name.localeCompare(b.name));
    if (htmlFiles.length > FLOW_MAX_HTML_FILES) throw badRequest('Flow page count exceeds the limit.');
    const diagrams = new Set(htmlFiles.filter(file => file.artifactKind === 'diagram' || file.artifactManifest?.kind === 'diagram').map(file => file.name));
    for (const file of htmlFiles) {
      if (diagrams.has(file.name)) continue;
      const buffer = await read(ctx, file.name, false, options.readSource); if (!buffer) continue;
      if (buffer.length > MAX_PAGE_BYTES) throw badRequest('Flow HTML size exceeds the limit.');
      const page = { file: file.name, html: buffer.toString('utf8') };
      const businessDocument = file.name === 'docs/project.spec.html' || file.kind === 'document'
        || file.artifactKind === 'doc' || file.artifactKind === 'markdown-document'
        || file.artifactManifest?.sourceSkillId === SPEC_DOC_SKILL_ID;
      if (businessDocument || parseSpecSnapshotRefs(page.html, page.file).length > 0) docs.push(page); else pages.push(page);
    }
    const fingerprints = new Map<string, PrototypeDependencyFingerprint | null>();
    const fingerprint = createPrototypeFingerprinter(name => read(ctx, name, false, options.readSource));
    // Observations count only while the page still has the bytes they saw.
    const observed: ProjectFlowEdgeRequest[] = [], observedPages: string[] = [];
    for (const page of pages) {
      const record = document.observations[page.file];
      if (!record) continue;
      if (!fingerprints.has(page.file)) fingerprints.set(page.file, await fingerprint(page.file));
      if (fingerprints.get(page.file)?.digest !== record.sourceDigest) continue;
      observed.push(...record.edges); observedPages.push(page.file);
    }
    let discovered;
    try { discovered = discoverProjectFlow(pages, docs, document.edges, { entry: document.entry, overrides: document.edgeOverrides, observed }); }
    catch { throw badRequest('Flow source exceeds the discovery limits or contains invalid references.'); }
    // References and authored navigation must not turn a known business
    // document or diagram back into an interactive prototype. Old captures
    // remain retired nodes below, with no capturable source.
    const nonPrototypeFiles = new Set([...excluded, ...diagrams, ...docs.map(doc => doc.file)]);
    discovered.nodes = discovered.nodes.filter(node => !nonPrototypeFiles.has(node.file));
    const prototypeIds = new Set(discovered.nodes.map(node => node.id));
    discovered.edges = discovered.edges.filter(edge => prototypeIds.has(edge.from) && (edge.to === null || prototypeIds.has(edge.to)));
    const explicitStates = new Set(document.edges.flatMap(edge => [edge.from.id, ...(edge.to ? [edge.to.id] : [])]));
    const retiredIds = new Set<string>();
    // Retain a captured node after its source/state was removed so the canvas
    // can explain the broken reference and retain its authored position.
    for (const fact of Object.values(document.captures)) {
      if (excluded.has(fact.ref.file)) continue;
      if (verified(ctx, fact) && !retiredIds.has(fact.ref.id) && !discovered.nodes.some(node => node.id === fact.ref.id)) {
        if (discovered.nodes.length >= FLOW_MAX_NODES) throw badRequest('Flow state count exceeds the limit.');
        discovered.nodes.push({ ...fact.ref, title: fact.ref.file.split('/').at(-1)!, declared: false });
        retiredIds.add(fact.ref.id);
      }
    }
    discovered.nodes.sort((a, b) => a.id.localeCompare(b.id));
    const nodes: ProjectFlowNode[] = [];
    for (const ref of discovered.nodes) {
      if (!fingerprints.has(ref.file)) fingerprints.set(ref.file, nonPrototypeFiles.has(ref.file) ? null : await fingerprint(ref.file));
      const source = ref.declared || explicitStates.has(ref.id) ? fingerprints.get(ref.file) : null, { fact, unverified } = recordFor(ctx, document, ref.id, source?.digest ?? null);
      let status: ProjectFlowNode['capture']['status'] = !source ? 'broken' : 'missing';
      let imageUrl: string | null = null, capturedDigest: string | null = null, capturedAt: number | null = null, error: ProjectFlowNode['capture']['error'] = null;
      if (unverified) { status = source ? 'stale' : 'broken'; error = { code: 'CAPTURE_PROVENANCE_UNVERIFIED', message: 'Capture provenance changed. Sync this page again.' }; }
      else if (fact) {
        capturedDigest = fact.sourceDigest; capturedAt = fact.capturedAt;
        const png = await read(ctx, `od-flow/images/${fact.image}.png`, true);
        if (png && hash(png) === fact.pngHash) {
          imageUrl = `/api/projects/${encodeURIComponent(ctx.projectId)}/flow/images/${fact.image}.png`;
          status = !source ? 'broken' : source.digest === fact.sourceDigest ? 'fresh' : 'stale';
        } else if (source) status = 'missing';
      }
      nodes.push({ id: ref.id, file: ref.file, state: ref.state, viewport: ref.viewport, title: ref.title, ...(retiredIds.has(ref.id) ? { retired: true as const } : {}), sourceDigest: source?.digest ?? null, capture: { status, imageUrl, capturedDigest, capturedAt, error } });
    }
    const visibleIds = new Set(nodes.map(node => node.id));
    const layout = { revision: document.layout.revision, positions: Object.fromEntries(Object.entries(document.layout.positions).filter(([id]) => visibleIds.has(id))) };
    // Source identity excludes reader overrides (hide/merge/kind), so hiding a
    // relation does not invalidate an AI summary that cites it.
    const sourceDigest = hash(JSON.stringify([nodes.map(({ id, title, sourceDigest, retired }) => ({ id, title, sourceDigest, retired })),
      discovered.edges.map(({ id, from, to, externalUrl, label, provenance }) => ({ id, from, to, externalUrl, label, provenance }))]));
    const records = Object.keys(document.observations).filter(file => pages.some(page => page.file === file));
    const observation: ProjectFlowObservationStatus = {
      status: observedPages.length === 0 ? (records.length ? 'stale' : 'none') : observedPages.length === pages.length ? 'fresh' : 'partial',
      observedAt: observedPages.reduce<number | null>((latest, file) => Math.max(latest ?? 0, document.observations[file]!.observedAt), null),
      pages: observedPages.sort(),
    };
    const evidenceFiles = new Set([...pages, ...docs].map(page => page.file));
    for (const fingerprint of fingerprints.values()) for (const file of fingerprint?.files ?? []) evidenceFiles.add(file.file);
    const semanticSummary = await readProjectFlowSemanticSummary(name => read(ctx, name, false, options.readSource), sourceDigest, { nodes, edges: discovered.edges }, evidenceFiles);
    const response: ProjectFlowResponse = { version: 1, sourceDigest, revision: hash(JSON.stringify([sourceDigest, nodes.map(({ id, capture }) => ({ id, capture })), layout, discovered.edges, discovered.entry, observation, ...(semanticSummary ? [semanticSummary] : [])])),
      nodes, edges: discovered.edges, layout, captureAvailable: deps.specSnapshots.captureAvailable(), entry: discovered.entry, observation, ...(semanticSummary ? { semanticSummary } : {}) };
    await authorize(ctx);
    return { response, metadata, document, fingerprints, pages: pages.map(page => page.file) };
  }
  async function publish(ctx: FlowContext, loaded: Awaited<ReturnType<typeof load>>, document: FlowDocument, pngs: Array<{ name: string; body: Buffer; expectedContentHash: string | null }> = [], assertCurrent?: () => void, accepted?: Map<string, string | null>) {
    const guards = accepted ?? new Map<string, string | null>();
    if (!accepted) for (const fingerprint of loaded.fingerprints.values()) for (const item of fingerprint?.files ?? []) guards.set(item.file, item.hash);
    const content = `${JSON.stringify(document, null, 2)}\n`;
    if (Buffer.byteLength(content) > MAX_METADATA_BYTES) throw badRequest('Flow metadata exceeds the limit.');
    try {
      await deps.writeProjectFile(deps.projectsRoot, ctx.projectId, FLOW_FILE, content, {
        actor: ctx.actor, [FLOW_INTERNAL_ACCESS]: true, expectedContentHash: loaded.metadata === null ? null : hash(loaded.metadata),
        conditionalWrites: pngs.map(png => ({ ...png, allowIdentical: true })),
        guardContents: [...guards].map(([name, hash]) => ({ name, hash })), beforeCommit: () => authorize(ctx), ...(assertCurrent ? { assertCurrent } : {}),
      }, ctx.metadata);
    } catch (error) { if ((error as { code?: string })?.code === 'CONFLICT') throw conflict(); throw error; }
    await deps.recordHistory?.(ctx, [FLOW_FILE, ...pngs.map(png => png.name)]);
  }
  async function status(ctx: FlowContext, options?: ProjectFlowStatusOptions): Promise<ProjectFlowResponse> { return (await load(ctx, options)).response; }
  async function saveLayout(ctx: FlowContext, input: ProjectFlowLayoutRequest): Promise<ProjectFlowLayout> {
    if (!Number.isSafeInteger(input?.expectedRevision) || input.expectedRevision < 0) throw badRequest();
    const requested = positions(input.positions), loaded = await load(ctx);
    if (input.expectedRevision !== loaded.document.layout.revision || input.expectedRevision === Number.MAX_SAFE_INTEGER) throw conflict();
    const ids = new Set(loaded.response.nodes.map(node => node.id));
    if (Object.keys(requested).some(id => !ids.has(id))) throw badRequest('Layout contains an unknown page.');
    const layout = { revision: input.expectedRevision + 1, positions: { ...loaded.response.layout.positions, ...requested } };
    await publish(ctx, loaded, { ...loaded.document, layout }); return layout;
  }
  async function addEdge(ctx: FlowContext, input: ProjectFlowEdgeRequest): Promise<ProjectFlowResponse> {
    let edge: ProjectFlowEdgeRequest; try { edge = normalizeFlowEdgeRequest(input); } catch { throw badRequest(); }
    const loaded = await load(ctx), edges = loaded.document.edges;
    if (edges.length >= 1024) throw badRequest('Flow navigation count exceeds the limit.');
    if (!edges.some(existing => JSON.stringify(existing) === JSON.stringify(edge))) await publish(ctx, loaded, { ...loaded.document, edges: [...edges, edge] });
    return status(ctx);
  }
  async function sync(ctx: FlowContext, input: ProjectFlowSyncRequest = {}): Promise<ProjectFlowSyncResponse> {
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw badRequest();
    if (input.ids !== undefined && (!Array.isArray(input.ids) || input.ids.length > 256 || input.ids.some(id => typeof id !== 'string')) || input.expectedRevision !== undefined && typeof input.expectedRevision !== 'string' || input.force !== undefined && typeof input.force !== 'boolean') throw badRequest();
    const loaded = await load(ctx);
    if (input.expectedRevision !== undefined && input.expectedRevision !== loaded.response.revision) throw conflict();
    const ids = input.ids === undefined ? null : new Set(input.ids);
    if (ids && [...ids].some(id => !loaded.response.nodes.some(node => node.id === id))) throw badRequest('Capture contains an unknown page.');
    const requested = loaded.response.nodes.filter(node => (!ids || ids.has(node.id)) && (input.force || node.capture.status !== 'fresh'));
    const selected = requested.filter(node => node.sourceDigest !== null);
    const captured: string[] = [], failed: ProjectFlowSyncResponse['failed'] = requested.filter(node => node.sourceDigest === null)
      .map(node => ({ id: node.id, code: 'SOURCE_NOT_FOUND', message: 'The prototype page or state is missing.' }));
    if (!selected.length) return { ...loaded.response, captured, failed };
    if (!deps.specSnapshots.captureAvailable()) throw new ProjectFlowError('CAPTURE_UNAVAILABLE', 503, 'A system browser is required to capture project Flow.');
    const key = keyFor(ctx), generation = (generations.get(key) ?? 0) + 1; generations.set(key, generation);
    const assertCurrent = () => { if (generations.get(key) !== generation) throw conflict(); };
    const captures = { ...loaded.document.captures }, pngs: Array<{ name: string; body: Buffer; expectedContentHash: string | null }> = [], accepted = new Map<string, string | null>();
    await deps.specSnapshots.withCapturer(ctx, async capture => {
      for (const node of selected) {
        assertCurrent(); await authorize(ctx);
        const before = await fingerprintPrototype(node.file, name => read(ctx, name));
        if (!before || node.sourceDigest === null) { failed.push({ id: node.id, code: 'SOURCE_NOT_FOUND', message: 'The prototype page or state is missing.' }); continue; }
        if (before.digest !== node.sourceDigest) throw conflict();
        const ref: SpecSnapshotRef = { id: hash(node.id).slice(0, 24), src: node.file, state: node.state, selector: null, viewport: { ...node.viewport } };
        let png: Buffer;
        try { png = (await capture(ref)).png; }
        catch (error) {
          if (error instanceof ProjectFlowError || error instanceof SpecSnapshotError && ['FORBIDDEN', 'HUB_UNAVAILABLE', 'CONFLICT'].includes(error.code) || (error as { code?: string })?.code === 'FORBIDDEN' || (error as { code?: string })?.code === 'HUB_UNAVAILABLE') throw error;
          await authorize(ctx); assertCurrent(); failed.push({ id: node.id, code: 'CAPTURE_FAILED', message: 'The prototype could not be captured.' }); continue;
        }
        await authorize(ctx); assertCurrent();
        const after = await fingerprintPrototype(node.file, name => read(ctx, name));
        if (!after || before.digest !== after.digest) throw conflict();
        if (png.length < 24 || png.length > MAX_PNG_BYTES || !png.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) { failed.push({ id: node.id, code: 'CAPTURE_FAILED', message: 'The prototype could not be captured.' }); continue; }
        for (const dependency of after.files) {
          if (accepted.has(dependency.file) && accepted.get(dependency.file) !== dependency.hash) throw conflict();
          accepted.set(dependency.file, dependency.hash);
        }
        const owner = actorHash(ctx), pngHash = hash(png), image = imageId(owner, node.id, pngHash);
        const fact: Omit<CaptureFact, 'seal'> = { version: 1, ref: normalizePrototypeStateReference(node), actorHash: owner, sourceDigest: after.digest, pngHash, image, capturedAt: (deps.clock ?? Date.now)() };
        // Same node and content: the newer capture replaces. Other content keeps its record.
        captures[captureKey(node.id, fact.sourceDigest)] = { ...fact, seal: signature(ctx, fact) };
        const name = `od-flow/images/${image}.png`, existing = await read(ctx, name, true);
        pngs.push({ name, body: png, expectedContentHash: existing === null ? null : hash(existing) }); captured.push(node.id);
      }
    });
    assertCurrent(); await authorize(ctx);
    if (captured.length) await publish(ctx, loaded, { ...loaded.document, captures: pruneCaptures(captures) }, pngs, assertCurrent, accepted);
    const result = await status(ctx);
    for (const failure of failed) { const node = result.nodes.find(node => node.id === failure.id); if (node && node.capture.status !== 'broken') node.capture = { ...node.capture, status: 'failed', error: { code: failure.code, message: failure.message } }; }
    return { ...result, captured, failed };
  }
  /** Manual overrides on one relation id. Only a manual relation is deleted;
   * every other source is hidden instead, since a rescan would bring it back. */
  async function editEdge(ctx: FlowContext, input: ProjectFlowEdgeEditRequest): Promise<ProjectFlowResponse> {
    if (!input || typeof input !== 'object' || typeof input.edgeId !== 'string' || !EDGE_ID.test(input.edgeId)
      || !['hide', 'show', 'delete', 'unmerge', 'merge', 'update'].includes(input.action)) throw badRequest();
    const loaded = await load(ctx), edge = loaded.response.edges.find(candidate => candidate.id === input.edgeId);
    if (!edge) throw badRequest('Unknown relation.');
    const overrides = { ...loaded.document.edgeOverrides }, current: FlowEdgeOverride = { ...overrides[edge.id] };
    let edges = loaded.document.edges;
    const ownRecords = (record: ProjectFlowEdgeRequest) => record.provenance === 'manual' && flowEdgeIdForRequest(record) === edge.id;
    switch (input.action) {
      case 'hide': current.hidden = true; break;
      case 'show': delete current.hidden; break;
      case 'unmerge': delete current.mergedInto; break;
      case 'merge': {
        const into = loaded.response.edges.find(candidate => candidate.id === input.into);
        if (!into || into.id === edge.id || into.mergedInto || loaded.response.edges.some(other => other.mergedInto === edge.id)) throw badRequest('Choose another relation to merge into.');
        current.mergedInto = into.id; break;
      }
      case 'delete':
        if (edge.provenance !== 'manual' || !edges.some(ownRecords)) throw badRequest('Only manual relations can be deleted. Hide the others.');
        edges = edges.filter(record => !ownRecords(record));
        delete overrides[edge.id];
        for (const [id, other] of Object.entries(overrides)) if (other.mergedInto === edge.id) { const { mergedInto: _, ...rest } = other; if (Object.keys(rest).length) overrides[id] = rest; else delete overrides[id]; }
        break;
      case 'update': {
        if (input.kind !== undefined && !isProjectFlowEdgeKind(input.kind) || input.label !== undefined && (typeof input.label !== 'string' || input.label.length > 160)) throw badRequest();
        if (input.label !== undefined && input.label.trim() !== edge.label) {
          if (edge.provenance !== 'manual' || !edges.some(ownRecords)) throw badRequest('Only manual relations can be renamed.');
          edges = edges.map(record => ownRecords(record) ? normalizeFlowEdgeRequest({ ...record, label: input.label!.trim() }) : record);
          // The renamed relation has a new identity; carry its overrides over.
          const renamed = edges.find(record => record.provenance === 'manual' && record.label === input.label!.trim() && record.from.id === edge.from);
          if (renamed) { const id = flowEdgeIdForRequest(renamed); if (Object.keys(current).length) overrides[id] = { ...current }; }
          delete overrides[edge.id];
        }
        if (input.kind !== undefined) {
          const target = edges.find(record => ownRecords(record));
          if (target) edges = edges.map(record => ownRecords(record) ? { ...record, kind: input.kind! } : record);
          else current.kind = input.kind;
        }
        break;
      }
    }
    if (input.action !== 'delete' && !(input.action === 'update' && input.label !== undefined && input.label.trim() !== edge.label)) {
      if (Object.keys(current).length) overrides[edge.id] = current; else delete overrides[edge.id];
    }
    await publish(ctx, loaded, { ...loaded.document, edges, edgeOverrides: overrides });
    return status(ctx);
  }
  async function setEntry(ctx: FlowContext, input: ProjectFlowEntryRequest): Promise<ProjectFlowResponse> {
    if (!input || typeof input !== 'object' || input.file !== null && !isPageFile(input.file)) throw badRequest();
    const loaded = await load(ctx);
    if (input.file !== null && !loaded.pages.includes(input.file)) throw badRequest('The entry must be a prototype page.');
    if (loaded.document.entry !== input.file) await publish(ctx, loaded, { ...loaded.document, entry: input.file });
    return status(ctx);
  }
  /** Click-probe pages in the headless browser and keep what each click did,
   * keyed by the page's content fingerprint. Static discovery never waits for this. */
  async function observe(ctx: FlowContext, input: ProjectFlowObserveRequest = {}): Promise<ProjectFlowObserveResponse> {
    if (!input || typeof input !== 'object' || Array.isArray(input)
      || input.files !== undefined && (!Array.isArray(input.files) || input.files.length > FLOW_MAX_HTML_FILES || input.files.some(file => !isPageFile(file)))
      || input.force !== undefined && typeof input.force !== 'boolean' || input.expectedRevision !== undefined && typeof input.expectedRevision !== 'string'
      || input.maxElementsPerPage !== undefined && !Number.isSafeInteger(input.maxElementsPerPage)
      || input.timeBudgetMs !== undefined && !Number.isSafeInteger(input.timeBudgetMs)) throw badRequest();
    const loaded = await load(ctx);
    if (input.expectedRevision !== undefined && input.expectedRevision !== loaded.response.revision) throw conflict();
    const wanted = input.files ? new Set(input.files) : null;
    const targets = loaded.response.nodes.filter(node => node.state === null && !node.retired && node.sourceDigest !== null && loaded.pages.includes(node.file)
      && node.viewport.width === FLOW_DEFAULT_VIEWPORT.width && node.viewport.height === FLOW_DEFAULT_VIEWPORT.height
      && (!wanted || wanted.has(node.file)) && (input.force || loaded.document.observations[node.file]?.sourceDigest !== node.sourceDigest));
    const skipped: ProjectFlowObserveResponse['skipped'] = [];
    if (!targets.length) return { ...loaded.response, observed: [], skipped };
    if (!deps.specSnapshots.captureAvailable() || !deps.specSnapshots.withProber) throw new ProjectFlowError('CAPTURE_UNAVAILABLE', 503, 'A system browser is required to observe project Flow.');
    const key = keyFor(ctx), generation = (generations.get(key) ?? 0) + 1; generations.set(key, generation);
    const assertCurrent = () => { if (generations.get(key) !== generation) throw conflict(); };
    const budget = clampFlowObserveBudget(input);
    const results = await deps.specSnapshots.withProber(ctx, session => observeProjectFlow(session, targets, budget, deps.clock));
    assertCurrent(); await authorize(ctx);
    const observations = { ...loaded.document.observations }, observed: string[] = [], accepted = new Map<string, string | null>();
    const now = (deps.clock ?? Date.now)();
    for (const result of results) {
      const node = targets.find(target => target.file === result.file)!;
      if (result.status === 'failed' || result.status === 'skipped') { skipped.push({ file: result.file, code: 'OBSERVE_FAILED', message: result.error ?? 'The page could not be observed.' }); continue; }
      // Only an observation of the bytes still on the line is recorded.
      const after = await fingerprintPrototype(node.file, name => read(ctx, name));
      if (!after || after.digest !== node.sourceDigest) { skipped.push({ file: result.file, code: 'SOURCE_CHANGED', message: 'The page changed while it was observed.' }); continue; }
      for (const dependency of after.files) {
        if (accepted.has(dependency.file) && accepted.get(dependency.file) !== dependency.hash) throw conflict();
        accepted.set(dependency.file, dependency.hash);
      }
      observations[result.file] = { version: 1, sourceDigest: after.digest, observedAt: now, edges: result.edges.slice(0, MAX_OBSERVED_EDGES_PER_PAGE) };
      observed.push(result.file);
      if (result.status === 'partial') skipped.push({ file: result.file, code: 'OBSERVE_PARTIAL', message: 'The observation budget ran out before every control was tried.' });
    }
    if (observed.length) await publish(ctx, loaded, { ...loaded.document, observations }, [], assertCurrent, accepted);
    return { ...(await status(ctx)), observed, skipped };
  }
  async function image(ctx: FlowContext, name: string): Promise<Buffer> {
    if (!/^[a-f0-9]{64}\.png$/.test(name)) throw badRequest();
    await authorize(ctx);
    const document = decodeDocument(await read(ctx, FLOW_FILE, true)), fact = Object.values(document.captures).find(fact => `${fact.image}.png` === name && verified(ctx, fact));
    if (!fact) throw new ProjectFlowError('FILE_NOT_FOUND', 404, 'Flow image not found.');
    const png = await read(ctx, `od-flow/images/${name}`, true);
    if (!png || hash(png) !== fact.pngHash) throw new ProjectFlowError('FILE_NOT_FOUND', 404, 'Flow image not found.');
    await authorize(ctx); return png;
  }
  return { status, saveLayout, addEdge, editEdge, setEntry, observe, sync, image };
}
export type ProjectFlowService = ReturnType<typeof createProjectFlowService>;
