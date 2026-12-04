/**
 * F12b §2.3 — the single client for a signed-in user's hub account: settings
 * document, secret metadata (names + tails), devices/sessions. Every hub read
 * and write in the web goes through here; components never `fetch` directly.
 *
 * One module store per tab (`useSyncExternalStore`), no web storage. The
 * `GET /api/user/settings` snapshot already carries `secrets` + `catalog`, so
 * `GET /api/user/secrets` is never called. Writes refetch on success; a `409`
 * is NEVER replayed — the store refetches, raises `conflict`, and the user redoes
 * the click against the fresh revision.
 */
import { useEffect, useSyncExternalStore } from 'react';
import type {
  HubSecretMeta,
  HubCredentialFileMeta,
  HubSettingsCatalog,
  HubUserSettingsDoc,
  UserCredentialFilePutResponse,
  UserKeySummary,
  UserSecretPutResponse,
} from '@open-design/contracts';

import {
  deleteUserCredentialFile,
  deleteUserKey,
  deleteUserSecret,
  getUserKeys,
  getUserSettings,
  putUserCredentialFile,
  putUserSecret,
  putUserSettings,
  UserAccountError,
} from '../../providers/user-account';
import { authSessionAuthorityGeneration, invalidateAuthSession, subscribeAuthSession } from '../auth/use-auth-session';
import type { RunCredentialOrigin, SecretHealth } from './credential-badge';
import { credentialSetForAgent } from './secret-names';

export type UserAccountStatus =
  | 'idle'
  | 'loading'
  | 'ready'
  | 'hub_login_required'
  | 'hub_login_expired'
  | 'hub_unavailable'
  | 'forbidden'
  | 'unauthorized'
  | 'unreachable';

export interface UserAccountData {
  settings: HubUserSettingsDoc;
  revision: number;
  updatedAt: string | null;
  secrets: HubSecretMeta[];
  catalog: HubSettingsCatalog;
  keys: UserKeySummary[];
  /** F15: agent login files (metadata only). */
  credentialFiles: HubCredentialFileMeta[];
}

/** F15: session-only health per agent, written by the run error card. */
export type LoginHealth = Record<string, 'missing' | 'invalid' | 'disabled' | 'conflict'>;

export interface UserAccountSnapshot {
  status: UserAccountStatus;
  /** Last good data; kept through `hub_unavailable` / `hub_login_expired`. */
  data: UserAccountData | null;
  fetchedAt: number;
  /** A `409 CONFLICT` happened; auto-clears after 6 s or on the next successful write. */
  conflict: boolean;
  /** Per-row busy set (secret name or key id). */
  pending: ReadonlySet<string>;
  /** Session-only health written by the run error card (P5). */
  secretHealth: SecretHealth;
  /** F15: `agent → health` written by `LOGIN_*:<agent>` cards. */
  loginHealth: LoginHealth;
  /** `agentId → origin` of the last run this session (P3 badge override). */
  lastRunOrigin: Record<string, RunCredentialOrigin>;
}

export const USER_ACCOUNT_STALE_MS = 30_000;
export const USER_ACCOUNT_HUB_RETRY_MS = 15_000;
export const USER_ACCOUNT_CONFLICT_CLEAR_MS = 6_000;

const IDLE: UserAccountSnapshot = {
  status: 'idle',
  data: null,
  fetchedAt: 0,
  conflict: false,
  pending: new Set(),
  secretHealth: {},
  loginHealth: {},
  lastRunOrigin: {},
};

let snapshot: UserAccountSnapshot = IDLE;
let authorityGeneration = -1;
let inflight: Promise<void> | null = null;
let conflictTimer: ReturnType<typeof setTimeout> | null = null;
const listeners = new Set<() => void>();

function ensureAuthority(): void {
  const current = authSessionAuthorityGeneration();
  if (authorityGeneration === current) return;
  authorityGeneration = current;
  snapshot = IDLE;
  inflight = null;
  if (conflictTimer) clearTimeout(conflictTimer);
  conflictTimer = null;
}

function assertAuthority(generation: number): void {
  if (authSessionAuthorityGeneration() !== generation) {
    throw new UserAccountError(401, 'ACTOR_CHANGED', 'The signed-in account changed. Reload before trying again.');
  }
}

function emit(): void {
  for (const l of listeners) l();
}

function patch(next: Partial<UserAccountSnapshot>): void {
  snapshot = { ...snapshot, ...next };
  emit();
}

function statusForError(error: unknown): UserAccountStatus {
  if (!(error instanceof UserAccountError)) return 'unreachable';
  if (error.status === 0) return 'unreachable';
  // `HUB_LOGIN_REQUIRED` (404 single-user, F12a I8; 401 when the hub rejects
  // this daemon's control key) is the ONLY "no usable hub login" answer. A
  // plain `404 NOT_FOUND` is the hub not knowing a route or row — it must not
  // read as an expired sign-in (spec §2.3 state table).
  if (error.code === 'HUB_LOGIN_REQUIRED') return 'hub_login_required';
  // A plain `404 NOT_FOUND` on the READ means the hub this daemon is logged
  // into has no per-user settings API at all (an older hub, or a profile
  // pointed at a service that never grew F12a). That is "no usable hub
  // account", not an outage: show the connect callout, do not retry.
  if (error.status === 404) return 'hub_login_required';
  if (error.status === 503) return 'hub_unavailable';
  if (error.status === 403) return 'forbidden';
  if (error.status === 401) return 'unauthorized';
  return 'unreachable';
}

/** A hub `404` on a write: the row is already gone (revoked/deleted elsewhere). */
export function isRowNotFound(error: unknown): boolean {
  return error instanceof UserAccountError && error.status === 404 && error.code !== 'HUB_LOGIN_REQUIRED';
}

function emptyDoc(): HubUserSettingsDoc {
  return { schemaVersion: 1, agentEnv: {}, agentModels: {}, byokProfiles: [] };
}

function normalizeDoc(raw: unknown): HubUserSettingsDoc {
  const base = emptyDoc();
  if (!raw || typeof raw !== 'object') return base;
  const doc = raw as Partial<HubUserSettingsDoc>;
  return {
    ...base,
    ...doc,
    schemaVersion: 1,
    agentEnv: doc.agentEnv && typeof doc.agentEnv === 'object' ? doc.agentEnv : {},
    agentModels: doc.agentModels && typeof doc.agentModels === 'object' ? doc.agentModels : {},
    byokProfiles: Array.isArray(doc.byokProfiles) ? doc.byokProfiles : [],
  };
}

/**
 * `GET settings` first, then `GET keys` only once settings answered: on a
 * local daemon with no hub login the settings read 404s `HUB_LOGIN_REQUIRED`
 * and that single call is the whole budget (spec §1.1 Invariant 1). Deduped.
 */
export function refreshUserAccount(): Promise<void> {
  ensureAuthority();
  if (inflight) return inflight;
  const generation = authorityGeneration;
  if (snapshot.status === 'idle') patch({ status: 'loading' });
  const p = getUserSettings()
    .then(async (settings) => {
      assertAuthority(generation);
      return [settings, await getUserKeys()] as const;
    })
    .then(([settings, keys]) => {
      assertAuthority(generation);
      patch({
        status: 'ready',
        fetchedAt: Date.now(),
        data: {
          settings: normalizeDoc(settings.settings),
          revision: settings.revision,
          updatedAt: settings.updatedAt,
          secrets: settings.secrets ?? [],
          catalog: settings.catalog,
          keys: keys.keys ?? [],
          credentialFiles: settings.credentialFiles ?? [],
        },
      });
    })
    .catch((error: unknown) => {
      if (authSessionAuthorityGeneration() !== generation) return;
      const status = statusForError(error);
      // A 404 after we were once `ready` means the local+hub session expired
      // mid-flight — different copy, mutations disabled.
      const expired = status === 'hub_login_required' && snapshot.data !== null;
      patch({ status: expired ? 'hub_login_expired' : status, fetchedAt: Date.now() });
    })
    .finally(() => {
      if (inflight === p) inflight = null;
    });
  inflight = p;
  return p;
}

function withPending(name: string, on: boolean, generation = authorityGeneration): void {
  if (authSessionAuthorityGeneration() !== generation) return;
  const next = new Set(snapshot.pending);
  if (on) next.add(name);
  else next.delete(name);
  patch({ pending: next });
}

function raiseConflict(): void {
  patch({ conflict: true });
  if (conflictTimer) clearTimeout(conflictTimer);
  conflictTimer = setTimeout(() => {
    conflictTimer = null;
    patch({ conflict: false });
  }, USER_ACCOUNT_CONFLICT_CLEAR_MS);
}

function clearConflict(): void {
  if (conflictTimer) {
    clearTimeout(conflictTimer);
    conflictTimer = null;
  }
  if (snapshot.conflict) patch({ conflict: false });
}

/**
 * Applies a mid-session `HUB_LOGIN_REQUIRED` from a write; a per-row `404`
 * (already revoked / deleted in another tab) just refetches so the table
 * catches up, and the caller's rejection stays per-row.
 */
function noteWriteError(error: unknown): void {
  if (!(error instanceof UserAccountError)) return;
  if (error.code === 'HUB_LOGIN_REQUIRED') {
    patch({ status: 'hub_login_expired' });
  } else if (isRowNotFound(error)) {
    void refreshUserAccount();
  } else if (error.status === 503 || error.status === 0) {
    patch({ status: error.status === 0 ? 'unreachable' : 'hub_unavailable' });
  }
}

/** PUT a secret value; merges the returned tail and refetches. The value is never stored. */
export async function putSecret(name: string, value: string): Promise<UserSecretPutResponse> {
  ensureAuthority();
  const generation = authorityGeneration;
  withPending(name, true, generation);
  try {
    const result = await putUserSecret(name, value);
    assertAuthority(generation);
    const data = snapshot.data;
    if (data) {
      const meta: HubSecretMeta = { name: result.name, tail: result.tail, createdAt: result.createdAt, updatedAt: result.updatedAt };
      const others = data.secrets.filter((s) => s.name !== result.name);
      patch({ data: { ...data, secrets: [...others, meta] } });
    }
    const health = { ...snapshot.secretHealth };
    delete health[name];
    patch({ secretHealth: health });
    clearConflict();
    void refreshUserAccount();
    return result;
  } catch (error) {
    assertAuthority(generation);
    noteWriteError(error);
    throw error;
  } finally {
    withPending(name, false, generation);
  }
}

export async function deleteSecret(name: string): Promise<void> {
  ensureAuthority();
  const generation = authorityGeneration;
  withPending(name, true, generation);
  try {
    await deleteUserSecret(name);
    assertAuthority(generation);
    const data = snapshot.data;
    if (data) patch({ data: { ...data, secrets: data.secrets.filter((s) => s.name !== name) } });
    void refreshUserAccount();
  } catch (error) {
    assertAuthority(generation);
    noteWriteError(error);
    throw error;
  } finally {
    withPending(name, false, generation);
  }
}

/** F15b: mirrors `putSecret`; the row key is `agent/fileKey`. Value is never stored. */
export async function putCredentialFile(agent: string, fileKey: string, value: string): Promise<UserCredentialFilePutResponse> {
  ensureAuthority();
  const generation = authorityGeneration;
  const key = `${agent}/${fileKey}`;
  withPending(key, true, generation);
  try {
    const result = await putUserCredentialFile(agent, fileKey, value);
    assertAuthority(generation);
    const data = snapshot.data;
    if (data) {
      const others = data.credentialFiles.filter((f) => !(f.agent === result.agent && f.fileKey === result.fileKey));
      const { created: _created, ...meta } = result;
      patch({ data: { ...data, credentialFiles: [...others, meta] } });
    }
    const health = { ...snapshot.loginHealth };
    delete health[agent];
    patch({ loginHealth: health });
    clearConflict();
    void refreshUserAccount();
    return result;
  } catch (error) {
    assertAuthority(generation);
    noteWriteError(error);
    throw error;
  } finally {
    withPending(key, false, generation);
  }
}

/** Install only metadata from a completed interactive login under its original account. */
export async function completeAgentLogin(
  result: UserCredentialFilePutResponse,
  expectedAuthority = authSessionAuthorityGeneration(),
): Promise<void> {
  ensureAuthority();
  assertAuthority(expectedAuthority);
  // A settings read begun before the login may still be returning its old
  // revision. Let it finish, then install the new metadata and refetch.
  if (inflight) await inflight;
  assertAuthority(expectedAuthority);
  const data = snapshot.data;
  const loginHealth = { ...snapshot.loginHealth };
  const lastRunOrigin = { ...snapshot.lastRunOrigin };
  const secretHealth = { ...snapshot.secretHealth };
  delete loginHealth[result.agent];
  delete lastRunOrigin[result.agent];
  const stored = new Set(data?.secrets.map(secret => secret.name) ?? []);
  for (const name of credentialSetForAgent(result.agent)) {
    // A still-stored API key keeps its own failure state; an OAuth login
    // must not pretend to repair a user's independent BYOK credential.
    if (!stored.has(name)) delete secretHealth[name];
  }
  const { created: _created, ...meta } = result;
  patch({
    ...(data ? { data: { ...data, credentialFiles: [
      ...data.credentialFiles.filter(file => file.agent !== result.agent || file.fileKey !== result.fileKey), meta,
    ] } } : {}),
    loginHealth, lastRunOrigin, secretHealth,
  });
  await refreshUserAccount();
  assertAuthority(expectedAuthority);
}

/** F15: mirrors `deleteSecret`; the row key is `agent/fileKey`. */
export async function deleteCredentialFile(agent: string, fileKey: string): Promise<void> {
  ensureAuthority();
  const generation = authorityGeneration;
  const key = `${agent}/${fileKey}`;
  withPending(key, true, generation);
  try {
    await deleteUserCredentialFile(agent, fileKey);
    assertAuthority(generation);
    const data = snapshot.data;
    if (data) patch({ data: { ...data, credentialFiles: data.credentialFiles.filter((f) => !(f.agent === agent && f.fileKey === fileKey)) } });
    const health = { ...snapshot.loginHealth };
    delete health[agent];
    patch({ loginHealth: health });
    void refreshUserAccount();
  } catch (error) {
    assertAuthority(generation);
    noteWriteError(error);
    throw error;
  } finally {
    withPending(key, false, generation);
  }
}

/**
 * Revision-CAS settings write. On `409` the store refetches and raises
 * `conflict`; the mutation is NOT replayed. Returns `false` on conflict.
 */
export async function putSettings(
  mutator: (current: HubUserSettingsDoc) => HubUserSettingsDoc,
  expectedAuthority = authSessionAuthorityGeneration(),
): Promise<boolean> {
  ensureAuthority();
  assertAuthority(expectedAuthority);
  const data = snapshot.data;
  if (!data) throw new UserAccountError(0, 'NOT_READY', 'account not loaded');
  const next = mutator(data.settings);
  assertAuthority(expectedAuthority);
  withPending('settings', true, expectedAuthority);
  try {
    const result = await putUserSettings(next, data.revision);
    assertAuthority(expectedAuthority);
    const latest = snapshot.data ?? data;
    patch({ data: { ...latest, settings: next, revision: result.revision, updatedAt: result.updatedAt } });
    clearConflict();
    return true;
  } catch (error) {
    assertAuthority(expectedAuthority);
    if (error instanceof UserAccountError && error.status === 409) {
      raiseConflict();
      void refreshUserAccount();
      return false;
    }
    noteWriteError(error);
    throw error;
  } finally {
    withPending('settings', false, expectedAuthority);
  }
}

export async function revokeKey(id: string): Promise<{ current: boolean }> {
  ensureAuthority();
  const generation = authorityGeneration;
  withPending(id, true, generation);
  try {
    const result = await deleteUserKey(id);
    assertAuthority(generation);
    const data = snapshot.data;
    if (result.current) {
      // Revoking this very device ends the hub session on purpose. Drop the
      // last-good snapshot so the refetch's `HUB_LOGIN_REQUIRED` reads as
      // "not connected" (local: the Connect-to-hub callout) rather than as a
      // surprise expiry, and let the auth store learn it before the component
      // decides where to send the browser (multi-user: the login route).
      patch({ data: null, status: 'idle', secretHealth: {}, loginHealth: {}, lastRunOrigin: {} });
      void invalidateAuthSession();
      await refreshUserAccount();
    } else {
      if (data) patch({ data: { ...data, keys: data.keys.filter((k) => k.id !== id) } });
      void refreshUserAccount();
    }
    return { current: result.current };
  } catch (error) {
    assertAuthority(generation);
    noteWriteError(error);
    throw error;
  } finally {
    withPending(id, false, generation);
  }
}

// The session-only notes below are written by run error cards and run
// diagnostics, usually BEFORE any account section has read the store. Every
// writer must settle the authority generation first, like the reads do: a
// note patched onto a snapshot the next read is about to discard (because the
// signed-in actor changed since the last read) is lost, so the card's health
// never reaches Account & keys.

/** P5 writes this from `SECRET_MISSING:<n>` / `SECRET_INVALID:<n>`. */
export function noteSecretHealth(name: string, health: 'invalid' | 'missing'): void {
  ensureAuthority();
  if (snapshot.secretHealth[name] === health) return;
  patch({ secretHealth: { ...snapshot.secretHealth, [name]: health } });
}

/** F15: the run error card writes this from `LOGIN_*:<agent>`; the `login_writeback` diagnostic writes `conflict` (M8). */
export function noteLoginHealth(agent: string, health: 'missing' | 'invalid' | 'disabled' | 'conflict'): void {
  ensureAuthority();
  if (snapshot.loginHealth[agent] === health) return;
  patch({ loginHealth: { ...snapshot.loginHealth, [agent]: health } });
}

/** The `credential_source` run diagnostic feeds the P3 badge for this session. */
export function noteRunCredentialOrigin(agentId: string, origin: RunCredentialOrigin): void {
  ensureAuthority();
  if (snapshot.lastRunOrigin[agentId] === origin) return;
  patch({ lastRunOrigin: { ...snapshot.lastRunOrigin, [agentId]: origin } });
}

export function getUserAccountSnapshot(): UserAccountSnapshot {
  ensureAuthority();
  return snapshot;
}

export function subscribeUserAccount(listener: () => void): () => void {
  listeners.add(listener);
  const unsubscribeAuth = subscribeAuthSession(() => {
    const changed = authorityGeneration !== authSessionAuthorityGeneration();
    ensureAuthority();
    if (changed) emit();
  });
  return () => {
    unsubscribeAuth();
    listeners.delete(listener);
  };
}

/** Test seam. */
export const userAccountStore = {
  reset(): void {
    authorityGeneration = authSessionAuthorityGeneration();
    snapshot = IDLE;
    inflight = null;
    if (conflictTimer) clearTimeout(conflictTimer);
    conflictTimer = null;
    listeners.clear();
  },
};

/**
 * `enabled` — the Account & keys or Models & providers section is open, or a
 * run error card needs a tail. Never enabled by the login gate or the rail.
 * While enabled and `hub_unavailable` / `unreachable`, retries every 15 s.
 */
export function useUserAccount(enabled: boolean): UserAccountSnapshot {
  const snap = useSyncExternalStore(subscribeUserAccount, getUserAccountSnapshot, getUserAccountSnapshot);

  useEffect(() => {
    if (!enabled) return;
    const s = snapshot;
    if (s.status === 'idle' || s.status === 'loading' || Date.now() - s.fetchedAt > USER_ACCOUNT_STALE_MS) {
      void refreshUserAccount();
    }
  }, [enabled, snap.status, snap.fetchedAt]);

  const retrying = enabled && (snap.status === 'hub_unavailable' || snap.status === 'unreachable');
  useEffect(() => {
    if (!retrying) return;
    const timer = setInterval(() => {
      void refreshUserAccount();
    }, USER_ACCOUNT_HUB_RETRY_MS);
    return () => clearInterval(timer);
  }, [retrying]);

  return snap;
}

export const userAccountActions = {
  refresh: refreshUserAccount,
  putSecret,
  deleteSecret,
  putCredentialFile,
  deleteCredentialFile,
  putSettings,
  revokeKey,
  noteSecretHealth,
  noteLoginHealth,
  noteRunCredentialOrigin,
};
