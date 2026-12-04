import {
  PROJECT_DOCUMENT_PATH,
  type ProjectSpecUpdateRequest,
  type ProjectSpecUpdateResponse,
  type WorkspaceCollabContext,
} from '@open-design/contracts';
import { fetchProjectFiles } from '../providers/registry';
import { readApiErrorBody } from '../providers/registry';
import { workspaceProjectHeaders } from '../state/projects';

export class ProjectSpecUpdateError extends Error {
  constructor(readonly status: number, readonly code: string | undefined, message: string, readonly body: Record<string, unknown> | null = null) {
    super(message);
    this.name = 'ProjectSpecUpdateError';
  }
}

/**
 * `POST /api/projects/:id/spec/update` — the one entry both the web UI and
 * `od doc spec update` use (H4 §3.1). The daemon composes the prompt, creates
 * the run in `conversationId` and answers with its ids; the caller re-reads the
 * conversation to pick the queued assistant row up.
 */
export async function requestProjectSpecUpdate(
  projectId: string,
  body: ProjectSpecUpdateRequest,
  options: { workspaceContext?: WorkspaceCollabContext | null; signal?: AbortSignal } = {},
): Promise<ProjectSpecUpdateResponse> {
  const headers = new Headers(options.workspaceContext ? workspaceProjectHeaders(options.workspaceContext) : undefined);
  headers.set('Content-Type', 'application/json');
  const response = await fetch(`/api/projects/${encodeURIComponent(projectId)}/spec/update`, {
    method: 'POST', headers, body: JSON.stringify(body), signal: options.signal, cache: 'no-store',
  });
  if (!response.ok) {
    const error = await readApiErrorBody(response);
    throw new ProjectSpecUpdateError(response.status, error.code, error.message ?? `HTTP ${response.status}`, (error as { raw?: Record<string, unknown> }).raw ?? null);
  }
  return await response.json() as ProjectSpecUpdateResponse;
}

/** The current spec's fingerprint (the CAS base of a full regeneration), or null when the project has none. */
export async function fetchProjectSpecBase(
  projectId: string,
  options: { workspaceContext?: WorkspaceCollabContext | null } = {},
): Promise<{ fingerprint: string | null; legacyHtml: boolean }> {
  const headers = new Headers(options.workspaceContext ? workspaceProjectHeaders(options.workspaceContext) : undefined);
  const response = await fetch(`/api/projects/${encodeURIComponent(projectId)}/spec`, { headers, cache: 'no-store' });
  if (response.ok) {
    const spec = await response.json() as { fingerprint?: unknown };
    return { fingerprint: typeof spec.fingerprint === 'string' ? spec.fingerprint : null, legacyHtml: false };
  }
  if (response.status === 404) {
    const body = await response.json().catch(() => null) as { error?: { code?: string }; legacyHtml?: boolean } | null;
    if (body?.error?.code === 'SPEC_NOT_FOUND') return { fingerprint: null, legacyHtml: body.legacyHtml === true };
  }
  const error = await readApiErrorBody(response);
  throw new ProjectSpecUpdateError(response.status, error.code, error.message ?? `HTTP ${response.status}`);
}

/**
 * The document-mode "generate project document" action: a full generation (or
 * a migration when only the old HTML exists, §7.1) started through the daemon.
 * True means the run was accepted, never that the document is finished.
 */
export async function requestProjectDocumentGeneration(input: {
  projectId: string;
  conversationId: string | null;
  workspaceContext: WorkspaceCollabContext | null;
  /** The composer's selection; the daemon falls back to its default agent when absent. */
  agentId?: string | null;
  model?: string | null;
  isCurrent: () => boolean;
  /** Called once the run exists so the conversation can be re-read and the queued assistant row attached. */
  onStarted: (response: ProjectSpecUpdateResponse) => void | Promise<void>;
}): Promise<boolean> {
  if (!input.isCurrent()) return false;
  let body: ProjectSpecUpdateRequest;
  try {
    const files = await fetchProjectFiles(input.projectId, { workspaceContext: input.workspaceContext, fresh: true, requireAuthoritative: true });
    if (!input.isCurrent()) return false;
    const base = await fetchProjectSpecBase(input.projectId, { workspaceContext: input.workspaceContext });
    if (!input.isCurrent()) return false;
    const legacyHtml = base.legacyHtml || files.some(file => file.type !== 'dir' && file.name === PROJECT_DOCUMENT_PATH);
    body = {
      mode: 'full',
      baseFingerprint: base.fingerprint,
      ...(base.fingerprint === null && legacyHtml ? { migrateFrom: PROJECT_DOCUMENT_PATH } : {}),
      ...(input.conversationId ? { conversationId: input.conversationId } : {}),
      ...(input.agentId ? { agentId: input.agentId } : {}),
      ...(input.agentId && input.model ? { model: input.model } : {}),
    };
  } catch { return false; }
  if (!input.isCurrent()) return false;
  try {
    const response = await requestProjectSpecUpdate(input.projectId, body, { workspaceContext: input.workspaceContext });
    if (!input.isCurrent()) return false;
    await input.onStarted(response);
    return input.isCurrent();
  } catch { return false; }
}
