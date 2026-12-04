/** Explicit host task; never inferred from a prompt or a selected skill. */
export type ProjectDocumentDeliveryIntent = 'project-document';
export const PROJECT_DOCUMENT_PATH = 'docs/project.spec.html';
export const PROJECT_DOCUMENT_DELIVERY_ISSUES = [
  'process_failed', 'missing_document', 'empty_document', 'missing_summary',
  'stale_summary', 'invalid_summary', 'unattributed_document', 'unattributed_summary',
  'validation_unavailable',
  // H4 (requirement spec 2.0): the merger's verdicts, one source in `SpecMergeIssue`.
  'missing_draft', 'invalid_draft', 'spec_conflict', 'dangling_element_ref', 'unknown_flow_ref',
  'spec_too_large', 'section_rejected', 'render_failed', 'missing_meta', 'migration_failed',
] as const;
export type ProjectDocumentDeliveryIssue = typeof PROJECT_DOCUMENT_DELIVERY_ISSUES[number];
export const PROJECT_DOCUMENT_DELIVERY_SECTION_OUTCOMES = ['replaced', 'added', 'rejected', 'kept'] as const;
/** Per-section result of a spec merge, stamped next to the verdict so the card can name rejected sections. */
export interface ProjectDocumentDeliverySection {
  id: string;
  outcome: typeof PROJECT_DOCUMENT_DELIVERY_SECTION_OUTCOMES[number];
  issue?: string;
}
/** A terminal delivery verdict, independent of physical process success. */
export interface ProjectDocumentDelivery {
  runId: string;
  projectId: string;
  conversationId: string;
  /** `partial`: the spec was written but some requested sections were rejected (§3.5). */
  status: 'delivered' | 'partial' | 'incomplete';
  issues: ProjectDocumentDeliveryIssue[];
  sections?: ProjectDocumentDeliverySection[];
  /** Project-relative files the merge wrote. */
  written?: string[];
}
const MAX_DELIVERY_SECTIONS = 64 * 8 + 8;
const MAX_WRITTEN = 64;
const SECTION_ID_RE = /^[a-z][A-Za-z0-9.-]{1,120}$/u;
export function normalizeProjectDocumentDelivery(value: unknown): ProjectDocumentDelivery | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const row = value as Record<string, unknown>;
  const id = (v: unknown): v is string => typeof v === 'string' && /^[A-Za-z0-9._-]{1,128}$/u.test(v) && !/^\.+$/u.test(v);
  if (!id(row.runId) || !id(row.projectId) || !id(row.conversationId)
    || row.status !== 'delivered' && row.status !== 'incomplete' && row.status !== 'partial'
    || !Array.isArray(row.issues) || row.issues.length > PROJECT_DOCUMENT_DELIVERY_ISSUES.length
    || row.issues.some(v => !PROJECT_DOCUMENT_DELIVERY_ISSUES.includes(v))
    || new Set(row.issues).size !== row.issues.length
    || (row.status === 'delivered' ? row.issues.length !== 0 : row.issues.length === 0)) return null;
  // The verdict is the load-bearing part; the per-section list and the file
  // list are detail, so an oversized or odd entry is dropped or clipped rather
  // than taking the whole card with it.
  let sections: ProjectDocumentDeliverySection[] | undefined;
  if (Array.isArray(row.sections)) {
    sections = [];
    for (const entry of (row.sections as unknown[]).slice(0, MAX_DELIVERY_SECTIONS)) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
      const section = entry as Record<string, unknown>;
      if (typeof section.id !== 'string' || !SECTION_ID_RE.test(section.id)
        || !PROJECT_DOCUMENT_DELIVERY_SECTION_OUTCOMES.includes(section.outcome as never)) continue;
      sections.push({ id: section.id, outcome: section.outcome as ProjectDocumentDeliverySection['outcome'], ...(typeof section.issue === 'string' && section.issue.length > 0 ? { issue: section.issue.slice(0, 64) } : {}) });
    }
  }
  let written: string[] | undefined;
  if (Array.isArray(row.written)) {
    written = (row.written as unknown[]).filter((v): v is string => typeof v === 'string' && v.length > 0 && v.length <= 512).slice(0, MAX_WRITTEN);
  }
  return { runId: row.runId, projectId: row.projectId, conversationId: row.conversationId,
    status: row.status, issues: [...row.issues] as ProjectDocumentDeliveryIssue[],
    ...(sections ? { sections } : {}), ...(written ? { written } : {}) };
}
