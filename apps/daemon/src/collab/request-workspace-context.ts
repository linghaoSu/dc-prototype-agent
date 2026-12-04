import type { WorkspaceCollabContext } from '@open-design/contracts';
import { requestPrincipal } from '../auth/principal.js';
import { workspaceResourceContextFromRequest } from './workspace-resource-mutation.js';
import {
  workspaceContextFromDirectoryItem,
  type WorkspaceDirectoryFetchResult,
} from './native-hub-workspace-context.js';

export type VerifiedWorkspaceRequestContextResult =
  | { ok: true; context: WorkspaceCollabContext }
  | {
      ok: false;
      status: 400 | 401 | 403 | 503;
      code:
        | 'WORKSPACE_CONTEXT_REQUIRED'
        | 'WORKSPACE_CONTEXT_INCOMPLETE'
        | 'PRINCIPAL_REQUIRED'
        | 'HUB_LOGIN_REQUIRED'
        | 'USER_PRINCIPAL_REQUIRED'
        | 'WORKSPACE_AUTHORITY_UNAVAILABLE'
        | 'WORKSPACE_ACCESS_DENIED';
      message: string;
      retryable?: true;
    };

export type NativeHubAuthorizationFailure = {
  ok: false;
  status: 401 | 403;
  code: 'PRINCIPAL_REQUIRED' | 'HUB_LOGIN_REQUIRED' | 'USER_PRINCIPAL_REQUIRED';
  message: string;
};

export function nativeHubAuthorizationFailureForRequest(
  req: unknown,
): NativeHubAuthorizationFailure {
  const principal = requestPrincipal(req as Parameters<typeof requestPrincipal>[0]);
  if (principal.kind === 'user') {
    return {
      ok: false,
      status: 401,
      code: 'PRINCIPAL_REQUIRED',
      message: 'the native Hub rejected this credential; sign in again',
    };
  }
  if (principal.kind === 'service') {
    return {
      ok: false,
      status: 403,
      code: 'USER_PRINCIPAL_REQUIRED',
      message: 'workspace membership requires a signed-in native Hub user',
    };
  }
  return {
    ok: false,
    status: 401,
    code: 'HUB_LOGIN_REQUIRED',
    message: 'the native Hub rejected this credential; run od auth login',
  };
}

/**
 * Resolve a request's explicit Workspace identity against the signed-in
 * account's authoritative membership directory.
 *
 * Data-plane routes must call this instead of reading the daemon's mutable
 * active Workspace. The headers choose which membership to verify; the
 * directory supplies every authority-bearing field.
 */
export async function verifyWorkspaceRequestContext(input: {
  req: unknown;
  fetchWorkspaceDirectory: () => Promise<WorkspaceDirectoryFetchResult>;
  configuredEnv?: Record<string, string>;
  requireTeam?: boolean;
}): Promise<VerifiedWorkspaceRequestContextResult> {
  const claimed = workspaceResourceContextFromRequest(input.req);
  if (claimed === null) {
    return {
      ok: false,
      status: 400,
      code: 'WORKSPACE_CONTEXT_REQUIRED',
      message: 'an explicit workspace context is required',
    };
  }
  if (claimed === 'missing') {
    return {
      ok: false,
      status: 400,
      code: 'WORKSPACE_CONTEXT_INCOMPLETE',
      message: 'both workspace and member identity are required',
    };
  }

  let directory: WorkspaceDirectoryFetchResult;
  try {
    directory = await input.fetchWorkspaceDirectory();
  } catch {
    directory = { ok: false, items: [] };
  }
  if (!directory.ok) {
    if (directory.reason === 'unauthorized') {
      return nativeHubAuthorizationFailureForRequest(input.req);
    }
    return {
      ok: false,
      status: 503,
      code: 'WORKSPACE_AUTHORITY_UNAVAILABLE',
      message: 'workspace membership authority is temporarily unavailable',
      retryable: true,
    };
  }

  const membership = directory.items.find(
    (item) =>
      item.workspaceId === claimed.workspaceId
      && item.workspaceMemberId === claimed.workspaceMemberId
      && item.memberStatus === 'active'
      && item.lifecycleState !== 'deleted',
  );
  if (!membership || (input.requireTeam && membership.workspaceType !== 'team')) {
    return {
      ok: false,
      status: 403,
      code: 'WORKSPACE_ACCESS_DENIED',
      message: 'the requested workspace is not available to this member',
    };
  }

  return {
    ok: true,
    context: workspaceContextFromDirectoryItem(membership, input.configuredEnv),
  };
}
