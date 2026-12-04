/**
 * Annotation lifecycle client — the project-scoped `/api/projects/:id/annotations*`
 * routes (list with filters, per-page summary, one annotation with its sends
 * and history, verify / reopen). Same routes as `od comment list|show|verify|reopen`.
 */
import type {
  AnnotationDetailResponse,
  AnnotationListResponse,
  AnnotationReviewResponse,
  AnnotationStatusFilter,
  AnnotationSummaryResponse,
  PreviewComment,
  WorkspaceCollabContext,
} from '@open-design/contracts';
import { workspaceProjectHeaders } from '../state/projects';

export interface AnnotationListQuery {
  status?: AnnotationStatusFilter;
  file?: string | null;
  mine?: boolean;
  runId?: string | null;
  versionId?: string | null;
  ref?: string | null;
}

function base(projectId: string): string {
  return `/api/projects/${encodeURIComponent(projectId)}/annotations`;
}

function headers(workspaceContext?: WorkspaceCollabContext | null): Record<string, string> {
  if (!workspaceContext) return {};
  return Object.fromEntries(new Headers(workspaceProjectHeaders(workspaceContext)).entries());
}

export class AnnotationRequestError extends Error {
  constructor(readonly status: number, readonly code: string | null) {
    super(code ?? `HTTP ${status}`);
    this.name = 'AnnotationRequestError';
  }
}

async function failure(resp: Response): Promise<AnnotationRequestError> {
  let code: string | null = null;
  try {
    const body = (await resp.json()) as { error?: unknown; code?: unknown };
    code = typeof body.code === 'string' ? body.code : typeof body.error === 'string' ? body.error : null;
  } catch {
    code = null;
  }
  return new AnnotationRequestError(resp.status, code);
}

/** At most this many pages are read for one list (the route pages by 500). */
const ANNOTATION_MAX_PAGES = 20;

/**
 * Reads the project's annotations, following `nextCursor` (the route pages
 * them; filters are applied by the daemon).
 */
export async function fetchProjectAnnotations(
  projectId: string,
  query: AnnotationListQuery = {},
  workspaceContext?: WorkspaceCollabContext | null,
): Promise<PreviewComment[]> {
  const params = new URLSearchParams();
  if (query.status) params.set('status', query.status);
  if (query.file) params.set('file', query.file);
  if (query.mine) params.set('mine', '1');
  if (query.runId) params.set('runId', query.runId);
  if (query.versionId) params.set('versionId', query.versionId);
  if (query.ref !== undefined && query.ref !== null) params.set('ref', query.ref);
  params.set('limit', '500');
  const out: PreviewComment[] = [];
  let cursor: string | null = null;
  for (let page = 0; page < ANNOTATION_MAX_PAGES; page += 1) {
    if (cursor) params.set('cursor', cursor);
    const resp = await fetch(`${base(projectId)}?${params.toString()}`, { headers: headers(workspaceContext) });
    if (!resp.ok) throw await failure(resp);
    const body = (await resp.json()) as AnnotationListResponse;
    out.push(...(body.annotations ?? []));
    cursor = body.nextCursor ?? null;
    if (!cursor) break;
  }
  return out;
}

export async function fetchAnnotationSummary(
  projectId: string,
  workspaceContext?: WorkspaceCollabContext | null,
): Promise<AnnotationSummaryResponse> {
  const resp = await fetch(`${base(projectId)}/summary`, { headers: headers(workspaceContext) });
  if (!resp.ok) throw await failure(resp);
  return (await resp.json()) as AnnotationSummaryResponse;
}

export async function fetchAnnotationDetail(
  projectId: string,
  commentId: string,
  workspaceContext?: WorkspaceCollabContext | null,
): Promise<AnnotationDetailResponse> {
  const resp = await fetch(`${base(projectId)}/${encodeURIComponent(commentId)}`, { headers: headers(workspaceContext) });
  if (!resp.ok) throw await failure(resp);
  return (await resp.json()) as AnnotationDetailResponse;
}

export async function reviewAnnotation(
  projectId: string,
  commentId: string,
  action: 'verify' | 'reopen',
  note: string | null,
  workspaceContext?: WorkspaceCollabContext | null,
): Promise<PreviewComment> {
  const resp = await fetch(`${base(projectId)}/${encodeURIComponent(commentId)}/${action}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers(workspaceContext) },
    body: JSON.stringify(note ? { note } : {}),
  });
  if (!resp.ok) throw await failure(resp);
  return ((await resp.json()) as AnnotationReviewResponse).annotation;
}

/** Opens the before/after compare of a page (FileWorkspace listens). */
export function openAnnotationCompare(projectId: string, from: string, to: string, path: string | null): void {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(new CustomEvent('od:history-compare', { detail: { projectId, from, to, path } }));
}

/** Jumps the chat to a conversation and message (ProjectView listens). */
export interface ConversationJumpDetail {
  projectId: string;
  conversationId: string;
  messageId: string | null;
}
export const CONVERSATION_JUMP_EVENT = 'od:conversation-jump';
export function jumpToConversationMessage(detail: ConversationJumpDetail): void {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(new CustomEvent<ConversationJumpDetail>(CONVERSATION_JUMP_EVENT, { detail }));
}
