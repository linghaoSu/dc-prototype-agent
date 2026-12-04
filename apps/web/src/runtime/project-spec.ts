/**
 * H4 slice C — pure state for the requirement-spec side panel.
 *
 * Everything the `SpecSectionsPanel` draws is derived here from the spec and
 * its outdated report: the screen → section tree, each row's status, which
 * rows are ticked by default (the ones with reasons), which rows are merely
 * suggested (`suggestedWith`, shown but not ticked), the designer-facing
 * wording of every outdated reason, and the exact `POST /spec/update` body
 * with its `baseFingerprint` CAS baseline. The component only draws.
 *
 * Also home to the two small cross-viewer hand-offs (open the document at a
 * screen; open a page and flash an element) so the viewers never need a prop
 * chain through the workspace for a one-shot intent.
 */

import {
  SCREEN_SECTION_KINDS,
  type AnySection,
  type OutdatedReason,
  type ProjectSpec,
  type ProjectSpecScreen,
  type ProjectSpecUpdateRequest,
  type SectionKind,
  type SpecOutdatedReport,
  type SpecOutdatedSection,
} from '@open-design/contracts';
import type { Dict } from '../i18n/types';

type Translate = (key: keyof Dict, vars?: Record<string, string | number>) => string;

export type SpecRowStatus = 'fresh' | 'outdated' | 'rejected' | 'generating';

export interface SpecTreeRow {
  id: string;
  kind: SectionKind;
  screenId: string | null;
  status: SpecRowStatus;
  reasons: OutdatedReason[];
  /** Section ids whose outdated row suggests regenerating this one too. */
  suggestedBy: string[];
  /** Rows a user may tick: anything that exists in the spec. Missing kinds are listed but disabled. */
  present: boolean;
  /** Answered-question count for `questions` rows (the ⓘ hint). */
  answeredQuestions: number;
}

export interface SpecTreeScreen {
  id: string;
  title: string;
  file: string;
  retired: boolean;
  rows: SpecTreeRow[];
  outdatedCount: number;
}

export interface SpecTree {
  /** Document-level rows: flow, overview (when present), global questions (when present). */
  top: SpecTreeRow[];
  screens: SpecTreeScreen[];
  newScreens: SpecOutdatedReport['newScreens'];
  outdatedCount: number;
}

const kindLabelKey: Record<SectionKind, keyof Dict> = {
  overview: 'projectSpec.kind.overview',
  flow: 'projectSpec.kind.flow',
  purpose: 'projectSpec.kind.purpose',
  entryExit: 'projectSpec.kind.entryExit',
  stateMachine: 'projectSpec.kind.stateMachine',
  rules: 'projectSpec.kind.rules',
  fields: 'projectSpec.kind.fields',
  acceptance: 'projectSpec.kind.acceptance',
  annotations: 'projectSpec.kind.annotations',
  questions: 'projectSpec.kind.questions',
};

export function sectionKindLabel(kind: SectionKind, t: Translate): string {
  return t(kindLabelKey[kind]);
}

const rejectionIssueKey: Record<string, keyof Dict> = {
  dangling_element_ref: 'projectSpec.issue.danglingElementRef',
  unknown_flow_ref: 'projectSpec.issue.unknownFlowRef',
  dangling_internal_ref: 'projectSpec.issue.danglingInternalRef',
  spec_too_large: 'projectSpec.issue.specTooLarge',
  unrequested: 'projectSpec.issue.unrequested',
  spec_conflict: 'projectSpec.issue.specConflict',
  invalid_schema: 'projectSpec.issue.invalidSchema',
  invalid_draft: 'projectSpec.issue.invalidSchema',
  id_mismatch: 'projectSpec.issue.idMismatch',
  unknown_screen: 'projectSpec.issue.unknownScreen',
  page_missing: 'projectSpec.issue.pageMissing',
  unsafe_path: 'projectSpec.issue.unsafePath',
  missing_meta: 'projectSpec.issue.missingMeta',
  render_failed: 'projectSpec.issue.renderFailed',
};

/** A merge issue code (`SpecValidationIssueCode` / `SpecMergeIssue` / `unrequested`) in designer words. */
export function describeSpecIssue(issue: string, t: Translate): string {
  const key = rejectionIssueKey[issue];
  return key ? t(key) : t('projectSpec.issue.other');
}

/** Designer wording for one reason. Never spells a code word or an internal id; element ids are the page's own labels. */
export function describeOutdatedReason(reason: OutdatedReason, t: Translate): string {
  switch (reason.kind) {
    case 'page-changed':
      return t('projectSpec.reason.pageChanged', { file: reason.file });
    case 'element-missing':
      return t('projectSpec.reason.elementMissing', { count: reason.elementIds.length, elements: reason.elementIds.join(', ') });
    case 'page-missing':
      return t('projectSpec.reason.pageMissing', { file: reason.file });
    case 'flow-changed':
      return t('projectSpec.reason.flowChanged');
    case 'state-missing':
      return t('projectSpec.reason.stateMissing', { state: reason.state, file: reason.file });
    case 'section-rejected':
      return t('projectSpec.reason.sectionRejected', { issue: describeSpecIssue(reason.issue, t) });
    case 'question-answered':
      return t('projectSpec.reason.questionAnswered', { count: reason.questionIds.length });
    default:
      return '';
  }
}

/** Every reason of a row, one line each. */
export function describeOutdatedReasons(reasons: readonly OutdatedReason[], t: Translate): string[] {
  return reasons.map((reason) => describeOutdatedReason(reason, t)).filter(Boolean);
}

function statusFor(row: SpecOutdatedSection | undefined, generating: ReadonlySet<string>, id: string): SpecRowStatus {
  if (generating.has(id)) return 'generating';
  if (!row || row.reasons.length === 0) return 'fresh';
  return row.reasons.some((reason) => reason.kind === 'section-rejected') ? 'rejected' : 'outdated';
}

function answeredCount(section: AnySection | undefined): number {
  if (!section || section.kind !== 'questions') return 0;
  return section.body.items.filter((item) => item.status === 'answered').length;
}

/** Map sectionId → ids of the outdated rows that list it in `suggestedWith`. */
export function suggestionsByTarget(report: SpecOutdatedReport | null): Map<string, string[]> {
  const out = new Map<string, string[]>();
  if (!report) return out;
  for (const row of report.sections) {
    if (row.reasons.length === 0) continue;
    for (const target of row.suggestedWith ?? []) {
      const list = out.get(target) ?? [];
      if (!list.includes(row.id)) list.push(row.id);
      out.set(target, list);
    }
  }
  return out;
}

/**
 * Screen → eight sections (document order), plus the document-level rows.
 * Sections the spec does not have yet are listed disabled so the tree reads the
 * same for every screen.
 */
export function buildSpecTree(spec: ProjectSpec, report: SpecOutdatedReport | null, generating: ReadonlySet<string> = new Set()): SpecTree {
  const byId = new Map<string, SpecOutdatedSection>();
  for (const row of report?.sections ?? []) byId.set(row.id, row);
  const suggested = suggestionsByTarget(report);
  const row = (id: string, kind: SectionKind, screenId: string | null, section: AnySection | undefined): SpecTreeRow => {
    const outdated = byId.get(id);
    return {
      id, kind, screenId,
      status: section ? statusFor(outdated, generating, id) : 'fresh',
      reasons: section ? (outdated?.reasons ?? []) : [],
      suggestedBy: section ? (suggested.get(id) ?? []) : [],
      present: Boolean(section),
      answeredQuestions: answeredCount(section),
    };
  };
  const top: SpecTreeRow[] = [row(spec.flow.id, 'flow', null, spec.flow)];
  if (spec.overview) top.push(row(spec.overview.id, 'overview', null, spec.overview));
  const screens: SpecTreeScreen[] = spec.screens.map((screen) => {
    const rows = SCREEN_SECTION_KINDS.map((kind) => row(`${screen.id}.${kind}`, kind, screen.id, screen.sections[kind] as AnySection | undefined));
    return {
      id: screen.id, title: screen.title, file: screen.file, retired: Boolean(screen.retired), rows,
      outdatedCount: rows.filter((r) => r.status === 'outdated' || r.status === 'rejected').length,
    };
  });
  if (spec.questions) top.push(row(spec.questions.id, 'questions', null, spec.questions));
  const all = [...top, ...screens.flatMap((s) => s.rows)];
  return {
    top, screens,
    newScreens: report?.newScreens ?? [],
    outdatedCount: all.filter((r) => r.status === 'outdated' || r.status === 'rejected').length,
  };
}

/** Default ticks: exactly the sections that have at least one reason (never the `suggestedWith` ones). */
export function defaultSpecSelection(report: SpecOutdatedReport | null): Set<string> {
  return new Set((report?.sections ?? []).filter((row) => row.reasons.length > 0).map((row) => row.id));
}

export function outdatedCountFromReport(report: SpecOutdatedReport | null): number {
  return (report?.sections ?? []).filter((row) => row.reasons.length > 0).length;
}

export interface SpecUpdateSelection {
  sectionIds: ReadonlySet<string>;
  /** Indices into `report.newScreens` the user ticked. */
  newScreens: ReadonlySet<number>;
}

/** Rows a user may tick: present in the spec and not mid-regeneration. */
export function checkableRows(tree: SpecTree): SpecTreeRow[] {
  return [...tree.top, ...tree.screens.flatMap((s) => s.rows)].filter((row) => row.present && row.status !== 'generating');
}

/** The ticked ids that are actually checkable right now (a stale tick on a generating or absent row is dropped). */
export function effectiveSelection(tree: SpecTree, selection: ReadonlySet<string>): string[] {
  return checkableRows(tree).map((row) => row.id).filter((id) => selection.has(id));
}

/**
 * The `POST /spec/update` body for the ticked rows. `baseFingerprint` is the
 * report's fingerprint — the CAS baseline the daemon compares against the spec
 * it holds, so a report that went stale is refused (409) instead of merged.
 * Section ids are emitted in document order so the body is stable; ids that
 * are not checkable (absent, generating, unknown) never enter the body.
 */
export function buildSpecUpdateRequest(tree: SpecTree, report: SpecOutdatedReport, selection: SpecUpdateSelection): ProjectSpecUpdateRequest | null {
  const sectionIds = effectiveSelection(tree, selection.sectionIds);
  const newScreens = report.newScreens.filter((_, index) => selection.newScreens.has(index));
  if (sectionIds.length === 0 && newScreens.length === 0) return null;
  const reasonsById = new Map(report.sections.map((row) => [row.id, row.reasons] as const));
  const reason = sectionIds
    .map((sectionId) => ({ sectionId, reasons: reasonsById.get(sectionId) ?? [] }))
    .filter((entry) => entry.reasons.length > 0);
  return {
    mode: 'sections',
    sectionIds,
    ...(newScreens.length > 0 ? { newScreens } : {}),
    baseFingerprint: report.specFingerprint,
    ...(reason.length > 0 ? { reason } : {}),
  };
}

/** Pages (and recorded versions) a sections update would read — shown under the button (§5.2). */
export function pagesReadForSelection(spec: ProjectSpec, selection: ReadonlySet<string>): Array<{ file: string; versionId: string | null }> {
  const seen = new Map<string, string | null>();
  const visit = (section: AnySection) => {
    if (!selection.has(section.id)) return;
    for (const ref of section.sourceRefs) if (!seen.has(ref.file)) seen.set(ref.file, ref.versionId);
  };
  visit(spec.flow);
  if (spec.overview) visit(spec.overview);
  if (spec.questions) visit(spec.questions);
  for (const screen of spec.screens) for (const kind of SCREEN_SECTION_KINDS) {
    const section = screen.sections[kind];
    if (section) visit(section as AnySection);
  }
  return [...seen.entries()].map(([file, versionId]) => ({ file, versionId }));
}

// ------------------------------------------------------------- lookups ----

export function screenForFile(spec: ProjectSpec, file: string): ProjectSpecScreen | null {
  return spec.screens.find((screen) => screen.file === file && !screen.retired)
    ?? spec.screens.find((screen) => screen.file === file) ?? null;
}

export function screenForNodeId(spec: ProjectSpec, nodeId: string): ProjectSpecScreen | null {
  return spec.screens.find((screen) => screen.nodeIds.includes(nodeId)) ?? null;
}

export interface SpecPin { n: number; elementId: string; label: string; lost: boolean }

/** The numbered pins of a screen's annotations section, for the live page (`od:spec-pins`). */
export function pinsForScreen(screen: ProjectSpecScreen | null): SpecPin[] {
  const section = screen?.sections.annotations;
  if (!section) return [];
  return section.body.items.map((item) => ({ n: item.n, elementId: item.elementId, label: item.label, lost: item.anchor === 'lost' }));
}

/** The screen a Flow node belongs to, falling back to the node's page (variant nodes the spec did not list). */
export function screenForNode(spec: ProjectSpec, nodeId: string, file: string | null): ProjectSpecScreen | null {
  return screenForNodeId(spec, nodeId) ?? (file ? screenForFile(spec, file) : null);
}

/** Element ids a report says are gone, per file — the panel labels them "no longer on the page". */
export function missingElementsByFile(report: SpecOutdatedReport | null): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>();
  for (const row of report?.sections ?? []) for (const reason of row.reasons) {
    if (reason.kind !== 'element-missing') continue;
    const set = out.get(reason.file) ?? new Set<string>();
    for (const id of reason.elementIds) set.add(id);
    out.set(reason.file, set);
  }
  return out;
}

/** The elements a section row can point at on its page, with their product labels. */
export function sectionElementTargets(section: AnySection): Array<{ elementId: string; label: string }> {
  const out: Array<{ elementId: string; label: string }> = [];
  const seen = new Set<string>();
  const push = (elementId: string | undefined, label: string) => {
    if (!elementId || seen.has(elementId)) return;
    seen.add(elementId);
    out.push({ elementId, label });
  };
  switch (section.kind) {
    case 'annotations': for (const item of section.body.items) push(item.elementId, item.label); break;
    case 'fields': for (const field of section.body.fields) push(field.elementId, field.label); break;
    case 'rules': for (const rule of section.body.rules) for (const id of rule.elementIds ?? []) push(id, rule.text); break;
    case 'stateMachine': for (const tr of section.body.transitions) for (const id of tr.elementIds ?? []) push(id, section.body.events.find((e) => e.id === tr.event)?.label ?? tr.event); break;
    case 'acceptance': for (const sc of section.body.scenarios) for (const id of sc.elementIds ?? []) push(id, sc.title); break;
    case 'questions': for (const q of section.body.items) for (const id of q.elementIds ?? []) push(id, q.text); break;
    default: break;
  }
  return out;
}

/** The prototype-state reference of a screen (its first Flow node), for opening the page beside the document. */
export function screenStateReference(screen: ProjectSpecScreen): { file: string; state: string | null; viewport: { width: number; height: number } } {
  const nodeId = screen.nodeIds[0];
  let state: string | null = null;
  let viewport = { width: 1440, height: 900 };
  if (nodeId) {
    const params = new URLSearchParams(nodeId);
    state = params.get('state') || null;
    const match = /^(\d{3,4})x(\d{3,4})$/.exec(params.get('viewport') ?? '');
    if (match) viewport = { width: Number(match[1]), height: Number(match[2]) };
  }
  return { file: screen.file, state, viewport };
}

// ----------------------------------------------------------- hand-offs ----

export interface SpecFocusIntent { screenId?: string; sectionId?: string; nodeId?: string; file?: string }
export interface ElementHighlightIntent { odId: string; pins: SpecPin[] }

const specFocus = new Map<string, SpecFocusIntent>();
const elementHighlight = new Map<string, ElementHighlightIntent>();
const intentListeners = new Set<() => void>();

/** A viewer that is already mounted on the target file learns about a new intent through this. */
export function subscribeSpecIntents(listener: () => void): () => void {
  intentListeners.add(listener);
  return () => { intentListeners.delete(listener); };
}
function notifyIntents(): void {
  for (const listener of [...intentListeners]) listener();
}

/** Flow canvas / sidebar → "open the document and scroll to this screen". Consumed once by the document viewer. */
export function requestSpecFocus(projectId: string, intent: SpecFocusIntent): void {
  specFocus.set(projectId, intent);
  notifyIntents();
}
export function consumeSpecFocus(projectId: string): SpecFocusIntent | null {
  const intent = specFocus.get(projectId) ?? null;
  specFocus.delete(projectId);
  return intent;
}

/** Sidebar → "open this page and flash this element (with the screen's pins)". Consumed once by the page viewer. */
export function requestElementHighlight(projectId: string, file: string, intent: ElementHighlightIntent): void {
  elementHighlight.set(`${projectId}\0${file}`, intent);
  notifyIntents();
}
export function consumeElementHighlight(projectId: string, file: string): ElementHighlightIntent | null {
  const key = `${projectId}\0${file}`;
  const intent = elementHighlight.get(key) ?? null;
  elementHighlight.delete(key);
  return intent;
}

/** Test seam. */
export function _resetProjectSpecIntentsForTests(): void {
  specFocus.clear();
  elementHighlight.clear();
  intentListeners.clear();
}
