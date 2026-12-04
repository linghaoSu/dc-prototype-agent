// #71 — preview scopes outlive the daemon process. A second registry attached
// to the same SQLite database stands in for the restarted daemon: whatever it
// serves came from `preview_scopes`, not from the first registry's memory.

import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { DESIGN_SYSTEM_PREVIEW_SCOPE_GRACE_MS } from '@open-design/contracts';

import { createUserPrincipal, sealRunActor, type UserPrincipal } from '../../src/auth/principal.js';
import { createSessionCipher } from '../../src/auth/session-cipher.js';
import { createSessionStore, migrateDaemonSessions } from '../../src/auth/session-store.js';
import {
  createPreviewScopeStore,
  migratePreviewScopes,
  principalForStoredSession,
  purgeExpiredPreviewScopes,
  type PreviewScopeKind,
} from '../../src/services/preview-scope-store.js';
import {
  PREVIEW_HOLDER_ACCESS_CACHE_MS,
  PROJECT_PREVIEW_SCOPE_TTL_MS,
  createProjectPreviewScopeRegistry,
  type ProjectPreviewScopeHolder,
} from '../../src/services/project-preview-scopes.js';

const HUB_URL = 'http://hub.test';
const LOCAL = { kind: 'local' as const };
const WORKSPACE = { workspaceId: 'team-t', workspaceMemberId: 'mem-a' };

function freshDb(): Database.Database {
  const db = new Database(':memory:');
  migrateDaemonSessions(db);
  migratePreviewScopes(db);
  return db;
}

function cookiePrincipal(hubUserId: string, sessionId: string): UserPrincipal {
  return createUserPrincipal({
    kind: 'user',
    hubUserId,
    user: { id: hubUserId, email: `${hubUserId}@example.test`, name: hubUserId },
    source: { via: 'cookie', sessionId },
    hubUrl: HUB_URL,
    controlKey: `odc_${hubUserId}_${sessionId}`,
    runtimeKey: `odr_${hubUserId}_${sessionId}`,
  });
}

function userHolder(principal: UserPrincipal): ProjectPreviewScopeHolder {
  return { kind: 'user', hubUserId: principal.hubUserId, principal };
}

/** A registry pair sharing one database and one clock: `boot()` is a daemon (re)start. */
function daemon(options: {
  db?: Database.Database;
  kind?: PreviewScopeKind;
  graceMs?: number;
  restoreUserPrincipal?: (sessionId: string, hubUserId: string, at: number) => UserPrincipal | null;
} = {}) {
  const db = options.db ?? freshDb();
  const clock = { now: 1_000_000 };
  const boot = () => {
    const registry = createProjectPreviewScopeRegistry({ now: () => clock.now, graceMs: options.graceMs ?? 0 });
    const restored = registry.attachPersistence(createPreviewScopeStore(db, {
      kind: options.kind ?? 'project',
      restoreUserPrincipal: options.restoreUserPrincipal,
    }));
    return { registry, restored };
  };
  return { db, clock, boot };
}

const rowCount = (db: Database.Database) => (db.prepare('SELECT COUNT(*) AS n FROM preview_scopes').get() as { n: number }).n;

describe('preview scopes survive a restart (#71)', () => {
  it('a local-holder scope serves after a restart with the same workspace, purpose and both expiries', () => {
    const { clock, boot } = daemon();
    const first = boot().registry;
    const scope = first.mint('p1', WORKSPACE, { holder: LOCAL, historyVersionIds: ['v1', 'v2'] });
    const reusable = first.acquire('p1', null, { holder: LOCAL });
    clock.now += 10_000;
    const renewedTo = first.renew('p1', reusable);
    expect(renewedTo).toBe(clock.now + PROJECT_PREVIEW_SCOPE_TTL_MS);
    const beforeExpires = first.expiresAt('p1', scope);
    const beforeDocument = first.documentExpiresAt('p1', reusable);

    const { registry: second, restored } = boot();
    expect(restored).toBe(2);
    expect(second.validate('p1', scope)).toBe(true);
    expect(second.validate('other-project', scope)).toBe(false);
    expect(second.resolve('p1', scope)).toEqual(WORKSPACE);
    expect(second.resolveActor('p1', scope)).toBeNull();
    expect(second.describe('p1', scope)).toEqual({
      workspace: WORKSPACE,
      actor: null,
      holder: LOCAL,
      historyVersionIds: ['v1', 'v2'],
      holderVerifiedUntil: 0,
    });
    expect(second.expiresAt('p1', scope)).toBe(beforeExpires);
    // The renewal survived; the document expiry stayed frozen at creation.
    expect(second.expiresAt('p1', reusable)).toBe(renewedTo);
    expect(second.documentExpiresAt('p1', reusable)).toBe(beforeDocument);
    // The reusable scope is still the one `acquire` hands out; the one-shot one is not.
    expect(second.acquire('p1', null, { holder: LOCAL })).toBe(reusable);
    expect(second.acquire('p1', WORKSPACE, { holder: LOCAL })).not.toBe(scope);
  });

  it('a revoked scope, and one expired before the restart, stay gone', () => {
    const { clock, boot } = daemon();
    const first = boot().registry;
    const revoked = first.mint('p1', null, { holder: LOCAL });
    const short = first.mint('p1', null, { holder: LOCAL, ttlMs: 1_000 });
    const kept = first.mint('p1', null, { holder: LOCAL });
    first.revoke(revoked);
    clock.now += 1_000;
    const second = boot().registry;
    expect(second.validate('p1', revoked)).toBe(false);
    expect(second.validate('p1', short)).toBe(false);
    expect(second.validate('p1', kept)).toBe(true);
  });

  it('a design-system scope keeps its grace across a restart and is still neither reused nor renewed', () => {
    const { clock, boot } = daemon({ kind: 'design-system', graceMs: DESIGN_SYSTEM_PREVIEW_SCOPE_GRACE_MS });
    const first = boot().registry;
    const scope = first.acquire('user:dce6', null, { holder: LOCAL });
    clock.now += PROJECT_PREVIEW_SCOPE_TTL_MS + 1;
    const second = boot().registry;
    expect(second.validate('user:dce6', scope)).toBe(true);
    expect(second.renew('user:dce6', scope)).toBeUndefined();
    expect(second.acquire('user:dce6', null, { holder: LOCAL })).not.toBe(scope);
    clock.now += DESIGN_SYSTEM_PREVIEW_SCOPE_GRACE_MS;
    expect(boot().registry.validate('user:dce6', scope)).toBe(false);
  });

  it('project and design-system rows never cross: each registry loads only its own kind', () => {
    const db = freshDb();
    const project = daemon({ db, kind: 'project' });
    const designSystem = daemon({ db, kind: 'design-system' });
    const projectScope = project.boot().registry.mint('shared-id', null, { holder: LOCAL });
    const dsScope = designSystem.boot().registry.mint('shared-id', null, { holder: LOCAL });
    expect(project.boot().registry.validate('shared-id', dsScope)).toBe(false);
    expect(project.boot().registry.validate('shared-id', projectScope)).toBe(true);
    expect(designSystem.boot().registry.validate('shared-id', projectScope)).toBe(false);
    expect(designSystem.boot().registry.validate('shared-id', dsScope)).toBe(true);
  });

  it('holders that cannot be rebuilt after a restart are not persisted at all', () => {
    const { db, boot } = daemon({ restoreUserPrincipal: () => { throw new Error('never asked'); } });
    const first = boot().registry;
    const actor = sealRunActor({ hubUserId: 'user-a', hubUrl: HUB_URL, username: 'a', origin: 'principal', runtimeKey: 'odr_x' });
    const bearer = createUserPrincipal({
      kind: 'user', hubUserId: 'user-a', user: { id: 'user-a', email: 'a@example.test' },
      source: { via: 'bearer' }, hubUrl: HUB_URL, controlKey: 'odc_bearer', runtimeKey: null,
    });
    const scopes = [
      first.mint('p1', null, { holder: { kind: 'daemon', job: 'export' } }),
      first.acquire('p1', null, { holder: userHolder(bearer) }),
      // An agent's tool-token request: a local holder acting for its run's actor.
      first.acquire('p1', null, { holder: LOCAL, actor }),
    ];
    for (const scope of scopes) expect(first.validate('p1', scope)).toBe(true);
    expect(rowCount(db)).toBe(0);
    const second = boot().registry;
    for (const scope of scopes) expect(second.validate('p1', scope)).toBe(false);
  });

  it('no row carries a key: a cookie holder is stored as its hub user and session id only', () => {
    const { db, boot } = daemon();
    const principal = cookiePrincipal('user-a', 'session-1');
    boot().registry.acquire('p1', WORKSPACE, { holder: userHolder(principal), actor: null });
    const dump = JSON.stringify(db.prepare('SELECT * FROM preview_scopes').all());
    expect(dump).toContain('session-1');
    expect(dump).not.toContain(principal.controlKey);
    expect(dump).not.toContain('odr_');
  });

  it('a cookie holder is rebuilt from its session, with the actor the scope was minted for, and re-checked on first use', () => {
    const asked: Array<[string, string]> = [];
    const { clock, boot } = daemon({
      restoreUserPrincipal: (sessionId, hubUserId) => {
        asked.push([sessionId, hubUserId]);
        return cookiePrincipal(hubUserId, sessionId);
      },
    });
    const first = boot().registry;
    const principal = cookiePrincipal('user-a', 'session-1');
    const actor = sealRunActor({ hubUserId: 'user-a', hubUrl: HUB_URL, username: 'user-a@example.test', origin: 'principal', runtimeKey: principal.runtimeKey! });
    const withActor = first.acquire('p1', WORKSPACE, { holder: userHolder(principal), actor });
    const withoutActor = first.mint('p1', WORKSPACE, { holder: userHolder(principal), historyVersionIds: ['v9'] });
    expect(first.describe('p1', withActor)!.holderVerifiedUntil).toBe(clock.now + PREVIEW_HOLDER_ACCESS_CACHE_MS);

    const second = boot().registry;
    expect(asked).toEqual([['session-1', 'user-a'], ['session-1', 'user-a']]);
    const view = second.describe('p1', withActor)!;
    expect(view.holder.kind).toBe('user');
    expect(view.holder.kind === 'user' && view.holder.principal.source).toEqual({ via: 'cookie', sessionId: 'session-1' });
    expect(view.holderVerifiedUntil).toBe(0);
    expect(view.workspace).toEqual(WORKSPACE);
    expect(second.resolveActor('p1', withActor)?.hubUserId).toBe('user-a');
    expect(second.resolveActor('p1', withActor)?.runtimeKey).toBe(principal.runtimeKey);
    expect(second.resolveActor('p1', withoutActor)).toBeNull();
    expect(second.describe('p1', withoutActor)!.historyVersionIds).toEqual(['v9']);
    // After the restart the holder renews it like any live scope.
    expect(second.renew('p1', withActor)).toBe(clock.now + PROJECT_PREVIEW_SCOPE_TTL_MS);
  });

  it('a cookie holder whose session can no longer vouch for it is dropped on load', () => {
    const { db, boot } = daemon({ restoreUserPrincipal: () => null });
    const first = boot().registry;
    const scope = first.acquire('p1', WORKSPACE, { holder: userHolder(cookiePrincipal('user-a', 'session-1')) });
    expect(rowCount(db)).toBe(1);
    expect(boot().registry.validate('p1', scope)).toBe(false);
    expect(rowCount(db)).toBe(0);
  });

  it('a holder that re-verifies with a newer cookie session is rebuilt from that session after a restart', () => {
    const asked: string[] = [];
    const { boot } = daemon({ restoreUserPrincipal: (sessionId, hubUserId) => { asked.push(sessionId); return cookiePrincipal(hubUserId, sessionId); } });
    const first = boot().registry;
    const scope = first.acquire('p1', WORKSPACE, { holder: userHolder(cookiePrincipal('user-a', 'session-1')) });
    first.noteHolderVerified('p1', scope, cookiePrincipal('user-a', 'session-2'));
    // Another user's principal never rebinds the scope.
    first.noteHolderVerified('p1', scope, cookiePrincipal('user-b', 'session-3'));
    boot();
    expect(asked).toEqual(['session-2']);
  });

  it('a failed write costs restart survival, never the request', () => {
    const { db, boot } = daemon();
    const registry = boot().registry;
    db.exec('DROP TABLE preview_scopes');
    const scope = registry.acquire('p1', null, { holder: LOCAL });
    expect(registry.validate('p1', scope)).toBe(true);
    expect(registry.renew('p1', scope)).toBeTypeOf('number');
    registry.revoke(scope);
    expect(registry.validate('p1', scope)).toBe(false);
  });

  it('the purge drops rows past their grace, of both kinds', () => {
    const db = freshDb();
    const project = daemon({ db, kind: 'project' });
    const designSystem = daemon({ db, kind: 'design-system', graceMs: DESIGN_SYSTEM_PREVIEW_SCOPE_GRACE_MS });
    project.boot().registry.mint('p1', null, { holder: LOCAL });
    designSystem.boot().registry.mint('ds', null, { holder: LOCAL });
    const at = 1_000_000 + PROJECT_PREVIEW_SCOPE_TTL_MS;
    expect(purgeExpiredPreviewScopes(db, at)).toBe(1);
    expect(purgeExpiredPreviewScopes(db, at + DESIGN_SYSTEM_PREVIEW_SCOPE_GRACE_MS)).toBe(1);
    expect(rowCount(db)).toBe(0);
  });
});

describe('principalForStoredSession (#71)', () => {
  const cipher = createSessionCipher(Buffer.alloc(32, 7));

  it('rebuilds the principal a cookie request would resolve to, and refuses a session that cannot vouch', () => {
    const db = freshDb();
    let now = 5_000_000;
    const sessions = createSessionStore(db, cipher, { now: () => now });
    const { id } = sessions.create({
      hubUserId: 'user-a',
      controlKey: 'odc_' + 'e'.repeat(40),
      runtimeKey: 'odr_' + 'e'.repeat(40),
      user: { id: 'user-a', email: 'a@example.test', name: 'A' },
    });
    const principal = principalForStoredSession(sessions, HUB_URL, id, 'user-a', now)!;
    expect(principal).toMatchObject({ kind: 'user', hubUserId: 'user-a', hubUrl: HUB_URL, source: { via: 'cookie', sessionId: id } });
    expect(principal.user.email).toBe('a@example.test');
    expect(principal.controlKey).toBe('odc_' + 'e'.repeat(40));
    expect(principal.runtimeKey).toBe('odr_' + 'e'.repeat(40));

    expect(principalForStoredSession(sessions, HUB_URL, id, 'user-b', now)).toBeNull();
    expect(principalForStoredSession(sessions, HUB_URL, 'missing', 'user-a', now)).toBeNull();
    sessions.revoke(id, 'logout', now);
    expect(principalForStoredSession(sessions, HUB_URL, id, 'user-a', now)).toBeNull();

    const { id: expiring } = sessions.create({ hubUserId: 'user-a', controlKey: 'odc_x', runtimeKey: 'odr_x', user: { id: 'user-a', email: '' } });
    now += 31 * 86_400_000;
    expect(principalForStoredSession(sessions, HUB_URL, expiring, 'user-a', now)).toBeNull();
  });

  it('a session the current key cannot decrypt does not vouch', () => {
    const db = freshDb();
    const writer = createSessionStore(db, cipher, {});
    const { id } = writer.create({ hubUserId: 'user-a', controlKey: 'odc_x', runtimeKey: 'odr_x', user: { id: 'user-a', email: '' } });
    const rotated = createSessionStore(db, createSessionCipher(Buffer.alloc(32, 9)), {});
    expect(principalForStoredSession(rotated, HUB_URL, id, 'user-a', Date.now())).toBeNull();
  });
});
