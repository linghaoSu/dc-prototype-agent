import { useCallback, useLayoutEffect, useRef } from 'react';
import { authSessionAuthorityGeneration, getAuthSessionSnapshot, useAuthSession } from './auth/use-auth-session';

/** Memory uses the existing authenticated session; this owns no credentials or cache. */
export function useMemoryAuthority() {
  const session = useAuthSession();
  const epoch = authSessionAuthorityGeneration();
  const mounted = useRef(false);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  const ready = session.status === 'ready' && session.fetchedAt > 0
    && (session.me?.principal?.kind === 'user' || session.me?.principal?.kind === 'local-implicit');
  const isCurrent = useCallback(() => {
    const current = getAuthSessionSnapshot();
    return mounted.current && epoch === authSessionAuthorityGeneration()
      && current.status === 'ready' && current.fetchedAt > 0
      && (current.me?.principal?.kind === 'user' || current.me?.principal?.kind === 'local-implicit');
  }, [epoch]);
  const principal = session.me?.principal;
  const scopeKey = ready ? JSON.stringify([
    typeof window === 'undefined' ? '' : window.location.origin,
    session.me?.mode, session.me?.hubOrigin, principal?.kind,
    principal?.kind === 'user' ? principal.hubUserId : null,
  ]) : null;
  return { epoch, ready, isCurrent, scopeKey, native: ready && (session.me?.mode === 'multi-user' || Boolean(session.me?.hubOrigin)) };
}
