import { describe, expect, it } from 'vitest';

import { CredentialsService } from '../src/server/credentials-service.js';
import { MemoryHubStore } from '../src/server/memory-store.js';
import { createTokenCipher } from '../src/server/token-cipher.js';

/**
 * A removed owner stays removed: a later `owner_blocked` verdict must not
 * downgrade `owner_deleted`, or a fresh grant (`liftOwnerBlocked`) would
 * re-activate the migration-view secrets of an owner who was deleted.
 */
describe('credential owner standing', () => {
  function service() {
    const store = new MemoryHubStore();
    return { store, credentials: new CredentialsService({ store, cipher: createTokenCipher(Buffer.alloc(32, 7)), now: () => new Date('2026-10-31T00:00:00Z'), log: () => {}, adminUserIds: () => [] }) };
  }

  it('owner_deleted is never downgraded to owner_blocked, so a fresh grant cannot lift it', async () => {
    const { store, credentials } = service();
    await credentials.disableForOwner('u1', 'owner_deleted', 'owner-sweep');
    await credentials.disableForOwner('u1', 'owner_blocked', 'session_revoked:refresh');
    expect(await store.getCredentialOwnerStanding('u1')).toBe('owner_deleted');
    await credentials.liftOwnerBlocked('u1');
    expect(await store.getCredentialOwnerStanding('u1')).toBe('owner_deleted');
  });

  it('owner_blocked is recorded, upgraded to owner_deleted, and lifted by a fresh grant', async () => {
    const { store, credentials } = service();
    await credentials.disableForOwner('u2', 'owner_blocked', 'owner-sweep');
    expect(await store.getCredentialOwnerStanding('u2')).toBe('owner_blocked');
    await credentials.liftOwnerBlocked('u2');
    expect(await store.getCredentialOwnerStanding('u2')).toBeNull();
    await credentials.disableForOwner('u2', 'owner_blocked', 'owner-sweep');
    await credentials.disableForOwner('u2', 'owner_deleted', 'owner-sweep');
    expect(await store.getCredentialOwnerStanding('u2')).toBe('owner_deleted');
  });
});
