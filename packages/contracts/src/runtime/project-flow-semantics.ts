import { normalizePrototypeStateReference, type ProjectFlowEdge, type ProjectFlowNode } from '../api/project-flow.js';

/** A normal project artifact. It never replaces the daemon-owned Flow file. */
export const PROJECT_FLOW_SUMMARY_PATH = 'docs/project.flow-summary.json';
export const PROJECT_FLOW_SUMMARY_MAX_BYTES = 256 * 1024;
export const PROJECT_FLOW_SUMMARY_MAX_RELATIONS = 256;
export const PROJECT_FLOW_SUMMARY_MAX_EVIDENCE_FILES = 128;

export interface ProjectFlowSemanticEvidence {
  file: string;
  /** SHA-256 of the exact UTF-8 source file bytes, not a capture or dependency digest. */
  sha256: string;
  /** One-based inclusive source lines, at most 200 lines per reference. */
  lineStart: number;
  lineEnd: number;
}

export interface ProjectFlowSemanticRelation {
  id: string;
  from: string;
  to: string;
  label: string;
  condition: string | null;
  kind: 'navigation' | 'state-change' | 'branch' | 'return';
  importance: 'primary' | 'auxiliary';
  /** Semantic interpretation remains inferred even when a source edge was observed. */
  provenance: 'inferred';
  /** Existing canonical edges represented by this relation. Empty = a new AI inference. */
  edgeIds: string[];
  evidence: ProjectFlowSemanticEvidence[];
}

export interface ProjectFlowSemanticDocument {
  version: 1;
  /** Current source-only Flow digest. Layout, captures and this artifact are excluded. */
  sourceDigest: string;
  relations: ProjectFlowSemanticRelation[];
}

export type ProjectFlowSemanticSummary =
  | { status: 'ready'; sourceDigest: string; relations: ProjectFlowSemanticRelation[] }
  | { status: 'stale' | 'invalid' };

type Graph = {
  nodes: readonly (Pick<ProjectFlowNode, 'id' | 'file' | 'state' | 'viewport' | 'retired'> & Partial<Pick<ProjectFlowNode, 'sourceDigest'>>)[];
  edges: readonly ProjectFlowEdge[];
};
const DIGEST = /^[a-f0-9]{64}$/u;
const ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,95}$/u;
function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
function keys(value: Record<string, unknown>, expected: readonly string[]): boolean {
  const actual = Object.keys(value);
  return actual.length === expected.length && expected.every(key => Object.hasOwn(value, key));
}
function text(value: unknown, max: number): value is string {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= max
    && !/[\x00-\x1f\x7f-\x9f]/u.test(value) && !/(?:https?|file|data|javascript|blob):|:\/\//iu.test(value);
}
function evidenceFile(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 512 && !value.startsWith('/')
    && !/[\\%?#:\x00-\x1f\x7f]/u.test(value) && value !== PROJECT_FLOW_SUMMARY_PATH
    && value.split('/').every(part => part.length > 0 && !part.startsWith('.') && !['od-flow', 'od-snapshots'].includes(part));
}
function referenceId(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > 2048) return false;
  const match = /^page=([^&]+)&state=([^&]*)&viewport=(\d+)x(\d+)$/u.exec(value);
  if (!match) return false;
  try {
    return normalizePrototypeStateReference({ file: decodeURIComponent(match[1]!), state: decodeURIComponent(match[2]!) || null,
      viewport: { width: Number(match[3]), height: Number(match[4]) } }).id === value;
  } catch { return false; }
}
function sameState(left: Graph['nodes'][number], right: Graph['nodes'][number]): boolean {
  return left.file === right.file && left.state === right.state && left.retired === right.retired;
}
function compare(left: string, right: string): number { return left < right ? -1 : left > right ? 1 : 0; }

/** Pure shape/reference validation only. The daemon separately verifies current
 * sourceDigest, actor access, file byte hashes and actual inclusive line bounds.
 * Omitting graph parses stale artifacts without confusing staleness with shape errors. */
export function normalizeProjectFlowSemanticDocument(value: unknown, graph?: Graph): ProjectFlowSemanticDocument | null {
  if (!record(value) || !keys(value, ['version', 'sourceDigest', 'relations']) || value.version !== 1
    || typeof value.sourceDigest !== 'string' || !DIGEST.test(value.sourceDigest) || !Array.isArray(value.relations)
    || value.relations.length > PROJECT_FLOW_SUMMARY_MAX_RELATIONS) return null;
  const nodes = new Map<string, Graph['nodes'][number]>(), edges = new Map<string, ProjectFlowEdge>();
  if (graph) {
    for (const node of graph.nodes) {
      if (!referenceId(node.id) || nodes.has(node.id)) return null;
      try { if (normalizePrototypeStateReference(node).id !== node.id) return null; } catch { return null; }
      nodes.set(node.id, node);
    }
    for (const edge of graph.edges) {
      if (!ID.test(edge.id) || edges.has(edge.id) || !nodes.has(edge.from) || edge.to !== null && !nodes.has(edge.to)) return null;
      edges.set(edge.id, edge);
    }
  }
  const relations: ProjectFlowSemanticRelation[] = [], ids = new Set<string>(), usedEdges = new Set<string>(), files = new Map<string, string>();
  for (const entry of value.relations) {
    if (!record(entry) || !keys(entry, ['id', 'from', 'to', 'label', 'condition', 'kind', 'importance', 'provenance', 'edgeIds', 'evidence'])
      || typeof entry.id !== 'string' || !ID.test(entry.id) || ids.has(entry.id) || !referenceId(entry.from) || !referenceId(entry.to)
      || !text(entry.label, 160) || entry.condition !== null && !text(entry.condition, 240)
      || typeof entry.kind !== 'string' || !['navigation', 'state-change', 'branch', 'return'].includes(entry.kind)
      || typeof entry.importance !== 'string' || !['primary', 'auxiliary'].includes(entry.importance) || entry.provenance !== 'inferred'
      || !Array.isArray(entry.edgeIds) || entry.edgeIds.length > 1024 || !Array.isArray(entry.evidence)
      || entry.evidence.length === 0 || entry.evidence.length > 8) return null;
    const from = nodes.get(entry.from), to = nodes.get(entry.to);
    if (graph && (!from || !to || from.retired || to.retired || from.sourceDigest === null || to.sourceDigest === null)) return null;
    const edgeIds: string[] = [], evidence: ProjectFlowSemanticEvidence[] = [], evidenceIds = new Set<string>();
    for (const id of entry.edgeIds) {
      if (typeof id !== 'string' || !ID.test(id) || usedEdges.has(id)) return null;
      const edge = edges.get(id), edgeFrom = edge && nodes.get(edge.from), edgeTo = edge?.to && nodes.get(edge.to);
      if (graph && (!edge || !edgeFrom || !edgeTo || !sameState(from!, edgeFrom) || !sameState(to!, edgeTo) || edge.externalUrl !== null)) return null;
      usedEdges.add(id); edgeIds.push(id);
      if (usedEdges.size > 1024) return null;
    }
    for (const item of entry.evidence) {
      if (!record(item) || !keys(item, ['file', 'sha256', 'lineStart', 'lineEnd']) || !evidenceFile(item.file)
        || typeof item.sha256 !== 'string' || !DIGEST.test(item.sha256) || typeof item.lineStart !== 'number' || typeof item.lineEnd !== 'number'
        || !Number.isSafeInteger(item.lineStart) || !Number.isSafeInteger(item.lineEnd) || item.lineStart < 1
        || item.lineEnd < item.lineStart || item.lineEnd > 1_000_000 || item.lineEnd - item.lineStart >= 200) return null;
      const key = JSON.stringify([item.file, item.lineStart, item.lineEnd]);
      if (evidenceIds.has(key) || files.has(item.file) && files.get(item.file) !== item.sha256) return null;
      evidenceIds.add(key); files.set(item.file, item.sha256);
      if (files.size > PROJECT_FLOW_SUMMARY_MAX_EVIDENCE_FILES) return null;
      evidence.push({ file: item.file, sha256: item.sha256, lineStart: item.lineStart, lineEnd: item.lineEnd });
    }
    ids.add(entry.id);
    relations.push({ id: entry.id, from: entry.from, to: entry.to, label: entry.label.trim(), condition: entry.condition === null ? null : (entry.condition as string).trim(),
      kind: entry.kind as ProjectFlowSemanticRelation['kind'], importance: entry.importance as ProjectFlowSemanticRelation['importance'], provenance: 'inferred',
      edgeIds: edgeIds.sort(), evidence: evidence.sort((a, b) => compare(a.file, b.file) || a.lineStart - b.lineStart || a.lineEnd - b.lineEnd) });
  }
  return { version: 1, sourceDigest: value.sourceDigest, relations: relations.sort((a, b) => compare(a.id, b.id)) };
}

/** One host instruction for an explicitly requested project summary. No AI
 * client, viewing hook, background schedule or publication action lives here. */
export function buildProjectFlowSemanticGenerationPrompt(): string {
  return [
    `Also save an evidence-backed project relationship summary as \`${PROJECT_FLOW_SUMMARY_PATH}\`.`,
    'Do this in the same explicit document task, after the document, prototype edits and snapshot sync are complete.',
    'Then run `od project flow status --project "$OD_PROJECT_ID" --json` and use its current sourceDigest, canonical node IDs and edge IDs; do not reuse the starting digest after editing source.',
    'Read the real prototype and requirement sources. Infer business actions and branch conditions; merge viewport duplicates and semantically equivalent edges only when their file/state endpoints, action and condition match.',
    'Derive the project information architecture from its actual top-level navigation, route hierarchy and requirement headings. Do not invent categories or assume a product domain.',
    'Choose the real entry view for each business area. When a list, overview, home or workbench exists, start there and show the user action before the resulting state; otherwise use the nearest evidenced navigation or section entry.',
    'Organize each primary path as entry -> action -> meaningful decision or condition -> outcome -> return or next task. Branch first by the product\'s own navigation categories, then expand only complex operations into business-relevant steps.',
    'Fold viewport variants, repeated navigation, menus, dialogs, hover states and validation details into the nearest business step unless they change the business outcome. Avoid all-to-all links, file-order chains and duplicate paths.',
    'Use concise verb-object labels and the smallest complete set of primary relations that explains the main user journeys. Preserve distinct roles, permissions, success, failure, retry and return paths when the sources establish them.',
    'Keep success, failure, retry and return branches distinct. Never modify canonical edges, discard their evidence, or claim an AI relationship was observed or manually entered.',
    'Use importance primary for category entries, user actions, decisions and outcomes; auxiliary may identify repeated menu/navigation links or incidental UI states for a folded overview. Leave uncertain relationships out and describe them as open questions in the document.',
    'The JSON has exactly version:1, sourceDigest, relations. Each relation has exactly id, from, to, label, condition (null or a short condition), kind (navigation|state-change|branch|return), importance (primary|auxiliary), provenance:"inferred", edgeIds, evidence.',
    'Use short ASCII ids (letters, digits, underscore, hyphen). Each canonical edge ID may appear once, only with matching file/state endpoints; an empty edgeIds array means a new AI inference, never established navigation.',
    'Every relation needs 1–8 evidence objects with exactly file, sha256, lineStart, lineEnd. Use safe project-relative source paths, the SHA-256 of final file bytes, and one-based inclusive existing source lines (at most 200 lines each). Calculate hashes from the actual files, never invent them.',
    'Do not cite this summary itself or daemon-owned od-flow/od-snapshots files. Do not include URLs, credentials, tokens, capture URLs, private revision, timestamps or unrecognized fields. Limit the summary to 256 relations and 128 source files.',
    'Reading a view never requests this task. Do not publish or approve a share; the host validates current evidence before using or freezing the summary.',
  ].join('\n');
}
