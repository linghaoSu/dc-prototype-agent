import type { AuditQuery, AuditRow, AuditVisibility } from './store.js';

/**
 * The one audit query grammar (F13d W9): the JSON export
 * (`GET /api/v1/admin/audit`) and the admin console page
 * (`/console/admin/audit`) both parse their parameters here and read
 * `store.queryAudit`. Nothing user-controlled reaches
 * the `IN (...)` clause or an echoed form without passing `ACTION_PATTERN`.
 */

/** Audit action names are snake_case identifiers; anything else is refused before the store sees it. */
export const ACTION_PATTERN = /^[a-z_]{1,64}$/;

export type AuditQueryParamError = 'invalid_since' | 'invalid_until' | 'invalid_limit' | 'invalid_cursor' | 'invalid_action';

export interface AuditQueryParamOptions {
  defaultLimit: number;
  maxLimit: number;
  /** Set only by the console page: when no filter param is present, `since = now - defaultSinceMs`. */
  defaultSinceMs?: number;
  now?: () => Date;
}

/** Filters only (no visibility, no paging); the caller adds `visibility`, `afterId` and `limit`. */
export type AuditFilters = Pick<AuditQuery, 'since' | 'until' | 'actorUserId' | 'actions' | 'daemonInstanceId' | 'runId'>;

export type ParsedAuditQueryParams =
  | { ok: true; query: AuditFilters; limit: number; cursor: string | null; afterId: number | null }
  | { ok: false; error: AuditQueryParamError };

/** Cursor for the audit export: opaque base64url of the last row id. */
export function encodeAuditCursor(id: number): string {
  return Buffer.from(String(id), 'utf8').toString('base64url');
}

/** null = no cursor; undefined = malformed. */
export function decodeAuditCursor(raw: string | null): number | null | undefined {
  if (!raw) return null;
  const id = Number.parseInt(Buffer.from(raw, 'base64url').toString('utf8'), 10);
  return Number.isSafeInteger(id) && id >= 0 ? id : undefined;
}

export function toAuditWire(row: AuditRow) {
  return {
    id: row.id,
    at: row.at,
    actorUserId: row.actorUserId,
    actorMemberId: row.actorMemberId ?? null,
    workspaceId: row.workspaceId ?? null,
    action: row.action,
    target: row.target ?? null,
    details: row.details ?? null,
  };
}

/** Every `action` param, each possibly a comma list; null when none given; undefined when any entry is invalid. */
export function parseActionParams(values: readonly string[]): string[] | null | undefined {
  const out: string[] = [];
  for (const raw of values) {
    if (raw.trim() === '') continue;
    for (const part of raw.split(',')) {
      const action = part.trim();
      if (!ACTION_PATTERN.test(action)) return undefined;
      out.push(action);
    }
  }
  return out.length > 0 ? [...new Set(out)] : null;
}

const FILTER_PARAMS = ['since', 'until', 'actor', 'action', 'daemon', 'run', 'cursor'] as const;

/** `YYYY-MM-DDTHH:MM[:SS[.sss]]` with no zone — what a `datetime-local` input submits. */
const ZONELESS_DATETIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?$/;

/**
 * Parse a `since`/`until` value to epoch ms, or NaN. A date-time without an
 * offset is read as UTC: the console labels its fields "(UTC)" and echoes the
 * UTC clock reading back into them, so reading the same text as host-local
 * time (what `Date.parse` does for the `T` form) would shift the window by the
 * host offset on every round-trip. Values that carry a zone are unaffected.
 */
export function parseAuditTimestamp(raw: string): number {
  const value = raw.trim();
  return Date.parse(ZONELESS_DATETIME.test(value) ? `${value}Z` : value);
}

export function parseAuditQueryParams(q: URLSearchParams, o: AuditQueryParamOptions): ParsedAuditQueryParams {
  const since = q.get('since');
  const sinceMs = since ? parseAuditTimestamp(since) : null;
  if (sinceMs !== null && Number.isNaN(sinceMs)) return { ok: false, error: 'invalid_since' };
  const until = q.get('until');
  const untilMs = until ? parseAuditTimestamp(until) : null;
  if (untilMs !== null && Number.isNaN(untilMs)) return { ok: false, error: 'invalid_until' };
  const limitRaw = q.get('limit');
  const limit = limitRaw === null || limitRaw === '' ? o.defaultLimit : Number.parseInt(limitRaw, 10);
  if (!Number.isInteger(limit) || limit < 1 || limit > o.maxLimit) return { ok: false, error: 'invalid_limit' };
  const cursor = q.get('cursor') || null;
  const afterId = decodeAuditCursor(cursor);
  if (afterId === undefined) return { ok: false, error: 'invalid_cursor' };
  const actions = parseActionParams(q.getAll('action'));
  if (actions === undefined) return { ok: false, error: 'invalid_action' };
  const anyFilter = FILTER_PARAMS.some((name) => (q.get(name) ?? '').trim() !== '');
  const defaultSince = !anyFilter && o.defaultSinceMs !== undefined
    ? new Date((o.now ?? (() => new Date()))().getTime() - o.defaultSinceMs).toISOString()
    : null;
  return {
    ok: true,
    limit,
    cursor,
    afterId,
    query: {
      since: sinceMs !== null ? new Date(sinceMs).toISOString() : defaultSince,
      until: untilMs !== null ? new Date(untilMs).toISOString() : null,
      actorUserId: q.get('actor')?.trim() || null,
      actions,
      daemonInstanceId: q.get('daemon')?.trim() || null,
      runId: q.get('run')?.trim() || null,
    },
  };
}

/** Operator (`HUB_ADMIN_USERS`) → everything; otherwise the workspace-admin scoped view. */
export function auditVisibilityFor(userId: string, adminUserIds: readonly string[], administeredWorkspaceIds: string[]): AuditVisibility {
  if (adminUserIds.includes(userId)) return { kind: 'all' };
  return { kind: 'scoped', workspaceIds: administeredWorkspaceIds, ownActorUserId: userId };
}
