/**
 * F13b P6 — pure owner-chip model for an automation row.
 *
 * The server owns every rule (owner-only edit/run, anyone may claim, skips
 * persisted one slot deep); this module only projects `Routine.owner` /
 * `ownerState` / `lastSkip` plus the current principal onto what the chip
 * draws. `not_applicable` (single-user daemon) hides the chip entirely so the
 * local Automations tab renders byte-identically.
 */
import type { AuthMeResponse, Routine, RoutineLastSkip, RoutineOwner } from '@open-design/contracts';

import type { Dict } from '../../i18n/types';
import { principalUser, type PrincipalUser } from '../auth/use-auth-session';

export type OwnerChipModel =
  | { kind: 'hidden' }
  | { kind: 'present'; owner: RoutineOwner; isMe: boolean }
  | { kind: 'signed_out'; owner: RoutineOwner; isMe: boolean; lastSkip: RoutineLastSkip | null }
  | { kind: 'absent'; lastSkip: RoutineLastSkip | null };

export function ownerChipModel(routine: Routine, me: AuthMeResponse | null): OwnerChipModel {
  const state = routine.ownerState ?? 'not_applicable';
  if (state === 'not_applicable') return { kind: 'hidden' };
  const owner = routine.owner ?? null;
  const lastSkip = routine.lastSkip ?? null;
  if (!owner || state === 'absent') return { kind: 'absent', lastSkip };
  const isMe = principalUser(me)?.hubUserId === owner.hubUserId;
  if (state === 'signed_out') return { kind: 'signed_out', owner, isMe, lastSkip };
  return { kind: 'present', owner, isMe };
}

/** [Change to me] is offered to any signed-in user except the present owner. */
export function canClaim(model: OwnerChipModel, me: PrincipalUser | null): boolean {
  if (!me) return false;
  if (model.kind === 'hidden') return false;
  if (model.kind === 'present' && model.isMe) return false;
  return true;
}

/** Edit / Run / Delete visibility. Local: always. Multi-user: owner only (server enforces). */
export function canOperate(routine: Routine, me: PrincipalUser | null): boolean {
  const state = routine.ownerState ?? 'not_applicable';
  if (state === 'not_applicable') return true;
  if (!routine.owner || !me) return false;
  return routine.owner.hubUserId === me.hubUserId;
}

/** Display name for an owner snapshot: name → email → hub user id. */
export function ownerDisplayName(owner: RoutineOwner): string {
  return owner.user?.name?.trim() || owner.user?.email?.trim() || owner.hubUserId;
}

/** Single-letter avatar fallback. */
export function ownerInitial(owner: RoutineOwner): string {
  return ownerDisplayName(owner).slice(0, 1).toUpperCase();
}

type TranslateFn = (key: keyof Dict, vars?: Record<string, string | number>) => string;

/**
 * F13b: routine error bodies come as `{ error: { code, message } }`
 * (`sendApiError`) alongside the legacy `{ error: string }`. Every routine
 * surface (Automations tab, Settings → Routines, the edit modal) must unwrap
 * through here: `new Error(j.error)` on the object shape stringifies to
 * "[object Object]". Owner-table refusals map to the P6 hint copy.
 */
export function routineRequestError(j: unknown, fallback: string, t: TranslateFn): Error {
  const err = (j as { error?: unknown } | null | undefined)?.error;
  if (err && typeof err === 'object') {
    const { code, message } = err as { code?: unknown; message?: unknown };
    if (code === 'ROUTINE_NOT_OWNER' || code === 'ROUTINE_NO_OWNER') {
      return new Error(t('automations.owner.notOwnerHint'));
    }
    if (code === 'ROUTINE_OWNER_SIGNED_OUT') {
      return new Error(t('automations.owner.noBrowserSession'));
    }
    return new Error(typeof message === 'string' && message ? message : fallback);
  }
  return new Error(typeof err === 'string' && err ? err : fallback);
}
