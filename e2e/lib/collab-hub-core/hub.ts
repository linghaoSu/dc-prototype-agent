// Framework-neutral hub: HTTP handlers, SSE fan-out, control operations.
//
// `createCollabHubCore` owns the state machine and produces `HubResponse`
// values from `HubRequest`s. It does not open sockets; adapters (node:http for
// e2e, a real server framework for tools/od-hub) translate to and from their
// own request/response types. The `/__e2e/*` control surface is included here
// for direct command-contract conformance. A real hub
// simply does not mount it.

import { mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';

import { createHash, randomBytes } from 'node:crypto';

import {
  NATIVE_HUB_INVOCATION_SOURCE_HEADER,
  NATIVE_HUB_WORKSPACE_HEADER,
  type NativeHubCapabilitiesResponse,
  type NativeHubCapability,
  type NativeHubFreshDirectoryResponse,
} from '@open-design/contracts';

import { handleCommand } from './commands.ts';
import { createFakeCredentials, type FakeCredentialAudit, type FakeCredentialBinding, type FakeCredentialWire } from './credentials.ts';
import { AUTH_CODE_TTL_MS, DEFAULT_USER_SETTINGS, InMemoryHubStore, hashAuthCode, type HubStore, type UserSettingsDoc } from './store.ts';
import type {
  ClientIdentity,
  CollabHubOptions,
  CommandLog,
  FakeCredentialFileRow,
  FakeMessageRow,
  HubEvent,
  HubMemberRole,
  HubRequest,
  HubResponse,
  LeaseRecord,
  RequestLog,
  StreamSink,
  WorkspaceDirectoryEvent,
  WorkspaceDirectoryItem,
} from './types.ts';

export const HUB_CAPABILITIES_STRICT = [
  'authoritative-project-presence-v1',
  'workspace-member-events-v1',
  'workspace-event-listener-status-v1',
  'workspace-directory-events-v1',
] as const;

export const HUB_CAPABILITIES_BASIC = [
  'authoritative-project-presence-v1',
  'workspace-directory-events-v1',
] as const;

export const STRICT_HEARTBEAT_INTERVAL_MS = 5_000;

/** Mirrors HUB_NATIVE_CAPABILITIES in tools/od-hub/src/shared/wire.ts (names typed by the contract). */
const NATIVE_HUB_CAPABILITIES: readonly NativeHubCapability[] = [
  'gitlab-authority-v1',
  'workspace-authority-fresh-v1',
  'user-settings-cas-v1',
  'user-secrets-v1',
  'resources-cas-v1',
  'collaboration-v1',
  'review-events-v1',
] as const;

type Subscriber = {
  sink: StreamSink;
  workspaceId: string;
  memberId: string;
  heartbeat: ReturnType<typeof setInterval> | null;
};

export type CollabHubCore = {
  readonly options: CollabHubOptions;
  readonly store: HubStore;
  readonly workspaceId: string;
  readonly commandLog: CommandLog[];
  /** F14h: recorded design-system version publishes. */
  readonly designSystemVersionPublishes: Array<{ resourceId: string; workspaceId: string; memberId: string; tag: string; commit: string; digest: string }>;
  readonly eventLog: HubEvent[];
  readonly requestLog: RequestLog[];
  /** Interpret one request. Never throws; internal errors become 500 JSON. */
  handleRequest: (request: HubRequest) => Promise<HubResponse>;
  /** Directory rows the authenticated account sees on `GET /api/v1/workspaces`. */
  directoryFor: (identity: ClientIdentity) => WorkspaceDirectoryItem[];
  emitEvent: (event: HubEvent) => void;
  setEventsAvailable: (memberId: string, available: boolean) => void;
  eventSubscriberCount: (memberId: string) => number;
  removeMember: (memberId: string) => void;
  setMemberRole: (memberId: string, role: HubMemberRole) => void;
  addWorkspace: (memberId: string, workspaceId: string, workspaceName: string) => void;
  // --- browser login (F10b/F10c) --------------------------------------------
  /** Allow `redirect_uri` origins at runtime (in addition to `options.auth`). */
  allowRedirectOrigin: (origin: string) => void;
  /** Identity the NEXT `/console/oauth/authorize` mints (one-shot). */
  loginAs: (memberId: string) => void;
  /** Every `{controlKey, runtimeKey}` the exchange endpoint handed out. */
  keysIssued: () => readonly { controlKey: string; runtimeKey: string; memberId: string }[];
  /** Revoke a control or runtime key hub-side (simulates `/me/keys` DELETE). */
  revokeKey: (key: string) => boolean;
  /** Toggle the hub's identity-source outage: `/api/v1/me` → 503. */
  setGitlabUnavailable: (on: boolean) => void;
  // --- F14a GitLab scope + consent ------------------------------------------------
  /** Overwrite the space-separated OAuth scope the fake reports for a member. */
  setGitLabScope: (memberId: string, scope: string) => void;
  /** Members that completed `/console/oauth/reconsent`, in order. */
  reconsentsFor: (memberId: string) => number;
  // --- F11ab user settings / secrets (F11c consumer) ---------------------------
  /** Set (or with `null`, delete) one secret for a member. Never logged. */
  setSecret: (memberId: string, name: string, value: string | null) => void;
  /** `POST /api/v1/me/secrets/reveal` → 503 while on. */
  setSecretsUnavailable: (on: boolean) => void;
  /** Replace a member's non-secret settings document. */
  putSettings: (memberId: string, settings: Partial<UserSettingsDoc>) => void;
  /** Reveal request-log entries for a member (names + purpose, never values). */
  revealsFor: (memberId: string) => RequestLog[];
  // --- F15 user login files ------------------------------------------------------
  /** Seed (or with `null`, delete) one login file for a member; revision 1 / bumped. Never logged. */
  setCredentialFile: (memberId: string, agent: string, fileKey: string, value: string | null, method?: 'oauth_file' | 'config') => void;
  /** Set/clear `disabledReason` on a seeded row (reveal → 409 credential_file_disabled). */
  setCredentialFileDisabled: (memberId: string, agent: string, fileKey: string, reason: 'owner_blocked' | 'owner_deleted' | 'unavailable' | null) => void;
  /** Stored rows (metadata + value) — test assertions only. */
  credentialFilesFor: (memberId: string) => Map<string, { value: string; method: string; revision: number; updatedBy: string }>;
  /** `POST /me/credential-files/reveal` request-log entries (agent + purpose, never bytes). */
  credentialFileRevealsFor: (memberId: string) => RequestLog[];
  /** odr_ `PUT /me/credential-files/:agent/:fileKey` entries (expectedRevision + outcome, never bytes). */
  credentialFileWriteBacksFor: (memberId: string) => RequestLog[];
  // --- F14b GitLab token lease + workspace settings + groups ----------------------
  /** Leases of `GITLAB_ACCESS_TOKEN` for a member: purpose/operation/tail — never the token value. */
  leasesFor: (memberId: string) => LeaseRecord[];
  /** Make the NEXT forced refresh for the member behave as "GitLab rejected the refresh": 401 + every key revoked. */
  hardRejectGitLab: (memberId: string) => void;
  /** `kind:'gitlab'` leases → 503 gitlab_unavailable while on. */
  setGitLabUnavailable: (on: boolean) => void;
  /** Override the per-user lease budgets (defaults 60/min, 10 per 2 s, 5 forced per 5 min). */
  setLeaseRateLimit: (perMin: number, burst: number, forcedPer5Min: number) => void;
  /** Current fake GitLab access token of a member (tests only; the token is `glpat-fake-<memberId>-<gen>`). */
  gitlabTokenFor: (memberId: string) => string;
  // --- F14f review events → message center ------------------------------------------
  /** Targeted message-center rows of a member, newest first (mirrors od-hub `messages`). */
  messagesFor: (memberId: string) => FakeMessageRow[];
  /** Stored merge policy rows (`workspaceId` → row) — what `PUT /workspaces/:id/settings` wrote. */
  workspaceSettingsFor: (workspaceId: string) => { mergePolicy: string; requiredApprovals: number; revision: number; updatedBy: string; updatedAt: string } | null;
  /** F14e: age every later presence heartbeat/list by `ms` so a lease expires without sleeping (the daemon's own clock is untouched). */
  advancePresenceClock: (ms: number) => void;
  // --- P1 credential scopes ---------------------------------------------------------
  /** `credential_*` audit rows, oldest first (mirrors the hub's audit log for credentials). */
  credentialAudit: () => readonly FakeCredentialAudit[];
  /** Credentials a member owns, as `GET /api/v1/me/credentials` lists them (no values). */
  credentialsOf: (memberId: string) => FakeCredentialWire[];
  /** Every credential binding row. */
  credentialBindings: () => readonly FakeCredentialBinding[];
  /** Adapter seam: the origin `LoginResult.apiUrl`/`linkUrl` should echo. */
  setHubUrl: (url: string) => void;
  /** Close every stream and remove materialized snapshots. */
  close: () => Promise<void>;
};

// F11ab secret-name grammar and reveal-body parser, mirrored from
// tools/od-hub/src/server/secret-names.ts (the fake must not import the hub;
// conformance.ts keeps them honest against the real implementation).
const FIXED_SECRET_NAMES = ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CODEX_API_KEY', 'GITLAB_ACCESS_TOKEN', 'OPENAI_API_KEY'] as const;
// F14b §3.1 lease grammar (mirrors secret-names.ts).
const GITLAB_ACCESS_TOKEN_NAME = 'GITLAB_ACCESS_TOKEN';
const GITLAB_OPERATIONS = new Set(['clone', 'fetch', 'push', 'publish', 'approve', 'merge', 'resolve', 'tag', 'pages', 'api', 'read']);
/** #27: mirrors the hub's `operation:'read'` claims (`targetRepositoryId|Path`, `verb`). */
const GITLAB_READ_VERBS = new Set(['resolve', 'refs', 'tree', 'read', 'clone', 'issue', 'mr']);
const READ_CLAIM_FIELDS = ['targetRepositoryId', 'targetRepositoryPath', 'verb'] as const;
const REPOSITORY_PATH_CLAIM = /^[A-Za-z0-9_][A-Za-z0-9_.-]*(?:\/[A-Za-z0-9_][A-Za-z0-9_.-]*)+$/;
const PROJECT_ID_PATTERN = /^[A-Za-z0-9._-]{1,128}$/;
const REF_PATTERN = /^[\x21-\x7e]{1,256}$/;
const TAIL_PATTERN = /^[A-Za-z0-9_-]{4}$/;
const WORKSPACE_MERGE_POLICIES = new Set(['direct_merge', 'requires_approval']);
// Mirrors WORKSPACE_ID_PATTERN in tools/od-hub/src/shared/wire.ts (conformance pins it).
const FAKE_WORKSPACE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const SECRET_ID_PATTERN = /^[a-z0-9-]{1,32}$/;
const MEDIA_PROVIDER_SETTING_KEYS = new Set(['baseUrl', 'model']);
const CREDENTIAL_PROPERTY = /(apiKey|api_key|secret|token|password|credential)/i;

/** Real-hub parity for `settings.mediaProviders` (F13a). `null` = accepted. */
function validateMediaProvidersInput(input: unknown): { error: string; path?: string } | null {
  if (input === undefined) return null;
  if (!input || typeof input !== 'object' || Array.isArray(input)) return { error: 'invalid_settings', path: 'mediaProviders' };
  for (const [providerId, raw] of Object.entries(input as Record<string, unknown>)) {
    const path = `mediaProviders.${providerId}`;
    if (!SECRET_ID_PATTERN.test(providerId)) return { error: 'invalid_settings', path };
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { error: 'invalid_settings', path };
    for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
      if (!MEDIA_PROVIDER_SETTING_KEYS.has(key)) {
        return CREDENTIAL_PROPERTY.test(key) ? { error: 'settings_contains_secret', path: `${path}.${key}` } : { error: 'invalid_settings', path: `${path}.${key}` };
      }
      if (typeof value !== 'string') return { error: 'invalid_settings', path: `${path}.${key}` };
    }
  }
  return null;
}
const REVEAL_PURPOSE_KINDS = new Set(['run', 'sync', 'routine', 'media', 'memory', 'gitlab']);
const PRINTABLE_128 = /^[\x21-\x7e]{1,128}$/;
const PRINTABLE_64 = /^[\x21-\x7e]{1,64}$/;
// Mirrors KEY_ID_PATTERN in tools/od-hub/src/server/http.ts.
const KEY_ID_PATTERN = /^key_[0-9a-f]{16}$/;

function isSecretName(raw: string): boolean {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > 64) return false;
  if ((FIXED_SECRET_NAMES as readonly string[]).includes(raw)) return true;
  const colon = raw.indexOf(':');
  if (colon === -1 || raw.indexOf(':', colon + 1) !== -1) return false;
  const prefix = raw.slice(0, colon + 1);
  const id = raw.slice(colon + 1);
  return (prefix === 'BYOK_API_KEY:' || prefix === 'MEDIA_API_KEY:') && SECRET_ID_PATTERN.test(id);
}

function tailOf(value: string): string {
  return value.length >= 8 ? value.slice(-4) : '';
}

type RevealPurpose = { kind: string; daemonInstanceId: string; runId?: string; agentId?: string; operation?: string; projectId?: string; ref?: string; rejectedTokenTail?: string };
type ParsedRevealBody =
  | { names: string[]; purpose: RevealPurpose }
  | { error: 'invalid_request' }
  | { error: 'invalid_secret_name'; names: string[] };

function parseRevealBody(body: { names?: unknown; purpose?: unknown }): ParsedRevealBody {
  const rawNames = body.names;
  if (!Array.isArray(rawNames) || rawNames.length < 1 || rawNames.length > 32) return { error: 'invalid_request' };
  if (!rawNames.every((name): name is string => typeof name === 'string')) return { error: 'invalid_request' };
  const names = [...new Set(rawNames)].sort();
  const offenders = names.filter((name) => !isSecretName(name));
  if (offenders.length > 0) return { error: 'invalid_secret_name', names: offenders };
  const rawPurpose = body.purpose;
  if (!rawPurpose || typeof rawPurpose !== 'object' || Array.isArray(rawPurpose)) return { error: 'invalid_request' };
  const p = rawPurpose as Record<string, unknown>;
  if (typeof p.kind !== 'string' || !REVEAL_PURPOSE_KINDS.has(p.kind)) return { error: 'invalid_request' };
  if (typeof p.daemonInstanceId !== 'string' || !PRINTABLE_128.test(p.daemonInstanceId)) return { error: 'invalid_request' };
  if (p.runId !== undefined && (typeof p.runId !== 'string' || !PRINTABLE_128.test(p.runId))) return { error: 'invalid_request' };
  if (p.agentId !== undefined && (typeof p.agentId !== 'string' || !PRINTABLE_64.test(p.agentId))) return { error: 'invalid_request' };
  const purpose: RevealPurpose = { kind: p.kind, daemonInstanceId: p.daemonInstanceId };
  if (typeof p.runId === 'string') purpose.runId = p.runId;
  if (typeof p.agentId === 'string') purpose.agentId = p.agentId;
  const leasesGitLab = names.includes(GITLAB_ACCESS_TOKEN_NAME);
  if (purpose.kind === 'gitlab') {
    if (!leasesGitLab) return { error: 'invalid_request' };
    if (typeof p.operation !== 'string' || !GITLAB_OPERATIONS.has(p.operation)) return { error: 'invalid_request' };
    purpose.operation = p.operation;
    if (p.projectId !== undefined) {
      if (typeof p.projectId !== 'string' || !PROJECT_ID_PATTERN.test(p.projectId)) return { error: 'invalid_request' };
      purpose.projectId = p.projectId;
    }
    if (p.ref !== undefined) {
      if (typeof p.ref !== 'string' || !REF_PATTERN.test(p.ref) || p.ref.includes('..') || p.ref.startsWith('-')) return { error: 'invalid_request' };
      purpose.ref = p.ref;
    }
    if (p.rejectedTokenTail !== undefined) {
      if (typeof p.rejectedTokenTail !== 'string' || !TAIL_PATTERN.test(p.rejectedTokenTail)) return { error: 'invalid_request' };
      purpose.rejectedTokenTail = p.rejectedTokenTail;
    }
    if (p.operation === 'read') {
      if (typeof p.verb !== 'string' || !GITLAB_READ_VERBS.has(p.verb)) return { error: 'invalid_request' };
      if (p.targetRepositoryId !== undefined && (typeof p.targetRepositoryId !== 'number' || !Number.isSafeInteger(p.targetRepositoryId) || p.targetRepositoryId <= 0)) return { error: 'invalid_request' };
      if (p.targetRepositoryPath !== undefined && (typeof p.targetRepositoryPath !== 'string' || p.targetRepositoryPath.length > 256 || !REPOSITORY_PATH_CLAIM.test(p.targetRepositoryPath) || p.targetRepositoryPath.split('/').includes('..'))) return { error: 'invalid_request' };
      if (p.verb !== 'resolve' && p.targetRepositoryId === undefined && p.targetRepositoryPath === undefined) return { error: 'invalid_request' };
      for (const field of READ_CLAIM_FIELDS) if (p[field] !== undefined) (purpose as Record<string, unknown>)[field] = p[field];
    } else if (READ_CLAIM_FIELDS.some((field) => p[field] !== undefined)) {
      return { error: 'invalid_request' };
    }
  } else {
    if (leasesGitLab) return { error: 'invalid_request' };
    if (p.operation !== undefined || p.projectId !== undefined || p.ref !== undefined || p.rejectedTokenTail !== undefined) return { error: 'invalid_request' };
    if (READ_CLAIM_FIELDS.some((field) => p[field] !== undefined)) return { error: 'invalid_request' };
  }
  return { names, purpose };
}

/** F15: purpose object alone (credential-file reveal / write-back); mirrors hub `parseRunPurpose`. */
function parseRunPurpose(rawPurpose: unknown): RevealPurpose | null {
  if (!rawPurpose || typeof rawPurpose !== 'object' || Array.isArray(rawPurpose)) return null;
  const p = rawPurpose as Record<string, unknown>;
  if (typeof p.kind !== 'string' || !REVEAL_PURPOSE_KINDS.has(p.kind) || p.kind === 'gitlab') return null;
  if (typeof p.daemonInstanceId !== 'string' || !PRINTABLE_128.test(p.daemonInstanceId)) return null;
  if (p.runId !== undefined && (typeof p.runId !== 'string' || !PRINTABLE_128.test(p.runId))) return null;
  if (p.agentId !== undefined && (typeof p.agentId !== 'string' || !PRINTABLE_64.test(p.agentId))) return null;
  if (p.operation !== undefined || p.projectId !== undefined || p.ref !== undefined || p.rejectedTokenTail !== undefined) return null;
  const purpose: RevealPurpose = { kind: p.kind, daemonInstanceId: p.daemonInstanceId };
  if (typeof p.runId === 'string') purpose.runId = p.runId;
  if (typeof p.agentId === 'string') purpose.agentId = p.agentId;
  return purpose;
}

const AUTH_STATE_RE = /^[\x21-\x7e]{1,256}$/;
const AUTH_SECRET_RE = /^[A-Za-z0-9_-]{43}$/;
const CODE_VERIFIER_RE = /^[A-Za-z0-9._~-]{43,128}$/;

export async function createCollabHubCore(
  options: CollabHubOptions,
  store: HubStore = new InMemoryHubStore({
    workspaceId: options.workspaceId,
    clients: options.clients,
    ...(options.presenceTtlMs === undefined ? {} : { presenceTtlMs: options.presenceTtlMs }),
  }),
): Promise<CollabHubCore> {
  const resourcesRoot = join(options.root, 'resources');
  await mkdir(resourcesRoot, { recursive: true });

  const subscribers = new Set<Subscriber>();
  const blockedEventMembers = new Set<string>();
  const commandLog: CommandLog[] = [];
  /** F14h: every `POST /resources/design_system/:id/versions` (tag facts only, never a token). */
  const designSystemVersionPublishes: Array<{ resourceId: string; workspaceId: string; memberId: string; tag: string; commit: string; digest: string }> = [];
  const eventLog: HubEvent[] = [];
  const requestLog: RequestLog[] = [];
  const allowedRedirectOrigins = new Set(options.auth?.allowedRedirectOrigins ?? []);
  let nextLoginIdentity: string | null = null;
  // `apiUrl`/`linkUrl` in LoginResult echo the hub's own origin; the adapter
  // tells the core its listening URL once it knows it.
  const hubUrlRef = { value: options.hubUrl ?? 'http://127.0.0.1' };
  let presenceClockOffsetMs = 0;
  // Mirrored from tools/od-hub/src/server/auth-service.ts (the fake must not import the hub).
  const DEVICE_SCOPE = 'read_user api write_repository';
  const gitlabScopes = new Map<string, string>();
  const reconsents = new Map<string, number>();
  const scopeList = (scope: string) => [...new Set(scope.split(/\s+/).filter(Boolean))].sort();
  const scopeSufficient = (scope: string) => {
    const granted = new Set(scopeList(scope));
    return granted.has('api') && granted.has('write_repository');
  };
  function gitlabFor(identity: ClientIdentity) {
    const scope = gitlabScopes.get(identity.memberId) ?? identity.gitlab?.scope ?? DEVICE_SCOPE;
    const id = identity.gitlab?.id ?? (Number.parseInt(identity.memberId.replace(/\D+/g, ''), 10) || 0) + 1000;
    return {
      url: options.auth?.gitlabUrl ?? hubUrlRef.value,
      pagesUrl: options.auth?.gitlabPagesUrl ?? null,
      id,
      username: identity.gitlab?.username ?? identity.memberId,
      scope: scopeList(scope),
      scopeSufficient: scopeSufficient(scope),
    };
  }

  // F14b — token lease state (mirrors gitlab-token-lease.ts + gitlab-lease-limiter.ts).
  const gitlabTokenGen = new Map<string, number>();
  const hardRejectNext = new Set<string>();
  let gitlabUnavailable = false;
  let leaseRate = { perMin: 60, burst: 10, forcedPer5Min: 5 };
  const leaseBudgets = new Map<string, { leases: number[]; forced: number[] }>();
  const leaseLog: LeaseRecord[] = [];
  const gitlabTokenFor = (memberId: string): string => `glpat-fake-${memberId}-${String(gitlabTokenGen.get(memberId) ?? 1).padStart(4, '0')}`;
  const takeLease = (memberId: string, forced: boolean): { ok: true } | { ok: false; retryAfterSec: number } => {
    const nowMs = Date.now();
    const budget = leaseBudgets.get(memberId) ?? { leases: [], forced: [] };
    budget.leases = budget.leases.filter((t) => nowMs - t < 60_000);
    budget.forced = budget.forced.filter((t) => nowMs - t < 5 * 60_000);
    leaseBudgets.set(memberId, budget);
    let retry: number | null = null;
    if (budget.leases.length >= leaseRate.perMin) retry = 60;
    if (budget.leases.filter((t) => nowMs - t < 2_000).length >= leaseRate.burst) retry = Math.max(retry ?? 0, 2);
    if (forced && budget.forced.length >= leaseRate.forcedPer5Min) retry = Math.max(retry ?? 0, 300);
    if (retry !== null) return { ok: false, retryAfterSec: retry };
    budget.leases.push(nowMs);
    if (forced) budget.forced.push(nowMs);
    return { ok: true };
  };
  // F14b — workspace settings (merge policy) rows: workspaceId → row.
  const workspaceSettingsRows = new Map<string, { mergePolicy: string; requiredApprovals: number; revision: number; updatedBy: string; updatedAt: string }>();
  const adminMemberIds = new Set(options.adminMemberIds ?? []);
  // P1 credential scopes: roles come from this fake's directory rows, admins from `adminMemberIds`.
  const credentials = createFakeCredentials({
    members: () => store.members(),
    accessLevel: (identity, workspaceId) =>
      directoryFor(identity).find((row) => row.workspaceId === workspaceId && row.memberStatus === 'active')?.gitlabAccessLevel ?? 0,
    isAdminMember: (memberId) => adminMemberIds.has(memberId),
    secretsOf: (memberId) => store.userSecrets.get(memberId),
    parseRunPurpose,
  });
  const isPersonalWorkspaceId = (identity: ClientIdentity | null, workspaceId: string): boolean =>
    /^u/.test(workspaceId) && (!identity || workspaceId === (identity.personalWorkspaceId ?? personalWorkspaceId(identity.memberId)) || /^u\d+$/.test(workspaceId));
  const effectiveWorkspaceSettings = (workspaceId: string, personal: boolean) => {
    if (personal) return { mergePolicy: 'direct_merge', requiredApprovals: 0, revision: 0, updatedAt: null, updatedBy: null, source: 'personal' as const };
    const row = workspaceSettingsRows.get(workspaceId);
    if (!row) return { mergePolicy: 'requires_approval', requiredApprovals: 1, revision: 0, updatedAt: null, updatedBy: null, source: 'default' as const };
    return { mergePolicy: row.mergePolicy, requiredApprovals: row.mergePolicy === 'direct_merge' ? 0 : row.requiredApprovals, revision: row.revision, updatedAt: row.updatedAt, updatedBy: row.updatedBy, source: 'stored' as const };
  };
  /** Membership + role of a member in a workspace id the fake knows about (main workspace, added workspaces, personal). */
  const membershipOf = (identity: ClientIdentity, workspaceId: string): { role: HubMemberRole; personal: boolean } | null => {
    if (workspaceId === (identity.personalWorkspaceId ?? personalWorkspaceId(identity.memberId))) return { role: 'owner', personal: true };
    if (workspaceId === options.workspaceId && !store.isRemoved(identity.memberId)) return { role: identity.role, personal: false };
    if (store.addedWorkspaces(identity.memberId).some((w) => w.workspaceId === workspaceId)) return { role: 'owner', personal: false };
    return null;
  };

  const closeSubscriber = (subscriber: Subscriber): void => {
    if (subscriber.heartbeat) clearInterval(subscriber.heartbeat);
    subscriber.heartbeat = null;
    subscribers.delete(subscriber);
    subscriber.sink.end();
  };

  function emit(event: HubEvent): void {
    eventLog.push(event);
    store.noteEvent(event);
    const frame = sseFrame('workspace-event', event);
    for (const subscriber of subscribers) {
      if (subscriber.workspaceId === event.workspaceId) subscriber.sink.write(frame);
    }
  }

  function emitDirectory(memberId: string, event: WorkspaceDirectoryEvent): void {
    const frame = sseFrame('workspace-directory-changed', event);
    for (const subscriber of subscribers) {
      if (subscriber.memberId === memberId) subscriber.sink.write(frame);
    }
  }

  function directoryFor(identity: ClientIdentity): WorkspaceDirectoryItem[] {
    // This is a membership directory for the authenticated app user, not a
    // workspace roster. Two clients in the same workspace each receive their
    // own one membership row.
    return [
      ...(store.isRemoved(identity.memberId)
        ? [personalWorkspaceDirectoryItem(identity)]
        : options.includePersonalWorkspace
          ? [personalWorkspaceDirectoryItem(identity), workspaceDirectoryItem(options, identity)]
          : [workspaceDirectoryItem(options, identity)]),
      ...store.addedWorkspaces(identity.memberId).map(addedWorkspaceDirectoryItem),
    ];
  }

  function openEventStream(identity: ClientIdentity, workspaceId: string): HubResponse {
    return {
      kind: 'stream',
      status: 200,
      headers: {
        'cache-control': 'no-cache',
        connection: 'keep-alive',
        'content-type': 'text/event-stream; charset=utf-8',
      },
      open: (sink) => {
        const subscriber: Subscriber = {
          sink,
          workspaceId,
          memberId: identity.memberId,
          heartbeat: null,
        };
        subscribers.add(subscriber);
        const listenerStatus = {
          listenerEpoch: `fake-hub-${identity.memberId}`,
          listenerHealth: 'healthy',
          sourceGap: false,
        } as const;
        sink.write(sseFrame('ready', {
          workspaceId,
          capabilities: options.strictAuthorityEvents
            ? [...HUB_CAPABILITIES_STRICT]
            : [...HUB_CAPABILITIES_BASIC],
          ...(options.strictAuthorityEvents ? listenerStatus : {}),
        }));
        if (options.strictAuthorityEvents) {
          const writeHeartbeat = () => {
            if (!subscribers.has(subscriber)) return;
            sink.write(sseFrame('heartbeat', listenerStatus));
          };
          // `ready` is deliberately not sufficient for authority health. The
          // immediate post-ready heartbeat proves the producer listener has
          // crossed its membership revalidation boundary.
          writeHeartbeat();
          subscriber.heartbeat = setInterval(writeHeartbeat, STRICT_HEARTBEAT_INTERVAL_MS);
          subscriber.heartbeat.unref?.();
        }
        sink.onClose(() => {
          if (subscribers.has(subscriber)) closeSubscriber(subscriber);
        });
      },
    };
  }

  function setSecret(memberId: string, name: string, value: string | null): void {
    const secrets = store.userSecrets.get(memberId) ?? new Map<string, string>();
    if (value === null) secrets.delete(name);
    else secrets.set(name, value);
    store.userSecrets.set(memberId, secrets);
  }

  // F15 — the fixed pair table, mirrored from tools/od-hub/src/server/credential-file-names.ts.
  const CREDENTIAL_FILE_TABLE: ReadonlyArray<{ agent: string; fileKey: string; method: 'oauth_file' | 'config' }> = [
    { agent: 'codex', fileKey: 'auth.json', method: 'oauth_file' },
    { agent: 'claude', fileKey: '.credentials.json', method: 'oauth_file' },
    { agent: 'cursor-agent', fileKey: 'auth.json', method: 'oauth_file' },
  ];
  const CREDENTIAL_FILE_MAX_BYTES = 65536;
  const CREDENTIAL_FILE_MAX_ROWS = 8;
  const fingerprintOf = (value: string) => createHash('sha256').update(value, 'utf8').digest('hex');
  const credentialFileMetaWire = (agent: string, fileKey: string, row: FakeCredentialFileRow) => ({
    agent, fileKey, method: row.method, bytes: Buffer.byteLength(row.value, 'utf8'), fingerprintTail: row.fingerprint.slice(-4),
    revision: row.revision, updatedAt: row.updatedAt, updatedBy: row.updatedBy, disabledReason: row.disabledReason,
  });

  function setCredentialFile(memberId: string, agent: string, fileKey: string, value: string | null, method?: 'oauth_file' | 'config', updatedBy: 'control' | 'run' = 'control'): FakeCredentialFileRow | null {
    const rows = store.userCredentialFiles.get(memberId) ?? new Map<string, FakeCredentialFileRow>();
    const key = `${agent}/${fileKey}`;
    if (value === null) {
      rows.delete(key);
      store.userCredentialFiles.set(memberId, rows);
      return null;
    }
    const spec = CREDENTIAL_FILE_TABLE.find((r) => r.agent === agent && r.fileKey === fileKey);
    const existing = rows.get(key);
    const row: FakeCredentialFileRow = {
      value, method: method ?? spec?.method ?? 'oauth_file', fingerprint: fingerprintOf(value), revision: (existing?.revision ?? 0) + 1,
      updatedBy, updatedAt: new Date().toISOString(), disabledReason: existing?.disabledReason ?? null,
    };
    rows.set(key, row);
    store.userCredentialFiles.set(memberId, rows);
    return row;
  }

  function putSettings(memberId: string, settings: Partial<UserSettingsDoc>): { revision: number; updatedAt: string } {
    store.userSettings.set(memberId, { ...DEFAULT_USER_SETTINGS, ...settings, schemaVersion: 1 });
    const revision = (store.userSettingsRevision.get(memberId) ?? 0) + 1;
    const updatedAt = new Date().toISOString();
    store.userSettingsRevision.set(memberId, revision);
    store.userSettingsUpdatedAt.set(memberId, updatedAt);
    return { revision, updatedAt };
  }

  function settingsSnapshotFor(memberId: string): Record<string, unknown> {
    const secrets = store.userSecrets.get(memberId) ?? new Map<string, string>();
    return {
      settings: store.userSettings.get(memberId) ?? DEFAULT_USER_SETTINGS,
      revision: store.userSettingsRevision.get(memberId) ?? 0,
      updatedAt: store.userSettingsUpdatedAt.get(memberId) ?? null,
      secrets: [...secrets.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([name, value]) => ({ name, tail: tailOf(value) })),
      catalog: { fixed: [...FIXED_SECRET_NAMES], prefixes: ['BYOK_API_KEY:', 'MEDIA_API_KEY:'], idPattern: SECRET_ID_PATTERN.source },
      credentialFiles: [...(store.userCredentialFiles.get(memberId) ?? new Map<string, FakeCredentialFileRow>()).entries()]
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([key, row]) => {
          const slash = key.indexOf('/');
          return credentialFileMetaWire(key.slice(0, slash), key.slice(slash + 1), row);
        }),
    };
  }

  // F14f — review events → targeted message-center rows (mirrors tools/od-hub review-events-service.ts).
  const REVIEW_EVENT_KINDS = new Set(['opened', 'updated', 'approved', 'changes_requested', 'merged']);
  const REVIEW_MESSAGE_DEDUPE_MS = 60_000;
  const messages: FakeMessageRow[] = [];
  const messagesFor = (memberId: string): FakeMessageRow[] =>
    messages.filter((m) => m.memberId === memberId).sort((a, b) => (a.publishedAt < b.publishedAt ? 1 : a.publishedAt > b.publishedAt ? -1 : a.id < b.id ? 1 : -1)).map((m) => ({ ...m }));
  const messageToWire = (m: FakeMessageRow) => ({
    id: m.id, messageKey: m.messageKey, audienceType: 'targeted', typeName: m.typeName, title: m.title, body: m.body,
    ctaLabel: m.ctaLabel, ctaUrl: m.ctaUrl, publishedAt: m.publishedAt, readAt: m.readAt, ...(m.payload ? { payload: m.payload } : {}),
  });
  const reviewMessageText = (kind: string, actorName: string, projectName: string, lineTitle: string) => {
    switch (kind) {
      case 'opened': return { title: `${actorName} sent work for review`, body: `${lineTitle} in ${projectName} is waiting for a review.`, ctaLabel: 'Review' };
      case 'updated': return { title: `${actorName} updated a review`, body: `${lineTitle} in ${projectName} changed since you looked.`, ctaLabel: 'Review' };
      case 'approved': return { title: `${actorName} approved your work`, body: `${lineTitle} in ${projectName} was approved.`, ctaLabel: 'Open review' };
      case 'changes_requested': return { title: `${actorName} asked for changes`, body: `${lineTitle} in ${projectName} needs changes before it can be published.`, ctaLabel: 'Open review' };
      default: return { title: `${actorName} published your work`, body: `${lineTitle} is now the team version of ${projectName}.`, ctaLabel: 'Open team version' };
    }
  };

  async function handleRequest(request: HubRequest): Promise<HubResponse> {
    try {
      const bearerKey = bearerFrom(request.headers.authorization);
      const identity = bearerKey ? store.identityForControlKey(bearerKey) : null;
      // F11c: an odr_ runtime key names a member too (for settings/reveal).
      const runtimeIdentity = bearerKey && store.isRuntimeKey(bearerKey) ? store.identityForRuntimeKey(bearerKey) : null;
      const workspaceId = request.headers[NATIVE_HUB_WORKSPACE_HEADER] || options.workspaceId;
      const logEntry: RequestLog = {
        method: request.method,
        path: request.path,
        memberId: identity?.memberId ?? runtimeIdentity?.memberId ?? null,
        workspaceId,
        authorizationKeyTail: bearerKey ? bearerKey.slice(-4) : null,
      };
      requestLog.push(logEntry);
      const credentialResponse = await credentials.handle(request, { control: identity, runtime: runtimeIdentity, bearer: bearerKey });
      if (credentialResponse) return credentialResponse;

      if (request.method === 'POST' && request.path === '/api/v1/me/feishu/bot/notify' && options.feishuBotNotify) {
        if (!identity) return json(runtimeIdentity ? 403 : 401, { error: 'control_key_required' });
        const result = options.feishuBotNotify(await readJson(request));
        return json(result.status, result.body);
      }

      // --- browser login / daemon auth (F10b wire contract) --------------------
      if (request.path === '/healthz' && request.method === 'GET') {
        return json(200, { ok: true });
      }
      // Native protocol discovery (tools/od-hub `GET /api/v1/capabilities`): a
      // multi-user daemon refuses a hub that does not advertise these at boot.
      if (request.path === '/api/v1/capabilities' && request.method === 'GET') {
        return json(200, {
          schemaVersion: 1,
          protocol: 'design-loom-hub',
          capabilities: [...NATIVE_HUB_CAPABILITIES],
          workspaceHeader: NATIVE_HUB_WORKSPACE_HEADER,
          invocationSourceHeader: NATIVE_HUB_INVOCATION_SOURCE_HEADER,
          authentication: { gitlab: Boolean(options.auth), controlKeys: true },
        } satisfies NativeHubCapabilitiesResponse);
      }
      if (request.path === '/__e2e/auth/next-login' && request.method === 'POST') {
        const body = await readJson(request) as { memberId?: unknown };
        if (typeof body.memberId !== 'string' || !store.hasMember(body.memberId)) {
          return json(400, { error: 'invalid_member' });
        }
        nextLoginIdentity = body.memberId;
        return json(200, { ok: true });
      }
      if (request.path === '/__e2e/auth/revoke' && request.method === 'POST') {
        const body = await readJson(request) as { key?: unknown };
        if (typeof body.key !== 'string') return json(400, { error: 'invalid_key' });
        return json(200, { ok: true, revoked: store.revokeKey(body.key) });
      }
      if (request.path === '/__e2e/auth/gitlab-unavailable' && request.method === 'POST') {
        const body = await readJson(request) as { on?: unknown };
        if (typeof body.on !== 'boolean') return json(400, { error: 'invalid_flag' });
        store.gitlabUnavailable = body.on;
        return json(200, { ok: true });
      }
      if (request.path === '/console/oauth/authorize' && request.method === 'GET') {
        if (!options.auth) return json(501, { error: 'not_supported' });
        const redirectRaw = request.query.redirect_uri ?? '';
        let redirect: URL;
        try {
          redirect = new URL(redirectRaw);
        } catch {
          return json(400, { error: 'invalid_request' });
        }
        if (
          redirectRaw.length > 1024
          || (redirect.protocol !== 'http:' && redirect.protocol !== 'https:')
          || redirect.username || redirect.password || redirect.hash || redirect.search
          || !redirect.pathname || redirect.pathname.split('/').includes('..')
        ) {
          return json(400, { error: 'invalid_request' });
        }
        if (!allowedRedirectOrigins.has(redirect.origin)) {
          return json(403, { error: 'redirect_not_allowed' });
        }
        const state = request.query.state ?? '';
        if (!AUTH_STATE_RE.test(state)) return json(400, { error: 'invalid_state' });
        const challenge = request.query.code_challenge ?? '';
        const method = request.query.code_challenge_method;
        if (!AUTH_SECRET_RE.test(challenge) || (method !== undefined && method !== 'S256')) {
          return json(400, { error: 'invalid_code_challenge' });
        }
        const memberId = request.query.__e2e_login_as ?? nextLoginIdentity ?? options.auth.defaultLoginIdentity ?? null;
        nextLoginIdentity = null;
        if (!memberId || !store.hasMember(memberId)) return json(403, { error: 'gitlab_access_denied' });
        const code = randomBytes(32).toString('base64url');
        store.pendingCodes.set(hashAuthCode(code), {
          challenge,
          memberId,
          redirectUri: redirect.href,
          expiresAt: Date.now() + AUTH_CODE_TTL_MS,
          consumedAt: null,
        });
        const location = new URL(redirect.href);
        location.searchParams.set('code', code);
        location.searchParams.set('state', state);
        return {
          kind: 'redirect',
          status: 302,
          location: location.toString(),
          headers: { 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' },
        };
      }
      if (request.path === '/api/v1/auth/browser/exchange' && request.method === 'POST') {
        if (!options.auth) return json(501, { error: 'not_supported' });
        let body: { code?: unknown; code_verifier?: unknown; redirect_uri?: unknown };
        try {
          body = await readJson(request) as typeof body;
        } catch {
          return json(400, { error: 'invalid_json' });
        }
        const code = typeof body.code === 'string' ? body.code : '';
        const verifier = typeof body.code_verifier === 'string' ? body.code_verifier : '';
        if (
          !AUTH_SECRET_RE.test(code)
          || !CODE_VERIFIER_RE.test(verifier)
          || (body.redirect_uri !== undefined && (typeof body.redirect_uri !== 'string' || body.redirect_uri.length > 1024))
        ) {
          return json(400, { error: 'invalid_request' });
        }
        const entry = store.pendingCodes.get(hashAuthCode(code));
        if (!entry) return json(400, { error: 'invalid_grant' });
        if (entry.consumedAt !== null) return json(410, { error: 'code_consumed' });
        // Burn on first touch: any later attempt is `code_consumed`, even a mismatch.
        entry.consumedAt = Date.now();
        if (entry.expiresAt < Date.now()) return json(400, { error: 'invalid_grant' });
        if (typeof body.redirect_uri === 'string' && body.redirect_uri !== entry.redirectUri) {
          return json(400, { error: 'invalid_grant' });
        }
        if (pkceChallengeOf(verifier) !== entry.challenge) return json(400, { error: 'invalid_grant' });
        const pair = store.issueKeyPair(entry.memberId);
        const member = store.members().find((client) => client.memberId === entry.memberId)!;
        return json(200, {
          controlKey: pair.controlKey,
          runtimeKey: pair.runtimeKey,
          apiUrl: hubUrlRef.value,
          linkUrl: hubUrlRef.value,
          user: userFor(member),
        }, { 'cache-control': 'no-store' });
      }
      if (request.path === '/api/v1/me' && request.method === 'GET') {
        if (store.gitlabUnavailable) return json(503, { error: 'gitlab_unavailable' });
        // Either key kind (real hub parity: `runtimeMe` reads it with the odr_ key).
        const caller = identity ?? runtimeIdentity;
        if (!bearerKey || !caller) return json(401, { error: 'invalid_api_key' });
        // `admin`: the caller's own HUB_ADMIN_USERS standing (system credential bindings).
        return json(200, { user: userFor(caller), admin: adminMemberIds.has(caller.memberId), ...(options.auth ? { gitlab: gitlabFor(caller) } : {}) }, { 'cache-control': 'no-store' });
      }
      // F14a reconsent: the control key asks for a consent URL on the hub; the
      // browser GET widens the member's scope and lands on `redirect_uri`.
      if (request.path === '/api/v1/auth/reconsent' && request.method === 'POST') {
        if (!options.auth) return json(501, { error: 'not_supported' });
        if (!bearerKey || (!identity && !runtimeIdentity)) return json(401, { error: 'invalid_api_key' });
        if (store.isRuntimeKey(bearerKey) || !identity) return json(403, { error: 'control_key_required' });
        let body: { redirect_uri?: unknown };
        try {
          body = await readJson(request) as typeof body;
        } catch {
          return json(400, { error: 'invalid_json' });
        }
        const redirectRaw = typeof body.redirect_uri === 'string' ? body.redirect_uri : '';
        let redirect: URL;
        try {
          redirect = new URL(redirectRaw);
        } catch {
          return json(400, { error: 'invalid_request' });
        }
        if (redirect.search || redirect.hash || redirect.username || redirect.password) return json(400, { error: 'invalid_request' });
        if (!allowedRedirectOrigins.has(redirect.origin)) return json(403, { error: 'redirect_not_allowed' });
        const rc = `${identity.memberId}:${randomBytes(8).toString('hex')}:${Buffer.from(redirect.href).toString('base64url')}`;
        return json(200, { authorizationUrl: `${hubUrlRef.value}/console/oauth/reconsent?rc=${encodeURIComponent(rc)}`, scope: DEVICE_SCOPE.split(' ') }, { 'cache-control': 'no-store' });
      }
      if (request.path === '/console/oauth/reconsent' && request.method === 'GET') {
        if (!options.auth) return json(501, { error: 'not_supported' });
        const [memberId, , redirectB64] = (request.query.rc ?? '').split(':');
        if (!memberId || !redirectB64 || !store.hasMember(memberId)) return json(400, { error: 'reconsent_invalid' });
        const redirectUri = Buffer.from(redirectB64, 'base64url').toString('utf8');
        const deny = request.query.__e2e_deny === '1';
        if (!deny) {
          gitlabScopes.set(memberId, DEVICE_SCOPE);
          reconsents.set(memberId, (reconsents.get(memberId) ?? 0) + 1);
        }
        const location = new URL(redirectUri);
        location.searchParams.set('reconsent', deny ? 'error' : 'ok');
        return { kind: 'redirect', status: 302, location: location.toString(), headers: { 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' } };
      }
      if (request.path === '/api/v1/auth/revoke' && request.method === 'POST') {
        if (!bearerKey) return json(401, { error: 'invalid_api_key' });
        store.revokeKey(bearerKey);
        return json(200, { ok: true });
      }

      // --- e2e control plane --------------------------------------------------
      if (request.path === '/__e2e/stats' && request.method === 'GET') {
        return json(200, {
          commands: commandLog,
          events: eventLog,
          requests: requestLog,
          subscribers: [...subscribers].map((subscriber) => ({
            memberId: subscriber.memberId,
            workspaceId: subscriber.workspaceId,
          })),
        });
      }
      // F14h §2.4 — a design system in GitLab tells the hub its version-tag facts; the hub relays
      // `design-system-version-published` (plus the generic index change) to the workspace.
      const dsVersionsRoute = /^\/api\/v1\/resources\/design_system\/([^/]+)\/versions$/u.exec(request.path);
      if (dsVersionsRoute && request.method === 'POST') {
        if (!identity) return json(401, { error: 'unauthorized' });
        const body = await readJson(request) as { gitlab?: { tag?: unknown; commit?: unknown; digest?: unknown }; metadata?: { version?: unknown } };
        const resourceId = decodeURIComponent(dsVersionsRoute[1]!);
        const g = body.gitlab;
        const tag = typeof g?.tag === 'string' ? g.tag : '';
        const commit = typeof g?.commit === 'string' ? g.commit : '';
        const digest = typeof g?.digest === 'string' ? g.digest : '';
        if (g !== undefined && (!/^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/u.test(tag) || !/^[0-9a-f]{40}$/u.test(commit) || !/^sha256:[0-9a-f]{64}$/u.test(digest))) {
          return json(400, { error: 'invalid_gitlab_version' });
        }
        const previous = store.getResource(workspaceId, resourceId);
        const version = (previous?.version ?? 0) + 1;
        designSystemVersionPublishes.push({ resourceId, workspaceId, memberId: identity.memberId, tag, commit, digest });
        emit({ type: 'team-resources-changed', workspaceId, resourceId, resourceKind: 'design_system', resourceStatus: 'shared', version });
        if (g !== undefined) emit({ type: 'design-system-version-published', workspaceId, resourceId, version: tag.slice(1), tag, commit, digest, publishedBy: { memberId: identity.memberId, userId: identity.userId ?? `user-${identity.memberId}` } });
        return json(201, { version, versionId: `v${version}`, manifestDigest: digest || 'sha256:' + '0'.repeat(64), entryCount: 0, ownerMemberId: identity.memberId });
      }
      if (request.path === '/__e2e/event' && request.method === 'POST') {
        emit(await readJson(request) as HubEvent);
        return json(200, { ok: true });
      }
      if (request.path === '/__e2e/events-available' && request.method === 'POST') {
        const body = await readJson(request) as { available?: unknown; memberId?: unknown };
        const memberId = typeof body.memberId === 'string' ? body.memberId.trim() : '';
        if (!memberId || typeof body.available !== 'boolean') {
          return json(400, { error: 'invalid_events_available_input' });
        }
        setEventsAvailable(memberId, body.available);
        return json(200, { ok: true });
      }
      if (request.path === '/__e2e/command' && request.method === 'POST') {
        if (!identity) return json(401, { error: 'unauthorized' });
        if (store.isRemoved(identity.memberId)) {
          return json(403, { error: 'workspace_membership_removed' });
        }
        const body = await readJson(request) as { args?: unknown; stdin?: unknown };
        const args = Array.isArray(body.args)
          ? body.args.filter((value): value is string => typeof value === 'string')
          : [];
        const stdin = typeof body.stdin === 'string' ? body.stdin : '';
        commandLog.push({ args, memberId: identity.memberId, workspaceId });
        const stdout = await handleCommand({
          args,
          stdin,
          identity,
          workspaceId,
          store,
          resourcesRoot,
          emit,
          // F14e T-presence-c / E-sweep: a test may age the presence clock without sleeping.
          now: () => Date.now() + presenceClockOffsetMs,
        });
        return json(200, { stdout });
      }

      // --- per-user settings / secrets (F11ab wire contract, F11c consumer) ----
      // S2: reveal requires an odr_ runtime key (403 runtime_key_required);
      // mutations require an odc_ control key (403 control_key_required); GET
      // accepts either. Values leave only in a 200 reveal body.
      if (request.path === '/__e2e/secrets/set' && request.method === 'POST') {
        const body = await readJson(request) as { memberId?: unknown; name?: unknown; value?: unknown };
        if (typeof body.memberId !== 'string' || !store.hasMember(body.memberId) || typeof body.name !== 'string') {
          return json(400, { error: 'invalid_secret_input' });
        }
        setSecret(body.memberId, body.name, typeof body.value === 'string' ? body.value : null);
        return json(200, { ok: true });
      }
      if (request.path === '/__e2e/secrets/unavailable' && request.method === 'POST') {
        const body = await readJson(request) as { on?: unknown };
        if (typeof body.on !== 'boolean') return json(400, { error: 'invalid_flag' });
        store.secretsUnavailable = body.on;
        return json(200, { ok: true });
      }
      if (request.path === '/__e2e/settings/put' && request.method === 'POST') {
        const body = await readJson(request) as { memberId?: unknown; settings?: unknown };
        if (typeof body.memberId !== 'string' || !store.hasMember(body.memberId) || !body.settings || typeof body.settings !== 'object') {
          return json(400, { error: 'invalid_settings_input' });
        }
        putSettings(body.memberId, body.settings as Partial<UserSettingsDoc>);
        return json(200, { ok: true });
      }
      if (request.path === '/api/v1/me/settings' && request.method === 'GET') {
        const member = identity ?? runtimeIdentity;
        if (!member) return json(401, { error: 'invalid_api_key' });
        return json(200, settingsSnapshotFor(member.memberId), { 'cache-control': 'no-store' });
      }
      if (request.path === '/api/v1/me/settings' && request.method === 'PUT') {
        // S2 + S6: control key only; CAS on `revision` (0 = no row yet).
        if (!bearerKey) return json(401, { error: 'invalid_api_key' });
        if (!identity) return json(runtimeIdentity ? 403 : 401, { error: runtimeIdentity ? 'control_key_required' : 'invalid_api_key' });
        let body: { revision?: unknown; settings?: unknown };
        try {
          body = await readJson(request) as typeof body;
        } catch {
          return json(400, { error: 'invalid_json' });
        }
        const revision = body.revision;
        if (typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 0) return json(400, { error: 'invalid_revision' });
        if (!body.settings || typeof body.settings !== 'object' || Array.isArray(body.settings)) return json(400, { error: 'invalid_settings' });
        const stored = store.userSettingsRevision.get(identity.memberId) ?? 0;
        if (revision !== stored) return json(409, { error: 'resource_version_conflict', revision: stored });
        // F13a: mirror the real hub's `mediaProviders` validator (tools/od-hub
        // user-settings.ts) — `{ [id]: { baseUrl?, model? } }`, credential-shaped
        // keys refused — so the daemon's baseUrl proxy is tested honestly.
        const mediaProvidersRejection = validateMediaProvidersInput((body.settings as { mediaProviders?: unknown }).mediaProviders);
        if (mediaProvidersRejection) return json(400, mediaProvidersRejection);
        return json(200, putSettings(identity.memberId, body.settings as Partial<UserSettingsDoc>), { 'cache-control': 'no-store' });
      }
      // --- key self-service (F10b §3.4-3.5): control-key surfaces, no identity-source call ----
      if (request.path === '/api/v1/me/keys' && request.method === 'GET') {
        if (!bearerKey) return json(401, { error: 'invalid_api_key' });
        if (!identity) return json(runtimeIdentity ? 403 : 401, { error: runtimeIdentity ? 'control_key_required' : 'invalid_api_key' });
        const keys = store.listUserKeys(identity.memberId).map(({ key, ...row }) => ({ ...row, current: key === bearerKey }));
        return json(200, { keys }, { 'cache-control': 'no-store' });
      }
      const keyRoute = /^\/api\/v1\/me\/keys\/([^/]+)$/.exec(request.path);
      if (keyRoute && request.method === 'DELETE') {
        if (!bearerKey) return json(401, { error: 'invalid_api_key' });
        if (!identity) return json(runtimeIdentity ? 403 : 401, { error: runtimeIdentity ? 'control_key_required' : 'invalid_api_key' });
        const id = keyRoute[1]!;
        // Malformed, foreign, unknown and already-revoked ids all read the same (I10).
        if (!KEY_ID_PATTERN.test(id) || !store.revokeOwnKey(identity.memberId, id)) return json(404, { error: 'key_not_found' });
        return noContent();
      }
      if (request.path === '/api/v1/me/secrets/reveal' && request.method === 'POST') {
        if (!bearerKey) return json(401, { error: 'invalid_api_key' });
        if (!runtimeIdentity) {
          // odc_ (or unknown) bearer: wrong kind is 403, never 404 (S2).
          return json(identity ? 403 : 401, { error: identity ? 'runtime_key_required' : 'invalid_api_key' });
        }
        if (store.secretsUnavailable) return json(503, { error: 'secrets_unavailable' });
        const body = await readJson(request) as { names?: unknown; purpose?: unknown };
        const parsed = parseRevealBody(body);
        if ('error' in parsed) {
          return json(400, parsed.error === 'invalid_secret_name' ? { error: parsed.error, names: parsed.names } : { error: parsed.error });
        }
        logEntry.revealNames = parsed.names;
        logEntry.purpose = parsed.purpose;
        const secrets = store.userSecrets.get(runtimeIdentity.memberId) ?? new Map<string, string>();
        const values: Record<string, string> = {};
        const unavailable: string[] = [];
        const reasons: Record<string, string> = {};
        let expiresAt: Record<string, string> | undefined;
        if (parsed.names.includes(GITLAB_ACCESS_TOKEN_NAME)) {
          // F14b lease: budget → grant/scope → (forced) refresh → token + expiresAt.
          const memberId = runtimeIdentity.memberId;
          if (gitlabUnavailable) return json(503, { error: 'gitlab_unavailable' });
          const current = gitlabTokenFor(memberId);
          const wantsForce = parsed.purpose.rejectedTokenTail !== undefined;
          const matches = wantsForce && parsed.purpose.rejectedTokenTail === tailOf(current);
          const taken = takeLease(memberId, matches);
          if (!taken.ok) return json(429, { error: 'rate_limited', retryAfterSec: taken.retryAfterSec }, { 'retry-after': String(taken.retryAfterSec), 'cache-control': 'no-store' });
          const gitlab = gitlabFor(runtimeIdentity);
          const hasGrant = runtimeIdentity.gitlab !== undefined || gitlabScopes.has(memberId);
          if (!hasGrant) {
            unavailable.push(GITLAB_ACCESS_TOKEN_NAME);
            reasons[GITLAB_ACCESS_TOKEN_NAME] = 'no_grant';
          } else if (!gitlab.scopeSufficient) {
            unavailable.push(GITLAB_ACCESS_TOKEN_NAME);
            reasons[GITLAB_ACCESS_TOKEN_NAME] = 'scope_insufficient';
          } else {
            let refreshed: false | 'expiry' | 'forced' = false;
            let rejectedTail: 'matched' | 'stale' | null = null;
            if (matches) {
              if (hardRejectNext.has(memberId)) {
                hardRejectNext.delete(memberId);
                for (const pair of store.issuedKeyPairs()) if (pair.memberId === memberId) { store.revokeKey(pair.controlKey); store.revokeKey(pair.runtimeKey); }
                return json(401, { error: 'invalid_api_key' });
              }
              gitlabTokenGen.set(memberId, (gitlabTokenGen.get(memberId) ?? 1) + 1);
              refreshed = 'forced';
              rejectedTail = 'matched';
            } else if (wantsForce) {
              rejectedTail = 'stale';
            }
            const token = gitlabTokenFor(memberId);
            values[GITLAB_ACCESS_TOKEN_NAME] = token;
            expiresAt = { [GITLAB_ACCESS_TOKEN_NAME]: new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString() };
            logEntry.leaseTail = tailOf(token);
            logEntry.leaseRefreshed = refreshed;
            if (rejectedTail) logEntry.leaseRejectedTail = rejectedTail;
            leaseLog.push({ memberId, operation: parsed.purpose.operation ?? '', projectId: parsed.purpose.projectId ?? null, ref: parsed.purpose.ref ?? null, tail: tailOf(token), refreshed, rejectedTail });
          }
        }
        for (const name of parsed.names) {
          if (name === GITLAB_ACCESS_TOKEN_NAME) continue;
          const value = secrets.get(name);
          if (value !== undefined) values[name] = value;
          else {
            unavailable.push(name);
            reasons[name] = 'not_set';
          }
        }
        return json(200, { values, unavailable, reasons, ...(expiresAt ? { expiresAt } : {}) }, { 'cache-control': 'no-store' });
      }
      // --- F15: user login files -------------------------------------------------------
      if (request.path === '/__e2e/credential-files/put' && request.method === 'POST') {
        const body = await readJson(request) as { memberId?: unknown; agent?: unknown; fileKey?: unknown; value?: unknown; method?: unknown };
        if (typeof body.memberId !== 'string' || !store.hasMember(body.memberId) || typeof body.agent !== 'string' || typeof body.fileKey !== 'string') {
          return json(400, { error: 'invalid_credential_file_input' });
        }
        const row = setCredentialFile(body.memberId, body.agent, body.fileKey, typeof body.value === 'string' ? body.value : null, body.method === 'config' ? 'config' : body.method === 'oauth_file' ? 'oauth_file' : undefined);
        return json(200, { ok: true, revision: row?.revision ?? 0 });
      }
      if (request.path === '/__e2e/credential-files/disable' && request.method === 'POST') {
        const body = await readJson(request) as { memberId?: unknown; agent?: unknown; fileKey?: unknown; reason?: unknown };
        const row = typeof body.memberId === 'string' && typeof body.agent === 'string' && typeof body.fileKey === 'string'
          ? store.userCredentialFiles.get(body.memberId)?.get(`${body.agent}/${body.fileKey}`)
          : undefined;
        if (!row) return json(404, { error: 'credential_file_not_found' });
        row.disabledReason = body.reason === null ? null : (body.reason as FakeCredentialFileRow['disabledReason']);
        return json(200, { ok: true });
      }
      if (request.path === '/__e2e/credential-files/conflict-next' && request.method === 'POST') {
        const body = await readJson(request) as { memberId?: unknown };
        if (typeof body.memberId !== 'string') return json(400, { error: 'invalid_credential_file_input' });
        store.loginFileConflictNext.add(body.memberId);
        return json(200, { ok: true });
      }
      if (request.path === '/api/v1/me/credential-files/reveal' && request.method === 'POST') {
        if (!bearerKey) return json(401, { error: 'invalid_api_key' });
        if (!runtimeIdentity) return json(identity ? 403 : 401, { error: identity ? 'runtime_key_required' : 'invalid_api_key' });
        const body = await readJson(request) as { agent?: unknown; purpose?: unknown };
        if (typeof body.agent !== 'string' || !CREDENTIAL_FILE_TABLE.some((r) => r.agent === body.agent)) return json(400, { error: 'unknown_login_file' });
        const purpose = parseRunPurpose(body.purpose);
        if (!purpose) return json(400, { error: 'invalid_request' });
        logEntry.credentialFileAgent = body.agent;
        logEntry.purpose = purpose;
        if (store.secretsUnavailable) return json(503, { error: 'secrets_unavailable' });
        const rows = store.userCredentialFiles.get(runtimeIdentity.memberId) ?? new Map<string, FakeCredentialFileRow>();
        const files: Record<string, { value: string; fingerprint: string; revision: number; method: string }> = {};
        for (const [key, row] of rows) {
          if (!key.startsWith(`${body.agent}/`)) continue;
          if (row.disabledReason) return json(409, { error: 'credential_file_disabled', reason: row.disabledReason, fileKey: key.slice(key.indexOf('/') + 1) });
          files[key.slice(key.indexOf('/') + 1)] = { value: row.value, fingerprint: row.fingerprint, revision: row.revision, method: row.method };
        }
        return json(200, { files, unavailable: [] }, { 'cache-control': 'no-store' });
      }
      const credentialFileRoute = /^\/api\/v1\/me\/credential-files\/([^/]+)\/([^/]+)$/.exec(request.path);
      if (credentialFileRoute && (request.method === 'PUT' || request.method === 'DELETE')) {
        if (!bearerKey) return json(401, { error: 'invalid_api_key' });
        const agent = decodeURIComponent(credentialFileRoute[1]!);
        const fileKey = decodeURIComponent(credentialFileRoute[2]!);
        const spec = CREDENTIAL_FILE_TABLE.find((r) => r.agent === agent && r.fileKey === fileKey);
        if (request.method === 'DELETE') {
          if (!identity) return json(runtimeIdentity ? 403 : 401, { error: runtimeIdentity ? 'control_key_required' : 'invalid_api_key' });
          if (!spec) return json(400, { error: 'unknown_login_file' });
          setCredentialFile(identity.memberId, agent, fileKey, null);
          return noContent();
        }
        const member = identity ?? runtimeIdentity;
        if (!member) return json(401, { error: 'invalid_api_key' });
        if (!spec) return json(400, { error: 'unknown_login_file' });
        const raw = await request.readBody();
        if (Buffer.byteLength(raw, 'utf8') > 96 * 1024) return json(413, { error: 'payload_too_large' });
        let body: { value?: unknown; method?: unknown; purpose?: unknown; expectedRevision?: unknown };
        try {
          body = JSON.parse(raw) as typeof body;
        } catch {
          return json(400, { error: 'invalid_json' });
        }
        if (typeof body.value !== 'string' || body.value.length === 0) return json(400, { error: 'invalid_credential_file_value' });
        if (Buffer.byteLength(body.value, 'utf8') > CREDENTIAL_FILE_MAX_BYTES) return json(400, { error: 'login_file_too_large' });
        try {
          JSON.parse(body.value);
        } catch {
          return json(400, { error: 'login_file_not_json' });
        }
        if (body.method !== undefined && body.method !== spec.method) return json(400, { error: 'invalid_credential_file_method' });
        const rows = store.userCredentialFiles.get(member.memberId) ?? new Map<string, FakeCredentialFileRow>();
        const existing = rows.get(`${agent}/${fileKey}`);
        if (identity) {
          if (body.purpose !== undefined || body.expectedRevision !== undefined) return json(400, { error: 'invalid_request' });
          if (!existing && rows.size >= CREDENTIAL_FILE_MAX_ROWS) return json(409, { error: 'credential_file_quota' });
          const row = setCredentialFile(identity.memberId, agent, fileKey, body.value, spec.method, 'control')!;
          return json(200, { ...credentialFileMetaWire(agent, fileKey, row), created: !existing }, { 'cache-control': 'no-store' });
        }
        const purpose = parseRunPurpose(body.purpose);
        if (!purpose || (purpose.kind !== 'run' && purpose.kind !== 'routine')) return json(400, { error: 'invalid_request' });
        if (typeof body.expectedRevision !== 'number' || !Number.isSafeInteger(body.expectedRevision) || body.expectedRevision < 1) return json(400, { error: 'invalid_revision' });
        logEntry.credentialFileAgent = agent;
        logEntry.credentialFileKey = fileKey;
        logEntry.credentialFileExpectedRevision = body.expectedRevision;
        logEntry.purpose = purpose;
        const forcedConflict = store.loginFileConflictNext.delete(member.memberId);
        if (!existing || existing.revision !== body.expectedRevision || forcedConflict) {
          logEntry.credentialFileOutcome = 'conflict';
          return json(409, { error: 'login_file_conflict', currentRevision: existing?.revision ?? 0, fpTail: existing?.fingerprint.slice(-4) ?? '' });
        }
        const row = setCredentialFile(member.memberId, agent, fileKey, body.value, spec.method, 'run')!;
        logEntry.credentialFileOutcome = 'ok';
        return json(200, { ...credentialFileMetaWire(agent, fileKey, row), created: false }, { 'cache-control': 'no-store' });
      }
      const secretRoute = /^\/api\/v1\/me\/secrets\/([^/]+)$/.exec(request.path);
      if (secretRoute && (request.method === 'PUT' || request.method === 'DELETE')) {
        if (!bearerKey) return json(401, { error: 'invalid_api_key' });
        if (!identity) return json(runtimeIdentity ? 403 : 401, { error: runtimeIdentity ? 'control_key_required' : 'invalid_api_key' });
        const name = decodeURIComponent(secretRoute[1]!);
        if (!isSecretName(name)) return json(400, { error: 'invalid_secret_name' });
        if (name === GITLAB_ACCESS_TOKEN_NAME) return json(400, { error: 'reserved_secret_name' });
        if (request.method === 'DELETE') {
          setSecret(identity.memberId, name, null);
          return noContent();
        }
        const body = await readJson(request) as { value?: unknown };
        if (typeof body.value !== 'string' || body.value.length === 0 || body.value.length > 4096 || /[\x00-\x1f\x7f]/.test(body.value)) {
          return json(400, { error: 'invalid_secret_value' });
        }
        setSecret(identity.memberId, name, body.value);
        return json(200, { name, tail: tailOf(body.value) }, { 'cache-control': 'no-store' });
      }

      // --- F14b: workspace settings (merge policy) ------------------------------------
      const settingsRoute = /^\/api\/v1\/workspaces\/([^/]+)\/settings$/.exec(request.path);
      if (settingsRoute && (request.method === 'GET' || request.method === 'PUT')) {
        if (!bearerKey) return json(401, { error: 'invalid_api_key' });
        const member = identity ?? runtimeIdentity;
        if (!member) return json(401, { error: 'invalid_api_key' });
        const targetWorkspaceId = decodeURIComponent(settingsRoute[1]!);
        if (!FAKE_WORKSPACE_ID_PATTERN.test(targetWorkspaceId)) return json(404, { error: 'workspace_not_found' });
        // Real hub PUT runs controlKeyOr403 BEFORE the member gate: an odr_ holder is told so even off-workspace.
        if (request.method === 'PUT' && !identity) return json(403, { error: 'control_key_required' });
        const headerWs = request.headers['x-design-loom-workspace-id'];
        if (headerWs && headerWs !== targetWorkspaceId) return json(400, { error: 'workspace_id_mismatch' });
        const membership = membershipOf(member, targetWorkspaceId);
        // Real hub (§4.2): an active membership is required on both verbs; the
        // HUB_ADMIN_USERS override widens canEdit for a member, never membership.
        if (!membership) return json(403, { error: 'workspace_forbidden' });
        const hubAdmin = adminMemberIds.has(member.memberId);
        const personal = membership.personal ?? isPersonalWorkspaceId(member, targetWorkspaceId);
        const canEdit = !personal && (hubAdmin || membership.role === 'owner' || membership.role === 'admin');
        if (request.method === 'GET') {
          return json(200, { ...effectiveWorkspaceSettings(targetWorkspaceId, personal), canEdit }, { 'cache-control': 'no-store' });
        }
        if (!canEdit && !personal) return json(403, { error: 'workspace_forbidden' });
        let body: { mergePolicy?: unknown; requiredApprovals?: unknown; revision?: unknown };
        try {
          body = await readJson(request) as typeof body;
        } catch {
          return json(400, { error: 'invalid_json' });
        }
        if (typeof body.mergePolicy !== 'string' || !WORKSPACE_MERGE_POLICIES.has(body.mergePolicy)) return json(400, { error: 'invalid_merge_policy' });
        let requiredApprovals = 1;
        if (body.mergePolicy === 'direct_merge') {
          if (body.requiredApprovals !== undefined && body.requiredApprovals !== 0) return json(400, { error: 'invalid_required_approvals' });
        } else {
          if (typeof body.requiredApprovals !== 'number' || !Number.isInteger(body.requiredApprovals) || body.requiredApprovals < 1 || body.requiredApprovals > 10) return json(400, { error: 'invalid_required_approvals' });
          requiredApprovals = body.requiredApprovals;
        }
        if (typeof body.revision !== 'number' || !Number.isSafeInteger(body.revision) || body.revision < 0) return json(400, { error: 'invalid_revision' });
        if (personal) return json(409, { error: 'personal_workspace_fixed_policy' });
        const stored = workspaceSettingsRows.get(targetWorkspaceId)?.revision ?? 0;
        if (body.revision !== stored) return json(409, { error: 'resource_version_conflict', revision: stored });
        const row = { mergePolicy: body.mergePolicy, requiredApprovals, revision: stored + 1, updatedBy: member.userId ?? `user-${member.memberId}`, updatedAt: new Date().toISOString() };
        workspaceSettingsRows.set(targetWorkspaceId, row);
        const frame = sseFrame('workspace-directory-changed', { type: 'workspace-settings-changed', workspaceId: targetWorkspaceId, revision: row.revision, at: row.updatedAt });
        for (const subscriber of subscribers) if (subscriber.workspaceId === targetWorkspaceId) subscriber.sink.write(frame);
        return json(200, { revision: row.revision, updatedAt: row.updatedAt }, { 'cache-control': 'no-store' });
      }
      // --- F14b: eligible groups -----------------------------------------------------------
      if (request.path === '/api/v1/me/gitlab/groups' && request.method === 'GET') {
        if (!bearerKey) return json(401, { error: 'invalid_api_key' });
        const member = identity ?? runtimeIdentity;
        if (!member) return json(401, { error: 'invalid_api_key' });
        const q = request.query ?? {};
        const intOf = (raw: unknown, fallback: number, min: number, max: number): number | null => {
          if (raw === undefined) return fallback;
          if (typeof raw !== 'string' || !/^\d+$/.test(raw)) return null;
          const n = Number.parseInt(raw, 10);
          return n >= min && n <= max ? n : null;
        };
        const asked = intOf(q.minAccessLevel, 30, 0, 50);
        const page = intOf(q.page, 1, 1, Number.MAX_SAFE_INTEGER);
        const perPage = intOf(q.perPage, 100, 1, 100);
        if (asked === null || page === null || perPage === null) return json(400, { error: 'invalid_request' });
        const floor = Math.max(30, asked);
        const eligible = [...(member.gitlab?.groups ?? [])]
          .filter((g) => g.accessLevel >= floor)
          .sort((a, b) => (a.fullPath < b.fullPath ? -1 : a.fullPath > b.fullPath ? 1 : 0));
        const items = eligible.slice((page - 1) * perPage, page * perPage).map((g) => {
          const policy = effectiveWorkspaceSettings(`g${g.id}`, false);
          return {
            id: g.id, fullPath: g.fullPath, fullName: g.fullName, accessLevel: g.accessLevel, workspaceId: `g${g.id}`,
            mergePolicy: policy.mergePolicy, requiredApprovals: policy.requiredApprovals,
          };
        });
        const personalId = member.personalWorkspaceId ?? personalWorkspaceId(member.memberId);
        return json(200, {
          personal: { workspaceId: personalId, fullPath: member.gitlab?.username ?? member.memberId, mergePolicy: 'direct_merge' },
          items, page, perPage, total: eligible.length,
        }, { 'cache-control': 'no-store' });
      }

      // --- F14f review events + message center ---------------------------------
      const reviewEventsRoute = /^\/api\/v1\/collab\/projects\/([^/]+)\/review-events$/.exec(request.path);
      if (reviewEventsRoute && request.method === 'POST') {
        // Control key only (the `odr_` runtime key may not write into teammates' inboxes); identity + CTA are hub-side.
        if (!identity) return json(runtimeIdentity ? 403 : 401, { error: runtimeIdentity ? 'control_key_required' : 'unauthorized' });
        const caller = identity;
        if (!request.headers['x-design-loom-workspace-id']) return json(400, { error: 'workspace_required' });
        if (!membershipOf(caller, workspaceId) || store.isRemoved(caller.memberId)) return json(403, { error: 'workspace_not_authorized' });
        const projectId = decodeURIComponent(reviewEventsRoute[1]!);
        if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(projectId)) return json(404, { error: 'project_not_found' });
        const body = JSON.parse((await request.readBody()) || '{}') as Record<string, unknown>;
        const iid = Number(body.iid);
        const kind = typeof body.kind === 'string' && REVIEW_EVENT_KINDS.has(body.kind) ? body.kind : null;
        if (!Number.isSafeInteger(iid) || iid <= 0 || !kind) return json(400, { error: 'review_event_invalid' });
        const reviewUrl = `/projects/${encodeURIComponent(projectId)}/review/${iid}`;
        const authorGitlabId = Number(body.authorGitlabId);
        const label = (v: unknown, fallback: string) => (typeof v === 'string' && v.trim() ? v.replace(/[\u0000-\u001f\u007f]+/gu, ' ').trim().slice(0, 120) : fallback);
        const actorName = caller.name;
        const projectName = label(body.projectName, 'a project');
        const lineTitle = label(body.lineTitle, 'their work');
        const members = store.members().filter((m) => !store.isRemoved(m.memberId) && membershipOf(m, workspaceId));
        const author = members.find((m) => gitlabFor(m).id === authorGitlabId) ?? null;
        const recipients = kind === 'opened' || kind === 'updated'
          ? members.filter((m) => m.memberId !== caller.memberId)
          : author && author.memberId !== caller.memberId ? [author] : [];
        const at = new Date().toISOString();
        const text = reviewMessageText(kind, actorName, projectName, lineTitle);
        const messageKey = kind === 'approved' || kind === 'changes_requested' ? `review:${projectId}:${iid}:${kind}:${caller.memberId}` : `review:${projectId}:${iid}:${kind}`;
        let inserted = 0;
        for (const m of recipients) {
          const dup = messages.some((row) => row.memberId === m.memberId && row.messageKey === messageKey && Math.abs(Date.parse(at) - Date.parse(row.publishedAt)) < REVIEW_MESSAGE_DEDUPE_MS);
          if (dup) continue;
          messages.push({
            id: `msg_${randomBytes(8).toString('hex')}`, memberId: m.memberId, messageKey, typeName: 'review', title: text.title, body: text.body,
            ctaLabel: text.ctaLabel, ctaUrl: reviewUrl, payload: { kind, projectId, projectName, lineTitle, actorName, iid }, publishedAt: at, readAt: null,
          });
          inserted += 1;
        }
        if (recipients.length === 0 || inserted > 0) emit({ type: 'review-changed', workspaceId, projectId, iid, kind, at });
        return json(202, { ok: true, recipients: recipients.length });
      }
      if (request.path === '/api/v1/message-center/messages' && request.method === 'GET') {
        const caller = identity ?? runtimeIdentity;
        if (!caller) return json(401, { error: 'unauthorized' });
        const filter = request.query.filter === 'unread' || request.query.filter === 'read' ? request.query.filter : 'all';
        const limitRaw = Number(request.query.limit);
        const limit = Number.isSafeInteger(limitRaw) && limitRaw > 0 ? Math.min(limitRaw, 100) : 100;
        const rows = messagesFor(caller.memberId).filter((m) => filter === 'all' || (filter === 'unread' ? m.readAt === null : m.readAt !== null));
        return json(200, { messages: rows.slice(0, limit).map(messageToWire), nextCursor: null, unreadCount: rows.filter((m) => m.readAt === null).length });
      }
      if (request.path === '/api/v1/message-center/read-all' && request.method === 'POST') {
        const caller = identity ?? runtimeIdentity;
        if (!caller) return json(401, { error: 'unauthorized' });
        const at = new Date().toISOString();
        for (const m of messages) if (m.memberId === caller.memberId && m.readAt === null) m.readAt = at;
        return json(200, { ok: true, unreadCount: 0 });
      }
      const messageReadRoute = /^\/api\/v1\/message-center\/messages\/([^/]+)\/read$/.exec(request.path);
      if (messageReadRoute && request.method === 'POST') {
        const caller = identity ?? runtimeIdentity;
        if (!caller) return json(401, { error: 'unauthorized' });
        const row = messages.find((m) => m.id === decodeURIComponent(messageReadRoute[1]!) && m.memberId === caller.memberId);
        if (!row) return json(404, { error: 'message_not_found' });
        if (row.readAt === null) row.readAt = new Date().toISOString();
        return json(200, { ok: true, id: row.id, readAt: row.readAt, unreadCount: messages.filter((m) => m.memberId === caller.memberId && m.readAt === null).length });
      }
      if (request.path === '/api/v1/message-center-public/messages' && request.method === 'GET') {
        return json(200, { messages: [], nextCursor: null, unreadCount: 0 });
      }

      // --- daemon-facing API --------------------------------------------------
      if (request.path === '/api/v1/workspaces' && request.method === 'GET') {
        // Either key kind (real hub parity): the daemon's per-run authority reads it with the odr_ key.
        const caller = identity ?? runtimeIdentity;
        if (!caller) return json(401, { error: 'unauthorized' });
        const items = directoryFor(caller);
        if (request.query.fresh !== 'required') return json(200, { items });
        // `fresh=required` is the strict authority envelope (`workspace-authority-fresh-v1`):
        // like the real hub it never serves the mirror when GitLab cannot be asked.
        if (store.gitlabUnavailable) return json(503, { error: 'fresh_workspace_authority_unavailable' });
        const fresh: NativeHubFreshDirectoryResponse = {
          schemaVersion: 1,
          authority: 'fresh',
          userId: userFor(caller).id,
          items: items.filter((item) => item.memberStatus === 'active'),
        };
        return json(200, fresh);
      }
      if (request.path === '/api/v1/collab/events' && request.method === 'GET') {
        if (!identity) return json(401, { error: 'unauthorized' });
        if (blockedEventMembers.has(identity.memberId)) {
          return json(503, { error: 'event_stream_unavailable' });
        }
        return openEventStream(identity, workspaceId);
      }
      if (request.path === '/api/v1/collab/sync-digest' && request.method === 'GET') {
        if (!identity) return json(401, { error: 'unauthorized' });
        if (store.isRemoved(identity.memberId)) {
          return json(403, { error: 'workspace_not_authorized' });
        }
        return json(200, store.syncDigest(workspaceId));
      }
      return json(404, { error: 'not_found', path: request.path });
    } catch (error) {
      return json(500, {
        error: 'fake_hub_error',
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }

  function setEventsAvailable(memberId: string, available: boolean): void {
    if (available) {
      blockedEventMembers.delete(memberId);
      return;
    }
    blockedEventMembers.add(memberId);
    for (const subscriber of [...subscribers]) {
      if (subscriber.memberId === memberId) closeSubscriber(subscriber);
    }
  }

  function assertKnownMember(memberId: string): void {
    if (!store.hasMember(memberId)) {
      throw new Error(`unknown fake collaboration member: ${memberId}`);
    }
  }

  return {
    options,
    store,
    workspaceId: options.workspaceId,
    commandLog,
    designSystemVersionPublishes,
    eventLog,
    requestLog,
    handleRequest,
    directoryFor,
    emitEvent: emit,
    setEventsAvailable,
    eventSubscriberCount: (memberId) =>
      [...subscribers].filter((subscriber) => subscriber.memberId === memberId).length,
    removeMember: (memberId) => {
      store.markRemoved(memberId);
      store.evictMemberPresence(memberId);
      emit({ type: 'workspace-context-changed', workspaceId: options.workspaceId });
      emit({
        type: 'workspace-members-changed',
        workspaceId: options.workspaceId,
        memberId,
        memberChange: 'removed',
      });
      // The removed account's own streams learn about the revocation and are
      // closed; other members observe it through `workspace-context-changed`
      // and `workspace-members-changed`.
      const frame = sseFrame('access-revoked', { reason: 'workspace_membership_removed' });
      for (const subscriber of [...subscribers]) {
        if (subscriber.memberId !== memberId) continue;
        subscriber.sink.write(frame);
        closeSubscriber(subscriber);
      }
    },
    setMemberRole: (memberId, role) => {
      assertKnownMember(memberId);
      store.setRole(memberId, role);
      emit({ type: 'workspace-context-changed', workspaceId: options.workspaceId });
    },
    addWorkspace: (memberId, workspaceId, workspaceName) => {
      assertKnownMember(memberId);
      store.addWorkspace(memberId, {
        workspaceId,
        workspaceName,
        workspaceMemberId: `member-${memberId}-${workspaceId}`,
      });
      // Account-directory invalidation rides any existing Workspace stream for
      // this account; the new Workspace itself need not be subscribed yet.
      emitDirectory(memberId, {
        type: 'workspace-directory-changed',
        workspaceId,
        change: 'created',
        at: new Date().toISOString(),
      });
    },
    allowRedirectOrigin: (origin) => {
      allowedRedirectOrigins.add(new URL(origin).origin);
    },
    loginAs: (memberId) => {
      assertKnownMember(memberId);
      nextLoginIdentity = memberId;
    },
    keysIssued: () => store.issuedKeyPairs(),
    revokeKey: (key) => store.revokeKey(key),
    setGitlabUnavailable: (on) => {
      store.gitlabUnavailable = on;
    },
    setGitLabScope: (memberId, scope) => {
      gitlabScopes.set(memberId, scope);
    },
    reconsentsFor: (memberId) => reconsents.get(memberId) ?? 0,
    setSecret,
    setSecretsUnavailable: (on) => {
      store.secretsUnavailable = on;
    },
    putSettings,
    revealsFor: (memberId) => requestLog.filter((entry) => entry.path === '/api/v1/me/secrets/reveal' && entry.memberId === memberId),
    setCredentialFile: (memberId, agent, fileKey, value, method) => { setCredentialFile(memberId, agent, fileKey, value, method); },
    setCredentialFileDisabled: (memberId, agent, fileKey, reason) => {
      const row = store.userCredentialFiles.get(memberId)?.get(`${agent}/${fileKey}`);
      if (row) row.disabledReason = reason;
    },
    credentialFilesFor: (memberId) => new Map([...(store.userCredentialFiles.get(memberId) ?? new Map<string, FakeCredentialFileRow>()).entries()]
      .map(([key, row]) => [key, { value: row.value, method: row.method, revision: row.revision, updatedBy: row.updatedBy }])),
    credentialFileRevealsFor: (memberId) => requestLog.filter((entry) => entry.path === '/api/v1/me/credential-files/reveal' && entry.memberId === memberId),
    credentialFileWriteBacksFor: (memberId) => requestLog.filter((entry) => entry.method === 'PUT' && entry.credentialFileKey !== undefined && entry.memberId === memberId),
    leasesFor: (memberId) => leaseLog.filter((l) => l.memberId === memberId),
    hardRejectGitLab: (memberId) => { hardRejectNext.add(memberId); },
    setGitLabUnavailable: (on) => { gitlabUnavailable = on; },
    setLeaseRateLimit: (perMin, burst, forcedPer5Min) => { leaseRate = { perMin, burst, forcedPer5Min }; },
    gitlabTokenFor,
    messagesFor,
    workspaceSettingsFor: (workspaceId) => workspaceSettingsRows.get(workspaceId) ?? null,
    advancePresenceClock: (ms) => { presenceClockOffsetMs += ms; },
    credentialAudit: credentials.audit,
    credentialsOf: credentials.credentialsOf,
    credentialBindings: credentials.bindings,
    setHubUrl: (url: string) => {
      hubUrlRef.value = url;
    },
    close: async () => {
      for (const subscriber of [...subscribers]) closeSubscriber(subscriber);
      await rm(resourcesRoot, { force: true, recursive: true });
    },
  };
}

// ---------------------------------------------------------------------------
// directory rows
// ---------------------------------------------------------------------------

function workspaceDirectoryItem(
  options: { workspaceId: string; workspaceName: string },
  identity: ClientIdentity,
): WorkspaceDirectoryItem {
  return {
    workspaceId: options.workspaceId,
    workspaceName: options.workspaceName,
    workspaceType: 'team',
    workspaceMemberId: identity.memberId,
    role: identity.role,
    gitlabAccessLevel: identity.role === 'owner' ? 50 as const : identity.role === 'admin' ? 40 as const : 30 as const,
    memberStatus: 'active',
    lifecycleState: 'active',
  };
}

function addedWorkspaceDirectoryItem(workspace: {
  workspaceId: string;
  workspaceName: string;
  workspaceMemberId: string;
}): WorkspaceDirectoryItem {
  return {
    ...workspace,
    workspaceType: 'team',
    role: 'owner',
    gitlabAccessLevel: 50 as const,
    memberStatus: 'active',
    lifecycleState: 'active',
  };
}

export function personalWorkspaceId(memberId: string): string {
  return `personal-${memberId}`;
}

function personalWorkspaceDirectoryItem(identity: ClientIdentity): WorkspaceDirectoryItem {
  return {
    workspaceId: identity.personalWorkspaceId ?? personalWorkspaceId(identity.memberId),
    workspaceName: `${identity.name} workspace`,
    workspaceType: 'personal',
    workspaceMemberId: identity.personalWorkspaceMemberId ?? `personal-member-${identity.memberId}`,
    role: 'owner',
    gitlabAccessLevel: 50 as const,
    memberStatus: 'active',
    lifecycleState: 'active',
  };
}

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

export function sseFrame(event: string, data: unknown): string {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

function bearerFrom(authorization: string | undefined): string | null {
  const key = authorization?.replace(/^Bearer\s+/i, '').trim();
  return key ? key : null;
}

function userFor(identity: ClientIdentity): { id: string; email: string; name: string; image: null } {
  return {
    id: identity.userId ?? `user-${identity.memberId}`,
    email: identity.email ?? `${identity.memberId}@example.test`,
    name: identity.name,
    image: null,
  };
}

function pkceChallengeOf(verifier: string): string {
  return createHash('sha256').update(verifier, 'ascii').digest('base64url');
}

function json(status: number, body: unknown, headers?: Record<string, string>): HubResponse {
  return headers ? { kind: 'json', status, body, headers } : { kind: 'json', status, body };
}

/** 204 for the DELETE-secret route (the adapter still writes an application/json header). */
function noContent(): HubResponse {
  return { kind: 'json', status: 204, body: null, headers: { 'cache-control': 'no-store' } };
}

async function readJson(request: HubRequest): Promise<unknown> {
  const text = await request.readBody();
  return text ? JSON.parse(text) : {};
}
