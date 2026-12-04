/**
 * F13b §3 — owner session resolution at trigger time.
 *
 * A routine in multi-user mode spends its OWNER's hub credentials while the
 * owner is away. This pure module turns the routine's owner snapshot into a
 * sealed `RunActor` by picking the owner's most recent VALID daemon session
 * (definition of VALID lives in ONE place: `SessionStore.liveSessionsForUser`
 * — not revoked, inside the sliding TTL and the absolute cap, decryptable).
 *
 * Invariant I5: resolution consumes validity but never extends it — no
 * `touch()`, no hub call. Whether the hub has since revoked the key is caught
 * by the strict credential path (`RUNTIME_KEY_REJECTED`) and self-healed by
 * the routine completion block (I7).
 *
 * Imports: no Express, no db beyond the `SessionStore` interface.
 */
import { sealRunActor, type HubUserSummary, type RunActor } from '../auth/principal.js';
import type { SessionStore } from '../auth/session-store.js';
import type { RoutineOwnerSnapshot, RoutineSkipReason } from '../routines.js';

export type OwnerSessionState = 'present' | 'signed_out' | 'absent';

export type RoutineOwnerResolution =
  | { ok: true; actor: RunActor; sessionId: string; /** live session's user summary (F13b §4 owner_user_json refresh). */ user: HubUserSummary | null }
  | { ok: false; reason: RoutineSkipReason; state: OwnerSessionState };

export type RoutineOwnerActorResolver = (owner: RoutineOwnerSnapshot | null) => RoutineOwnerResolution;

export function createRoutineOwnerActorResolver(deps: {
  sessions: () => SessionStore;
  /** `principalAuth.hub.hubUrl` (origin only). */
  hubUrl: string;
  now?: () => number;
}): RoutineOwnerActorResolver {
  const now = deps.now ?? Date.now;
  return (owner) => {
    if (!owner) return { ok: false, reason: 'no_owner', state: 'absent' };
    const live = deps.sessions().liveSessionsForUser(owner.hubUserId, now());
    const row = live[0];
    if (!row) return { ok: false, reason: 'owner_signed_out', state: 'signed_out' };
    const username = row.user?.email?.trim() ? row.user.email : owner.hubUserId;
    const actor = sealRunActor({
      hubUserId: owner.hubUserId,
      hubUrl: deps.hubUrl,
      username,
      runtimeKey: row.runtimeKey,
      // 'principal' guarantees the F11d local-implicit fallback never
      // applies to a routine.
      origin: 'principal',
    });
    return { ok: true, actor, sessionId: row.id, user: row.user ?? null };
  };
}

/**
 * F13b I7 — self-heal after a hub-side revoke. A routine run that failed
 * `RUNTIME_KEY_REJECTED` proves the owner's stored session key is dead:
 * revoke every local session of that owner (`hub_401`) and evict the
 * principal-side caches, so the NEXT slot is a clean `owner_signed_out` skip
 * instead of a failed run every slot. Returns whether it acted. Never
 * throws: a self-heal failure must not mask the run's own failure.
 */
export function createRoutineOwnerKeyRejectedHandler(deps: {
  revokeAllForUser: (hubUserId: string, reason: 'hub_401') => number;
  onUserInvalidated: (hubUserId: string) => void;
  log?: (line: string) => void;
}): (input: { routineId: string; runId: string; actorUserId: string | null; errorCode: string | null | undefined }) => boolean {
  const log = deps.log ?? ((line) => console.info(line));
  return (input) => {
    if (input.errorCode !== 'RUNTIME_KEY_REJECTED' || !input.actorUserId) return false;
    const ownerHubUserId = input.actorUserId;
    log(`[routines] routine_owner_key_rejected ${JSON.stringify({ routineId: input.routineId, runId: input.runId, ownerHubUserId })}`);
    try {
      deps.revokeAllForUser(ownerHubUserId, 'hub_401');
    } catch (error) {
      console.warn(`[routines] revokeAllForUser(${ownerHubUserId}) failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    try {
      deps.onUserInvalidated(ownerHubUserId);
    } catch (error) {
      console.warn(`[routines] onUserInvalidated(${ownerHubUserId}) failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    return true;
  };
}
