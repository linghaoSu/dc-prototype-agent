import { describe, expect, it } from 'vitest';

import {
  deriveTabIdentityScope,
  UNSET_ACCOUNT_BUCKET,
  type TabIdentityScopeInputs,
} from '../src/collab/tab-scope';

function derive(
  partial: Omit<
    TabIdentityScopeInputs,
    'previousWorkspaceBucket' | 'previousAccountBucket' | 'workspaceContextLoading'
  > & Partial<
    Pick<
      TabIdentityScopeInputs,
      'previousWorkspaceBucket' | 'previousAccountBucket' | 'workspaceContextLoading'
    >
  >,
) {
  return deriveTabIdentityScope({
    previousWorkspaceBucket: 'none',
    previousAccountBucket: UNSET_ACCOUNT_BUCKET,
    workspaceContextLoading: false,
    ...partial,
  });
}

describe('deriveTabIdentityScope', () => {
  it('reports scopeKey null while the native Hub identity read has not resolved', () => {
    expect(derive({ accountId: undefined, workspaceContext: null }).scopeKey).toBeNull();
  });

  it('buckets an anonymous session as anon::none regardless of a stale workspace bucket', () => {
    const result = derive({
      accountId: null,
      workspaceContext: null,
      previousWorkspaceBucket: 'ws-team-a',
    });
    expect(result.scopeKey).toBe('anon::none');
    expect(result.nextWorkspaceBucket).toBe('none');
  });

  it('keys an authenticated session by native Hub account and workspace ids', () => {
    const result = derive({
      accountId: 'user-1',
      workspaceContext: { workspaceId: 'ws-personal-1' },
    });
    expect(result.scopeKey).toBe('user-1::ws-personal-1');
  });

  it('changes scope when switching workspaces within one account', () => {
    const teamA = derive({
      accountId: 'user-1',
      workspaceContext: { workspaceId: 'ws-team-a' },
    });
    const teamB = derive({
      accountId: 'user-1',
      workspaceContext: { workspaceId: 'ws-team-b' },
      previousWorkspaceBucket: teamA.nextWorkspaceBucket,
      previousAccountBucket: teamA.nextAccountBucket,
    });
    expect(teamB.scopeKey).toBe('user-1::ws-team-b');
  });

  it('latches the last confident workspace across a transient context read failure', () => {
    const settled = derive({
      accountId: 'user-1',
      workspaceContext: { workspaceId: 'ws-team-a' },
    });
    const duringHiccup = derive({
      accountId: 'user-1',
      workspaceContext: null,
      previousWorkspaceBucket: settled.nextWorkspaceBucket,
      previousAccountBucket: settled.nextAccountBucket,
    });
    expect(duringHiccup.scopeKey).toBe('user-1::ws-team-a');
    expect(duringHiccup.nextWorkspaceBucket).toBe('ws-team-a');
  });

  it('resets the workspace bucket when the native Hub identity becomes anonymous', () => {
    const result = derive({
      accountId: null,
      workspaceContext: null,
      previousWorkspaceBucket: 'ws-team-a',
    });
    expect(result.scopeKey).toBe('anon::none');
    expect(result.nextWorkspaceBucket).toBe('none');
  });

  it('drops the workspace latch on a direct account swap', () => {
    const first = derive({
      accountId: 'user-2',
      workspaceContext: { workspaceId: 'ws-team-a' },
    });
    const swapped = derive({
      accountId: 'user-3',
      workspaceContext: null,
      previousWorkspaceBucket: first.nextWorkspaceBucket,
      previousAccountBucket: first.nextAccountBucket,
    });
    expect(swapped.scopeKey).toBe('user-3::none');
    expect(swapped.nextWorkspaceBucket).toBe('none');
  });

  it('latches normally after the swapped account resolves a workspace', () => {
    const initial = derive({
      accountId: 'user-3',
      workspaceContext: null,
      previousWorkspaceBucket: 'ws-team-a',
      previousAccountBucket: 'user-2',
    });
    const settled = derive({
      accountId: 'user-3',
      workspaceContext: { workspaceId: 'ws-personal-user-3' },
      previousWorkspaceBucket: initial.nextWorkspaceBucket,
      previousAccountBucket: initial.nextAccountBucket,
    });
    const hiccup = derive({
      accountId: 'user-3',
      workspaceContext: null,
      previousWorkspaceBucket: settled.nextWorkspaceBucket,
      previousAccountBucket: settled.nextAccountBucket,
    });
    expect(hiccup.scopeKey).toBe('user-3::ws-personal-user-3');
  });

  describe('workspace context loading', () => {
    it('defers an authenticated scope until the workspace read settles', () => {
      const result = derive({
        accountId: 'user-1',
        workspaceContext: null,
        workspaceContextLoading: true,
      });
      expect(result.scopeKey).toBeNull();
      expect(result.nextWorkspaceBucket).toBe('none');
      expect(result.nextAccountBucket).toBe(UNSET_ACCOUNT_BUCKET);
    });

    it('does not defer an anonymous identity', () => {
      const result = derive({
        accountId: null,
        workspaceContext: null,
        workspaceContextLoading: true,
      });
      expect(result.scopeKey).toBe('anon::none');
    });

    it('uses none after the workspace read genuinely settles empty', () => {
      const result = derive({
        accountId: 'user-1',
        workspaceContext: null,
        workspaceContextLoading: false,
      });
      expect(result.scopeKey).toBe('user-1::none');
    });

    it('never exposes a provisional none-workspace scope before the real context lands', () => {
      const loading = derive({
        accountId: 'user-1',
        workspaceContext: null,
        workspaceContextLoading: true,
      });
      expect(loading.scopeKey).toBeNull();

      const settled = derive({
        accountId: 'user-1',
        workspaceContext: { workspaceId: 'ws-team-a' },
        previousWorkspaceBucket: loading.nextWorkspaceBucket,
        previousAccountBucket: loading.nextAccountBucket,
      });
      expect(settled.scopeKey).toBe('user-1::ws-team-a');
    });
  });
});
