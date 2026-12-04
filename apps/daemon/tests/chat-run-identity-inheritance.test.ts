import { describe, expect, it } from 'vitest';

import { sealRunActor } from '../src/auth/principal.js';
import { inheritRunIdentity, type ChatRun } from '../src/runtimes/chat-run-records.js';

type Identity = Pick<ChatRun, 'actor' | 'actorUserId' | 'credentialPurpose'>;

const actor = sealRunActor({
  hubUserId: 'u_a',
  hubUrl: 'https://hub.example.test',
  username: 'a@example.test',
  runtimeKey: 'odr_a_000000000000000000000',
  origin: 'principal',
});

describe('inheritRunIdentity (F13b §3.3 — same-task children spend as the parent)', () => {
  it("copies actor, actorUserId and credentialPurpose:'routine' onto a continuation/repair child", () => {
    const parent: Identity = { actor, actorUserId: 'u_a', credentialPurpose: 'routine' };
    const child: Identity = {};
    inheritRunIdentity(child, parent);
    expect(child.actor).toBe(actor);
    expect(child.actorUserId).toBe('u_a');
    expect(child.credentialPurpose).toBe('routine');
  });

  it('leaves credentialPurpose undefined (→ default run) for an interactive parent and nulls a missing actor', () => {
    const child: Identity = {};
    inheritRunIdentity(child, {});
    expect(child.actor).toBeNull();
    expect(child.actorUserId).toBeNull();
    expect(child.credentialPurpose).toBeUndefined();
  });
});
