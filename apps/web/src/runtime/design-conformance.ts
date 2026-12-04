/**
 * Pure helpers for the design-conformance surfaces (viewer badge, side
 * panel, execution record). No DOM, no React: the components only draw what
 * these functions return, so the wording and grouping are unit-testable.
 */

import type {
  ArtifactManifest,
  DesignConformanceCachedSummary,
  DesignConformanceIssue,
  DesignConformanceIssueKind,
  DesignConformanceSummary,
  ProjectFile,
} from '@open-design/contracts';

import type { Dict } from '../i18n/types';

export type TranslateFn = (key: keyof Dict, vars?: Record<string, string | number>) => string;

export type ConformanceBadgeState =
  | { kind: 'hidden' }
  | { kind: 'ok' }
  | { kind: 'issues'; count: number; errors: number };

/** What the toolbar badge shows for a summary; `hidden` when there is nothing to say. */
export function conformanceBadgeState(summary: DesignConformanceSummary | null | undefined): ConformanceBadgeState {
  if (!summary) return { kind: 'hidden' };
  if (summary.issueCount === 0) return { kind: 'ok' };
  return { kind: 'issues', count: summary.issueCount, errors: summary.bySeverity.error };
}

/**
 * The run-end cache a daemon wrote into a page's `.artifact.json`, when it is
 * well-formed AND still describes this file: the page's size and mtime must
 * match what was checked, and the design system must be the one the project
 * uses now. A manual edit, a design-system switch or an older sidecar is
 * ignored rather than shown as a stale badge.
 *
 * Known trade-off: the cache also records `designSystemDigest`, but the web
 * has no current digest to compare it with (the file listing does not carry
 * one), so editing the design system's tokens under the same id keeps the
 * cached badge until the page is re-run or the panel fetches the live report.
 */
export function cachedConformanceSummary(
  manifest: ArtifactManifest | null | undefined,
  file?: { size?: number; mtime?: number } | null,
  currentDesignSystemId?: string | null,
): DesignConformanceCachedSummary | null {
  const raw = manifest?.metadata?.designConformance;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const cached = raw as Partial<DesignConformanceCachedSummary>;
  if (cached.version !== 1 || typeof cached.designSystemId !== 'string' || typeof cached.sourceSha256 !== 'string') return null;
  if (typeof cached.fileSize !== 'number' || typeof cached.fileMtime !== 'number') return null;
  const summary = cached.summary;
  if (!summary || typeof summary !== 'object' || typeof summary.issueCount !== 'number' || !summary.bySeverity) return null;
  if (file && (file.size !== cached.fileSize || file.mtime !== cached.fileMtime)) return null;
  if (currentDesignSystemId && cached.designSystemId !== currentDesignSystemId) return null;
  return cached as DesignConformanceCachedSummary;
}

const GROUP_ORDER: DesignConformanceIssueKind[] = [
  'contract.root-missing',
  'component.unknown',
  'token.color',
  'token.spacing',
  'token.typography',
  'token.radius',
];

export interface ConformanceIssueGroup {
  kind: DesignConformanceIssueKind;
  issues: DesignConformanceIssue[];
}

/** Issues grouped by kind in a fixed, designer-friendly order (contract → components → tokens). */
export function groupConformanceIssues(issues: readonly DesignConformanceIssue[]): ConformanceIssueGroup[] {
  const byKind = new Map<DesignConformanceIssueKind, DesignConformanceIssue[]>();
  for (const issue of issues) {
    const list = byKind.get(issue.kind) ?? [];
    list.push(issue);
    byKind.set(issue.kind, list);
  }
  return GROUP_ORDER.filter((kind) => byKind.has(kind)).map((kind) => ({ kind, issues: byKind.get(kind)! }));
}

export function conformanceGroupLabel(kind: DesignConformanceIssueKind, t: TranslateFn): string {
  return t(`conformance.group.${kind}` as keyof Dict);
}

const ELEMENT_KEYS: Record<string, keyof Dict> = {
  button: 'conformance.element.button',
  input: 'conformance.element.input',
  select: 'conformance.element.select',
  textarea: 'conformance.element.textarea',
  table: 'conformance.element.table',
  dialog: 'conformance.element.dialog',
};

function elementLabel(issue: DesignConformanceIssue, t: TranslateFn): string {
  const tag = issue.location.elements[0]?.tag ?? issue.actual.split('.')[0] ?? '';
  return t(ELEMENT_KEYS[tag.toLowerCase()] ?? 'conformance.element.other');
}

/** `--accent-hover` → `accent hover`: a token's name without the CSS spelling. */
export function tokenLabel(token: string): string {
  return token.replace(/^--/, '').replace(/[-_]+/g, ' ').trim();
}

function tokenList(csv: string): string {
  return csv.split(',').map((t) => tokenLabel(t.trim())).filter(Boolean).join('、');
}

export interface ConformanceIssueText {
  /** One line, designer-facing: what is wrong, without selectors or code words. */
  title: string;
  /** Optional second line: the closest token / component to use instead. */
  hint?: string;
}

/** Designer-facing wording for an issue, composed from its structured fields. */
export function describeConformanceIssue(issue: DesignConformanceIssue, t: TranslateFn): ConformanceIssueText {
  const { suggestion } = issue;
  const tokenHint = suggestion?.token
    ? (issue.detail === 'family'
        ? t('conformance.suggest.useToken', { token: tokenLabel(suggestion.token) })
        : t('conformance.suggest.token', { token: tokenLabel(suggestion.token), value: suggestion.value ?? '' }).trim())
    : undefined;
  const componentHint = suggestion?.component
    ? (suggestion.component.lib
        ? t('conformance.suggest.componentWithLib', { lib: suggestion.component.lib, name: suggestion.component.name })
        : t('conformance.suggest.component', { name: suggestion.component.name }))
    : undefined;

  switch (issue.detail) {
    case 'literal': {
      const key: keyof Dict =
        issue.kind === 'token.color' ? 'conformance.issue.colorLiteral'
        : issue.kind === 'token.spacing' ? 'conformance.issue.spacingLiteral'
        : issue.kind === 'token.radius' ? 'conformance.issue.radiusLiteral'
        : 'conformance.issue.fontSizeLiteral';
      return { title: t(key, { actual: issue.actual }), ...(tokenHint ? { hint: tokenHint } : {}) };
    }
    case 'family':
      return { title: t('conformance.issue.fontFamily', { actual: issue.actual }), ...(tokenHint ? { hint: tokenHint } : {}) };
    case 'overridden':
      return {
        title: t('conformance.issue.overridden', {
          token: tokenLabel(suggestion?.token ?? issue.location.property ?? ''),
          actual: issue.actual,
          value: suggestion?.value ?? '',
        }),
      };
    case 'undefined-token':
      return { title: t('conformance.issue.undefinedToken', { actual: tokenList(issue.actual) }) };
    case 'root-absent':
      return { title: t('conformance.issue.rootAbsent') };
    case 'root-incomplete':
      return { title: t('conformance.issue.rootIncomplete', { actual: tokenList(issue.actual) }) };
    case 'unstyled-control':
      return { title: t('conformance.issue.unstyledControl', { element: elementLabel(issue, t) }), ...(componentHint ? { hint: componentHint } : {}) };
    case 'custom-element':
      // The tag name is a code identifier; the row's highlight shows which element it is.
      return { title: t('conformance.issue.customElement'), ...(componentHint ? { hint: componentHint } : {}) };
    case 'unregistered-annotation':
      return { title: t('conformance.issue.unregisteredAnnotation', { actual: issue.location.elements[0]?.component ?? issue.actual }), ...(componentHint ? { hint: componentHint } : {}) };
    default:
      return { title: issue.message };
  }
}

export interface ConformanceRevealTarget {
  issueId: string;
  elementId: string | null;
  selector: string;
}

/** The element to highlight for an issue (its first located element); null for page-level issues. */
export function conformanceRevealTarget(issue: DesignConformanceIssue): ConformanceRevealTarget | null {
  const element = issue.location.elements[0];
  if (!element) return null;
  return { issueId: issue.id, elementId: element.odId ?? null, selector: element.selector };
}

export interface ConformanceRecordFile {
  path: string;
  label: string;
  count: number;
  ok: boolean;
}

export interface ConformanceRecord {
  total: number;
  ok: boolean;
  files: ConformanceRecordFile[];
}

/**
 * The execution-record line for a turn: the cached summaries of the pages
 * the turn produced. Null when no produced page carries a summary (the
 * project has no design system, or the run-end hook has not run), so the
 * record shows nothing rather than a placeholder.
 */
export function conformanceRecordForFiles(
  files: readonly ProjectFile[] | null | undefined,
  /**
   * The project's live file list. The message's `producedFiles` snapshot is
   * taken when the run ends — usually before the daemon has written the
   * sidecar summary — so each produced page is re-read from the listing,
   * which refreshes on the sidecar write.
   */
  projectFiles?: readonly ProjectFile[] | null,
): ConformanceRecord | null {
  if (!files || files.length === 0) return null;
  const live = new Map<string, ProjectFile>();
  for (const file of projectFiles ?? []) live.set(file.path ?? file.name, file);
  const rows: ConformanceRecordFile[] = [];
  const seen = new Set<string>();
  for (const produced of files) {
    const path = produced.path ?? produced.name;
    if (seen.has(path)) continue;
    seen.add(path);
    const file = live.get(path) ?? produced;
    const cached = cachedConformanceSummary(file.artifactManifest, file);
    if (!cached) continue;
    // `ok` follows the report's own verdict: warnings alone do not fail a page.
    rows.push({ path, label: path.split('/').pop() ?? path, count: cached.summary.issueCount, ok: cached.summary.ok });
  }
  if (rows.length === 0) return null;
  const total = rows.reduce((sum, row) => sum + row.count, 0);
  return { total, ok: rows.every((row) => row.ok), files: rows };
}
