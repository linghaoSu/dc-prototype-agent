import type Database from 'better-sqlite3';

import type {
  FeishuDocRegistration,
  FeishuDocState,
  FeishuProjectTarget,
  FeishuWriteAllowEntry,
  FeishuLinkMethod,
  FeishuLinkRow,
  FeishuLinkStateRow,
  FeishuLinkStore,
  FeishuReauthReason,
  FeishuTenantBrand,
  FeishuTokenPatch,
  FeishuUserAuthInput,
  FeishuUserAuthReason,
  PutFeishuLinkInput,
  PutFeishuLinkOutcome,
  PutFeishuUserAuthOutcome,
} from './feishu-link-store.js';

interface LinkSqlRow {
  user_id: string;
  method: FeishuLinkMethod;
  tenant_brand: FeishuTenantBrand;
  app_id: string;
  app_secret_enc: Buffer | null;
  open_id: string;
  union_id: string | null;
  tenant_key: string | null;
  name: string | null;
  avatar_url: string | null;
  email: string | null;
  scope: string;
  access_token_enc: Buffer | null;
  refresh_token_enc: Buffer | null;
  key_id: string;
  access_expires_at: string | null;
  refresh_expires_at: string | null;
  status: 'linked' | 'needs_reauth';
  reauth_reason: FeishuReauthReason | null;
  revision: number;
  linked_at: string;
  updated_at: string;
  user_auth_reason: FeishuUserAuthReason | null;
  user_authorized_at: string | null;
}

interface StateSqlRow {
  state_hash: string;
  user_id: string;
  verifier_enc: Buffer;
  key_id: string;
  scope: string;
  created_at: string;
  expires_at: string;
}

function linkFromRow(row: LinkSqlRow): FeishuLinkRow {
  return {
    userId: row.user_id,
    method: row.method,
    tenantBrand: row.tenant_brand,
    appId: row.app_id,
    appSecretEnc: row.app_secret_enc ? Buffer.from(row.app_secret_enc) : null,
    openId: row.open_id,
    unionId: row.union_id,
    tenantKey: row.tenant_key,
    name: row.name,
    avatarUrl: row.avatar_url,
    email: row.email,
    scope: row.scope,
    accessTokenEnc: row.access_token_enc ? Buffer.from(row.access_token_enc) : null,
    refreshTokenEnc: row.refresh_token_enc ? Buffer.from(row.refresh_token_enc) : null,
    keyId: row.key_id,
    accessExpiresAt: row.access_expires_at,
    refreshExpiresAt: row.refresh_expires_at,
    status: row.status,
    reauthReason: row.reauth_reason,
    revision: row.revision,
    linkedAt: row.linked_at,
    updatedAt: row.updated_at,
    userAuthReason: row.user_auth_reason ?? null,
    userAuthorizedAt: row.user_authorized_at ?? null,
  };
}

function stateFromRow(row: StateSqlRow): FeishuLinkStateRow {
  return {
    stateHash: row.state_hash,
    userId: row.user_id,
    verifierEnc: Buffer.from(row.verifier_enc),
    keyId: row.key_id,
    scope: row.scope,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
  };
}

/** SQLite side of `FeishuLinkStore` (migration 0005), sharing the hub store's connection. */
export class SqliteFeishuLinkStore implements FeishuLinkStore {
  constructor(private readonly db: Database.Database) {}

  async listFeishuWriteAllow(): Promise<FeishuWriteAllowEntry[]> {
    return (this.db.prepare('SELECT * FROM feishu_write_allowlist ORDER BY space_id, parent_node_token').all() as Array<{ space_id: string; parent_node_token: string; added_by: string | null; added_at: string }>)
      .map((r) => ({ spaceId: r.space_id, parentNodeToken: r.parent_node_token || null, addedBy: r.added_by, addedAt: r.added_at }));
  }

  async addFeishuWriteAllow(entry: FeishuWriteAllowEntry): Promise<void> {
    this.db.prepare('INSERT OR IGNORE INTO feishu_write_allowlist (space_id, parent_node_token, added_by, added_at) VALUES (?, ?, ?, ?)')
      .run(entry.spaceId, entry.parentNodeToken ?? '', entry.addedBy, entry.addedAt);
  }

  async removeFeishuWriteAllow(spaceId: string, parentNodeToken: string | null): Promise<boolean> {
    return this.db.prepare('DELETE FROM feishu_write_allowlist WHERE space_id = ? AND parent_node_token = ?').run(spaceId, parentNodeToken ?? '').changes > 0;
  }

  async getFeishuProjectTarget(projectKey: string): Promise<FeishuProjectTarget | null> {
    const r = this.db.prepare('SELECT * FROM feishu_project_targets WHERE project_key = ?').get(projectKey) as
      | { project_key: string; space_id: string; parent_node_token: string; set_by: string | null; set_at: string }
      | undefined;
    return r ? { projectKey: r.project_key, spaceId: r.space_id, parentNodeToken: r.parent_node_token, setBy: r.set_by, setAt: r.set_at } : null;
  }

  async putFeishuProjectTarget(t: FeishuProjectTarget): Promise<void> {
    this.db.prepare(
      `INSERT INTO feishu_project_targets (project_key, space_id, parent_node_token, set_by, set_at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (project_key) DO UPDATE SET space_id = excluded.space_id, parent_node_token = excluded.parent_node_token, set_by = excluded.set_by, set_at = excluded.set_at`,
    ).run(t.projectKey, t.spaceId, t.parentNodeToken, t.setBy, t.setAt);
  }

  async getFeishuDocRegistration(docToken: string): Promise<FeishuDocRegistration | null> {
    const r = this.db.prepare('SELECT * FROM feishu_doc_registry WHERE doc_token = ?').get(docToken) as
      | { doc_token: string; node_token: string | null; space_id: string; created_in: string | null; parent_node_token: string | null; project_key: string | null; req_id: string | null; created_by: string | null; created_at: string }
      | undefined;
    return r ? { docToken: r.doc_token, nodeToken: r.node_token, spaceId: r.space_id, createdIn: r.created_in === 'my_library' ? 'my_library' : null, parentNodeToken: r.parent_node_token, projectKey: r.project_key, reqId: r.req_id, createdBy: r.created_by, createdAt: r.created_at } : null;
  }

  async putFeishuDocRegistration(g: FeishuDocRegistration): Promise<void> {
    this.db.prepare(
      'INSERT OR IGNORE INTO feishu_doc_registry (doc_token, node_token, space_id, created_in, parent_node_token, project_key, req_id, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(g.docToken, g.nodeToken, g.spaceId, g.createdIn, g.parentNodeToken, g.projectKey, g.reqId, g.createdBy, g.createdAt);
  }

  async getFeishuDocState(docToken: string): Promise<FeishuDocState | null> {
    const row = this.db.prepare('SELECT * FROM feishu_doc_states WHERE doc_token = ?').get(docToken) as
      | { doc_token: string; sections_json: string; snapshots_json: string; updated_by: string | null; updated_at: string }
      | undefined;
    if (!row) return null;
    return { docToken: row.doc_token, sections: JSON.parse(row.sections_json), snapshots: JSON.parse(row.snapshots_json), updatedBy: row.updated_by, updatedAt: row.updated_at };
  }

  async putFeishuDocState(state: FeishuDocState): Promise<void> {
    this.db.prepare(
      `INSERT INTO feishu_doc_states (doc_token, sections_json, snapshots_json, updated_by, updated_at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (doc_token) DO UPDATE SET sections_json = excluded.sections_json, snapshots_json = excluded.snapshots_json,
         updated_by = excluded.updated_by, updated_at = excluded.updated_at`,
    ).run(state.docToken, JSON.stringify(state.sections), JSON.stringify(state.snapshots), state.updatedBy, state.updatedAt);
  }

  async listFeishuUserAuthDue(before: Date): Promise<string[]> {
    return (this.db.prepare(
      `SELECT user_id FROM feishu_links WHERE method = 'qr_app' AND refresh_token_enc IS NOT NULL AND user_auth_reason IS NULL
         AND refresh_expires_at IS NOT NULL AND refresh_expires_at < ?`,
    ).all(before.toISOString()) as Array<{ user_id: string }>).map((r) => r.user_id);
  }

  async createFeishuLinkState(row: FeishuLinkStateRow): Promise<void> {
    this.db.prepare(
      'INSERT INTO feishu_link_states (state_hash, user_id, verifier_enc, key_id, scope, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    ).run(row.stateHash, row.userId, row.verifierEnc, row.keyId, row.scope, row.createdAt, row.expiresAt);
  }

  async consumeFeishuLinkState(stateHash: string): Promise<FeishuLinkStateRow | null> {
    const row = this.db.prepare('DELETE FROM feishu_link_states WHERE state_hash = ? RETURNING *').get(stateHash) as StateSqlRow | undefined;
    return row ? stateFromRow(row) : null;
  }

  async purgeFeishuLinkStates(expiredBefore: Date): Promise<number> {
    return this.db.prepare('DELETE FROM feishu_link_states WHERE expires_at < ?').run(expiredBefore.toISOString()).changes;
  }

  async countFeishuLinkStates(userId: string): Promise<number> {
    return (this.db.prepare('SELECT COUNT(*) AS n FROM feishu_link_states WHERE user_id = ?').get(userId) as { n: number }).n;
  }

  async getFeishuLink(userId: string): Promise<FeishuLinkRow | null> {
    const row = this.db.prepare('SELECT * FROM feishu_links WHERE user_id = ?').get(userId) as LinkSqlRow | undefined;
    return row ? linkFromRow(row) : null;
  }

  async putFeishuLink(input: PutFeishuLinkInput, now: Date): Promise<PutFeishuLinkOutcome> {
    const run = this.db.transaction((): PutFeishuLinkOutcome => {
      const other = this.db.prepare('SELECT user_id FROM feishu_links WHERE open_id = ? AND user_id <> ?')
        .get(input.openId, input.userId) as { user_id: string } | undefined;
      if (other) return { kind: 'linked_elsewhere', otherUserId: other.user_id };
      const previousRaw = this.db.prepare('SELECT * FROM feishu_links WHERE user_id = ?').get(input.userId) as LinkSqlRow | undefined;
      const previous = previousRaw ? linkFromRow(previousRaw) : null;
      const at = now.toISOString();
      const linkedAt = previous && previous.openId === input.openId ? previous.linkedAt : at;
      const revision = (previous?.revision ?? 0) + 1;
      this.db.prepare(
        `INSERT INTO feishu_links (user_id, method, tenant_brand, app_id, app_secret_enc, open_id, union_id, tenant_key, name,
           avatar_url, email, scope, access_token_enc, refresh_token_enc, key_id, access_expires_at, refresh_expires_at,
           status, reauth_reason, revision, linked_at, updated_at, user_auth_reason, user_authorized_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'linked', NULL, ?, ?, ?, NULL, ?)
         ON CONFLICT (user_id) DO UPDATE SET
           method = excluded.method, tenant_brand = excluded.tenant_brand, app_id = excluded.app_id,
           app_secret_enc = excluded.app_secret_enc, open_id = excluded.open_id, union_id = excluded.union_id,
           tenant_key = excluded.tenant_key, name = excluded.name, avatar_url = excluded.avatar_url,
           email = excluded.email, scope = excluded.scope, access_token_enc = excluded.access_token_enc,
           refresh_token_enc = excluded.refresh_token_enc, key_id = excluded.key_id,
           access_expires_at = excluded.access_expires_at, refresh_expires_at = excluded.refresh_expires_at,
           status = 'linked', reauth_reason = NULL, revision = excluded.revision,
           linked_at = excluded.linked_at, updated_at = excluded.updated_at,
           user_auth_reason = NULL, user_authorized_at = excluded.user_authorized_at`,
      ).run(
        input.userId, input.method, input.tenantBrand, input.appId, input.appSecretEnc, input.openId, input.unionId, input.tenantKey, input.name, input.avatarUrl, input.email,
        input.scope, input.accessTokenEnc, input.refreshTokenEnc, input.keyId, input.accessExpiresAt, input.refreshExpiresAt,
        revision, linkedAt, at, input.accessTokenEnc ? at : null,
      );
      const row = linkFromRow(this.db.prepare('SELECT * FROM feishu_links WHERE user_id = ?').get(input.userId) as LinkSqlRow);
      return { kind: 'ok', row, previous };
    });
    return run.immediate();
  }

  async putFeishuUserAuthorization(userId: string, expectedRevision: number, input: FeishuUserAuthInput, now: Date): Promise<PutFeishuUserAuthOutcome> {
    const run = this.db.transaction((): PutFeishuUserAuthOutcome => {
      const previousRaw = this.db.prepare('SELECT * FROM feishu_links WHERE user_id = ?').get(userId) as LinkSqlRow | undefined;
      if (!previousRaw || previousRaw.revision !== expectedRevision || previousRaw.method !== 'qr_app') return { kind: 'conflict' };
      // No union_id → no uniqueness check is possible: refused (review 2026-11-20).
      if (!input.unionId) return { kind: 'no_union_id' };
      const other = this.db.prepare('SELECT user_id FROM feishu_links WHERE union_id = ? AND user_id <> ?').get(input.unionId, userId) as { user_id: string } | undefined;
      if (other) return { kind: 'linked_elsewhere', otherUserId: other.user_id };
      const at = now.toISOString();
      const row = this.db.prepare(
        `UPDATE feishu_links SET access_token_enc = ?, refresh_token_enc = ?, app_secret_enc = ?, key_id = ?,
           access_expires_at = ?, refresh_expires_at = ?, scope = ?,
           union_id = COALESCE(?, union_id), tenant_key = COALESCE(?, tenant_key), name = COALESCE(?, name), avatar_url = COALESCE(?, avatar_url),
           user_auth_reason = NULL, user_authorized_at = ?, revision = revision + 1, updated_at = ?
         WHERE user_id = ? AND revision = ? RETURNING *`,
      ).get(
        input.accessTokenEnc, input.refreshTokenEnc, input.appSecretEnc, input.keyId, input.accessExpiresAt, input.refreshExpiresAt, input.scope,
        input.unionId, input.tenantKey, input.name, input.avatarUrl, at, at, userId, expectedRevision,
      ) as LinkSqlRow | undefined;
      return row ? { kind: 'ok', row: linkFromRow(row), previous: linkFromRow(previousRaw) } : { kind: 'conflict' };
    });
    return run.immediate();
  }

  async markFeishuUserAuthNeedsReauth(userId: string, expectedRevision: number, reason: FeishuUserAuthReason, now: Date): Promise<FeishuLinkRow | null> {
    const row = this.db.prepare(
      'UPDATE feishu_links SET user_auth_reason = ?, revision = revision + 1, updated_at = ? WHERE user_id = ? AND revision = ? RETURNING *',
    ).get(reason, now.toISOString(), userId, expectedRevision) as LinkSqlRow | undefined;
    return row ? linkFromRow(row) : null;
  }

  async updateFeishuLinkTokens(userId: string, expectedRevision: number, patch: FeishuTokenPatch, now: Date): Promise<FeishuLinkRow | null> {
    // A qr_app row's app-link status is not touched by a user-token refresh; an oauth row's is.
    const row = this.db.prepare(
      `UPDATE feishu_links SET access_token_enc = ?, refresh_token_enc = ?, app_secret_enc = COALESCE(?, app_secret_enc), key_id = ?, access_expires_at = ?,
         refresh_expires_at = ?, scope = ?,
         status = CASE WHEN method = 'oauth' THEN 'linked' ELSE status END,
         reauth_reason = CASE WHEN method = 'oauth' THEN NULL ELSE reauth_reason END,
         user_auth_reason = NULL, revision = revision + 1, updated_at = ?
       WHERE user_id = ? AND revision = ? RETURNING *`,
    ).get(patch.accessTokenEnc, patch.refreshTokenEnc, patch.appSecretEnc ?? null, patch.keyId, patch.accessExpiresAt, patch.refreshExpiresAt, patch.scope, now.toISOString(), userId, expectedRevision) as LinkSqlRow | undefined;
    return row ? linkFromRow(row) : null;
  }

  async markFeishuLinkNeedsReauth(userId: string, expectedRevision: number, reason: FeishuReauthReason, now: Date): Promise<FeishuLinkRow | null> {
    const row = this.db.prepare(
      `UPDATE feishu_links SET status = 'needs_reauth', reauth_reason = ?, revision = revision + 1, updated_at = ?
       WHERE user_id = ? AND revision = ? RETURNING *`,
    ).get(reason, now.toISOString(), userId, expectedRevision) as LinkSqlRow | undefined;
    return row ? linkFromRow(row) : null;
  }

  async deleteFeishuLink(userId: string): Promise<FeishuLinkRow | null> {
    const row = this.db.prepare('DELETE FROM feishu_links WHERE user_id = ? RETURNING *').get(userId) as LinkSqlRow | undefined;
    return row ? linkFromRow(row) : null;
  }
}
