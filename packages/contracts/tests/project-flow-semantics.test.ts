import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { normalizePrototypeStateReference, type ProjectFlowEdge } from '../src/api/project-flow.js';
import { buildProjectFlowSemanticGenerationPrompt, normalizeProjectFlowSemanticDocument, PROJECT_FLOW_SUMMARY_PATH,
  type ProjectFlowSemanticDocument } from '../src/runtime/project-flow-semantics.js';

const ref = (file: string, state: string | null = null, width = 960) => normalizePrototypeStateReference({ file, state, viewport: { width, height: 640 } });
const a = ref('orders.html'), wide = ref('orders.html', null, 1440), b = ref('orders.html', 'approved'), bWide = ref('orders.html', 'approved', 1440), failed = ref('orders.html', 'failed');
const edge = (id: string, from = a.id, to = b.id): ProjectFlowEdge => ({ id, from, to, externalUrl: null, label: 'Approve', provenance: 'observed', kind: 'primary', count: 1, trigger: null });
const graph = { nodes: [a, wide, b, bWide, failed], edges: [edge('edge-approval'), edge('edge-wide', wide.id, bWide.id), edge('edge-failure', a.id, failed.id)] };
function input(): ProjectFlowSemanticDocument {
  return { version: 1, sourceDigest: 'a'.repeat(64), relations: [{ id: 'approval', from: a.id, to: b.id, label: 'Approve order', condition: 'Approval succeeds',
    kind: 'branch', importance: 'primary', provenance: 'inferred', edgeIds: ['edge-wide', 'edge-approval'],
    evidence: [{ file: 'orders.html', sha256: 'b'.repeat(64), lineStart: 12, lineEnd: 18 }] }] };
}

describe('evidence-backed AI Flow sidecar', () => {
  it('groups equivalent viewport edges while retaining every original member and distinct failure evidence', () => {
    const value = input();
    value.relations.push({ ...value.relations[0]!, id: 'failure', to: failed.id, label: 'Show failure', condition: 'Approval fails',
      edgeIds: ['edge-failure'], evidence: [{ file: 'orders.html', sha256: 'b'.repeat(64), lineStart: 21, lineEnd: 24 }] });
    const before = JSON.stringify({ value, graph });
    const normalized = normalizeProjectFlowSemanticDocument(value, graph)!;
    expect(normalized.relations[0]!.edgeIds).toEqual(['edge-approval', 'edge-wide']);
    expect(normalized.relations[1]!.condition).toBe('Approval fails');
    expect(normalized.relations.every(relation => relation.provenance === 'inferred')).toBe(true);
    expect(graph.edges[0]!.provenance).toBe('observed');
    expect(JSON.stringify({ value, graph })).toBe(before);
    value.relations[0]!.evidence[0]!.lineStart = 99;
    expect(normalized.relations[0]!.evidence[0]!.lineStart).toBe(12);
  });

  it('accepts a new inferred association with source evidence without creating a canonical edge', () => {
    const value = input(); value.relations[0]!.edgeIds = []; value.relations[0]!.importance = 'auxiliary';
    expect(normalizeProjectFlowSemanticDocument(value, graph)?.relations[0]!.edgeIds).toEqual([]);
    expect(graph.edges).toHaveLength(3);
  });

  it('parses shape independently of current source access so callers can distinguish stale from malformed', () => {
    const value = input(); value.sourceDigest = 'c'.repeat(64);
    expect(normalizeProjectFlowSemanticDocument(value)?.sourceDigest).toBe('c'.repeat(64));
    expect(normalizeProjectFlowSemanticDocument(value, { ...graph, nodes: [a] })).toBeNull();
  });

  it.each(['../outside.html', '/outside.html', '.git/config', 'a/.secret', 'https://example.test/page.html', 'a%2fb.html', 'a?token=value', 'a\\b.html', 'od-flow/flow.json', 'od-snapshots/x.png', PROJECT_FLOW_SUMMARY_PATH])('rejects unsafe/private/self evidence path %s', file => {
    const value = input(); value.relations[0]!.evidence[0]!.file = file;
    expect(normalizeProjectFlowSemanticDocument(value, graph)).toBeNull();
  });

  it('rejects forged canonical identities, unknown edges, wrong endpoint states and historical nodes', () => {
    for (const mutate of [
      (value: ProjectFlowSemanticDocument) => { value.relations[0]!.from = 'page=../private.html&state=&viewport=960x640'; },
      (value: ProjectFlowSemanticDocument) => { value.relations[0]!.to = ref('unknown.html').id; },
      (value: ProjectFlowSemanticDocument) => { value.relations[0]!.edgeIds = ['unknown']; },
      (value: ProjectFlowSemanticDocument) => { value.relations[0]!.edgeIds = ['edge-failure']; },
    ]) { const value = input(); mutate(value); expect(normalizeProjectFlowSemanticDocument(value, graph)).toBeNull(); }
    expect(normalizeProjectFlowSemanticDocument(input(), { ...graph, nodes: graph.nodes.map(node => node.id === b.id ? { ...node, retired: true as const } : node) })).toBeNull();
    expect(normalizeProjectFlowSemanticDocument(input(), { ...graph, nodes: graph.nodes.map(node => node.id === b.id ? { ...node, sourceDigest: null } : node) })).toBeNull();
    expect(normalizeProjectFlowSemanticDocument(input(), { ...graph, edges: graph.edges.map(item => item.id === 'edge-approval' ? { ...item, externalUrl: 'https://outside.test' } : item) })).toBeNull();
  });

  it('rejects ambiguous duplicate IDs/members and inconsistent source file hashes', () => {
    const duplicate = input(); duplicate.relations.push({ ...duplicate.relations[0]! });
    expect(normalizeProjectFlowSemanticDocument(duplicate, graph)).toBeNull();
    duplicate.relations[1]!.id = 'different-id';
    expect(normalizeProjectFlowSemanticDocument(duplicate, graph)).toBeNull();
    const hashes = input(); hashes.relations[0]!.evidence.push({ ...hashes.relations[0]!.evidence[0]!, sha256: 'c'.repeat(64), lineStart: 22, lineEnd: 28 });
    expect(normalizeProjectFlowSemanticDocument(hashes, graph)).toBeNull();
    const duplicatedEdge = input(); duplicatedEdge.relations[0]!.edgeIds.push('edge-approval');
    expect(normalizeProjectFlowSemanticDocument(duplicatedEdge, graph)).toBeNull();
  });

  it('rejects provenance promotion, URL/control labels, coerced enums and arbitrary extra fields', () => {
    for (const patch of [{ provenance: 'observed' }, { label: 'https://private.test?token=secret' }, { condition: 'ok\nnext' },
      { kind: ['branch'] }, { importance: ['primary'] }, { token: 'must-not-survive' }]) {
      const value = input(); Object.assign(value.relations[0]!, patch);
      expect(normalizeProjectFlowSemanticDocument(value, graph)).toBeNull();
    }
    expect(normalizeProjectFlowSemanticDocument({ ...input(), revision: 'private' }, graph)).toBeNull();
  });

  it('bounds model output, evidence counts and source line ranges without pretending to verify bytes', () => {
    const value = input(); const relation = value.relations[0]!;
    value.relations = Array.from({ length: 257 }, (_, i) => ({ ...relation, id: 'relation-' + i, edgeIds: [] }));
    expect(normalizeProjectFlowSemanticDocument(value, graph)).toBeNull();
    for (const patch of [{ lineStart: 0 }, { lineEnd: 11 }, { lineEnd: 212 }, { lineStart: 1.1 }, { sha256: 'invented' }]) {
      const next = input(); Object.assign(next.relations[0]!.evidence[0]!, patch);
      expect(normalizeProjectFlowSemanticDocument(next, graph)).toBeNull();
    }
    const missing = input(); missing.relations[0]!.evidence = [];
    expect(normalizeProjectFlowSemanticDocument(missing, graph)).toBeNull();
    const tooMany = input(); tooMany.relations[0]!.evidence = Array.from({ length: 9 }, (_, i) => ({ file: 'source-' + i + '.html', sha256: 'b'.repeat(64), lineStart: 1, lineEnd: 1 }));
    expect(normalizeProjectFlowSemanticDocument(tooMany, graph)).toBeNull();
    // Actual file existence, byte SHA and the last line are enforced by the authorized daemon reader.
    expect(normalizeProjectFlowSemanticDocument(input(), graph)).not.toBeNull();
  });

  it('bounds distinct source files and normalizes reordered equivalent evidence deterministically', () => {
    const value = input(); const relation = value.relations[0]!;
    value.relations = Array.from({ length: 128 }, (_, i) => ({ ...relation, id: 'relation-' + i, edgeIds: [],
      evidence: [{ file: 'source-' + i + '.html', sha256: 'b'.repeat(64), lineStart: 1, lineEnd: 1 }] }));
    expect(normalizeProjectFlowSemanticDocument(value, graph)?.relations).toHaveLength(128);
    value.relations.push({ ...relation, id: 'overflow', edgeIds: [], evidence: [{ file: 'one-too-many.html', sha256: 'b'.repeat(64), lineStart: 1, lineEnd: 1 }] });
    expect(normalizeProjectFlowSemanticDocument(value, graph)).toBeNull();
    const reordered = input(); reordered.relations[0]!.edgeIds.reverse();
    expect(normalizeProjectFlowSemanticDocument(reordered, graph)).toEqual(normalizeProjectFlowSemanticDocument(input(), graph));
  });

  it('ships a valid skill example and the same explicit-generation safety contract', () => {
    const skill = readFileSync(new URL('../../../skills/prototype-spec-doc/SKILL.md', import.meta.url), 'utf8');
    const section = skill.split('## AI relationship summary (when explicitly requested)')[1]!.split('## Prototype states')[0]!;
    const sample = JSON.parse(/```json\n([\s\S]*?)\n```/u.exec(section)![1]!) as unknown;
    expect(normalizeProjectFlowSemanticDocument(sample, graph)).not.toBeNull();
    const prompt = buildProjectFlowSemanticGenerationPrompt();
    for (const content of [PROJECT_FLOW_SUMMARY_PATH, 'od project flow status --project "$OD_PROJECT_ID" --json', 'sourceDigest', 'sha256', 'lineStart', 'lineEnd',
      'top-level', 'list, overview, home or workbench', 'entry -> action -> meaningful decision',
      'navigation categories', 'Avoid all-to-all links', 'success, failure, retry and return']) {
      expect(prompt).toContain(content); expect(section).toContain(content);
    }
    expect(prompt).not.toMatch(/pipeline/iu);
    expect(prompt).toContain('Reading a view never requests this task');
    expect(prompt).toContain('Do not publish or approve a share');
    expect(section).toContain('same document task');
  });
});
