import { createHash, randomBytes } from 'node:crypto';

export const DEFAULT_TOOL_TOKEN_TTL_MS = 15 * 60 * 1000;
export const CHAT_TOOL_TOKEN_TTL_BUFFER_MS = 15 * 60 * 1000;

export function resolveChatToolTokenTtlMs(inactivityTimeoutMs: number): number {
  if (!Number.isFinite(inactivityTimeoutMs) || inactivityTimeoutMs < 0) {
    throw new RangeError(`inactivityTimeoutMs must be a non-negative finite number, got ${String(inactivityTimeoutMs)}`);
  }
  return Math.max(
    DEFAULT_TOOL_TOKEN_TTL_MS,
    inactivityTimeoutMs + CHAT_TOOL_TOKEN_TTL_BUFFER_MS,
  );
}

// Capability key for the parameterized media wait route. Token grants cannot
// enumerate a task id that is created after the grant is minted.
export const MEDIA_TASK_WAIT_TOOL_ENDPOINT = '/api/media/tasks/:id/wait';
export const HYPERFRAMES_SCAFFOLD_TOOL_ENDPOINT = '/api/tools/media/hyperframes/scaffold';
// `:format?` is optional: import-export-routes.ts serves both the bare
// `POST /api/projects/:id/export` (format in the body) and the
// `/export/<format>` family under this single grant.
export const PROJECT_EXPORT_TOOL_ENDPOINT = '/api/projects/:id/export/:format?';
/** F13a: `od research search` inside a run carries the tool bearer so the daemon resolves the RUN's actor. */
export const RESEARCH_SEARCH_TOOL_ENDPOINT = '/api/research/search';
/** `od doc snapshots status|sync` inside a run (prototype-spec-doc skill's last step). */
export const SPEC_SNAPSHOTS_TOOL_ENDPOINT = '/api/projects/:id/spec-snapshots';
export const SPEC_SNAPSHOTS_SYNC_TOOL_ENDPOINT = '/api/projects/:id/spec-snapshots/sync';
/** Flow uses the same fixed Run actor and project policy as document captures. */
export const PROJECT_FLOW_TOOL_ENDPOINTS = [
  '/api/projects/:id/flow', '/api/projects/:id/flow/images/:image',
  '/api/projects/:id/flow/sync', '/api/projects/:id/flow/layout', '/api/projects/:id/flow/edges',
] as const;
export const DELIVERABLE_SYNTAX_CHECK_TOOL_ENDPOINT = '/api/tools/deliverable-syntax/check';
/**
 * #27 G1: `od gitlab …` inside a run reads other repositories on the configured
 * GitLab AS the run's actor (agent read seam). `:repo` is one encoded segment.
 * The user-only read history (`/api/gitlab/agent-reads`) is deliberately absent.
 * G2: `…/clone` (a snapshot into the run's scratch dir) has its own
 * `gitlab:clone` operation, so a grant can read files without materialising.
 */
export const GITLAB_READ_TOOL_OPERATION = 'gitlab:read';
export const GITLAB_CLONE_TOOL_OPERATION = 'gitlab:clone';
export const GITLAB_CLONE_TOOL_ENDPOINT = '/api/gitlab/repos/:repo/clone';
export const GITLAB_READ_TOOL_ENDPOINTS = [
  '/api/gitlab/resolve',
  '/api/gitlab/repos',
  '/api/gitlab/repos/:repo/refs',
  '/api/gitlab/repos/:repo/tree',
  '/api/gitlab/repos/:repo/files/read',
  '/api/gitlab/repos/:repo/issues',
  '/api/gitlab/repos/:repo/issues/:iid',
  '/api/gitlab/repos/:repo/merge-requests',
  '/api/gitlab/repos/:repo/merge-requests/:iid',
] as const;
export const CHAT_TOOL_ENDPOINTS = [
  '/api/tools/live-artifacts/create',
  '/api/tools/live-artifacts/list',
  '/api/tools/live-artifacts/refresh',
  '/api/tools/live-artifacts/update',
  '/api/tools/design-systems/read',
  '/api/tools/design-systems/assets',
  '/api/tools/media/generate',
  HYPERFRAMES_SCAFFOLD_TOOL_ENDPOINT,
  DELIVERABLE_SYNTAX_CHECK_TOOL_ENDPOINT,
  MEDIA_TASK_WAIT_TOOL_ENDPOINT,
  PROJECT_EXPORT_TOOL_ENDPOINT,
  RESEARCH_SEARCH_TOOL_ENDPOINT,
  SPEC_SNAPSHOTS_TOOL_ENDPOINT,
  SPEC_SNAPSHOTS_SYNC_TOOL_ENDPOINT,
  ...PROJECT_FLOW_TOOL_ENDPOINTS,
  ...GITLAB_READ_TOOL_ENDPOINTS,
  GITLAB_CLONE_TOOL_ENDPOINT,
  '/api/tools/library/search',
  '/api/tools/library/apply',
  // `od agent access` inside a run (docs/next/agent-access.md): the run
  // actor's agent state, for the run's own project only.
  '/api/agents/access',
] as const;

export const CHAT_TOOL_OPERATIONS = [
  'live-artifacts:create',
  'live-artifacts:list',
  'live-artifacts:refresh',
  'live-artifacts:update',
  'design-systems:read',
  'media:generate',
  'media:scaffold',
  'deliverable-syntax:check',
  'project:export',
  'research:search',
  'spec-snapshots:sync',
  'project:flow',
  'library:search',
  'library:apply',
  GITLAB_READ_TOOL_OPERATION,
  GITLAB_CLONE_TOOL_OPERATION,
] as const;

export type ToolEndpoint = (typeof CHAT_TOOL_ENDPOINTS)[number] | (string & {});
export type ToolOperation = (typeof CHAT_TOOL_OPERATIONS)[number] | (string & {});
export type ToolTokenRevocationReason = 'child_exit' | 'sse_end' | 'ttl_expired' | 'manual' | 'run_finalized' | 'isolation_unavailable';
export type ToolTokenErrorCode =
  | 'TOOL_TOKEN_MISSING'
  | 'TOOL_TOKEN_INVALID'
  | 'TOOL_TOKEN_EXPIRED'
  | 'TOOL_ENDPOINT_DENIED'
  | 'TOOL_OPERATION_DENIED';

export interface ToolTokenGrant {
  token: string;
  runId: string;
  projectId: string;
  allowedEndpoints: readonly ToolEndpoint[];
  allowedOperations: readonly ToolOperation[];
  issuedAt: string;
  expiresAt: string;
  // Plan §3.A3 / spec §9. When the run is plugin-driven, the snapshot id
  // and the cached trust tier ride alongside the token so tool endpoints
  // can re-validate per-call without re-reading the SQLite row.
  // `pluginSnapshotId` undefined means the run is not plugin-driven.
  pluginSnapshotId?: string;
  pluginTrust?: 'trusted' | 'restricted' | 'bundled';
  pluginCapabilitiesGranted?: readonly string[];
}

export interface MintToolTokenOptions {
  runId: string;
  projectId: string;
  allowedEndpoints?: readonly ToolEndpoint[];
  allowedOperations?: readonly ToolOperation[];
  ttlMs?: number;
  nowMs?: number;
  pluginSnapshotId?: string;
  pluginTrust?: 'trusted' | 'restricted' | 'bundled';
  pluginCapabilitiesGranted?: readonly string[];
}

export interface RefreshToolTokenOptions {
  ttlMs?: number;
  nowMs?: number;
}

export type ToolTokenValidationResult =
  | { ok: true; grant: ToolTokenGrant }
  | { ok: false; code: ToolTokenErrorCode; message: string };

interface StoredToolTokenGrant extends ToolTokenGrant {
  tokenHash: string;
  expiresAtMs: number;
  timer: NodeJS.Timeout;
}

function tokenHash(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

function createOpaqueToolToken(): string {
  return `odtt_${randomBytes(32).toString('base64url')}`;
}

function asPublicGrant(stored: StoredToolTokenGrant): ToolTokenGrant {
  const { tokenHash: _tokenHash, expiresAtMs: _expiresAtMs, timer: _timer, ...grant } = stored;
  return grant;
}

/** Drop exactly one trailing slash (`/a/b/` → `/a/b`); `/a/b//` is left alone and fails to match. */
function stripSingleTrailingSlash(value: string): string {
  return value.length > 1 && value.endsWith('/') && !value.endsWith('//') ? value.slice(0, -1) : value;
}

/**
 * Segment-wise template match for `allowedEndpoints` entries such as
 * `/api/projects/:id/export/:format?`. A `:name` segment matches exactly one
 * non-empty path segment; a TRAILING `:name?` segment may also be absent;
 * every other segment must match literally. A single trailing slash on either
 * side is normalised away first (Express routes are non-strict). Query strings
 * are not part of the input (callers pass `req.path`).
 */
export function matchToolEndpoint(template: string, path: string): boolean {
  if (typeof template !== 'string' || typeof path !== 'string') return false;
  const normalizedTemplate = stripSingleTrailingSlash(template);
  const normalizedPath = stripSingleTrailingSlash(path);
  if (normalizedTemplate === normalizedPath) return true;
  const templateSegments = normalizedTemplate.split('/');
  const pathSegments = normalizedPath.split('/');
  const last = templateSegments[templateSegments.length - 1] ?? '';
  const hasOptionalTail = last.startsWith(':') && last.endsWith('?') && last.length > 2;
  if (hasOptionalTail && pathSegments.length === templateSegments.length - 1) templateSegments.pop();
  if (templateSegments.length !== pathSegments.length) return false;
  for (let index = 0; index < templateSegments.length; index += 1) {
    const expected = templateSegments[index]!;
    const actual = pathSegments[index]!;
    if (expected.startsWith(':') && expected.length > 1) {
      if (actual.length === 0) return false;
      continue;
    }
    if (expected !== actual) return false;
  }
  return true;
}

/**
 * Middleware-level gate: "is this a live grant that names this endpoint".
 * `apiPath` must carry the `/api` prefix (inside an `app.use('/api')` mount
 * `req.path` lacks it — prepend before calling). Route-level
 * `authorizeToolRequest` still enforces the operation.
 */
export function validateToolTokenForPath(
  registry: Pick<ToolTokenRegistry, 'validate'>,
  token: string | null | undefined,
  apiPath: string,
  options: { nowMs?: number } = {},
): ToolTokenValidationResult {
  const validation = registry.validate(token, options.nowMs === undefined ? {} : { nowMs: options.nowMs });
  if (!validation.ok) return validation;
  if (!validation.grant.allowedEndpoints.some((template) => matchToolEndpoint(template, apiPath))) {
    return { ok: false, code: 'TOOL_ENDPOINT_DENIED', message: 'tool endpoint is not allowed for this run' };
  }
  return validation;
}

export class ToolTokenRegistry {
  readonly #byTokenHash = new Map<string, StoredToolTokenGrant>();
  readonly #tokenHashesByRunId = new Map<string, Set<string>>();

  mint(options: MintToolTokenOptions): ToolTokenGrant {
    const nowMs = options.nowMs ?? Date.now();
    const ttlMs = options.ttlMs ?? DEFAULT_TOOL_TOKEN_TTL_MS;
    if (!options.runId) throw new Error('runId is required');
    if (!options.projectId) throw new Error('projectId is required');
    if (!Number.isFinite(ttlMs) || ttlMs <= 0) throw new Error('ttlMs must be positive');

    const token = createOpaqueToolToken();
    const hash = tokenHash(token);
    const expiresAtMs = nowMs + ttlMs;
    const timer = setTimeout(() => {
      this.revokeToken(token, 'ttl_expired');
    }, ttlMs);
    timer.unref?.();

    const stored: StoredToolTokenGrant = {
      token,
      tokenHash: hash,
      runId: options.runId,
      projectId: options.projectId,
      allowedEndpoints: [...(options.allowedEndpoints ?? CHAT_TOOL_ENDPOINTS)],
      allowedOperations: [...(options.allowedOperations ?? CHAT_TOOL_OPERATIONS)],
      issuedAt: new Date(nowMs).toISOString(),
      expiresAt: new Date(expiresAtMs).toISOString(),
      expiresAtMs,
      timer,
      ...(options.pluginSnapshotId ? { pluginSnapshotId: options.pluginSnapshotId } : {}),
      ...(options.pluginTrust ? { pluginTrust: options.pluginTrust } : {}),
      ...(options.pluginCapabilitiesGranted
        ? { pluginCapabilitiesGranted: [...options.pluginCapabilitiesGranted] }
        : {}),
    };

    this.#byTokenHash.set(hash, stored);
    const runTokens = this.#tokenHashesByRunId.get(options.runId) ?? new Set<string>();
    runTokens.add(hash);
    this.#tokenHashesByRunId.set(options.runId, runTokens);

    return asPublicGrant(stored);
  }

  validate(
    token: string | null | undefined,
    options: { endpoint?: string; operation?: string; nowMs?: number } = {},
  ): ToolTokenValidationResult {
    if (!token) {
      return { ok: false, code: 'TOOL_TOKEN_MISSING', message: 'tool token is required' };
    }

    const stored = this.#byTokenHash.get(tokenHash(token));
    if (!stored) {
      return { ok: false, code: 'TOOL_TOKEN_INVALID', message: 'tool token is invalid or revoked' };
    }

    if ((options.nowMs ?? Date.now()) >= stored.expiresAtMs) {
      this.revokeToken(token, 'ttl_expired');
      return { ok: false, code: 'TOOL_TOKEN_EXPIRED', message: 'tool token expired' };
    }

    if (options.endpoint && !stored.allowedEndpoints.includes(options.endpoint)) {
      return { ok: false, code: 'TOOL_ENDPOINT_DENIED', message: 'tool endpoint is not allowed for this run' };
    }

    if (options.operation && !stored.allowedOperations.includes(options.operation)) {
      return { ok: false, code: 'TOOL_OPERATION_DENIED', message: 'tool operation is not allowed for this run' };
    }

    return { ok: true, grant: asPublicGrant(stored) };
  }

  refreshToken(
    token: string | null | undefined,
    options: RefreshToolTokenOptions = {},
  ): ToolTokenGrant | null {
    if (!token) return null;
    const stored = this.#byTokenHash.get(tokenHash(token));
    if (!stored) return null;

    const nowMs = options.nowMs ?? Date.now();
    if (nowMs >= stored.expiresAtMs) {
      this.revokeToken(token, 'ttl_expired');
      return null;
    }

    const ttlMs = options.ttlMs ?? DEFAULT_TOOL_TOKEN_TTL_MS;
    if (!Number.isFinite(ttlMs) || ttlMs <= 0) throw new Error('ttlMs must be positive');

    clearTimeout(stored.timer);
    stored.expiresAtMs = nowMs + ttlMs;
    stored.expiresAt = new Date(stored.expiresAtMs).toISOString();
    stored.timer = setTimeout(() => {
      this.revokeToken(token, 'ttl_expired');
    }, ttlMs);
    stored.timer.unref?.();
    return asPublicGrant(stored);
  }

  revokeToken(token: string | null | undefined, _reason: ToolTokenRevocationReason = 'manual'): boolean {
    if (!token) return false;
    const hash = tokenHash(token);
    const stored = this.#byTokenHash.get(hash);
    if (!stored) return false;

    clearTimeout(stored.timer);
    this.#byTokenHash.delete(hash);
    const runTokens = this.#tokenHashesByRunId.get(stored.runId);
    if (runTokens) {
      runTokens.delete(hash);
      if (runTokens.size === 0) this.#tokenHashesByRunId.delete(stored.runId);
    }
    return true;
  }

  revokeRun(runId: string, reason: ToolTokenRevocationReason = 'manual'): number {
    const runTokens = this.#tokenHashesByRunId.get(runId);
    if (!runTokens) return 0;
    const hashes = [...runTokens];
    let revoked = 0;
    for (const hash of hashes) {
      const stored = this.#byTokenHash.get(hash);
      if (stored && this.revokeToken(stored.token, reason)) revoked += 1;
    }
    return revoked;
  }

  activeTokenCount(): number {
    return this.#byTokenHash.size;
  }

  activeRunTokenCount(runId: string): number {
    return this.#tokenHashesByRunId.get(runId)?.size ?? 0;
  }

  clear(): void {
    for (const stored of this.#byTokenHash.values()) {
      clearTimeout(stored.timer);
    }
    this.#byTokenHash.clear();
    this.#tokenHashesByRunId.clear();
  }
}

export const toolTokenRegistry = new ToolTokenRegistry();
