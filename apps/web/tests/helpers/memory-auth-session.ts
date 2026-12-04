import type { AuthMeResponse } from '@open-design/contracts';
import { act } from '@testing-library/react';
import { authSessionStore, refreshAuthSession } from '../../src/runtime/auth/use-auth-session';

export async function setMemorySubject(id: string | null = null, hubOrigin = 'https://hub.example.test') {
  const me: AuthMeResponse = {
    mode: id ? 'multi-user' : 'local',
    principal: id
      ? { kind: 'user', hubUserId: id, via: 'cookie', user: { id, email: `${id}@example.test` } }
      : { kind: 'local-implicit' },
    hubOrigin: id ? hubOrigin : null,
    isolation: { kind: 'process', sharedProcessAcknowledged: true },
    loginPath: '/api/auth/login',
  };
  authSessionStore.setFetcher(async () => ({ kind: 'ok', me }));
  await act(async () => { await refreshAuthSession(); });
}
