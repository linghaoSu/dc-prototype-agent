import { describe, expect, it } from 'vitest';

import { verifyWorkspaceRequestContext } from '../../src/collab/request-workspace-context.js';

function req(principal?: Record<string, unknown>) {
  return {
    ...(principal ? { principal } : {}),
    get(name: string) {
      if (name.toLowerCase() === 'x-od-workspace-id') return 'g1';
      if (name.toLowerCase() === 'x-od-workspace-member-id') return 'm1';
      return undefined;
    },
  };
}

describe('verifyWorkspaceRequestContext native Hub authorization failures', () => {
  const rejected = () => Promise.resolve({
    ok: false as const,
    items: [],
    reason: 'unauthorized' as const,
    status: 401,
  });

  it('uses the browser principal error for a rejected signed-in user', async () => {
    const result = await verifyWorkspaceRequestContext({
      req: req({
        kind: 'user',
        hubUserId: 'u1',
        user: { id: 'u1', email: 'u1@example.test' },
        identityKey: 'identity',
        source: { via: 'bearer' },
        hubUrl: 'https://hub.example.test',
        controlKey: 'control',
        runtimeKey: null,
      }),
      fetchWorkspaceDirectory: rejected,
    });
    expect(result).toMatchObject({ ok: false, status: 401, code: 'PRINCIPAL_REQUIRED' });
  });

  it('refuses a service principal as a user membership authority', async () => {
    const result = await verifyWorkspaceRequestContext({
      req: req({ kind: 'service', via: 'api-token' }),
      fetchWorkspaceDirectory: rejected,
    });
    expect(result).toMatchObject({ ok: false, status: 403, code: 'USER_PRINCIPAL_REQUIRED' });
  });
});
