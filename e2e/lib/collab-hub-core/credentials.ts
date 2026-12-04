// P1 credential scopes for the fake collaboration hub.
//
// In-memory mirror of `tools/od-hub/src/server/credentials-service.ts` and its
// routes in `tools/od-hub/src/server/http.ts` (the fake must not import the
// hub). One set of assertions, `credential-conformance.ts`, runs against both
// this fake (conformance step `http.credentials.route`) and the real hub
// (`tools/od-hub/tests/credential-conformance.test.ts`); routes it does not
// exercise — PATCH, verification, owner reveal, binding GET/PATCH — are kept
// in step by reading the hub source, not by a shared check:
//
//   GET    /api/v1/me/credentials                      owner list (+ F11 legacy-secret views)
//   POST   /api/v1/me/credentials                      odc_; 201 CredentialWire
//   PATCH  /api/v1/me/credentials/:id                  odc_; owner only (foreign → 404)
//   DELETE /api/v1/me/credentials/:id                  odc_; bindings go with it
//   PUT    /api/v1/me/credentials/:id/verification     odc_
//   POST   /api/v1/me/credentials/:id/reveal           odr_; owner verify probe
//   GET    /api/v1/me/credentials/:id/audit            owner (or admin)
//   GET    /api/v1/credential-bindings?scope=&workspaceId=
//   PUT    /api/v1/credential-bindings                 odc_; caller's own credential, Developer+ / admin
//   GET    /api/v1/credential-bindings/:id
//   PATCH  /api/v1/credential-bindings/:id             odc_; model mapping (creator / Maintainer+ / admin)
//   DELETE /api/v1/credential-bindings/:id             odc_; creator / Maintainer+ / admin
//   POST   /api/v1/credential-route                    preview, or `reveal:true` (odr_) + audit row
//   POST   /api/v1/credentials/:id/revoked-running     odr_; re-check a live run's own grant
//
// Roles come from the fake directory (`gitlabAccessLevel` of the member's row
// in the governing workspace); `HUB_ADMIN_USERS` is the hub's `adminMemberIds`.
// Values are kept in memory as sent: there is no cipher, and nothing here is
// ever logged. Custom-provider credentials carry their `{method, endpoint}`
// in `settings` and the API key as the secret, exactly as the daemon's
// `secret-vault` / `provider-secrets` seam expects on reveal.

import { createHash, randomBytes } from 'node:crypto';

import type { ClientIdentity, HubRequest, HubResponse } from './types.ts';

export type FakeCredentialKind = 'native-api-key' | 'native-login-json' | 'copilot' | 'custom-provider';
type ScopeKind = 'project' | 'workspace' | 'system';
type RouteLayer = 'explicit' | 'project' | 'workspace' | 'system';
type RevealPurpose = { kind: string; daemonInstanceId: string; runId?: string; agentId?: string };

const CREDENTIAL_KINDS: readonly FakeCredentialKind[] = ['native-api-key', 'native-login-json', 'copilot', 'custom-provider'];
const CREDENTIAL_ID_PATTERN = /^(cred_[A-Za-z0-9_-]{8,64}|legacy:(secret|file):[A-Za-z0-9._-]{1,128}:[A-Za-z0-9._-]{1,64})$/;
const BINDING_ID_PATTERN = /^cbd_[A-Za-z0-9_-]{8,64}$/;
const RUNNER_PATTERN = /^[a-z0-9-]{1,32}$/;
const SCOPE_REF_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const WORKSPACE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const ENV_NAME_PATTERN = /^[A-Z][A-Z0-9_]{0,63}$/;
const SECRET_SHAPED_KEY = /(api[_-]?key|token|secret|password|authorization)$/i;
const CREDENTIALS_PER_USER_MAX = 64;
/** F11 env secrets that can drive an agent (BYOK/MEDIA prefixes and the GitLab lease name never route). */
const LEGACY_SECRET_NAMES = new Set(['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CODEX_API_KEY', 'OPENAI_API_KEY']);
const DEVELOPER = 30;
const MAINTAINER = 40;
const AUDIT_PAGE_MAX = 200;

export type FakeCredentialWire = {
  id: string;
  ownerHubUserId: string;
  name: string;
  kind: FakeCredentialKind;
  agents: string[];
  status: 'active' | 'disabled';
  disabledReason: string | null;
  envName: string | null;
  tail: string;
  settings: Record<string, unknown>;
  verification: { lastVerifiedAt: string | null; ok: boolean | null; error: string | null; models?: string[] };
  origin: 'stored' | 'legacy-secret' | 'legacy-login-file';
  readOnly: boolean;
  revision: number;
  createdAt: string;
  updatedAt: string;
};

type StoredCredential = Omit<FakeCredentialWire, 'origin' | 'readOnly'> & { value: string; fingerprint: string };

export type FakeCredentialBinding = {
  id: string;
  scopeKind: ScopeKind;
  scopeRef: string;
  workspaceId: string | null;
  runner: string;
  credentialId: string;
  position: number;
  createdBy: string;
  createdAt: string;
  modelMapping: Record<string, string> | null;
};

/** One credential audit row, shaped like the hub's `audit_log` (`credential_*` actions). */
export type FakeCredentialAudit = {
  id: number;
  at: string;
  action: string;
  actorUserId: string | null;
  target: string;
  details: Record<string, unknown>;
};

type OwnerWire = { hubUserId: string; name: string; username: string | null; avatarUrl: string | null };
type RouteRequest = { projectId: string | null; workspaceId: string | null; runner: string; explicitCredentialId: string | null };
type RouteOutcome =
  | { ok: true; layer: RouteLayer; scope: string | null; bindingId: string | null; credential: FakeCredentialWire; modelMapping: Record<string, string> | null; owner?: OwnerWire | null; secret?: Record<string, unknown> }
  | { ok: false; reason: string; layer: RouteLayer | null };

class CredentialError extends Error {
  constructor(readonly status: number, readonly code: string) {
    super(code);
  }
}

export type FakeCredentialsDeps = {
  members: () => readonly ClientIdentity[];
  /** The member's `gitlabAccessLevel` in `workspaceId` (0 when not an active member). */
  accessLevel: (identity: ClientIdentity, workspaceId: string) => number;
  isAdminMember: (memberId: string) => boolean;
  /** F11 secrets of a member (name → value) for the legacy-secret migration views. */
  secretsOf: (memberId: string) => ReadonlyMap<string, string> | undefined;
  parseRunPurpose: (raw: unknown) => RevealPurpose | null;
};

export type FakeCredentials = {
  /** Handle one `/api/v1/me/credentials*`, `/credential-bindings*`, `/credential-route` or `/credentials/:id/*` request; null = not ours. */
  handle: (request: HubRequest, auth: { control: ClientIdentity | null; runtime: ClientIdentity | null; bearer: string | null }) => Promise<HubResponse | null>;
  /** Credential audit rows, oldest first (test assertions). */
  audit: () => readonly FakeCredentialAudit[];
  credentialsOf: (memberId: string) => FakeCredentialWire[];
  bindings: () => readonly FakeCredentialBinding[];
};

export function hubUserIdOf(identity: ClientIdentity): string {
  return identity.userId ?? `user-${identity.memberId}`;
}

function tailOf(value: string): string {
  return value.length >= 8 ? value.slice(-4) : '';
}

function fingerprintOf(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function parseScope(raw: unknown): { kind: ScopeKind; ref: string } | null {
  if (raw === 'system') return { kind: 'system', ref: '' };
  if (typeof raw !== 'string') return null;
  const colon = raw.indexOf(':');
  if (colon <= 0) return null;
  const kind = raw.slice(0, colon);
  const ref = raw.slice(colon + 1);
  if ((kind !== 'project' && kind !== 'workspace') || !SCOPE_REF_PATTERN.test(ref)) return null;
  return { kind, ref };
}

function formatScope(kind: ScopeKind, ref: string): string {
  return kind === 'system' ? 'system' : `${kind}:${ref}`;
}

function isWorkspaceIdLike(raw: unknown): raw is string {
  return typeof raw === 'string' && WORKSPACE_ID_RE.test(raw);
}

function validateAgents(raw: unknown): string[] | null {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw) || raw.length > 8) return null;
  const out: string[] = [];
  for (const entry of raw) {
    if (typeof entry !== 'string' || !RUNNER_PATTERN.test(entry)) return null;
    if (!out.includes(entry)) out.push(entry);
  }
  return out.sort();
}

function validateSettings(raw: unknown): Record<string, unknown> | null {
  if (raw === undefined || raw === null) return {};
  if (!isRecord(raw)) return null;
  const text = JSON.stringify(raw);
  if (text.length > 4096) return null;
  const walk = (value: unknown): boolean => {
    if (Array.isArray(value)) return value.every(walk);
    if (isRecord(value)) {
      for (const [key, inner] of Object.entries(value)) {
        if (SECRET_SHAPED_KEY.test(key) || !walk(inner)) return false;
      }
    }
    return true;
  };
  return walk(raw) ? (JSON.parse(text) as Record<string, unknown>) : null;
}

function validateModelMapping(raw: unknown): Record<string, string> | null | 'invalid' {
  if (raw === undefined || raw === null) return null;
  if (!isRecord(raw)) return 'invalid';
  const entries = Object.entries(raw);
  if (entries.length > 16) return 'invalid';
  const out: Record<string, string> = {};
  for (const [key, value] of entries) {
    if (!/^[A-Za-z0-9._-]{1,64}$/.test(key) || typeof value !== 'string' || value.length === 0 || value.length > 128 || /[\s\x00-\x1f]/.test(value)) return 'invalid';
    out[key] = value;
  }
  return out;
}

function validateCreate(body: Record<string, unknown>):
  | { ok: true; input: { name: string; kind: FakeCredentialKind; agents: string[]; envName: string | null; settings: Record<string, unknown>; secret: string } }
  | { ok: false; error: string } {
  const name = typeof body.name === 'string' ? body.name.trim() : '';
  if (!name || name.length > 80 || /[\x00-\x1f\x7f]/.test(name)) return { ok: false, error: 'invalid_credential_name' };
  const kind = body.kind;
  if (typeof kind !== 'string' || !(CREDENTIAL_KINDS as readonly string[]).includes(kind)) return { ok: false, error: 'invalid_credential_kind' };
  const agents = validateAgents(body.agents);
  if (!agents) return { ok: false, error: 'invalid_agents' };
  if ((kind === 'native-api-key' || kind === 'native-login-json') && agents.length === 0) return { ok: false, error: 'agents_required' };
  if ((kind === 'copilot' || kind === 'custom-provider') && agents.length > 0) return { ok: false, error: 'agents_not_allowed' };
  let envName: string | null = null;
  if (body.envName !== undefined && body.envName !== null) {
    if (kind !== 'native-api-key' || typeof body.envName !== 'string' || !ENV_NAME_PATTERN.test(body.envName)) return { ok: false, error: 'invalid_env_name' };
    envName = body.envName;
  }
  const settings = validateSettings(body.settings);
  if (!settings) return { ok: false, error: 'invalid_settings' };
  const secret = body.secret;
  if (typeof secret !== 'string' || secret.length === 0 || Buffer.byteLength(secret, 'utf8') > 65536) return { ok: false, error: 'invalid_secret_value' };
  if (kind === 'native-login-json') {
    try {
      JSON.parse(secret);
    } catch {
      return { ok: false, error: 'login_file_not_json' };
    }
  } else if (secret.length > 4096 || /[\s"'\x00-\x1f\x7f]/.test(secret)) {
    return { ok: false, error: 'invalid_secret_value' };
  }
  return { ok: true, input: { name, kind: kind as FakeCredentialKind, agents, envName, settings, secret } };
}

function json(status: number, body: unknown): HubResponse {
  return { kind: 'json', status, body, headers: { 'cache-control': 'no-store' } };
}

function noContent(): HubResponse {
  return { kind: 'json', status: 204, body: null, headers: { 'cache-control': 'no-store' } };
}

async function readBody(request: HubRequest): Promise<Record<string, unknown> | null> {
  const text = await request.readBody();
  if (!text) return {};
  try {
    const parsed: unknown = JSON.parse(text);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export function createFakeCredentials(deps: FakeCredentialsDeps): FakeCredentials {
  const stored = new Map<string, StoredCredential>();
  const bindingRows = new Map<string, FakeCredentialBinding>();
  const auditRows: FakeCredentialAudit[] = [];
  let auditSeq = 0;
  const nowIso = () => new Date().toISOString();

  const memberByUserId = (userId: string): ClientIdentity | null => deps.members().find((m) => hubUserIdOf(m) === userId) ?? null;
  const isAdmin = (userId: string): boolean => {
    const member = memberByUserId(userId);
    return member ? deps.isAdminMember(member.memberId) : false;
  };
  const memberLevel = (userId: string, workspaceId: string | null): number => {
    if (!workspaceId) return 0;
    const member = memberByUserId(userId);
    return member ? deps.accessLevel(member, workspaceId) : 0;
  };
  const ownerWire = (userId: string): OwnerWire | null => {
    const member = memberByUserId(userId);
    return member ? { hubUserId: userId, name: member.name, username: member.gitlab?.username ?? null, avatarUrl: null } : null;
  };
  const appendAudit = (actorUserId: string | null, action: string, target: string, details: Record<string, unknown>) => {
    auditRows.push({ id: ++auditSeq, at: nowIso(), action, actorUserId, target, details });
  };

  const storedWire = (row: StoredCredential): FakeCredentialWire => {
    const { value: _value, fingerprint: _fingerprint, ...meta } = row;
    return { ...meta, agents: [...meta.agents], settings: structuredClone(meta.settings), origin: 'stored', readOnly: false };
  };
  const legacySecretWire = (userId: string, name: string, value: string): FakeCredentialWire => ({
    id: `legacy:secret:${userId}:${name}`,
    ownerHubUserId: userId,
    name,
    kind: 'native-api-key',
    agents: [],
    status: 'active',
    disabledReason: null,
    envName: name,
    tail: tailOf(value),
    settings: {},
    verification: { lastVerifiedAt: null, ok: null, error: null },
    origin: 'legacy-secret',
    readOnly: true,
    revision: 0,
    createdAt: '1970-01-01T00:00:00.000Z',
    updatedAt: '1970-01-01T00:00:00.000Z',
  });
  const legacySecretOf = (id: string): { userId: string; name: string; value: string } | null => {
    const match = /^legacy:secret:([A-Za-z0-9._-]{1,128}):([A-Za-z0-9._-]{1,64})$/.exec(id);
    if (!match || !LEGACY_SECRET_NAMES.has(match[2]!)) return null;
    const member = memberByUserId(match[1]!);
    const value = member ? deps.secretsOf(member.memberId)?.get(match[2]!) : undefined;
    return value === undefined ? null : { userId: match[1]!, name: match[2]!, value };
  };

  function list(userId: string): FakeCredentialWire[] {
    const out = [...stored.values()].filter((row) => row.ownerHubUserId === userId).map(storedWire);
    const member = memberByUserId(userId);
    const secrets = member ? deps.secretsOf(member.memberId) : undefined;
    for (const [name, value] of [...(secrets ?? new Map<string, string>()).entries()].sort(([a], [b]) => (a < b ? -1 : 1))) {
      if (LEGACY_SECRET_NAMES.has(name)) out.push(legacySecretWire(userId, name, value));
    }
    return out;
  }

  function describe(id: string): FakeCredentialWire | null {
    const row = stored.get(id);
    if (row) return storedWire(row);
    const legacy = legacySecretOf(id);
    return legacy ? legacySecretWire(legacy.userId, legacy.name, legacy.value) : null;
  }

  function canBind(userId: string, scope: { kind: ScopeKind; ref: string }, workspaceId: string | null): boolean {
    if (scope.kind === 'system') return isAdmin(userId);
    return memberLevel(userId, scope.kind === 'workspace' ? scope.ref : workspaceId) >= DEVELOPER;
  }

  function canUnbind(userId: string, row: FakeCredentialBinding): boolean {
    if (row.createdBy === userId || isAdmin(userId)) return true;
    if (row.scopeKind === 'system') return false;
    return memberLevel(userId, row.workspaceId) >= MAINTAINER;
  }

  function bindingWire(row: FakeCredentialBinding, viewerId: string) {
    const credential = describe(row.credentialId);
    return {
      id: row.id,
      scope: formatScope(row.scopeKind, row.scopeRef),
      workspaceId: row.workspaceId,
      runner: row.runner,
      credentialId: row.credentialId,
      order: row.position,
      createdBy: row.createdBy,
      createdAt: row.createdAt,
      modelMapping: row.modelMapping ? { ...row.modelMapping } : null,
      credential: credential
        ? { id: credential.id, name: credential.name, kind: credential.kind, ownerHubUserId: credential.ownerHubUserId, status: credential.status, origin: credential.origin, tail: credential.tail }
        : null,
      owner: credential ? ownerWire(credential.ownerHubUserId) : null,
      canUnbind: canUnbind(viewerId, row),
    };
  }

  /** Bindings of one scope (and runner), in order (position, then creation). */
  function bindingsAt(kind: ScopeKind, ref: string, runner?: string): FakeCredentialBinding[] {
    return [...bindingRows.values()]
      .filter((row) => row.scopeKind === kind && row.scopeRef === ref && (runner === undefined || row.runner === runner))
      .sort((a, b) => a.position - b.position || (a.createdAt < b.createdAt ? -1 : 1));
  }

  function runnerFits(credential: FakeCredentialWire, runner: string): boolean {
    if (credential.kind === 'copilot' || credential.kind === 'custom-provider') return true;
    if (credential.origin === 'legacy-secret') return true;
    return credential.agents.includes(runner);
  }

  function checkBinding(actorId: string, layer: RouteLayer, row: FakeCredentialBinding, runner: string): RouteOutcome {
    const scope = formatScope(row.scopeKind, row.scopeRef);
    const credential = describe(row.credentialId);
    if (!credential) return { ok: false, reason: 'credential_missing', layer };
    if (credential.status !== 'active') return { ok: false, reason: 'credential_disabled', layer };
    if (!runnerFits(credential, runner)) return { ok: false, reason: 'runner_mismatch', layer };
    if (row.scopeKind === 'system') {
      if (!isAdmin(credential.ownerHubUserId)) return { ok: false, reason: 'owner_not_manager', layer };
    } else {
      if (memberLevel(credential.ownerHubUserId, row.workspaceId) < DEVELOPER) return { ok: false, reason: 'owner_not_member', layer };
      if (memberLevel(actorId, row.workspaceId) < DEVELOPER) return { ok: false, reason: 'actor_not_member', layer };
    }
    return { ok: true, layer, scope, bindingId: row.id, credential, modelMapping: row.modelMapping ? { ...row.modelMapping } : null };
  }

  function decide(actorId: string, request: RouteRequest): RouteOutcome {
    if (request.explicitCredentialId) {
      const credential = describe(request.explicitCredentialId);
      if (!credential || credential.ownerHubUserId !== actorId) return { ok: false, reason: 'explicit_not_allowed', layer: 'explicit' };
      if (credential.status !== 'active') return { ok: false, reason: 'credential_disabled', layer: 'explicit' };
      if (!runnerFits(credential, request.runner)) return { ok: false, reason: 'runner_mismatch', layer: 'explicit' };
      return { ok: true, layer: 'explicit', scope: null, bindingId: null, credential, modelMapping: null };
    }
    const layers: Array<{ layer: RouteLayer; kind: ScopeKind; ref: string }> = [];
    if (request.projectId && request.workspaceId) layers.push({ layer: 'project', kind: 'project', ref: request.projectId });
    if (request.workspaceId) layers.push({ layer: 'workspace', kind: 'workspace', ref: request.workspaceId });
    layers.push({ layer: 'system', kind: 'system', ref: '' });
    for (const candidate of layers) {
      let rows = bindingsAt(candidate.kind, candidate.ref, request.runner);
      if (candidate.kind === 'project') rows = rows.filter((row) => row.workspaceId === request.workspaceId);
      const top = rows[0];
      if (top) return checkBinding(actorId, candidate.layer, top, request.runner);
    }
    return { ok: false, reason: 'no_binding', layer: null };
  }

  function secretOf(credential: FakeCredentialWire): Record<string, unknown> | null {
    const row = stored.get(credential.id);
    if (row) return { type: 'value', value: row.value, envName: row.envName, fingerprint: row.fingerprint, revision: row.revision };
    const legacy = legacySecretOf(credential.id);
    return legacy ? { type: 'value', value: legacy.value, envName: legacy.name, fingerprint: fingerprintOf(legacy.value), revision: 0 } : null;
  }

  function resolve(actorId: string, request: RouteRequest, reveal: boolean, purpose: RevealPurpose | null): RouteOutcome {
    const decided = decide(actorId, request);
    const outcome: RouteOutcome = decided.ok ? { ...decided, owner: ownerWire(decided.credential.ownerHubUserId) } : decided;
    if (!reveal) return outcome;
    const purposeDetails = purpose ? { purpose: purpose.kind, daemonInstanceId: purpose.daemonInstanceId, ...(purpose.runId ? { runId: purpose.runId } : {}) } : {};
    if (!outcome.ok) {
      appendAudit(actorId, 'credential_denied', outcome.reason === 'no_binding' ? `route:${request.runner}` : (request.explicitCredentialId ?? `route:${request.runner}`), {
        reason: outcome.reason, layer: outcome.layer, runner: request.runner, projectId: request.projectId, workspaceId: request.workspaceId, ...purposeDetails,
      });
      return outcome;
    }
    const secret = secretOf(outcome.credential);
    if (!secret) {
      appendAudit(actorId, 'credential_denied', outcome.credential.id, { ownerUserId: outcome.credential.ownerHubUserId, reason: 'credential_missing', layer: outcome.layer, runner: request.runner, ...purposeDetails });
      return { ok: false, reason: 'credential_missing', layer: outcome.layer };
    }
    appendAudit(actorId, 'credential_used', outcome.credential.id, {
      ownerUserId: outcome.credential.ownerHubUserId, bindingId: outcome.bindingId, layer: outcome.layer, scope: outcome.scope, runner: request.runner,
      projectId: request.projectId, workspaceId: request.workspaceId, ...purposeDetails,
    });
    return { ...outcome, secret };
  }

  function parseRouteRequest(body: Record<string, unknown>): RouteRequest | null {
    const runner = body.runner;
    if (typeof runner !== 'string' || !RUNNER_PATTERN.test(runner)) return null;
    const projectId = body.projectId ?? null;
    const workspaceId = body.workspaceId ?? null;
    const explicit = body.explicitCredentialId ?? null;
    if (projectId !== null && (typeof projectId !== 'string' || !parseScope(`project:${projectId}`))) return null;
    if (workspaceId !== null && !isWorkspaceIdLike(workspaceId)) return null;
    if (explicit !== null && (typeof explicit !== 'string' || !CREDENTIAL_ID_PATTERN.test(explicit))) return null;
    return { projectId: projectId as string | null, workspaceId: workspaceId as string | null, runner, explicitCredentialId: explicit as string | null };
  }

  function caught(error: unknown): HubResponse {
    if (error instanceof CredentialError) return json(error.status, { error: error.code });
    throw error;
  }

  async function handle(request: HubRequest, auth: { control: ClientIdentity | null; runtime: ClientIdentity | null; bearer: string | null }): Promise<HubResponse | null> {
    const path = request.path;
    const ours = path === '/api/v1/me/credentials'
      || path.startsWith('/api/v1/me/credentials/')
      || path === '/api/v1/credential-bindings'
      || path.startsWith('/api/v1/credential-bindings/')
      || path === '/api/v1/credential-route'
      || /^\/api\/v1\/credentials\/[^/]+\/(revoked-running|login-file)$/.test(path);
    if (!ours) return null;
    const principal = auth.control ?? auth.runtime;
    if (!auth.bearer || !principal) return json(401, { error: 'invalid_api_key' });
    const userId = hubUserIdOf(principal);
    const requireControl = (): HubResponse | null => (auth.control ? null : json(403, { error: 'control_key_required' }));
    const requireRuntime = (): HubResponse | null => (auth.runtime ? null : json(403, { error: 'runtime_key_required' }));
    const method = request.method;

    try {
      // ---- credentials -------------------------------------------------------------------
      if (path === '/api/v1/me/credentials' && method === 'GET') return json(200, { credentials: list(userId) });
      if (path === '/api/v1/me/credentials' && method === 'POST') {
        const denied = requireControl();
        if (denied) return denied;
        const body = await readBody(request);
        if (!body) return json(400, { error: 'invalid_json' });
        const checked = validateCreate(body);
        if (!checked.ok) return json(400, { error: checked.error });
        if (list(userId).filter((c) => c.origin === 'stored').length >= CREDENTIALS_PER_USER_MAX) throw new CredentialError(409, 'credential_quota');
        const id = `cred_${randomBytes(12).toString('base64url')}`;
        const at = nowIso();
        const row: StoredCredential = {
          id,
          ownerHubUserId: userId,
          name: checked.input.name,
          kind: checked.input.kind,
          agents: checked.input.agents,
          status: 'active',
          disabledReason: null,
          envName: checked.input.envName,
          tail: checked.input.kind === 'native-login-json' ? '' : tailOf(checked.input.secret),
          settings: checked.input.settings,
          verification: { lastVerifiedAt: null, ok: null, error: null },
          revision: 1,
          createdAt: at,
          updatedAt: at,
          value: checked.input.secret,
          fingerprint: fingerprintOf(checked.input.secret),
        };
        stored.set(id, row);
        appendAudit(userId, 'credential_created', id, { ownerUserId: userId, kind: row.kind, agents: row.agents, tail: row.tail });
        return json(201, storedWire(row));
      }

      const credentialRoute = /^\/api\/v1\/me\/credentials\/([^/]+)(?:\/(verification|reveal|audit))?$/.exec(path);
      if (credentialRoute) {
        const id = decodeURIComponent(credentialRoute[1]!);
        const sub = credentialRoute[2] ?? null;
        if (!CREDENTIAL_ID_PATTERN.test(id)) return json(404, { error: 'credential_not_found' });
        const isLegacy = id.startsWith('legacy:');
        if (sub === null && method === 'PATCH') {
          const denied = requireControl();
          if (denied) return denied;
          const body = await readBody(request);
          if (!body) return json(400, { error: 'invalid_json' });
          if (isLegacy) throw new CredentialError(409, 'credential_read_only');
          const row = stored.get(id);
          if (!row || row.ownerHubUserId !== userId) throw new CredentialError(404, 'credential_not_found');
          if (body.name !== undefined && (typeof body.name !== 'string' || !body.name.trim() || body.name.trim().length > 80)) return json(400, { error: 'invalid_credential_name' });
          if (body.status !== undefined && body.status !== 'active' && body.status !== 'disabled') return json(400, { error: 'invalid_status' });
          const agents = body.agents === undefined ? undefined : validateAgents(body.agents);
          if (agents === null) return json(400, { error: 'invalid_agents' });
          const settings = body.settings === undefined ? undefined : validateSettings(body.settings);
          if (settings === null) return json(400, { error: 'invalid_settings' });
          if (body.secret !== undefined && (typeof body.secret !== 'string' || body.secret.length === 0)) return json(400, { error: 'invalid_secret_value' });
          const previousStatus = row.status;
          if (typeof body.name === 'string') row.name = body.name.trim();
          if (agents) row.agents = agents;
          if (settings) row.settings = settings;
          if (body.status === 'active' || body.status === 'disabled') {
            row.status = body.status;
            row.disabledReason = body.status === 'disabled' ? 'owner' : null;
          }
          if (typeof body.secret === 'string') {
            row.value = body.secret;
            row.fingerprint = fingerprintOf(body.secret);
            row.tail = row.kind === 'native-login-json' ? '' : tailOf(body.secret);
            row.revision += 1;
            appendAudit(userId, 'credential_rotated', id, { ownerUserId: userId, tail: row.tail, revision: row.revision });
          }
          if (row.status !== previousStatus) appendAudit(userId, row.status === 'disabled' ? 'credential_disabled' : 'credential_enabled', id, { ownerUserId: userId });
          row.updatedAt = nowIso();
          return json(200, storedWire(row));
        }
        if (sub === null && method === 'DELETE') {
          const denied = requireControl();
          if (denied) return denied;
          if (isLegacy) throw new CredentialError(409, 'credential_read_only');
          const row = stored.get(id);
          if (!row || row.ownerHubUserId !== userId) return json(404, { error: 'credential_not_found' });
          stored.delete(id);
          const removed = [...bindingRows.values()].filter((b) => b.credentialId === id);
          for (const b of removed) bindingRows.delete(b.id);
          appendAudit(userId, 'credential_deleted', id, { ownerUserId: userId, bindings: removed.map((b) => b.id) });
          for (const b of removed) appendAudit(userId, 'credential_unbound', id, { ownerUserId: userId, bindingId: b.id, scope: formatScope(b.scopeKind, b.scopeRef), runner: b.runner, reason: 'credential_deleted' });
          return noContent();
        }
        if (sub === 'verification' && method === 'PUT') {
          const denied = requireControl();
          if (denied) return denied;
          const body = await readBody(request);
          if (!body || typeof body.ok !== 'boolean') return json(400, { error: 'invalid_request' });
          const credential = describe(id);
          if (!credential || credential.ownerHubUserId !== userId) throw new CredentialError(404, 'credential_not_found');
          const models = Array.isArray(body.models) ? body.models.filter((m): m is string => typeof m === 'string' && m.length <= 128).slice(0, 200) : undefined;
          const verification = {
            lastVerifiedAt: nowIso(),
            ok: body.ok,
            error: body.ok ? null : (typeof body.error === 'string' ? body.error : 'verification failed').slice(0, 300),
            ...(models ? { models } : {}),
          };
          const row = stored.get(id);
          if (row) row.verification = verification;
          appendAudit(userId, 'credential_verified', id, { ownerUserId: userId, ok: verification.ok, persisted: Boolean(row) });
          return json(200, { verification, persisted: Boolean(row) });
        }
        if (sub === 'reveal' && method === 'POST') {
          const denied = requireRuntime();
          if (denied) return denied;
          const body = await readBody(request);
          const purpose = body ? deps.parseRunPurpose(body.purpose) : null;
          if (!purpose) return json(400, { error: 'invalid_request' });
          const credential = describe(id);
          if (!credential || credential.ownerHubUserId !== userId) throw new CredentialError(404, 'credential_not_found');
          const secret = secretOf(credential);
          if (!secret) throw new CredentialError(409, 'credential_unavailable');
          appendAudit(userId, 'credential_used', id, { ownerUserId: userId, purpose: 'verify', daemonInstanceId: purpose.daemonInstanceId, ...(purpose.agentId ? { runner: purpose.agentId } : {}) });
          return json(200, { credential, secret });
        }
        if (sub === 'audit' && method === 'GET') {
          const credential = describe(id);
          const recordedOwner = auditRows.find((row) => row.target === id && typeof row.details.ownerUserId === 'string')?.details.ownerUserId;
          if (!isAdmin(userId) && (credential?.ownerHubUserId ?? recordedOwner) !== userId) throw new CredentialError(404, 'credential_not_found');
          const limit = Math.max(1, Math.min(AUDIT_PAGE_MAX, Number(request.query.limit ?? 100) || 100));
          const entries = auditRows.filter((row) => row.target === id).slice(-limit).reverse()
            .map((row) => ({ id: row.id, at: row.at, action: row.action, actorUserId: row.actorUserId, details: row.details }));
          return json(200, { credentialId: id, entries });
        }
        return json(405, { error: 'method_not_allowed' });
      }

      // ---- bindings ----------------------------------------------------------------------
      if (path === '/api/v1/credential-bindings' && method === 'GET') {
        const scope = parseScope(request.query.scope);
        if (!scope) return json(400, { error: 'invalid_scope' });
        const workspaceId = request.query.workspaceId ?? null;
        if (scope.kind === 'project' && !isWorkspaceIdLike(workspaceId)) return json(400, { error: 'workspace_required' });
        const governing = scope.kind === 'workspace' ? scope.ref : scope.kind === 'project' ? workspaceId : null;
        if (scope.kind !== 'system' && !isAdmin(userId) && memberLevel(userId, governing) <= 0) throw new CredentialError(403, 'workspace_forbidden');
        let rows = bindingsAt(scope.kind, scope.ref);
        if (scope.kind === 'project') rows = rows.filter((row) => row.workspaceId === workspaceId);
        return json(200, { scope: request.query.scope, bindings: rows.map((row) => bindingWire(row, userId)), canBind: canBind(userId, scope, scope.kind === 'project' ? workspaceId : null) });
      }
      if (path === '/api/v1/credential-bindings' && method === 'PUT') {
        const denied = requireControl();
        if (denied) return denied;
        const body = await readBody(request);
        if (!body) return json(400, { error: 'invalid_json' });
        const scope = parseScope(body.scope);
        if (!scope) return json(400, { error: 'invalid_scope' });
        if (typeof body.runner !== 'string' || !RUNNER_PATTERN.test(body.runner)) return json(400, { error: 'invalid_runner' });
        if (typeof body.credentialId !== 'string' || !CREDENTIAL_ID_PATTERN.test(body.credentialId)) return json(404, { error: 'credential_not_found' });
        const requestedWorkspace = body.workspaceId ?? null;
        if (requestedWorkspace !== null && !isWorkspaceIdLike(requestedWorkspace)) return json(400, { error: 'workspace_required' });
        const modelMapping = validateModelMapping(body.modelMapping);
        if (modelMapping === 'invalid') return json(400, { error: 'invalid_model_mapping' });
        const credential = describe(body.credentialId);
        if (!credential || credential.ownerHubUserId !== userId) throw new CredentialError(404, 'credential_not_found');
        if (credential.status !== 'active') throw new CredentialError(409, 'credential_disabled');
        if (credential.origin === 'stored' && (credential.kind === 'native-api-key' || credential.kind === 'native-login-json') && !credential.agents.includes(body.runner)) {
          throw new CredentialError(400, 'runner_mismatch');
        }
        const workspaceId = scope.kind === 'workspace' ? scope.ref : scope.kind === 'project' ? (requestedWorkspace as string | null) : null;
        if (scope.kind === 'project' && !workspaceId) throw new CredentialError(400, 'workspace_required');
        if (!canBind(userId, scope, workspaceId)) throw new CredentialError(403, scope.kind === 'system' ? 'admin_required' : 'developer_required');
        const runner = body.runner;
        // Hub store parity: the newest (or re-bound) binding goes on top of its scope + runner.
        const siblings = bindingsAt(scope.kind, scope.ref, runner);
        const top = siblings.reduce((min, b) => Math.min(min, b.position), 0);
        const existing = siblings.find((row) => row.credentialId === credential.id);
        let row: FakeCredentialBinding;
        let created = false;
        if (existing) {
          existing.workspaceId = workspaceId;
          existing.modelMapping = modelMapping;
          if (siblings.length > 1) existing.position = top - 1;
          row = existing;
        } else {
          row = {
            id: `cbd_${randomBytes(12).toString('base64url')}`,
            scopeKind: scope.kind,
            scopeRef: scope.ref,
            workspaceId,
            runner,
            credentialId: credential.id,
            position: top - 1,
            createdBy: userId,
            createdAt: nowIso(),
            modelMapping,
          };
          bindingRows.set(row.id, row);
          created = true;
        }
        appendAudit(userId, 'credential_bound', credential.id, { ownerUserId: credential.ownerHubUserId, bindingId: row.id, scope: formatScope(scope.kind, scope.ref), workspaceId, runner, created, order: row.position });
        return json(created ? 201 : 200, { binding: bindingWire(row, userId), created });
      }
      const bindingRoute = /^\/api\/v1\/credential-bindings\/([^/]+)$/.exec(path);
      if (bindingRoute) {
        const row = bindingRows.get(decodeURIComponent(bindingRoute[1]!));
        const visible = row && (row.scopeKind === 'system' || isAdmin(userId) || memberLevel(userId, row.workspaceId) > 0) ? row : null;
        if (method === 'GET') {
          if (!visible) return json(404, { error: 'binding_not_found' });
          return json(200, { ...bindingWire(visible, userId), canEdit: canUnbind(userId, visible) });
        }
        if (method === 'PATCH') {
          const denied = requireControl();
          if (denied) return denied;
          const body = await readBody(request);
          if (!body) return json(400, { error: 'invalid_json' });
          const modelMapping = validateModelMapping(body.modelMapping);
          if (modelMapping === 'invalid') return json(400, { error: 'invalid_model_mapping' });
          if (!visible) throw new CredentialError(404, 'binding_not_found');
          if (!canUnbind(userId, visible)) throw new CredentialError(403, 'mapping_forbidden');
          visible.modelMapping = modelMapping;
          appendAudit(userId, 'credential_mapping_set', visible.credentialId, { bindingId: visible.id, scope: formatScope(visible.scopeKind, visible.scopeRef), runner: visible.runner, slots: modelMapping ? Object.keys(modelMapping) : [] });
          return json(200, { ...bindingWire(visible, userId), canEdit: true });
        }
        if (method === 'DELETE') {
          const denied = requireControl();
          if (denied) return denied;
          if (!row) return json(404, { error: 'binding_not_found' });
          if (!canUnbind(userId, row)) throw new CredentialError(403, 'unbind_forbidden');
          bindingRows.delete(row.id);
          const owner = describe(row.credentialId)?.ownerHubUserId ?? null;
          appendAudit(userId, 'credential_unbound', row.credentialId, { ownerUserId: owner, bindingId: row.id, scope: formatScope(row.scopeKind, row.scopeRef), workspaceId: row.workspaceId, runner: row.runner, createdBy: row.createdBy });
          return noContent();
        }
        return json(405, { error: 'method_not_allowed' });
      }

      // ---- route -------------------------------------------------------------------------
      if (path === '/api/v1/credential-route' && method === 'POST') {
        const body = await readBody(request);
        const routeRequest = body ? parseRouteRequest(body) : null;
        if (!body || !routeRequest) return json(400, { error: 'invalid_request' });
        const reveal = body.reveal === true;
        let purpose: RevealPurpose | null = null;
        if (reveal) {
          const denied = requireRuntime();
          if (denied) return denied;
          purpose = deps.parseRunPurpose(body.purpose);
          if (!purpose) return json(400, { error: 'invalid_request' });
        }
        return json(200, resolve(userId, routeRequest, reveal, purpose));
      }

      const revoked = /^\/api\/v1\/credentials\/([^/]+)\/revoked-running$/.exec(path);
      if (revoked && method === 'POST') {
        const denied = requireRuntime();
        if (denied) return denied;
        const credentialId = decodeURIComponent(revoked[1]!);
        const body = await readBody(request);
        if (!CREDENTIAL_ID_PATTERN.test(credentialId)) return json(404, { error: 'credential_not_found' });
        const routeReq = body && isRecord(body.route) ? parseRouteRequest(body.route) : null;
        const purpose = body ? deps.parseRunPurpose(body.purpose) : null;
        const runId = body && typeof body.runId === 'string' && /^[\x21-\x7e]{1,128}$/.test(body.runId) ? body.runId : purpose?.runId ?? null;
        const bindingId = body?.bindingId ?? null;
        if (!routeReq || !purpose || !runId || (bindingId !== null && (typeof bindingId !== 'string' || !BINDING_ID_PATTERN.test(bindingId)))) {
          return json(400, { error: 'invalid_request' });
        }
        let outcome: RouteOutcome;
        if (typeof bindingId === 'string') {
          const row = bindingRows.get(bindingId);
          outcome = !row || row.credentialId !== credentialId || row.runner !== routeReq.runner
            ? { ok: false, reason: 'binding_removed', layer: null }
            : checkBinding(userId, row.scopeKind, row, routeReq.runner);
        } else {
          outcome = decide(userId, { ...routeReq, explicitCredentialId: credentialId });
        }
        if (outcome.ok && outcome.credential.id === credentialId) return json(200, { revoked: false });
        const reason = outcome.ok ? 'route_changed' : outcome.reason;
        const ownerUserId = describe(credentialId)?.ownerHubUserId
          ?? auditRows.find((row) => row.target === credentialId && typeof row.details.ownerUserId === 'string')?.details.ownerUserId
          ?? null;
        appendAudit(userId, 'credential_revoked_running', credentialId, {
          ownerUserId, runId, runner: routeReq.runner, projectId: routeReq.projectId, workspaceId: routeReq.workspaceId,
          bindingId, reason, layer: outcome.layer, daemonInstanceId: purpose.daemonInstanceId,
        });
        return json(200, { revoked: true, reason });
      }
      // Login-file write-back of stored native-login-json credentials is not modelled.
      return json(404, { error: 'not_found' });
    } catch (error) {
      return caught(error);
    }
  }

  return {
    handle,
    audit: () => auditRows,
    credentialsOf: (memberId) => {
      const member = deps.members().find((m) => m.memberId === memberId);
      return member ? list(hubUserIdOf(member)) : [];
    },
    bindings: () => [...bindingRows.values()],
  };
}
