// F13b W1 — pure owner chip model.
import { describe, expect, it } from 'vitest';
import type { AuthMeResponse, Routine } from '@open-design/contracts';

import { canClaim, canOperate, ownerChipModel, routineRequestError } from '../../src/runtime/automations/routine-owner';
import { principalUser } from '../../src/runtime/auth/use-auth-session';

const USER_A = { id: 'u_a', email: 'a@example.test', name: 'A' };
const USER_B = { id: 'u_b', email: 'b@example.test', name: 'B' };

function me(user: typeof USER_A | null, mode: 'multi-user' | 'local' = 'multi-user'): AuthMeResponse {
  return {
    principal: user ? { kind: 'user', hubUserId: user.id, user, via: 'cookie' } : mode === 'local' ? { kind: 'local-implicit' } : null,
    mode,
    isolation: { kind: 'process', sharedProcessAcknowledged: true },
    hubOrigin: mode === 'multi-user' ? 'https://hub.example.test' : null,
    loginPath: '/api/auth/login',
  };
}

function routine(over: Partial<Routine> = {}): Routine {
  return {
    id: 'r-1',
    name: 'Daily digest',
    prompt: 'p',
    schedule: { kind: 'daily', time: '09:00', timezone: 'UTC' },
    target: { mode: 'create_each_run' },
    skillId: null,
    agentId: null,
    enabled: true,
    nextRunAt: null,
    lastRun: null,
    owner: null,
    ownerState: 'not_applicable',
    lastSkip: null,
    createdAt: 1,
    updatedAt: 1,
    ...over,
  };
}

const ownerA = { hubUserId: 'u_a', user: USER_A, claimedAt: 5 };
const skip = { at: 10, slotAt: 9, reason: 'owner_signed_out' as const };

describe('ownerChipModel (F13b W1)', () => {
  it('not_applicable (local) → hidden regardless of me', () => {
    expect(ownerChipModel(routine(), null)).toEqual({ kind: 'hidden' });
    expect(ownerChipModel(routine(), me(null, 'local'))).toEqual({ kind: 'hidden' });
    expect(ownerChipModel(routine({ owner: ownerA }), me(USER_A, 'local'))).toEqual({ kind: 'hidden' });
  });

  it('present: isMe reflects the principal', () => {
    const r = routine({ owner: ownerA, ownerState: 'present' });
    expect(ownerChipModel(r, me(USER_A))).toEqual({ kind: 'present', owner: ownerA, isMe: true });
    expect(ownerChipModel(r, me(USER_B))).toEqual({ kind: 'present', owner: ownerA, isMe: false });
    expect(ownerChipModel(r, me(null))).toEqual({ kind: 'present', owner: ownerA, isMe: false });
  });

  it('signed_out carries lastSkip (or null)', () => {
    const r = routine({ owner: ownerA, ownerState: 'signed_out', lastSkip: skip });
    expect(ownerChipModel(r, me(USER_A))).toEqual({ kind: 'signed_out', owner: ownerA, isMe: true, lastSkip: skip });
    expect(ownerChipModel(routine({ owner: ownerA, ownerState: 'signed_out' }), me(USER_B))).toEqual({
      kind: 'signed_out', owner: ownerA, isMe: false, lastSkip: null,
    });
  });

  it('absent carries lastSkip', () => {
    const noOwnerSkip = { at: 3, slotAt: 2, reason: 'no_owner' as const };
    expect(ownerChipModel(routine({ ownerState: 'absent', lastSkip: noOwnerSkip }), me(USER_B))).toEqual({ kind: 'absent', lastSkip: noOwnerSkip });
    expect(ownerChipModel(routine({ ownerState: 'absent' }), me(USER_B))).toEqual({ kind: 'absent', lastSkip: null });
    // A signed_out/present state with a missing owner snapshot degrades to absent.
    expect(ownerChipModel(routine({ ownerState: 'present', owner: null }), me(USER_B))).toEqual({ kind: 'absent', lastSkip: null });
  });
});

describe('canClaim / canOperate (F13b W1)', () => {
  const pA = principalUser(me(USER_A));
  const pB = principalUser(me(USER_B));

  it('canClaim: needs a principal user and not already (present && me)', () => {
    const present = routine({ owner: ownerA, ownerState: 'present' });
    expect(canClaim(ownerChipModel(present, me(USER_A)), pA)).toBe(false);
    expect(canClaim(ownerChipModel(present, me(USER_B)), pB)).toBe(true);
    expect(canClaim(ownerChipModel(present, me(null)), null)).toBe(false);
    // Signed-out owner may re-claim themselves (no-op server side but allowed).
    expect(canClaim(ownerChipModel(routine({ owner: ownerA, ownerState: 'signed_out' }), me(USER_A)), pA)).toBe(true);
    expect(canClaim(ownerChipModel(routine({ ownerState: 'absent' }), me(USER_B)), pB)).toBe(true);
    expect(canClaim({ kind: 'hidden' }, pA)).toBe(false);
  });

  it('canOperate: local → true; multi-user → isOwner', () => {
    expect(canOperate(routine(), null)).toBe(true);
    expect(canOperate(routine(), principalUser(me(null, 'local')))).toBe(true);
    const owned = routine({ owner: ownerA, ownerState: 'present' });
    expect(canOperate(owned, pA)).toBe(true);
    expect(canOperate(owned, pB)).toBe(false);
    expect(canOperate(owned, null)).toBe(false);
    expect(canOperate(routine({ ownerState: 'absent' }), pA)).toBe(false);
    // Signed-out owner is still the owner (server accepts PATCH; run falls back to own session).
    expect(canOperate(routine({ owner: ownerA, ownerState: 'signed_out' }), pA)).toBe(true);
  });
});

describe('routineRequestError (F13b review — owner refusals never surface as [object Object])', () => {
  const t = (key: string) => `i18n:${key}`;
  it('maps ROUTINE_NOT_OWNER / ROUTINE_NO_OWNER to notOwnerHint and ROUTINE_OWNER_SIGNED_OUT to noBrowserSession', () => {
    expect(routineRequestError({ error: { code: 'ROUTINE_NOT_OWNER', message: 'nope' } }, 'fallback', t as any).message)
      .toBe('i18n:automations.owner.notOwnerHint');
    expect(routineRequestError({ error: { code: 'ROUTINE_NO_OWNER', message: 'nope' } }, 'fallback', t as any).message)
      .toBe('i18n:automations.owner.notOwnerHint');
    expect(routineRequestError({ error: { code: 'ROUTINE_OWNER_SIGNED_OUT', message: 'nope' } }, 'fallback', t as any).message)
      .toBe('i18n:automations.owner.noBrowserSession');
  });
  it('uses the structured message for other codes, the legacy string body, and the fallback otherwise', () => {
    expect(routineRequestError({ error: { code: 'VALIDATION_FAILED', message: 'bad name' } }, 'fallback', t as any).message).toBe('bad name');
    expect(routineRequestError({ error: { code: 'X' } }, 'fallback', t as any).message).toBe('fallback');
    expect(routineRequestError({ error: 'legacy text' }, 'fallback', t as any).message).toBe('legacy text');
    expect(routineRequestError({}, 'fallback', t as any).message).toBe('fallback');
    expect(routineRequestError(null, 'fallback', t as any).message).toBe('fallback');
    expect(routineRequestError({ error: { code: 'ROUTINE_NOT_OWNER' } }, 'fallback', t as any).message).not.toContain('[object Object]');
  });
});
