// #71 — preview scopes outlive the daemon process. Project and design-system
// preview scopes were memory-only, so every restart (every deploy) turned the
// open previews' scoped URLs into 404s. The registry
// (`services/project-preview-scopes.ts`) keeps its memory as the first-level
// answer and writes every state change through to `preview_scopes`; on boot
// it loads the rows that still serve.
//
// No secret is stored. A scope remembers WHO holds it; for a signed-in user
// that holder is a principal carrying the hub control and runtime keys, which
// must never land in a plain table. The row keeps only the cookie session id,
// and on boot the holder (and the actor the scope was minted with) is rebuilt
// from the encrypted `daemon_sessions` row — exactly the principal a request
// carrying that cookie would resolve to. Holders that cannot be rebuilt that
// way are not persisted and keep today's memory-only life:
//
// - `daemon` holders: an export render or capture job owns the scope's whole
//   life and revokes it; the job dies with the process.
// - `user` holders authenticated by a bearer key (CLI): there is no stored
//   credential to rebuild the principal from.
// - `local` holders minted with an actor (an agent's tool-token request acting
//   for its run): the run's actor is not recoverable after a restart.
//
// A user row whose session is gone, revoked, expired or undecryptable is
// dropped on load: the holder could no longer prove read access anyway.

import type Database from 'better-sqlite3';
import { actorFromPrincipal, createUserPrincipal, type HubUserSummary, type UserPrincipal } from '../auth/principal.js';
import type { SessionStore } from '../auth/session-store.js';
import type {
  PersistedProjectPreviewScope,
  ProjectPreviewScopeHolder,
  ProjectPreviewScopePersistence,
  ProjectPreviewWorkspace,
} from './project-preview-scopes.js';

type SqliteDb = Database.Database;

/** Which registry a row belongs to; `subject_id` is a project id or a design-system id accordingly. */
export type PreviewScopeKind = 'project' | 'design-system';

export function migratePreviewScopes(db: SqliteDb): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS preview_scopes (
      scope_id             TEXT PRIMARY KEY,
      kind                 TEXT NOT NULL CHECK (kind IN ('project', 'design-system')),
      subject_id           TEXT NOT NULL,
      holder_kind          TEXT NOT NULL CHECK (holder_kind IN ('local', 'user')),
      holder_hub_user_id   TEXT,
      holder_session_id    TEXT,
      workspace_id         TEXT,
      workspace_member_id  TEXT,
      has_actor            INTEGER NOT NULL,
      history_version_ids  TEXT NOT NULL,
      reusable             INTEGER NOT NULL,
      expires_at           INTEGER NOT NULL,
      document_expires_at  INTEGER NOT NULL,
      grace_until          INTEGER NOT NULL,
      created_at           INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_preview_scopes_kind_grace ON preview_scopes(kind, grace_until);
    CREATE INDEX IF NOT EXISTS idx_preview_scopes_grace ON preview_scopes(grace_until);
  `);
}

interface PreviewScopeRow {
  scope_id: string;
  kind: PreviewScopeKind;
  subject_id: string;
  holder_kind: 'local' | 'user';
  holder_hub_user_id: string | null;
  holder_session_id: string | null;
  workspace_id: string | null;
  workspace_member_id: string | null;
  has_actor: number;
  history_version_ids: string;
  reusable: number;
  expires_at: number;
  document_expires_at: number;
  grace_until: number;
  created_at: number;
}

/** The cookie session a `user` holder can be rebuilt from; null for every holder the store does not keep. */
function cookieSessionOf(holder: ProjectPreviewScopeHolder): string | null {
  if (holder.kind !== 'user') return null;
  const source = holder.principal.source;
  return source.via === 'cookie' && source.sessionId ? source.sessionId : null;
}

/** What `save` writes for a scope, or null when its holder cannot be rebuilt after a restart. */
function storableHolder(scope: PersistedProjectPreviewScope): { kind: 'local' } | { kind: 'user'; hubUserId: string; sessionId: string } | null {
  const { holder, actor } = scope;
  if (holder.kind === 'local') return actor === null ? { kind: 'local' } : null;
  if (holder.kind !== 'user') return null;
  const sessionId = cookieSessionOf(holder);
  if (!sessionId) return null;
  if (actor !== null && actor.hubUserId !== holder.hubUserId) return null;
  return { kind: 'user', hubUserId: holder.hubUserId, sessionId };
}

function parseVersionIds(json: string): string[] | null {
  try {
    const value: unknown = JSON.parse(json);
    return Array.isArray(value) && value.every((id) => typeof id === 'string') ? value : null;
  } catch {
    return null;
  }
}

/**
 * The principal a request carrying this cookie session would resolve to, built
 * from the stored row without asking the hub (the scope's holder re-check does
 * that on the next load). Null when the session cannot vouch for `hubUserId`.
 */
export function principalForStoredSession(
  sessions: SessionStore,
  hubUrl: string,
  sessionId: string,
  hubUserId: string,
  at: number,
): UserPrincipal | null {
  const row = sessions.lookup(sessionId, at);
  if (!row || row.revoked_at !== null || row.revoke_reason === 'expired') return null;
  if (row.hub_user_id !== hubUserId) return null;
  let keys: { controlKey: string; runtimeKey: string };
  let user: HubUserSummary;
  try {
    keys = sessions.decryptKeys(row);
    user = JSON.parse(row.user_json) as HubUserSummary;
  } catch {
    return null;
  }
  return createUserPrincipal({
    kind: 'user',
    hubUserId: row.hub_user_id,
    user,
    source: { via: 'cookie', sessionId },
    hubUrl,
    controlKey: keys.controlKey,
    runtimeKey: keys.runtimeKey,
  });
}

export interface PreviewScopeStoreOptions {
  readonly kind: PreviewScopeKind;
  /** Rebuilds a `user` holder's principal from its cookie session; absent on a single-user daemon. */
  readonly restoreUserPrincipal?: ((sessionId: string, hubUserId: string, at: number) => UserPrincipal | null) | undefined;
}

export function createPreviewScopeStore(db: SqliteDb, options: PreviewScopeStoreOptions): ProjectPreviewScopePersistence {
  const { kind } = options;
  const insertStmt = db.prepare(`
    INSERT OR REPLACE INTO preview_scopes
      (scope_id, kind, subject_id, holder_kind, holder_hub_user_id, holder_session_id,
       workspace_id, workspace_member_id, has_actor, history_version_ids, reusable,
       expires_at, document_expires_at, grace_until, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const liveStmt = db.prepare(`SELECT * FROM preview_scopes WHERE kind = ? AND grace_until > ?`);
  const renewStmt = db.prepare(`UPDATE preview_scopes SET expires_at = ?, grace_until = ? WHERE scope_id = ? AND kind = ?`);
  const rebindStmt = db.prepare(`
    UPDATE preview_scopes SET holder_session_id = ?
    WHERE scope_id = ? AND kind = ? AND holder_kind = 'user' AND holder_hub_user_id = ?`);
  const deleteStmt = db.prepare(`DELETE FROM preview_scopes WHERE scope_id = ? AND kind = ?`);

  function restore(row: PreviewScopeRow, at: number): PersistedProjectPreviewScope | null {
    const historyVersionIds = parseVersionIds(row.history_version_ids);
    if (!historyVersionIds) return null;
    const workspace: ProjectPreviewWorkspace | null = row.workspace_id && row.workspace_member_id
      ? { workspaceId: row.workspace_id, workspaceMemberId: row.workspace_member_id }
      : null;
    let holder: ProjectPreviewScopeHolder;
    let actor = null;
    if (row.holder_kind === 'local') {
      if (row.has_actor) return null;
      holder = { kind: 'local' };
    } else {
      if (!row.holder_hub_user_id || !row.holder_session_id || !options.restoreUserPrincipal) return null;
      const principal = options.restoreUserPrincipal(row.holder_session_id, row.holder_hub_user_id, at);
      if (!principal) return null;
      holder = { kind: 'user', hubUserId: principal.hubUserId, principal };
      if (row.has_actor) {
        actor = actorFromPrincipal(principal);
        if (!actor) return null;
      }
    }
    return {
      scope: row.scope_id,
      projectId: row.subject_id,
      workspace,
      actor,
      holder,
      historyVersionIds,
      reusable: row.reusable === 1,
      expiresAt: Number(row.expires_at),
      documentExpiresAt: Number(row.document_expires_at),
    };
  }

  return {
    load(at) {
      const out: PersistedProjectPreviewScope[] = [];
      for (const row of liveStmt.all(kind, at) as PreviewScopeRow[]) {
        const scope = restore(row, at);
        if (scope) out.push(scope);
        else deleteStmt.run(row.scope_id, kind);
      }
      return out;
    },
    save(scope, timing) {
      const holder = storableHolder(scope);
      if (!holder) return;
      insertStmt.run(
        scope.scope,
        kind,
        scope.projectId,
        holder.kind,
        holder.kind === 'user' ? holder.hubUserId : null,
        holder.kind === 'user' ? holder.sessionId : null,
        scope.workspace?.workspaceId ?? null,
        scope.workspace?.workspaceMemberId ?? null,
        scope.actor ? 1 : 0,
        JSON.stringify(scope.historyVersionIds),
        scope.reusable ? 1 : 0,
        scope.expiresAt,
        scope.documentExpiresAt,
        timing.graceUntil,
        timing.createdAt,
      );
    },
    renew(scope, timing) {
      renewStmt.run(timing.expiresAt, timing.graceUntil, scope, kind);
    },
    rebindHolder(scope, holder) {
      const sessionId = cookieSessionOf(holder);
      if (!sessionId || holder.kind !== 'user') return;
      rebindStmt.run(sessionId, scope, kind, holder.hubUserId);
    },
    delete(scope) {
      deleteStmt.run(scope, kind);
    },
  };
}

/** Maintenance: drop rows past their grace (both kinds). Returns how many went. */
export function purgeExpiredPreviewScopes(db: SqliteDb, at: number): number {
  return Number(db.prepare(`DELETE FROM preview_scopes WHERE grace_until <= ?`).run(at).changes);
}
