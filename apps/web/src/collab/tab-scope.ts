import type { WorkspaceCollabContext } from '@open-design/contracts';

export const UNSET_ACCOUNT_BUCKET = '__unset__';

export interface TabIdentityScopeInputs {
  /** undefined while the native Hub identity read has not settled, null for anonymous. */
  accountId: string | null | undefined;
  workspaceContext: Pick<WorkspaceCollabContext, 'workspaceId'> | null;
  workspaceContextLoading: boolean;
  previousWorkspaceBucket: string;
  previousAccountBucket: string;
}

export interface TabIdentityScopeResult {
  scopeKey: string | null;
  nextWorkspaceBucket: string;
  nextAccountBucket: string;
}

/** Derive the stable native Hub account + workspace key used to scope open tabs. */
export function deriveTabIdentityScope(
  inputs: TabIdentityScopeInputs,
): TabIdentityScopeResult {
  const {
    accountId,
    workspaceContext,
    workspaceContextLoading,
    previousWorkspaceBucket,
    previousAccountBucket,
  } = inputs;

  if (accountId === undefined) {
    return {
      scopeKey: null,
      nextWorkspaceBucket: previousWorkspaceBucket,
      nextAccountBucket: previousAccountBucket,
    };
  }

  if (accountId !== null && workspaceContext === null && workspaceContextLoading) {
    return {
      scopeKey: null,
      nextWorkspaceBucket: previousWorkspaceBucket,
      nextAccountBucket: previousAccountBucket,
    };
  }

  const accountBucket = accountId?.trim() || 'anon';
  const accountChanged = accountBucket !== previousAccountBucket;
  const nextWorkspaceBucket =
    accountId === null
      ? 'none'
      : workspaceContext
        ? workspaceContext.workspaceId
        : accountChanged
          ? 'none'
          : previousWorkspaceBucket;

  return {
    scopeKey: `${accountBucket}::${nextWorkspaceBucket}`,
    nextWorkspaceBucket,
    nextAccountBucket: accountBucket,
  };
}
