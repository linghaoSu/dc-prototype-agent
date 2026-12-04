/**
 * Per-user "login expired" memory for the shipped agents (docs/next/agent-access.md).
 *
 * A stored login file looks fine on the hub until the agent CLI refuses it
 * (Codex `refresh_token_reused`, a revoked Claude/Cursor token). The run that
 * hit it ends with `LOGIN_EXPIRED:<agent>` / `LOGIN_INVALID:<agent>`
 * (`loginInvalidRecode`); this store remembers that verdict per
 * (hub user, agent) together with the 4-char fingerprint tail of the login that
 * failed, so `GET /api/agents/access` can report `login_expired` instead of
 * `connected`. The verdict is dropped when a later run with a login file
 * succeeds or a new login is stored; a login whose fingerprint differs from
 * the recorded one is a new login and is not reported as expired.
 *
 * Value-free: agent ids, a reason code and a fingerprint tail, never a token.
 * Lives in the daemon SQLite database (daemon data under RUNTIME_DATA_DIR).
 */
import type Database from 'better-sqlite3';

export type AgentLoginHealthReason = 'LOGIN_EXPIRED' | 'LOGIN_INVALID';

export interface AgentLoginHealthRecord {
  hubUserId: string;
  agent: string;
  reason: AgentLoginHealthReason;
  /** Fingerprint tail of the login file that was refused; null when unknown. */
  fingerprintTail: string | null;
  observedAt: number;
}

export interface AgentLoginHealthStore {
  markRejected(input: { hubUserId: string; agent: string; reason: AgentLoginHealthReason; fingerprintTail: string | null; now?: number }): void;
  clear(hubUserId: string, agent?: string): void;
  list(hubUserId: string): AgentLoginHealthRecord[];
}

export function migrateAgentLoginHealth(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS agent_login_health (
      hub_user_id TEXT NOT NULL,
      agent TEXT NOT NULL,
      reason TEXT NOT NULL,
      fingerprint_tail TEXT,
      observed_at INTEGER NOT NULL,
      PRIMARY KEY (hub_user_id, agent)
    );
  `);
}

export function createAgentLoginHealthStore(db: Database.Database): AgentLoginHealthStore {
  migrateAgentLoginHealth(db);
  const upsert = db.prepare(`
    INSERT INTO agent_login_health (hub_user_id, agent, reason, fingerprint_tail, observed_at)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(hub_user_id, agent) DO UPDATE SET
      reason = excluded.reason,
      fingerprint_tail = excluded.fingerprint_tail,
      observed_at = excluded.observed_at
  `);
  const removeOne = db.prepare('DELETE FROM agent_login_health WHERE hub_user_id = ? AND agent = ?');
  const removeAll = db.prepare('DELETE FROM agent_login_health WHERE hub_user_id = ?');
  const select = db.prepare('SELECT hub_user_id, agent, reason, fingerprint_tail, observed_at FROM agent_login_health WHERE hub_user_id = ? ORDER BY agent');
  return {
    markRejected({ hubUserId, agent, reason, fingerprintTail, now }) {
      upsert.run(hubUserId, agent, reason, fingerprintTail, now ?? Date.now());
    },
    clear(hubUserId, agent) {
      if (agent) removeOne.run(hubUserId, agent);
      else removeAll.run(hubUserId);
    },
    list(hubUserId) {
      return (select.all(hubUserId) as Array<Record<string, unknown>>).map((row) => ({
        hubUserId: String(row.hub_user_id),
        agent: String(row.agent),
        reason: row.reason === 'LOGIN_EXPIRED' ? 'LOGIN_EXPIRED' : 'LOGIN_INVALID',
        fingerprintTail: typeof row.fingerprint_tail === 'string' ? row.fingerprint_tail : null,
        observedAt: Number(row.observed_at),
      }));
    },
  };
}

// ---- process-wide seam ------------------------------------------------------
// `server.ts` installs the store once the database is open; the run
// termination path reports through `noteAgentLoginOutcome`, which is a no-op
// until then (tests, CLI imports).

let installed: AgentLoginHealthStore | null = null;

export function installAgentLoginHealthStore(store: AgentLoginHealthStore | null): void {
  installed = store;
}

export function agentLoginHealthStore(): AgentLoginHealthStore | null {
  return installed;
}

/**
 * Record what a finished run says about the login file it used. `errorCode`
 * is the run's final code; a `LOGIN_EXPIRED:` / `LOGIN_INVALID:` code marks
 * the login refused, a succeeded run that used a login file clears it. The
 * verdict belongs to the login's OWNER (`loginOwnerHubUserId`): a teammate's
 * shared login that expired is the teammate's to renew, not the run user's.
 */
export function noteAgentLoginOutcome(input: {
  result: string;
  errorCode: string | null | undefined;
  loginFiles: ReadonlyArray<{ agent: string; method: string; present: boolean; fpTail?: string; loginOwnerHubUserId?: string | null }> | undefined;
}): void {
  const store = installed;
  if (!store) return;
  const login = input.loginFiles?.find((f) => f.method === 'oauth_file' && f.present);
  if (!login?.loginOwnerHubUserId) return;
  const owner = login.loginOwnerHubUserId;
  const code = typeof input.errorCode === 'string' ? input.errorCode : '';
  const reason: AgentLoginHealthReason | null = code.startsWith('LOGIN_EXPIRED:')
    ? 'LOGIN_EXPIRED'
    : code.startsWith('LOGIN_INVALID:') ? 'LOGIN_INVALID' : null;
  try {
    if (reason) {
      store.markRejected({ hubUserId: owner, agent: login.agent, reason, fingerprintTail: login.fpTail ?? null });
    } else if (input.result === 'succeeded') {
      store.clear(owner, login.agent);
    }
  } catch (error) {
    console.warn('[agent-login-health] could not record a login outcome', error instanceof Error ? error.message : String(error));
  }
}
