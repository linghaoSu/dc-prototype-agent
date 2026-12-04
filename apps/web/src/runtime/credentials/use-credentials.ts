/**
 * P3 — small read hooks over the credential routes. Each hook re-reads when
 * any surface announces `CREDENTIALS_CHANGED_EVENT` (a bind, unbind, create,
 * delete, enable/disable), so the account list, the Runner rows and the
 * composer's model lock agree without a shared store.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import type { AuthCapabilitiesResponse, CredentialBindingListResponse, CredentialRouteResponse, CredentialScope, CredentialSummary } from '@open-design/contracts';

import { getAuthCapabilities, getCredentialRoute, listCredentialBindings, listCredentials } from '../../providers/credentials';
import { UserAccountError } from '../../providers/user-account';
import { CREDENTIALS_CHANGED_EVENT } from './credential-view';

export type LoadState<T> =
  | { status: 'idle' | 'loading'; data: T | null; error: null }
  | { status: 'ready'; data: T; error: null }
  | { status: 'error'; data: T | null; error: UserAccountError };

function toError(error: unknown): UserAccountError {
  return error instanceof UserAccountError ? error : new UserAccountError(0, 'NETWORK', error instanceof Error ? error.message : String(error));
}

function useLoad<T>(key: string | null, load: () => Promise<T>): LoadState<T> & { reload: () => void } {
  const [state, setState] = useState<LoadState<T>>({ status: 'idle', data: null, error: null });
  const [nonce, setNonce] = useState(0);
  const loadRef = useRef(load);
  loadRef.current = load;
  const reload = useCallback(() => setNonce((n) => n + 1), []);

  useEffect(() => {
    if (!key) return undefined;
    const onChanged = () => setNonce((n) => n + 1);
    window.addEventListener(CREDENTIALS_CHANGED_EVENT, onChanged);
    return () => window.removeEventListener(CREDENTIALS_CHANGED_EVENT, onChanged);
  }, [key]);

  useEffect(() => {
    if (!key) {
      setState({ status: 'idle', data: null, error: null });
      return undefined;
    }
    let cancelled = false;
    setState((prev) => ({ status: 'loading', data: prev.data, error: null }));
    loadRef.current().then(
      (data) => { if (!cancelled) setState({ status: 'ready', data, error: null }); },
      (error: unknown) => { if (!cancelled) setState((prev) => ({ status: 'error', data: prev.data, error: toError(error) })); },
    );
    return () => { cancelled = true; };
  }, [key, nonce]);

  return { ...state, reload };
}

export function useMyCredentials(enabled: boolean) {
  return useLoad<CredentialSummary[]>(enabled ? 'credentials' : null, async () => (await listCredentials()).credentials);
}

export function useAuthCapabilities(enabled: boolean) {
  return useLoad<AuthCapabilitiesResponse>(enabled ? 'auth-capabilities' : null, getAuthCapabilities);
}

export function useCredentialBindings(scope: CredentialScope | null) {
  return useLoad<CredentialBindingListResponse>(scope, () => listCredentialBindings(scope!));
}

export function useCredentialRoute(query: { agent: string | null; projectId?: string | null; workspaceId?: string | null } | null) {
  const key = query?.agent ? `${query.agent}|${query.projectId ?? ''}|${query.workspaceId ?? ''}` : null;
  return useLoad<CredentialRouteResponse>(key, () => getCredentialRoute({ agent: query!.agent!, projectId: query!.projectId ?? null, workspaceId: query!.workspaceId ?? null }));
}
