import type { SpecSnapshotViewport } from '../runtime/spec-snapshots.js';
import type { ProjectFlowSemanticSummary } from '../runtime/project-flow-semantics.js';

export const PROJECT_FLOW_VERSION = 1 as const;

/** Shared address for the prototype, Flow, document snapshots and published bundles. */
export interface PrototypeStateReference {
  id: string;
  file: string;
  /** Uses the existing od-state query contract; null addresses the default page. */
  state: string | null;
  viewport: SpecSnapshotViewport;
}

/** Validate before deriving identity. The server resolves relative URLs first
 * and derives this id itself, never trusting the caller's id field. */
export function normalizePrototypeStateReference(ref: Pick<PrototypeStateReference, 'file' | 'state' | 'viewport'>): PrototypeStateReference {
  const file = ref.file;
  const state = ref.state?.trim() || null;
  const { width, height } = ref.viewport;
  if (!file || file.startsWith('/') || /[\\%?#\x00-\x1f]/.test(file)
    || file.split('/').some(part => !part || part.startsWith('.')) || !/\.html?$/i.test(file)
    || state !== null && !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/.test(state)
    || !Number.isSafeInteger(width) || !Number.isSafeInteger(height)
    || width < 240 || height < 240 || width > 3840 || height > 3840) {
    throw new RangeError('Invalid prototype state reference.');
  }
  const id = `page=${encodeURIComponent(file)}&state=${encodeURIComponent(state ?? '')}&viewport=${width}x${height}`;
  return { id, file, state, viewport: { width, height } };
}

/** Collision-free canonical tuple; it does not depend on source bytes or layout. */
export function prototypeStateId(ref: Pick<PrototypeStateReference, 'file' | 'state' | 'viewport'>): string {
  return normalizePrototypeStateReference(ref).id;
}

/** Revive only safe, unique references for currently open files. Extra fields
 * (including caller IDs and capability credentials) never enter tab storage. */
export function normalizePrototypeTabStates(value: unknown, tabs: readonly string[]): PrototypeStateReference[] {
  if (!Array.isArray(value)) return [];
  const openFiles = new Set(tabs);
  const seen = new Set<string>();
  const result: PrototypeStateReference[] = [];
  for (const entry of value.slice(0, 256)) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const record = entry as Record<string, unknown>;
    if (typeof record.file !== 'string' || !openFiles.has(record.file) || seen.has(record.file)
      || (record.state !== null && typeof record.state !== 'string')
      || !record.viewport || typeof record.viewport !== 'object' || Array.isArray(record.viewport)) continue;
    const viewport = record.viewport as Record<string, unknown>;
    if (typeof viewport.width !== 'number' || typeof viewport.height !== 'number') continue;
    try {
      const reference = normalizePrototypeStateReference({ file: record.file, state: record.state as string | null, viewport: { width: viewport.width, height: viewport.height } });
      result.push(reference);
      seen.add(reference.file);
    } catch { /* A malformed saved address must not become a default state. */ }
  }
  return result;
}

export type ProjectFlowCaptureStatus = 'missing' | 'fresh' | 'stale' | 'broken' | 'failed' | 'capturing';
export interface ProjectFlowCapture {
  status: ProjectFlowCaptureStatus;
  /** Same-principal authorized PNG URL. Published bundles replace it with a frozen bundle URL. */
  imageUrl: string | null;
  capturedDigest: string | null;
  capturedAt: number | null;
  error: { code: string; message: string } | null;
}

export interface ProjectFlowNode extends PrototypeStateReference {
  title: string;
  /** Response-only historical capture whose exact tuple is absent from current
   * discovery. A still-referenced missing source remains current and broken. */
  retired?: true;
  /** Digest of page and local CSS/JS/image dependencies, null for a missing source. */
  sourceDigest: string | null;
  capture: ProjectFlowCapture;
}

/** Where a relation comes from. Merging keeps the strongest source:
 * manual > declared > observed > inferred. */
export type ProjectFlowEdgeProvenance = 'declared' | 'inferred' | 'observed' | 'manual';
export const PROJECT_FLOW_EDGE_PROVENANCE_RANK: Readonly<Record<ProjectFlowEdgeProvenance, number>> = { inferred: 0, observed: 1, declared: 2, manual: 3 };
/** What a relation means to a reader. Only `primary` (and `state` inside an
 * expanded page) is drawn by default; the others are opt-in filters. */
export type ProjectFlowEdgeKind = 'primary' | 'back' | 'global' | 'external' | 'state';
export const PROJECT_FLOW_EDGE_KINDS: readonly ProjectFlowEdgeKind[] = ['primary', 'back', 'global', 'external', 'state'];
export function isProjectFlowEdgeKind(value: unknown): value is ProjectFlowEdgeKind {
  return typeof value === 'string' && (PROJECT_FLOW_EDGE_KINDS as readonly string[]).includes(value);
}
/** Prototype markup that declares a relation (see `PROTOTYPE_FLOW_DECLARATION_RULE`). */
export const PROJECT_FLOW_NAV_ATTRIBUTE = 'data-od-nav';
export const PROJECT_FLOW_NAV_KIND_ATTRIBUTE = 'data-od-nav-kind';
export const PROJECT_FLOW_NAV_LABEL_ATTRIBUTE = 'data-od-nav-label';
export const PROJECT_FLOW_TRIGGER_MAX = 160;

/** One relation per (from page, target page/state or URL, normalized label).
 * The id is stable across provenance changes, so a hide/merge override keeps
 * pointing at the same relation after it is re-discovered. */
export interface ProjectFlowEdge {
  id: string;
  from: string;
  to: string | null;
  externalUrl: string | null;
  label: string;
  provenance: ProjectFlowEdgeProvenance;
  kind: ProjectFlowEdgeKind;
  /** Occurrences folded into this relation (links, observed clicks, merged edges). */
  count: number;
  /** Trigger element text, aria-label or selector summary; at most 160 characters. */
  trigger: string | null;
  /** Hidden by a manual override; still returned so the canvas can reveal it. */
  hidden?: true;
  /** Folded into another relation by a manual override (its count moved there). */
  mergedInto?: string;
}

export interface ProjectFlowPosition { x: number; y: number }
export interface ProjectFlowLayout {
  revision: number;
  positions: Record<string, ProjectFlowPosition>;
}

/** The page a reader starts from: user-pinned, else `index.html`, else the
 * page with the fewest incoming and most outgoing relations. */
export interface ProjectFlowEntry { file: string; source: 'manual' | 'index' | 'graph' }

/** Stored runtime-observation status for the pages being read. */
export interface ProjectFlowObservationStatus {
  /** `fresh`: every page has an observation of its current bytes; `partial`: some do; `stale`: observations exist but none match; `none`: never observed. */
  status: 'none' | 'fresh' | 'partial' | 'stale';
  observedAt: number | null;
  /** Pages whose observation matches their current content. */
  pages: string[];
}

/** GET /api/projects/:id/flow: a read-only scan in the authorized actor's clone. */
export interface ProjectFlowResponse {
  version: typeof PROJECT_FLOW_VERSION;
  /** Opaque source/capture/layout revision. Never a preview-scope token. */
  revision: string;
  sourceDigest: string;
  nodes: ProjectFlowNode[];
  edges: ProjectFlowEdge[];
  layout: ProjectFlowLayout;
  captureAvailable: boolean;
  entry: ProjectFlowEntry | null;
  observation: ProjectFlowObservationStatus;
  /** Optional, actor-validated AI interpretation; canonical nodes/edges remain authoritative. */
  semanticSummary?: ProjectFlowSemanticSummary;
}

/** GET /api/projects/:id/flow/viewer: a sandboxed reader for the requested revision. */
export interface ProjectFlowViewerResponse {
  revision: string;
  channel: string;
  html: string;
}

/** PUT /api/projects/:id/flow/layout: positions are merged with surviving stable node ids. */
export interface ProjectFlowLayoutRequest {
  expectedRevision: number;
  positions: Record<string, ProjectFlowPosition>;
}

/** POST /api/projects/:id/flow/sync: captures only the chosen or non-fresh nodes. */
export interface ProjectFlowSyncRequest {
  ids?: string[];
  force?: boolean;
  expectedRevision?: string;
}
export interface ProjectFlowSyncResponse extends ProjectFlowResponse {
  captured: string[];
  failed: Array<{ id: string; code: string; message: string }>;
}

/** POST /api/projects/:id/flow/edges: only explicit navigation observed by the caller. */
export interface ProjectFlowEdgeRequest {
  from: PrototypeStateReference;
  to: PrototypeStateReference | null;
  externalUrl?: string | null;
  label?: string;
  provenance: 'observed' | 'manual';
  /** Optional reader meaning; derived from the targets when omitted. */
  kind?: ProjectFlowEdgeKind;
  /** Trigger summary, at most 160 characters. */
  trigger?: string | null;
}

/** PATCH /api/projects/:id/flow/edges: manual overrides on one relation id.
 * `delete` removes a manual relation; the others apply to any provenance. */
export type ProjectFlowEdgeEditRequest =
  | { action: 'hide' | 'show' | 'delete' | 'unmerge'; edgeId: string }
  | { action: 'merge'; edgeId: string; into: string }
  | { action: 'update'; edgeId: string; kind?: ProjectFlowEdgeKind; label?: string };

/** PUT /api/projects/:id/flow/entry: pin the entry page, or null for automatic. */
export interface ProjectFlowEntryRequest { file: string | null }

/** POST /api/projects/:id/flow/observe: click-probe pages in a headless browser.
 * Budgets are clamped by the daemon; pages whose stored observation matches
 * their current bytes are skipped unless `force`. */
export interface ProjectFlowObserveRequest {
  files?: string[];
  force?: boolean;
  maxElementsPerPage?: number;
  timeBudgetMs?: number;
  expectedRevision?: string;
}
export interface ProjectFlowObserveResponse extends ProjectFlowResponse {
  observed: string[];
  skipped: Array<{ file: string; code: string; message: string }>;
}
