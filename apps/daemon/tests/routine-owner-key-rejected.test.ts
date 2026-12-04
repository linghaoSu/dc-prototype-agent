// F13b D6 — I7 self-heal: a routine run failing RUNTIME_KEY_REJECTED revokes
// the owner's local sessions (hub_401) and invalidates the principal once.
import { describe, expect, it, vi } from 'vitest';

import { createRoutineOwnerKeyRejectedHandler } from '../src/services/routine-owner-actor.js';

function setup() {
  const revokeAllForUser = vi.fn(() => 2);
  const onUserInvalidated = vi.fn();
  const info = vi.fn();
  const handler = createRoutineOwnerKeyRejectedHandler({
    revokeAllForUser,
    onUserInvalidated,
    log: info,
  });
  return { handler, revokeAllForUser, onUserInvalidated, info };
}

describe('routine owner key rejected self-heal (F13b D6)', () => {
  it('RUNTIME_KEY_REJECTED with an actor → revokeAllForUser(owner, hub_401) + onUserInvalidated once, logged', () => {
    const { handler, revokeAllForUser, onUserInvalidated, info } = setup();
    const handled = handler({ routineId: 'routine-1', runId: 'run-1', actorUserId: 'u_a', errorCode: 'RUNTIME_KEY_REJECTED' });
    expect(handled).toBe(true);
    expect(revokeAllForUser).toHaveBeenCalledTimes(1);
    expect(revokeAllForUser).toHaveBeenCalledWith('u_a', 'hub_401');
    expect(onUserInvalidated).toHaveBeenCalledTimes(1);
    expect(onUserInvalidated).toHaveBeenCalledWith('u_a');
    expect(info).toHaveBeenCalledTimes(1);
    const line = String(info.mock.calls[0]![0]);
    expect(line).toContain('[routines] routine_owner_key_rejected');
    expect(JSON.parse(line.slice(line.indexOf('{')))).toEqual({ routineId: 'routine-1', runId: 'run-1', ownerHubUserId: 'u_a' });
  });

  it('other error codes and null actors are ignored', () => {
    const { handler, revokeAllForUser, onUserInvalidated } = setup();
    expect(handler({ routineId: 'r', runId: 'x', actorUserId: 'u_a', errorCode: 'SECRET_MISSING:ANTHROPIC_API_KEY' })).toBe(false);
    expect(handler({ routineId: 'r', runId: 'x', actorUserId: 'u_a', errorCode: null })).toBe(false);
    expect(handler({ routineId: 'r', runId: 'x', actorUserId: 'u_a', errorCode: undefined })).toBe(false);
    expect(handler({ routineId: 'r', runId: 'x', actorUserId: null, errorCode: 'RUNTIME_KEY_REJECTED' })).toBe(false);
    expect(revokeAllForUser).not.toHaveBeenCalled();
    expect(onUserInvalidated).not.toHaveBeenCalled();
  });

  it('a throwing revoke does not prevent invalidation and never throws out', () => {
    const revokeAllForUser = vi.fn(() => { throw new Error('db closed'); });
    const onUserInvalidated = vi.fn();
    const handler = createRoutineOwnerKeyRejectedHandler({ revokeAllForUser, onUserInvalidated, log: () => {} });
    expect(() => handler({ routineId: 'r', runId: 'x', actorUserId: 'u_a', errorCode: 'RUNTIME_KEY_REJECTED' })).not.toThrow();
    expect(onUserInvalidated).toHaveBeenCalledWith('u_a');
  });
});
