// Runtime failures the preview bridge reports for a generated artifact, kept
// for the user rather than only for analytics. The artifact was delivered
// without a post-generation check, so a script error is otherwise invisible
// until someone opens devtools; this collects what the preview saw and turns
// it into a follow-up the user can hand back to the agent.

import type { PreviewObservabilityMessage } from '@open-design/contracts/runtime/preview-observability';

export interface PreviewRuntimeIssue {
  kind: 'script' | 'resource';
  message: string;
  location: string | null;
}

const MAX_ISSUES = 8;
const MAX_MESSAGE = 300;

function clip(value: string, max: number): string {
  const trimmed = value.replace(/\s+/g, ' ').trim();
  return trimmed.length > max ? `${trimmed.slice(0, max - 1)}…` : trimmed;
}

/** Strip the transport noise (origin, query, scope token) from a preview URL. */
function artifactPath(url: string | undefined): string | null {
  if (!url) return null;
  try {
    const parsed = new URL(url, 'http://preview.invalid');
    const match = /\/api\/projects\/[^/]+\/(?:raw|preview\/[^/]+)\/(.+)$/.exec(parsed.pathname);
    if (match) return decodeURIComponent(match[1]!);
    if (parsed.protocol === 'about:') return null;
    return parsed.pathname.split('/').filter(Boolean).pop() ?? null;
  } catch {
    return null;
  }
}

/** Map a bridge message to a user-facing issue; non-failures map to null. */
export function previewRuntimeIssueFrom(message: PreviewObservabilityMessage): PreviewRuntimeIssue | null {
  if (message.event === 'runtime_error' || message.event === 'unhandled_rejection') {
    const text = [message.name, message.message].filter(Boolean).join(': ');
    if (!text) return null;
    const file = artifactPath(message.source_url);
    const line = typeof message.line === 'number' && message.line > 0 ? `:${message.line}` : '';
    return { kind: 'script', message: clip(text, MAX_MESSAGE), location: file ? `${file}${line}` : null };
  }
  if (message.event === 'resource_error') {
    const file = artifactPath(message.resource_url);
    if (!file) return null;
    return { kind: 'resource', message: clip(`${message.resource_tag ?? 'resource'} failed to load`, MAX_MESSAGE), location: file };
  }
  return null;
}

/**
 * The page a failure belongs to: the http(s) document that reported it when
 * the bridge could name one, otherwise the file the host rendered (a srcdoc
 * document is always the host's own file).
 */
export function previewRuntimeIssuePage(message: PreviewObservabilityMessage, renderedFile: string): string {
  const page = artifactPath(message.document_url);
  return page && /\.html?$/i.test(page) ? page : renderedFile;
}

/** Issues reported by one loaded document. */
export interface PreviewRuntimeIssueLog {
  page: string;
  issues: PreviewRuntimeIssue[];
}

/**
 * Record an issue against the document that reported it. A report from a
 * different document means another page is now loaded, so the earlier page's
 * problems no longer describe what the user sees and the list starts over.
 */
export function recordPreviewRuntimeIssue(
  log: PreviewRuntimeIssueLog | null,
  issue: PreviewRuntimeIssue,
  page: string,
): PreviewRuntimeIssueLog {
  if (!log || log.page !== page) return { page, issues: [issue] };
  const issues = addPreviewRuntimeIssue(log.issues, issue);
  return issues === log.issues ? log : { page, issues };
}

/**
 * Any reported problem warrants the banner: a failed image, stylesheet or
 * script is the most common way a team preview breaks, and is just as
 * fixable by the agent as a thrown error.
 */
export function previewRuntimeBannerVisible(issues: readonly PreviewRuntimeIssue[], assetBlocked: boolean): boolean {
  return issues.length > 0 || assetBlocked;
}

/** Append without duplicates, bounded so a looping error cannot grow the list. */
export function addPreviewRuntimeIssue(list: readonly PreviewRuntimeIssue[], issue: PreviewRuntimeIssue): PreviewRuntimeIssue[] {
  if (list.length >= MAX_ISSUES) return list as PreviewRuntimeIssue[];
  if (list.some((existing) => existing.kind === issue.kind && existing.message === issue.message && existing.location === issue.location)) {
    return list as PreviewRuntimeIssue[];
  }
  return [...list, issue];
}

/** The follow-up the "Ask the agent to fix" action sends. */
export function previewRuntimeFixPrompt(
  fileName: string,
  issues: readonly PreviewRuntimeIssue[],
  blockedAssetPath: string | null = null,
): string {
  const reported = blockedAssetPath
    ? issues.filter((issue) => !(issue.kind === 'resource' && issue.location === blockedAssetPath))
    : issues;
  const lines = reported.map((issue) => `- ${issue.kind === 'script' ? 'Script error' : 'Failed to load'}: ${issue.message}${issue.location ? ` (${issue.location})` : ''}`);
  return [
    `The preview of ${fileName} reported these runtime problems:`,
    ...(blockedAssetPath
      ? [`- Blocked asset: ${blockedAssetPath} could not be loaded because it points outside this project (for example an external symlink)`]
      : []),
    ...lines,
    '',
    'Fix the source so the page renders and works without these errors. Keep the existing pages, content and interactions.',
  ].join('\n');
}
