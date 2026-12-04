/**
 * The workspace's default design system — `GET|PUT
 * /api/workspaces/:id/design-system-default`, the same endpoint
 * `od ds default` calls.
 */
import {
  WORKSPACE_DESIGN_SYSTEM_DEFAULT_PATH,
  type PutWorkspaceDesignSystemDefaultRequest,
  type WorkspaceDesignSystemDefaultResponse,
} from '@open-design/contracts';

export class WorkspaceDesignSystemDefaultError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message);
  }
}

async function errorFrom(resp: Response): Promise<WorkspaceDesignSystemDefaultError> {
  let code = `HTTP_${resp.status}`;
  let message = `HTTP ${resp.status}`;
  try {
    const body = (await resp.json()) as { error?: { code?: string; message?: string } };
    code = body.error?.code ?? code;
    message = body.error?.message ?? message;
  } catch {
    /* keep the status */
  }
  return new WorkspaceDesignSystemDefaultError(resp.status, code, message);
}

export async function fetchWorkspaceDesignSystemDefault(
  workspaceId: string,
): Promise<WorkspaceDesignSystemDefaultResponse> {
  const resp = await fetch(WORKSPACE_DESIGN_SYSTEM_DEFAULT_PATH(workspaceId), { cache: 'no-store' });
  if (!resp.ok) throw await errorFrom(resp);
  return (await resp.json()) as WorkspaceDesignSystemDefaultResponse;
}

export async function putWorkspaceDesignSystemDefault(
  workspaceId: string,
  designSystemId: string | null,
): Promise<WorkspaceDesignSystemDefaultResponse> {
  const body: PutWorkspaceDesignSystemDefaultRequest = { designSystemId };
  const resp = await fetch(WORKSPACE_DESIGN_SYSTEM_DEFAULT_PATH(workspaceId), {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!resp.ok) throw await errorFrom(resp);
  return (await resp.json()) as WorkspaceDesignSystemDefaultResponse;
}
