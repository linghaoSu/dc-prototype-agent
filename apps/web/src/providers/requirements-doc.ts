import type {
  ChatRequirementsDocRef,
  DraftCheckpointCreateRequest,
  DraftCheckpointResponse,
  DraftCheckpointRollbackRequest,
  DraftCheckpointRollbackResponse,
  DraftCheckpointsListResponse,
  FeatureGroupCreateRequest,
  FeatureGroupResponse,
  FeatureGroupUpdateRequest,
  FeatureGroupsListResponse,
  RequirementSummary,
  RequirementsCreateRequest,
  RequirementsDraftSaveRequest,
  RequirementsListResponse,
  RequirementsConfirmMode,
  RequirementsConfirmPreview,
  RequirementsPageLink,
  RequirementsConfirmResponse,
  RequirementsPagesResponse,
  RequirementsReidResponse,
  RequirementsStatusResponse,
  RequirementsVersionResponse,
  WorkspaceCollabContext,
} from '@open-design/contracts';
import { workspaceProjectHeaders, workspaceResourceUrl } from '../collab/workspace-identity';

/**
 * Document-first lifecycle — the same `/api/projects/:id/requirements*`
 * routes `od doc req …` and MCP `get_requirements` read, so the status chip,
 * the confirm sheet, the CLI and an agent never disagree.
 */

export class RequirementsRequestError extends Error {
  constructor(readonly code: string, message: string, readonly status: number) {
    super(message);
  }
}

function headersFor(workspaceContext: WorkspaceCollabContext | null | undefined, json = false): Headers {
  const headers = new Headers(workspaceContext ? workspaceProjectHeaders(workspaceContext) : undefined);
  headers.set('accept', 'application/json');
  if (json) headers.set('content-type', 'application/json');
  return headers;
}

async function readJson<T>(resp: Response): Promise<T> {
  if (resp.ok) return await resp.json() as T;
  const body = (await resp.json().catch(() => null)) as { error?: { code?: string; message?: string } } | null;
  throw new RequirementsRequestError(
    body?.error?.code ?? `HTTP_${resp.status}`,
    body?.error?.message ?? `HTTP ${resp.status}`,
    resp.status,
  );
}

// Per requirement (`specs/current/multi-requirements.md`); `reqId` defaults to `main`
// (`docs/requirements.md`), the document this UI was built around.
const base = (projectId: string, reqId: string = 'main') => `/api/projects/${encodeURIComponent(projectId)}/requirements/${encodeURIComponent(reqId)}`;

const collectionPath = (projectId: string) => `/api/projects/${encodeURIComponent(projectId)}`;

export async function fetchWorkbenchProjectPlan(
  projectId: string,
  signal?: AbortSignal,
  workspaceContext?: WorkspaceCollabContext | null,
) {
  const path = collectionPath(projectId);
  const init: RequestInit = { headers: headersFor(workspaceContext), cache: 'no-store', ...(signal ? { signal } : {}) };
  const [groups, requirements] = await Promise.all([
    fetch(`${path}/feature-groups`, init).then(readJson<FeatureGroupsListResponse>),
    fetch(`${path}/requirements`, init).then(readJson<RequirementsListResponse>),
  ]);
  return { groups: groups.groups, requirements: requirements.requirements };
}

export async function createWorkbenchFeatureGroup(
  projectId: string,
  body: FeatureGroupCreateRequest,
  workspaceContext?: WorkspaceCollabContext | null,
): Promise<FeatureGroupResponse> {
  return readJson(await fetch(`${collectionPath(projectId)}/feature-groups`, {
    method: 'POST',
    headers: headersFor(workspaceContext, true),
    body: JSON.stringify(body),
  }));
}

export async function updateWorkbenchFeatureGroup(
  projectId: string,
  groupId: string,
  body: FeatureGroupUpdateRequest,
  workspaceContext?: WorkspaceCollabContext | null,
): Promise<FeatureGroupResponse> {
  return readJson(await fetch(`${collectionPath(projectId)}/feature-groups/${encodeURIComponent(groupId)}`, {
    method: 'PATCH',
    headers: headersFor(workspaceContext, true),
    body: JSON.stringify(body),
  }));
}

export async function createWorkbenchRequirement(projectId: string, body: RequirementsCreateRequest): Promise<RequirementSummary> {
  return readJson(await fetch(`${collectionPath(projectId)}/requirements`, {
    method: 'POST',
    headers: headersFor(null, true),
    body: JSON.stringify(body),
  }));
}

export async function saveWorkbenchRequirementDraft(projectId: string, reqId: string, body: RequirementsDraftSaveRequest): Promise<RequirementsStatusResponse> {
  return readJson(await fetch(`${base(projectId, reqId)}/draft`, {
    method: 'PUT',
    headers: headersFor(null, true),
    body: JSON.stringify(body),
  }));
}

export async function loadWorkbenchCheckpoints(projectId: string, reqId: string, signal: AbortSignal): Promise<DraftCheckpointsListResponse> {
  return readJson(await fetch(`${base(projectId, reqId)}/checkpoints`, {
    headers: headersFor(null),
    cache: 'no-store',
    signal,
  }));
}

export async function createWorkbenchCheckpoint(projectId: string, reqId: string, body: DraftCheckpointCreateRequest, signal: AbortSignal): Promise<DraftCheckpointResponse> {
  return readJson(await fetch(`${base(projectId, reqId)}/checkpoints`, {
    method: 'POST',
    headers: headersFor(null, true),
    body: JSON.stringify(body),
    signal,
  }));
}

export async function rollbackWorkbenchCheckpoint(projectId: string, reqId: string, id: string, body: DraftCheckpointRollbackRequest): Promise<DraftCheckpointRollbackResponse> {
  return readJson(await fetch(`${base(projectId, reqId)}/checkpoints/${encodeURIComponent(id)}/rollback`, {
    method: 'POST',
    headers: headersFor(null, true),
    body: JSON.stringify(body),
  }));
}

export async function fetchWorkbenchRequirementStatus(projectId: string, reqId: string, signal?: AbortSignal, workspaceContext?: WorkspaceCollabContext | null): Promise<RequirementsStatusResponse> {
  return readJson(await fetch(base(projectId, reqId), {
    headers: headersFor(workspaceContext),
    cache: 'no-store',
    ...(signal ? { signal } : {}),
  }));
}

export async function getWorkbenchRequirementConversation(
  projectId: string,
  reqId: string,
  options: { create?: boolean; signal?: AbortSignal; workspaceContext?: WorkspaceCollabContext | null },
): Promise<{ conversationId: string | null }> {
  return readJson(await fetch(`${base(projectId, reqId)}/assistant-conversation`, {
    method: options.create ? 'POST' : 'GET',
    headers: headersFor(options.workspaceContext),
    cache: 'no-store',
    ...(options.signal ? { signal: options.signal } : {}),
  }));
}

export async function fetchRequirementsStatus(projectId: string, workspaceContext?: WorkspaceCollabContext | null, signal?: AbortSignal, reqId: string = 'main'): Promise<RequirementsStatusResponse | null> {
  try {
    const resp = await fetch(workspaceResourceUrl(base(projectId, reqId), workspaceContext ?? null), { headers: headersFor(workspaceContext), ...(signal ? { signal } : {}) });
    if (!resp.ok) return null;
    return (await resp.json()) as RequirementsStatusResponse;
  } catch {
    return null;
  }
}

export async function fetchRequirementsVersion(projectId: string, version: number, workspaceContext?: WorkspaceCollabContext | null, reqId: string = 'main', signal?: AbortSignal): Promise<RequirementsVersionResponse> {
  return readJson(await fetch(workspaceResourceUrl(`${base(projectId, reqId)}/versions/${version}`, workspaceContext ?? null), {
    headers: headersFor(workspaceContext),
    ...(signal ? { signal } : {}),
  }));
}

export async function fetchRequirementsPages(projectId: string, workspaceContext?: WorkspaceCollabContext | null, signal?: AbortSignal, reqId: string = 'main'): Promise<RequirementsPagesResponse | null> {
  try {
    const resp = await fetch(workspaceResourceUrl(`${base(projectId, reqId)}/pages`, workspaceContext ?? null), { headers: headersFor(workspaceContext), ...(signal ? { signal } : {}) });
    if (!resp.ok) return null;
    return (await resp.json()) as RequirementsPagesResponse;
  } catch {
    return null;
  }
}

export async function fetchRequirementsConfirmPreview(projectId: string, workspaceContext?: WorkspaceCollabContext | null, reqId: string = 'main', signal?: AbortSignal): Promise<RequirementsConfirmPreview> {
  return readJson(await fetch(workspaceResourceUrl(`${base(projectId, reqId)}/confirm-preview`, workspaceContext ?? null), {
    headers: headersFor(workspaceContext),
    cache: 'no-store',
    ...(signal ? { signal } : {}),
  }));
}

export async function withdrawRequirementsVersion(projectId: string, version: number, workspaceContext?: WorkspaceCollabContext | null, reqId: string = 'main'): Promise<RequirementsStatusResponse> {
  return readJson(await fetch(workspaceResourceUrl(`${base(projectId, reqId)}/withdraw`, workspaceContext ?? null), {
    method: 'POST',
    headers: headersFor(workspaceContext, true),
    body: JSON.stringify({ version }),
  }));
}

export async function alignPageWithRequirements(projectId: string, file: string, workspaceContext?: WorkspaceCollabContext | null, reqId: string = 'main'): Promise<RequirementsPageLink> {
  return readJson(await fetch(workspaceResourceUrl(`${base(projectId, reqId)}/pages/align`, workspaceContext ?? null), {
    method: 'POST',
    headers: headersFor(workspaceContext, true),
    body: JSON.stringify({ file }),
  }));
}

export async function confirmRequirements(projectId: string, input: { mode: RequirementsConfirmMode; expectedContentSha256: string; note?: string; includeOtherChanges?: boolean }, workspaceContext?: WorkspaceCollabContext | null, reqId: string = 'main', signal?: AbortSignal): Promise<RequirementsConfirmResponse> {
  return readJson(await fetch(workspaceResourceUrl(`${base(projectId, reqId)}/confirm`, workspaceContext ?? null), {
    method: 'POST',
    headers: headersFor(workspaceContext, true),
    body: JSON.stringify(input),
    ...(signal ? { signal } : {}),
  }));
}

export async function restoreRequirementsDraft(projectId: string, input: { fromVersion: number; expectedContentSha256: string | null }, workspaceContext?: WorkspaceCollabContext | null, reqId: string = 'main'): Promise<RequirementsStatusResponse> {
  return readJson(await fetch(workspaceResourceUrl(`${base(projectId, reqId)}/draft`, workspaceContext ?? null), {
    method: 'POST',
    headers: headersFor(workspaceContext, true),
    body: JSON.stringify(input),
  }));
}

/** REQ_ID_COLLISION's way out: move the requester's requirement to a new id on their work (`POST …/:reqId/reid`). */
export async function renumberRequirement(projectId: string, reqId: string, workspaceContext?: WorkspaceCollabContext | null, newId?: string): Promise<RequirementsReidResponse> {
  return readJson(await fetch(workspaceResourceUrl(`${base(projectId, reqId)}/reid`, workspaceContext ?? null), {
    method: 'POST',
    headers: headersFor(workspaceContext, true),
    body: JSON.stringify(newId ? { newId } : {}),
  }));
}

// -------------------------------------------------------------- intent ----

/**
 * The requirements bar and the stale banner ask the composer to stage a run
 * mode ("写需求文档" / "基于需求文档 v3" / "从页面同步文档"). They sit far from the
 * composer in the tree, so the request travels as a window intent, like the
 * template-page picker intent.
 */
export const REQUIREMENTS_STAGE_INTENT_EVENT = 'od:requirements-stage';

export interface RequirementsStageIntent {
  ref: ChatRequirementsDocRef;
  /** Optional text to put in the composer (e.g. "update pages/list.html to the new document"). */
  draftText?: string;
}

export function requestRequirementsStage(detail: RequirementsStageIntent): void {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(new CustomEvent<RequirementsStageIntent>(REQUIREMENTS_STAGE_INTENT_EVENT, { detail }));
}

export function onRequirementsStageIntent(handler: (detail: RequirementsStageIntent) => void): () => void {
  if (typeof window === 'undefined') return () => {};
  const listener = (event: Event) => {
    const detail = (event as CustomEvent<RequirementsStageIntent>).detail;
    if (detail && detail.ref && typeof detail.ref === 'object') handler(detail);
  };
  window.addEventListener(REQUIREMENTS_STAGE_INTENT_EVENT, listener);
  return () => window.removeEventListener(REQUIREMENTS_STAGE_INTENT_EVENT, listener);
}

// -------------------------------------------------------- open a file ----

/**
 * The requirements entry, bar and spec panel open project files (the
 * requirements document, a version, the page-derived spec) from places that
 * have no handle on the workspace's tabs; FileWorkspace listens and opens it.
 */
export const OPEN_PROJECT_FILE_INTENT_EVENT = 'od:open-project-file';

export function requestOpenProjectFile(projectId: string, file: string): void {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(new CustomEvent(OPEN_PROJECT_FILE_INTENT_EVENT, { detail: { projectId, file } }));
}

export function onOpenProjectFileIntent(projectId: string, handler: (file: string) => void): () => void {
  if (typeof window === 'undefined') return () => {};
  const listener = (event: Event) => {
    const detail = (event as CustomEvent<{ projectId?: string; file?: string }>).detail;
    if (detail?.projectId === projectId && typeof detail.file === 'string' && detail.file) handler(detail.file);
  };
  window.addEventListener(OPEN_PROJECT_FILE_INTENT_EVENT, listener);
  return () => window.removeEventListener(OPEN_PROJECT_FILE_INTENT_EVENT, listener);
}

/** Refetch triggers for every requirements view after a confirm / withdraw / draft / align. */
export const REQUIREMENTS_CHANGED_EVENT = 'od:requirements-changed';

export function announceRequirementsChanged(projectId: string): void {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(new CustomEvent(REQUIREMENTS_CHANGED_EVENT, { detail: { projectId } }));
}

export function onRequirementsChanged(projectId: string, handler: () => void): () => void {
  if (typeof window === 'undefined') return () => {};
  const listener = (event: Event) => {
    if ((event as CustomEvent<{ projectId?: string }>).detail?.projectId === projectId) handler();
  };
  window.addEventListener(REQUIREMENTS_CHANGED_EVENT, listener);
  return () => window.removeEventListener(REQUIREMENTS_CHANGED_EVENT, listener);
}

/** "直接设计原型": the secondary path of the empty project — put the cursor in the composer. */
export const COMPOSER_FOCUS_INTENT_EVENT = 'od:composer-focus';

export function requestComposerFocus(): void {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(new CustomEvent(COMPOSER_FOCUS_INTENT_EVENT));
}

export function onComposerFocusIntent(handler: () => void): () => void {
  if (typeof window === 'undefined') return () => {};
  window.addEventListener(COMPOSER_FOCUS_INTENT_EVENT, handler);
  return () => window.removeEventListener(COMPOSER_FOCUS_INTENT_EVENT, handler);
}
