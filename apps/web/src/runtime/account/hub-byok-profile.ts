/**
 * F12b §5.3 · on a configured native Hub the client never holds a BYOK key; the run
 * references a hub profile (`byokProfileId`, default or sole) and the daemon
 * reveals `BYOK_API_KEY:<id>` itself.
 */
import { UserAccountError } from '../../providers/user-account';
import { authSessionAuthorityGeneration, getAuthSessionSnapshot } from '../auth/use-auth-session';
import { getUserAccountSnapshot, refreshUserAccount } from './use-user-account';

export function usesNativeHubModels(): boolean {
  const me = getAuthSessionSnapshot().me;
  return me?.mode === 'multi-user' || Boolean(me?.hubOrigin);
}

export interface HubByokRunProfile {
  id: string;
}

export function hubByokProfileForRun(): HubByokRunProfile | null {
  if (!usesNativeHubModels()) return null;
  const data = getUserAccountSnapshot().data;
  if (!data) return null;
  const id = data.settings.defaultByokProfileId ?? (data.settings.byokProfiles.length === 1 ? data.settings.byokProfiles[0]!.id : null);
  const profile = data.settings.byokProfiles.find((item) => item.id === id);
  return profile ? { id: profile.id } : null;
}

/** Synchronous read of the store; `null` when there is nothing to reference (or no native Hub). */
export function hubByokProfileIdForRun(): string | null {
  return hubByokProfileForRun()?.id ?? null;
}

/**
 * Same answer, but on a fresh native Hub tab (store still `idle`/`loading`, or
 * a stale failure) it awaits one account fetch first so the BYOK preflight
 * does not block a run merely because Settings was never opened in this tab.
 */
export async function resolveHubByokProfileIdForRun(): Promise<string | null> {
  return (await resolveHubByokProfileForRun())?.id ?? null;
}

export async function resolveHubByokProfileForRun(): Promise<HubByokRunProfile | null> {
  if (!usesNativeHubModels()) return null;
  const authority = authSessionAuthorityGeneration();
  const snap = getUserAccountSnapshot();
  if (snap.data === null) {
    try {
      await refreshUserAccount();
    } catch {
      // The sync read below answers `null`; the daemon reports the real cause.
    }
  }
  if (authority !== authSessionAuthorityGeneration()) {
    throw new UserAccountError(401, 'ACTOR_CHANGED', 'The signed-in account changed. Reload before sending.');
  }
  return hubByokProfileForRun();
}
