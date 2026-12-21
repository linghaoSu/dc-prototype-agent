import type Database from 'better-sqlite3';
import { randomBytes, randomUUID } from 'node:crypto';
import type {
  DraftCheckpointCreateRequest,
  DraftCheckpointDto,
  DraftCheckpointTrigger,
  FeatureGroupCreateRequest,
  FeatureGroupRecord,
  FeatureGroupUpdateRequest,
  FeatureGroupsBulkPutRequest,
  LocalizedTextDto,
  PinReplyCreateRequest,
  PinReplyDto,
  ShareLinkAccess,
  ShareLinkCreateRequest,
  ShareLinkDto,
  ShareLinkVersionMode,
  WorkbenchMemoryCreateRequest,
  WorkbenchMemoryDto,
  WorkbenchPinCreateRequest,
  WorkbenchPinDto,
  WorkbenchPinUiStateDto,
  WorkbenchPinUpdateRequest,
  WorkbenchRequirementSectionDto,
} from '@open-design/contracts';
import type { WorkbenchShareSnapshot } from '../services/workbench-public-share.js';

type SqliteDb = Database.Database;
type DbRow = Record<string, unknown>;

export const MAX_CHECKPOINTS_PER_REQ = 30;
export const DEFAULT_SHARE_LINK_TTL_HOURS = 168;
export const MAX_SHARE_LINK_TTL_HOURS = 24 * 365;

function parseJson<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== 'string' || raw.length === 0) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function toIso(epochMs: unknown): string {
  const n = Number(epochMs);
  return Number.isFinite(n) ? new Date(n).toISOString() : new Date(0).toISOString();
}

export function migrateWorkbenchTables(db: SqliteDb): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS feature_groups (
      id TEXT NOT NULL,
      project_id TEXT NOT NULL,
      name_zh TEXT NOT NULL,
      name_en TEXT NOT NULL,
      sort_order INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY(project_id, id),
      FOREIGN KEY(project_id) REFERENCES projects(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_feature_groups_project
      ON feature_groups(project_id, sort_order ASC, id ASC);

    CREATE TABLE IF NOT EXISTS requirement_checkpoints (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      req_id TEXT NOT NULL,
      owner_id TEXT NOT NULL DEFAULT '',
      label TEXT NOT NULL,
      summary TEXT NOT NULL DEFAULT '',
      trigger TEXT NOT NULL CHECK (trigger IN ('ai_chat', 'manual_edit', 'rollback', 'lock')),
      sections_snapshot_json TEXT NOT NULL,
      prototype_data_snapshot_json TEXT NOT NULL,
      pins_snapshot_json TEXT NOT NULL DEFAULT '[]',
      draft_markdown TEXT,
      feishu_synced INTEGER NOT NULL DEFAULT 0,
      rolled_back INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      FOREIGN KEY(project_id) REFERENCES projects(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS workbench_project_memories (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      owner_id TEXT NOT NULL,
      title_zh TEXT NOT NULL,
      title_en TEXT NOT NULL,
      description_zh TEXT NOT NULL,
      description_en TEXT NOT NULL,
      updated_at INTEGER NOT NULL,
      FOREIGN KEY(project_id) REFERENCES projects(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_workbench_project_memories_scope
      ON workbench_project_memories(project_id, owner_id, updated_at DESC);

    CREATE TABLE IF NOT EXISTS workbench_pins (
      id TEXT NOT NULL,
      project_id TEXT NOT NULL,
      req_id TEXT NOT NULL,
      screen_id TEXT NOT NULL,
      pin_number INTEGER NOT NULL,
      layer_id TEXT NOT NULL DEFAULT '',
      layer_label_json TEXT NOT NULL,
      group_name_json TEXT,
      screen_name_json TEXT,
      ui_state_json TEXT NOT NULL,
      x_pct REAL NOT NULL,
      y_pct REAL NOT NULL,
      body TEXT NOT NULL,
      author TEXT NOT NULL,
      author_member_id TEXT,
      resolved INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY(project_id, id),
      FOREIGN KEY(project_id) REFERENCES projects(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_workbench_pins_project_req_screen
      ON workbench_pins(project_id, req_id, screen_id, created_at ASC);
    CREATE INDEX IF NOT EXISTS idx_workbench_pins_project_created
      ON workbench_pins(project_id, created_at ASC);

    CREATE TABLE IF NOT EXISTS workbench_pin_replies (
      id TEXT PRIMARY KEY,
      pin_id TEXT NOT NULL,
      project_id TEXT NOT NULL,
      author TEXT NOT NULL,
      author_member_id TEXT,
      body TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      FOREIGN KEY(project_id, pin_id) REFERENCES workbench_pins(project_id, id) ON DELETE CASCADE,
      FOREIGN KEY(project_id) REFERENCES projects(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_workbench_pin_replies_pin
      ON workbench_pin_replies(project_id, pin_id, created_at ASC);

    CREATE TABLE IF NOT EXISTS share_links (
      id TEXT PRIMARY KEY,
      token TEXT NOT NULL UNIQUE,
      project_id TEXT NOT NULL,
      req_id TEXT NOT NULL,
      screen_id TEXT,
      access TEXT NOT NULL CHECK (access IN ('team', 'public')),
      version_mode TEXT CHECK (version_mode IN ('latest', 'locked')),
      locked_version INTEGER,
      live_preview INTEGER NOT NULL DEFAULT 0,
      url TEXT NOT NULL,
      expires_at INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      created_by TEXT,
      FOREIGN KEY(project_id) REFERENCES projects(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_share_links_project
      ON share_links(project_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_share_links_token
      ON share_links(token);

    CREATE TABLE IF NOT EXISTS workbench_share_snapshots (
      link_id TEXT PRIMARY KEY REFERENCES share_links(id) ON DELETE CASCADE,
      version INTEGER NOT NULL,
      title TEXT NOT NULL,
      markdown TEXT NOT NULL,
      pages_json TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS workbench_share_snapshot_files (
      link_id TEXT NOT NULL REFERENCES workbench_share_snapshots(link_id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      mime TEXT NOT NULL,
      bytes BLOB NOT NULL,
      PRIMARY KEY(link_id, name)
    );
  `);
  const checkpointColumns = db.prepare('PRAGMA table_info(requirement_checkpoints)').all() as { name: string }[];
  if (!checkpointColumns.some((column) => column.name === 'owner_id')) {
    db.exec("ALTER TABLE requirement_checkpoints ADD COLUMN owner_id TEXT NOT NULL DEFAULT ''");
  }
  const shareColumns = db.prepare('PRAGMA table_info(share_links)').all() as { name: string }[];
  if (!shareColumns.some((column) => column.name === 'version_mode')) {
    db.exec("ALTER TABLE share_links ADD COLUMN version_mode TEXT CHECK (version_mode IN ('latest', 'locked'))");
  }
  if (!shareColumns.some((column) => column.name === 'locked_version')) {
    db.exec('ALTER TABLE share_links ADD COLUMN locked_version INTEGER');
  }
  if (!shareColumns.some((column) => column.name === 'live_preview')) {
    db.exec('ALTER TABLE share_links ADD COLUMN live_preview INTEGER NOT NULL DEFAULT 0');
  }
  db.exec(`
    DROP INDEX IF EXISTS idx_req_checkpoints_project_req;
    CREATE INDEX IF NOT EXISTS idx_req_checkpoints_owner_scope
      ON requirement_checkpoints(project_id, req_id, owner_id, created_at DESC);
  `);
}

// ---- Feature Groups ----

function mapFeatureGroupRow(row: DbRow): FeatureGroupRecord {
  return {
    id: String(row.id),
    projectId: String(row.project_id),
    name: {
      zh: String(row.name_zh ?? ''),
      en: String(row.name_en ?? ''),
    },
    order: Number(row.sort_order ?? 0),
    updatedAt: toIso(row.updated_at),
  };
}

export function listFeatureGroups(db: SqliteDb, projectId: string): FeatureGroupRecord[] {
  const rows = db.prepare(`
    SELECT id, project_id, name_zh, name_en, sort_order, created_at, updated_at
    FROM feature_groups
    WHERE project_id = ?
    ORDER BY sort_order ASC, id ASC
  `).all(projectId) as DbRow[];
  return rows.map(mapFeatureGroupRow);
}

export function createFeatureGroup(
  db: SqliteDb,
  projectId: string,
  input: FeatureGroupCreateRequest,
  now = Date.now(),
): FeatureGroupRecord {
  return db.transaction(() => {
    const id = input.id?.trim() || `fg-${randomUUID()}`;
    let order = input.order;
    if (order === undefined) {
      const row = db.prepare(
        `SELECT COALESCE(MAX(sort_order), -1) + 1 AS next_order FROM feature_groups WHERE project_id = ?`,
      ).get(projectId) as { next_order?: number } | undefined;
      order = Number(row?.next_order ?? 0);
    }
    db.prepare(`
      INSERT INTO feature_groups (id, project_id, name_zh, name_en, sort_order, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(id, projectId, input.name.zh, input.name.en, order, now, now);
    const created = db.prepare(
      `SELECT id, project_id, name_zh, name_en, sort_order, created_at, updated_at FROM feature_groups WHERE id = ? AND project_id = ?`,
    ).get(id, projectId) as DbRow;
    return mapFeatureGroupRow(created);
  })();
}

export function updateFeatureGroup(
  db: SqliteDb,
  projectId: string,
  groupId: string,
  input: FeatureGroupUpdateRequest,
  now = Date.now(),
): FeatureGroupRecord | null {
  return db.transaction(() => {
    const existing = db.prepare(
      `SELECT id, project_id, name_zh, name_en, sort_order, created_at, updated_at FROM feature_groups WHERE id = ? AND project_id = ?`,
    ).get(groupId, projectId) as DbRow | undefined;
    if (!existing) return null;
    const nextZh = input.name !== undefined ? input.name.zh : String(existing.name_zh ?? '');
    const nextEn = input.name !== undefined ? input.name.en : String(existing.name_en ?? '');
    const nextOrder = input.order !== undefined ? input.order : Number(existing.sort_order ?? 0);
    db.prepare(`
      UPDATE feature_groups
      SET name_zh = ?, name_en = ?, sort_order = ?, updated_at = ?
      WHERE id = ? AND project_id = ?
    `).run(nextZh, nextEn, nextOrder, now, groupId, projectId);
    const updated = db.prepare(
      `SELECT id, project_id, name_zh, name_en, sort_order, created_at, updated_at FROM feature_groups WHERE id = ? AND project_id = ?`,
    ).get(groupId, projectId) as DbRow;
    return mapFeatureGroupRow(updated);
  })();
}

export function replaceFeatureGroups(
  db: SqliteDb,
  projectId: string,
  groups: FeatureGroupsBulkPutRequest['groups'],
  now = Date.now(),
): FeatureGroupRecord[] {
  return db.transaction(() => {
    const existingRows = db.prepare(
      `SELECT id, created_at FROM feature_groups WHERE project_id = ?`,
    ).all(projectId) as Array<{ id: string; created_at: number }>;
    const createdMap = new Map(existingRows.map((r) => [r.id, Number(r.created_at)]));
    db.prepare(`DELETE FROM feature_groups WHERE project_id = ?`).run(projectId);
    const insert = db.prepare(`
      INSERT INTO feature_groups (id, project_id, name_zh, name_en, sort_order, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `);
    for (const g of groups) {
      insert.run(g.id, projectId, g.name.zh, g.name.en, g.order, createdMap.get(g.id) ?? now, now);
    }
    return listFeatureGroups(db, projectId);
  })();
}

export function deleteFeatureGroup(db: SqliteDb, projectId: string, groupId: string): boolean {
  const result = db.prepare(`DELETE FROM feature_groups WHERE id = ? AND project_id = ?`).run(groupId, projectId);
  return Number(result.changes ?? 0) > 0;
}

// ---- Draft Checkpoints ----

function mapCheckpointRow(row: DbRow): DraftCheckpointDto {
  return {
    id: String(row.id),
    projectId: String(row.project_id),
    reqId: String(row.req_id),
    label: String(row.label),
    summary: String(row.summary ?? ''),
    trigger: String(row.trigger) as DraftCheckpointTrigger,
    sectionsSnapshot: parseJson<WorkbenchRequirementSectionDto[]>(row.sections_snapshot_json, []),
    prototypeDataSnapshot: parseJson<Record<string, Record<string, unknown>>>(row.prototype_data_snapshot_json, {}),
    pinsSnapshot: parseJson<WorkbenchPinDto[]>(row.pins_snapshot_json, []),
    ...(row.draft_markdown !== null && row.draft_markdown !== undefined ? { draftMarkdown: String(row.draft_markdown) } : {}),
    feishuSynced: Number(row.feishu_synced ?? 0) === 1,
    ...(Number(row.rolled_back ?? 0) === 1 ? { rolledBack: true } : {}),
    createdAt: toIso(row.created_at),
  };
}

export function listRequirementCheckpoints(db: SqliteDb, projectId: string, reqId: string, ownerId: string): DraftCheckpointDto[] {
  const rows = db.prepare(`
    SELECT *
    FROM requirement_checkpoints
    WHERE project_id = ? AND req_id = ? AND owner_id = ?
    ORDER BY created_at DESC, rowid DESC
  `).all(projectId, reqId, ownerId) as DbRow[];
  return rows.map(mapCheckpointRow);
}

export function getRequirementCheckpoint(
  db: SqliteDb,
  projectId: string,
  reqId: string,
  ownerId: string,
  checkpointId: string,
): DraftCheckpointDto | null {
  const row = db.prepare(`
    SELECT *
    FROM requirement_checkpoints
    WHERE id = ? AND project_id = ? AND req_id = ? AND owner_id = ?
  `).get(checkpointId, projectId, reqId, ownerId) as DbRow | undefined;
  return row ? mapCheckpointRow(row) : null;
}

export function createRequirementCheckpoint(
  db: SqliteDb,
  projectId: string,
  reqId: string,
  ownerId: string,
  input: DraftCheckpointCreateRequest & { rolledBack?: boolean },
  now = Date.now(),
): DraftCheckpointDto {
  return db.transaction(() => {
    const id = `chk-${randomUUID()}`;
    const trigger: DraftCheckpointTrigger = input.trigger ?? 'manual_edit';
    db.prepare(`
      INSERT INTO requirement_checkpoints (
        id, project_id, req_id, owner_id, label, summary, trigger,
        sections_snapshot_json, prototype_data_snapshot_json, pins_snapshot_json,
        draft_markdown, feishu_synced, rolled_back, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      id,
      projectId,
      reqId,
      ownerId,
      input.label,
      input.summary ?? '',
      trigger,
      JSON.stringify(input.sectionsSnapshot ?? []),
      JSON.stringify(input.prototypeDataSnapshot ?? {}),
      JSON.stringify(input.pinsSnapshot ?? []),
      input.draftMarkdown === null ? '' : input.draftMarkdown ?? null,
      input.feishuSynced ? 1 : 0,
      input.rolledBack ? 1 : 0,
      now,
    );
    db.prepare(`
      DELETE FROM requirement_checkpoints
      WHERE project_id = ? AND req_id = ? AND owner_id = ?
        AND id NOT IN (
          SELECT id FROM requirement_checkpoints
          WHERE project_id = ? AND req_id = ? AND owner_id = ?
          ORDER BY created_at DESC, rowid DESC
          LIMIT ?
        )
    `).run(projectId, reqId, ownerId, projectId, reqId, ownerId, MAX_CHECKPOINTS_PER_REQ);
    const created = db.prepare(`SELECT * FROM requirement_checkpoints WHERE id = ?`).get(id) as DbRow;
    return mapCheckpointRow(created);
  })();
}

// ---- Workbench Project Memory ----

export function listWorkbenchMemories(db: SqliteDb, projectId: string, ownerId: string): WorkbenchMemoryDto[] {
  const rows = db.prepare(`
    SELECT * FROM workbench_project_memories
    WHERE project_id = ? AND owner_id = ?
    ORDER BY updated_at DESC, rowid DESC
  `).all(projectId, ownerId) as DbRow[];
  return rows.map((row) => ({
    id: String(row.id),
    projectId,
    title: { zh: String(row.title_zh), en: String(row.title_en) },
    description: { zh: String(row.description_zh), en: String(row.description_en) },
    source: 'manual',
    updatedAt: toIso(row.updated_at),
  }));
}

export function createWorkbenchMemory(
  db: SqliteDb,
  projectId: string,
  ownerId: string,
  input: WorkbenchMemoryCreateRequest,
): WorkbenchMemoryDto {
  const id = randomUUID();
  const updatedAt = Date.now();
  db.prepare(`
    INSERT INTO workbench_project_memories (id, project_id, owner_id, title_zh, title_en, description_zh, description_en, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(id, projectId, ownerId, input.title.zh, input.title.en, input.description.zh, input.description.en, updatedAt);
  return { id, projectId, ...input, source: 'manual', updatedAt: toIso(updatedAt) };
}

export function deleteWorkbenchMemory(db: SqliteDb, projectId: string, ownerId: string, memoryId: string): boolean {
  return db.prepare(`
    DELETE FROM workbench_project_memories WHERE id = ? AND project_id = ? AND owner_id = ?
  `).run(memoryId, projectId, ownerId).changes === 1;
}

// ---- Workbench Pins & Replies ----

function mapReplyRow(row: DbRow): PinReplyDto {
  return {
    id: String(row.id),
    pinId: String(row.pin_id),
    author: String(row.author),
    ...(typeof row.author_member_id === 'string' && row.author_member_id ? { authorMemberId: row.author_member_id } : {}),
    body: String(row.body),
    createdAt: toIso(row.created_at),
  };
}

function mapPinRow(row: DbRow, replies: PinReplyDto[]): WorkbenchPinDto {
  const layerLabel = parseJson<LocalizedTextDto | string>(row.layer_label_json, '');
  const groupName = row.group_name_json ? parseJson<LocalizedTextDto | undefined>(row.group_name_json, undefined) : undefined;
  const screenName = row.screen_name_json ? parseJson<LocalizedTextDto | undefined>(row.screen_name_json, undefined) : undefined;
  const uiState = parseJson<WorkbenchPinUiStateDto | string>(row.ui_state_json, {});
  return {
    id: String(row.id),
    projectId: String(row.project_id),
    reqId: String(row.req_id),
    screenId: String(row.screen_id),
    pinNumber: Number(row.pin_number),
    layerId: String(row.layer_id ?? ''),
    layerLabel,
    ...(groupName ? { groupName } : {}),
    ...(screenName ? { screenName } : {}),
    uiState,
    xPct: Number(row.x_pct),
    yPct: Number(row.y_pct),
    body: String(row.body),
    author: String(row.author),
    ...(typeof row.author_member_id === 'string' && row.author_member_id ? { authorMemberId: row.author_member_id } : {}),
    resolved: Number(row.resolved ?? 0) === 1,
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
    replies,
  };
}

export function listWorkbenchPins(
  db: SqliteDb,
  projectId: string,
  filter?: { reqId?: string; screenId?: string },
): WorkbenchPinDto[] {
  const clauses = ['project_id = ?'];
  const params: unknown[] = [projectId];
  if (filter?.reqId) {
    clauses.push('req_id = ?');
    params.push(filter.reqId);
  }
  if (filter?.screenId) {
    clauses.push('screen_id = ?');
    params.push(filter.screenId);
  }
  const pinRows = db.prepare(`
    SELECT *
    FROM workbench_pins
    WHERE ${clauses.join(' AND ')}
    ORDER BY pin_number ASC, created_at ASC, rowid ASC
  `).all(...params) as DbRow[];
  if (pinRows.length === 0) return [];
  const replyRows = db.prepare(`
    SELECT *
    FROM workbench_pin_replies
    WHERE project_id = ?
    ORDER BY created_at ASC, rowid ASC
  `).all(projectId) as DbRow[];
  const repliesByPin = new Map<string, PinReplyDto[]>();
  for (const r of replyRows) {
    const pinId = String(r.pin_id);
    let list = repliesByPin.get(pinId);
    if (!list) {
      list = [];
      repliesByPin.set(pinId, list);
    }
    list.push(mapReplyRow(r));
  }
  return pinRows.map((p) => mapPinRow(p, repliesByPin.get(String(p.id)) ?? []));
}

export function getWorkbenchPin(db: SqliteDb, projectId: string, pinId: string): WorkbenchPinDto | null {
  const pinRow = db.prepare(`SELECT * FROM workbench_pins WHERE id = ? AND project_id = ?`).get(pinId, projectId) as DbRow | undefined;
  if (!pinRow) return null;
  const replyRows = db.prepare(`
    SELECT * FROM workbench_pin_replies WHERE pin_id = ? AND project_id = ? ORDER BY created_at ASC, rowid ASC
  `).all(pinId, projectId) as DbRow[];
  return mapPinRow(pinRow, replyRows.map(mapReplyRow));
}

export function createWorkbenchPin(
  db: SqliteDb,
  projectId: string,
  input: WorkbenchPinCreateRequest & { author: string; authorMemberId?: string | null },
  now = Date.now(),
): WorkbenchPinDto {
  return db.transaction(() => {
    const id = input.id?.trim() || `pin-${randomUUID()}`;
    const maxRow = db.prepare(`
      SELECT COALESCE(MAX(pin_number), 0) + 1 AS next_num
      FROM workbench_pins
      WHERE project_id = ? AND req_id = ? AND screen_id = ?
    `).get(projectId, input.reqId, input.screenId) as { next_num?: number } | undefined;
    const pinNumber = Number(maxRow?.next_num ?? 1);
    db.prepare(`
      INSERT INTO workbench_pins (
        id, project_id, req_id, screen_id, pin_number, layer_id,
        layer_label_json, group_name_json, screen_name_json, ui_state_json,
        x_pct, y_pct, body, author, author_member_id, resolved, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)
    `).run(
      id,
      projectId,
      input.reqId,
      input.screenId,
      pinNumber,
      input.layerId ?? '',
      JSON.stringify(input.layerLabel),
      input.groupName ? JSON.stringify(input.groupName) : null,
      input.screenName ? JSON.stringify(input.screenName) : null,
      JSON.stringify(input.uiState ?? {}),
      input.xPct,
      input.yPct,
      input.body,
      input.author,
      input.authorMemberId ?? null,
      now,
      now,
    );
    const created = db.prepare(`SELECT * FROM workbench_pins WHERE project_id = ? AND id = ?`).get(projectId, id) as DbRow;
    return mapPinRow(created, []);
  })();
}

export function updateWorkbenchPin(
  db: SqliteDb,
  projectId: string,
  pinId: string,
  input: WorkbenchPinUpdateRequest,
  now = Date.now(),
): WorkbenchPinDto | null {
  return db.transaction(() => {
    const existing = db.prepare(`SELECT * FROM workbench_pins WHERE id = ? AND project_id = ?`).get(pinId, projectId) as DbRow | undefined;
    if (!existing) return null;
    const resolved = input.resolved !== undefined ? (input.resolved ? 1 : 0) : Number(existing.resolved ?? 0);
    const body = input.body !== undefined ? input.body : String(existing.body);
    const xPct = input.xPct !== undefined ? input.xPct : Number(existing.x_pct);
    const yPct = input.yPct !== undefined ? input.yPct : Number(existing.y_pct);
    const layerId = input.layerId !== undefined ? input.layerId : String(existing.layer_id ?? '');
    const layerLabelJson = input.layerLabel !== undefined ? JSON.stringify(input.layerLabel) : String(existing.layer_label_json);
    const uiStateJson = input.uiState !== undefined ? JSON.stringify(input.uiState) : String(existing.ui_state_json);
    db.prepare(`
      UPDATE workbench_pins
      SET resolved = ?, body = ?, x_pct = ?, y_pct = ?, layer_id = ?, layer_label_json = ?, ui_state_json = ?, updated_at = ?
      WHERE id = ? AND project_id = ?
    `).run(resolved, body, xPct, yPct, layerId, layerLabelJson, uiStateJson, now, pinId, projectId);
    return getWorkbenchPin(db, projectId, pinId);
  })();
}

export function createWorkbenchPinReply(
  db: SqliteDb,
  projectId: string,
  pinId: string,
  input: PinReplyCreateRequest & { author: string; authorMemberId?: string | null },
  now = Date.now(),
): { reply: PinReplyDto; pin: WorkbenchPinDto } | null {
  return db.transaction(() => {
    const existing = db.prepare(`SELECT id FROM workbench_pins WHERE id = ? AND project_id = ?`).get(pinId, projectId) as DbRow | undefined;
    if (!existing) return null;
    const replyId = `reply-${randomUUID()}`;
    db.prepare(`
      INSERT INTO workbench_pin_replies (id, pin_id, project_id, author, author_member_id, body, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(replyId, pinId, projectId, input.author, input.authorMemberId ?? null, input.body, now);
    db.prepare(`UPDATE workbench_pins SET updated_at = ? WHERE id = ? AND project_id = ?`).run(now, pinId, projectId);
    const replyRow = db.prepare(`SELECT * FROM workbench_pin_replies WHERE id = ?`).get(replyId) as DbRow;
    const pin = getWorkbenchPin(db, projectId, pinId)!;
    return { reply: mapReplyRow(replyRow), pin };
  })();
}

export function deleteWorkbenchPin(db: SqliteDb, projectId: string, pinId: string): boolean {
  const result = db.prepare(`DELETE FROM workbench_pins WHERE id = ? AND project_id = ?`).run(pinId, projectId);
  return Number(result.changes ?? 0) > 0;
}

// ---- Share Links ----

function mapShareLinkRow(row: DbRow): ShareLinkDto {
  const rawMode = row.version_mode === 'locked' || row.version_mode === 'latest'
    ? (row.version_mode as ShareLinkVersionMode)
    : null;
  const hasSnapshot = typeof row.snapshot_link_id === 'string' && row.snapshot_link_id.length > 0;
  const versionMode: ShareLinkVersionMode = rawMode ?? (hasSnapshot ? 'locked' : 'latest');
  const rawLockedVersion = row.locked_version !== null && row.locked_version !== undefined
    ? Number(row.locked_version)
    : (row.snapshot_version !== null && row.snapshot_version !== undefined ? Number(row.snapshot_version) : 0);
  const lockedVersion = versionMode === 'locked'
    ? (Number.isInteger(rawLockedVersion) && rawLockedVersion > 0 ? rawLockedVersion : null)
    : undefined;
  return {
    id: String(row.id),
    token: String(row.token),
    ...(String(row.url).endsWith('?fig=1') ? { fig: true } : {}),
    ...(String(row.url).endsWith('?document=1') ? { documentOnly: true } : {}),
    ...(row.access === 'public' && versionMode === 'latest' && !hasSnapshot && !Number(row.live_preview)
      ? { overviewOnly: true } : {}),
    projectId: String(row.project_id),
    ...(typeof row.req_id === 'string' && row.req_id ? { reqId: row.req_id } : {}),
    ...(typeof row.screen_id === 'string' && row.screen_id ? { screenId: row.screen_id } : {}),
    access: String(row.access) as ShareLinkAccess,
    versionMode,
    ...(lockedVersion !== undefined ? { lockedVersion } : {}),
    url: String(row.url),
    expiresAt: toIso(row.expires_at),
    createdAt: toIso(row.created_at),
    ...(typeof row.created_by === 'string' && row.created_by ? { createdBy: row.created_by } : {}),
  };
}

export function listShareLinks(db: SqliteDb, projectId: string): ShareLinkDto[] {
  const rows = db.prepare(`
    SELECT share_links.*, s.link_id AS snapshot_link_id, s.version AS snapshot_version
    FROM share_links
    LEFT JOIN workbench_share_snapshots s ON s.link_id = share_links.id
    WHERE share_links.project_id = ?
    ORDER BY share_links.created_at DESC, share_links.rowid DESC
  `).all(projectId) as DbRow[];
  return rows.map(mapShareLinkRow);
}

export function createShareLink(
  db: SqliteDb,
  projectId: string,
  input: ShareLinkCreateRequest & { createdBy?: string | null; snapshot?: WorkbenchShareSnapshot; livePreview?: boolean },
  now = Date.now(),
): ShareLinkDto {
  const id = `shr-${randomUUID()}`;
  const token = randomBytes(24).toString('base64url');
  let expiresAtMs: number;
  if (input.expiresAt !== undefined) {
    expiresAtMs = Date.parse(input.expiresAt);
  } else {
    const rawHours = input.ttlHours ?? DEFAULT_SHARE_LINK_TTL_HOURS;
    const hours = Math.min(MAX_SHARE_LINK_TTL_HOURS, Math.max(1, rawHours));
    expiresAtMs = now + Math.round(hours * 3600_000);
  }
  const storedVersionMode: ShareLinkVersionMode | null = input.snapshot
    ? 'locked'
    : (input.versionMode ?? null);
  const storedLockedVersion: number | null = storedVersionMode === 'locked'
    ? (input.snapshot
      ? (typeof input.snapshot.version === 'number' && input.snapshot.version > 0 ? input.snapshot.version : null)
      : (typeof input.lockedVersion === 'number' && input.lockedVersion > 0 ? input.lockedVersion : null))
    : null;
  const livePreviewFlag = input.livePreview ? 1 : 0;
  const url = `/share/${token}${input.fig ? '?fig=1' : input.documentOnly ? '?document=1' : ''}`;
  return db.transaction(() => {
    db.prepare(`
      INSERT INTO share_links (
        id, token, project_id, req_id, screen_id, access, version_mode, locked_version, live_preview, url, expires_at, created_at, created_by
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      id,
      token,
      projectId,
      input.reqId ?? '',
      input.screenId ?? null,
      input.access,
      storedVersionMode,
      storedLockedVersion,
      livePreviewFlag,
      url,
      expiresAtMs,
      now,
      input.createdBy ?? null,
    );
    if (input.snapshot) {
      const { version, title, markdown, pages, files } = input.snapshot;
      db.prepare(`DELETE FROM workbench_share_snapshots WHERE link_id IN (SELECT id FROM share_links WHERE expires_at <= ?)`)
        .run(now);
      db.prepare(`INSERT INTO workbench_share_snapshots (link_id, version, title, markdown, pages_json) VALUES (?, ?, ?, ?, ?)`)
        .run(id, version ?? 0, title, markdown, JSON.stringify(pages));
      const insertFile = db.prepare(`INSERT INTO workbench_share_snapshot_files (link_id, name, mime, bytes) VALUES (?, ?, ?, ?)`);
      for (const file of files) insertFile.run(id, file.name, file.mime, file.bytes);
    }
    const created = db.prepare(`
      SELECT share_links.*, s.link_id AS snapshot_link_id, s.version AS snapshot_version
      FROM share_links
      LEFT JOIN workbench_share_snapshots s ON s.link_id = share_links.id
      WHERE share_links.id = ?
    `).get(id) as DbRow;
    return mapShareLinkRow(created);
  })();
}

export function getShareLinkByToken(
  db: SqliteDb,
  token: string,
): { shareLink: ShareLinkDto; expiresAtMs: number; livePreview: boolean; explicitVersionMode: ShareLinkVersionMode | null } | null {
  const row = db.prepare(`
    SELECT share_links.*, s.link_id AS snapshot_link_id, s.version AS snapshot_version
    FROM share_links
    LEFT JOIN workbench_share_snapshots s ON s.link_id = share_links.id
    WHERE share_links.token = ?
  `).get(token) as DbRow | undefined;
  if (!row) return null;
  const explicitVersionMode = row.version_mode === 'latest' || row.version_mode === 'locked'
    ? (row.version_mode as ShareLinkVersionMode)
    : null;
  return {
    shareLink: mapShareLinkRow(row),
    expiresAtMs: Number(row.expires_at),
    livePreview: Number(row.live_preview) === 1,
    explicitVersionMode,
  };
}

export function deleteShareLink(db: SqliteDb, projectId: string, linkId: string): boolean {
  const result = db.prepare(`DELETE FROM share_links WHERE id = ? AND project_id = ?`).run(linkId, projectId);
  return Number(result.changes ?? 0) > 0;
}

export function getShareSnapshot(db: SqliteDb, linkId: string): Omit<WorkbenchShareSnapshot, 'files'> | null {
  const row = db.prepare(`SELECT version, title, markdown, pages_json FROM workbench_share_snapshots WHERE link_id = ?`)
    .get(linkId) as DbRow | undefined;
  return row ? {
    version: Number(row.version) || null,
    title: String(row.title),
    markdown: String(row.markdown),
    pages: parseJson<string[]>(row.pages_json, []),
  } : null;
}

export function getShareSnapshotFile(db: SqliteDb, linkId: string, name: string): { mime: string; bytes: Buffer } | null {
  const row = db.prepare(`SELECT mime, bytes FROM workbench_share_snapshot_files WHERE link_id = ? AND name = ?`)
    .get(linkId, name) as { mime: string; bytes: Buffer } | undefined;
  return row ?? null;
}
