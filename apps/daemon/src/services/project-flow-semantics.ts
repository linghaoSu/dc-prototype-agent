import { createHash } from 'node:crypto';
import {
  PROJECT_FLOW_SUMMARY_PATH, PROJECT_FLOW_SUMMARY_MAX_BYTES, PROJECT_FLOW_SUMMARY_MAX_EVIDENCE_FILES, normalizeProjectFlowSemanticDocument,
  type ProjectFlowEdge, type ProjectFlowNode, type ProjectFlowSemanticSummary,
} from '@open-design/contracts';

/** A companion is an authored inference, never navigation authority or an AI
 * request. Only already-discovered project files may supply its evidence. */
export async function readProjectFlowSemanticSummary(
  read: (name: string) => Promise<Buffer | null>, sourceDigest: string,
  graph: { nodes: ProjectFlowNode[]; edges: ProjectFlowEdge[] }, allowedFiles: ReadonlySet<string>,
): Promise<ProjectFlowSemanticSummary | undefined> {
  const bytes = await read(PROJECT_FLOW_SUMMARY_PATH);
  if (bytes === null) return undefined;
  if (bytes.length > PROJECT_FLOW_SUMMARY_MAX_BYTES) return { status: 'invalid' };
  let input: unknown;
  try { input = JSON.parse(bytes.toString('utf8')); } catch { return { status: 'invalid' }; }
  const shaped = normalizeProjectFlowSemanticDocument(input);
  if (!shaped) return { status: 'invalid' };
  if (shaped.sourceDigest !== sourceDigest) return { status: 'stale' };
  const document = normalizeProjectFlowSemanticDocument(shaped, graph);
  if (!document) return { status: 'invalid' };
  const evidence = document.relations.flatMap(relation => relation.evidence);
  if (evidence.some(item => !allowedFiles.has(item.file))) return { status: 'invalid' };
  const files = new Set(evidence.map(item => item.file));
  if (files.size > PROJECT_FLOW_SUMMARY_MAX_EVIDENCE_FILES) return { status: 'invalid' };
  for (const file of files) {
    const body = await read(file);
    if (!body) return { status: 'stale' };
    const digest = createHash('sha256').update(body).digest('hex');
    if (evidence.some(item => item.file === file && item.sha256 !== digest)) return { status: 'stale' };
    const lines = body.toString('utf8').split('\n').length;
    if (evidence.some(item => item.file === file && item.lineEnd > lines)) return { status: 'invalid' };
  }
  return { status: 'ready', sourceDigest, relations: document.relations };
}
