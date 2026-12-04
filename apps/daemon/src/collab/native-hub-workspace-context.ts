import { getDiagnosticsEvidence, recordDiagnosticFailure } from '../services/diagnostics-evidence.js';
import { createHash } from 'node:crypto';
import {
  buildWorkspacePermissions,
  NATIVE_HUB_WORKSPACE_HEADER,
  NATIVE_HUB_INVOCATION_SOURCE_HEADER,
  parseNativeHubCapabilities,
} from '@open-design/contracts';
import type {
  WorkspaceCollabContext,
  WorkspaceDirectoryItem,
} from '@open-design/contracts';
import {
  markNativeHubAuthorizationExpired,
  readNativeHubControlApiContext,
} from '../integrations/native-hub-context.js';
import type { HubEventsEndpoint } from './hub-events-subscriber.js';
import { parseNativeHubWorkspaceDirectory } from './native-workspace-directory.js';
import { workspaceContextSourceIsHub } from './workspace-context-source.js';
import {
  createDevWorkspaceContextProvider,
  type WorkspaceContextProvider,
  type WorkspaceContextRequest,
} from './workspace-context.js';

type NativeHubControlApiContext = NonNullable<
  ReturnType<typeof readNativeHubControlApiContext>
>;
type NativeHubUser = NativeHubControlApiContext['user'];

// Native Hub authority provider. The locally persisted selection decides which
// authenticated membership is current for this client. Any missing session or
// Hub outage degrades to null so local editing remains available.

const DEFAULT_TIMEOUT_MS = 8_000;
// Read authorization is display-only and is polled every 5s by an open shared
// project. Keep the successful lease comfortably wider than that cadence so a
// poll cannot expire the lease at the exact instant it is meant to reuse it.
// Mutations never consume this lease: `fresh()` below always performs (or joins)
// an unsettled authoritative read.
const DEFAULT_DIRECTORY_CACHE_TTL_MS = 15_000;
// A failed authority read must not turn every visible fallback surface into a
// fresh upstream attempt. The first failure opens a short, jittered process-
// local circuit; repeated failed probes grow to a two-minute base plus bounded
// positive jitter. Successful reads and authoritative invalidations reset the
// circuit immediately.
const DEFAULT_DIRECTORY_FAILURE_BACKOFF_MIN_MS = 15_000;
const DEFAULT_DIRECTORY_FAILURE_BACKOFF_MAX_MS = 120_000;

interface NativeHubWorkspaceContextOptions {
  /** Injectable for tests. */
  fetch?: typeof fetch;
  /** Reuse the daemon's account-scoped directory authority broker. */
  fetchWorkspaceDirectory?: () => Promise<WorkspaceDirectoryFetchResult>;
  /** Injectable for tests; defaults to the configured Native Hub session. */
  readSession?: typeof readNativeHubControlApiContext;
  /** Settings-backed environment used by the daemon's Hub client. */
  configuredEnv?: Record<string, string> | (() => Record<string, string>);
  /**
   * Local default for no-argument `current()` and fresh-account bootstrap.
   * Exact request resolution never reads it.
   */
  getActiveWorkspaceId?: () => string | null | undefined;
  /**
   * Persist a directory-derived bootstrap or recovery choice only while the
   * inspected LOCAL selection is still current. Returns the selection that
   * wins against user switches already queued during persistence.
   */
  replaceLocalSelection?: (
    expectedWorkspaceId: string | null,
    workspaceId: string,
  ) => string | null | Promise<string | null>;
  timeoutMs?: number;
}

/**
 * Provider that derives the active workspace context from the authenticated
 * Native Hub membership directory.
 */
export function createNativeHubWorkspaceContextProvider(
  options: NativeHubWorkspaceContextOptions = {},
): WorkspaceContextProvider {
  const fetchImpl = options.fetch ?? fetch;
  const readSession = options.readSession ?? readNativeHubControlApiContext;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  type NativeHubSession = NonNullable<ReturnType<typeof readNativeHubControlApiContext>>;
  const configuredEnv = () => typeof options.configuredEnv === 'function'
    ? options.configuredEnv()
    : (options.configuredEnv ?? {});
  const readWorkspaceDirectory = (
    session: NativeHubSession,
    selectedEnv: Record<string, string>,
  ) => options.fetchWorkspaceDirectory?.() ?? fetchNativeHubWorkspaceDirectory({
    fetch: fetchImpl,
    readSession: () => session,
    configuredEnv: selectedEnv,
    timeoutMs,
  });

  /** Pick the best default membership out of an already-fetched directory list. */
  function selectDefaultCandidate(
    items: WorkspaceDirectoryItem[],
    preferredId: string | undefined,
  ): WorkspaceDirectoryItem | undefined {
    const candidates = items.filter(
      (item) => item.memberStatus === 'active' && item.lifecycleState === 'active',
    );
    return (
      (preferredId ? candidates.find((item) => item.workspaceId === preferredId) : undefined) ??
      candidates.find((item) => item.workspaceType === 'personal') ??
      candidates[0]
    );
  }

  /**
   * Pick a local bootstrap/recovery workspace from an already-authenticated
   * membership directory. This is used only when this client has no saved
   * selection or its saved membership was authoritatively removed.
   */
  function pickDefaultWorkspace(
    result: WorkspaceDirectoryFetchResult,
  ): WorkspaceDirectoryItem | null {
    const preferredId = options.getActiveWorkspaceId?.()?.trim();
    const pick = selectDefaultCandidate(result.items, preferredId);
    return pick ?? null;
  }

  async function resolveCurrent(
    req: WorkspaceContextRequest,
  ): Promise<WorkspaceCollabContext | null> {
    const selectedEnv = configuredEnv();
    const session = readSession(process.env, selectedEnv);
    if (!session || !session.controlKey || !session.apiUrl) return null;
    try {
      const directory = await readWorkspaceDirectory(session, selectedEnv);
      // A failed directory read confirms nothing. In particular, never evict
      // the local pin on a timeout, auth outage, or non-2xx response.
      if (!directory.ok) return null;

      const explicitSelection = req.workspaceId?.trim() || undefined;
      const localSelection =
        explicitSelection ?? (options.getActiveWorkspaceId?.()?.trim() || undefined);
      if (localSelection) {
        const selected = directory.items.find(
          (entry) =>
            entry.workspaceId === localSelection &&
            entry.memberStatus === 'active' &&
            entry.lifecycleState !== 'deleted',
        );
        if (selected) {
          return withUserIdentity(
            workspaceContextFromDirectoryItem(selected, selectedEnv),
            session,
          );
        }
        // An exact request must not mutate or fall back from the caller's
        // workspace. Only a confirmed-stale daemon-local pin is recoverable.
        if (explicitSelection) return null;
      }

      const fallback = pickDefaultWorkspace(directory);
      if (!fallback) return null;
      const winningSelection = await options.replaceLocalSelection?.(
        localSelection ?? null,
        fallback.workspaceId,
      );
      if (winningSelection !== undefined && winningSelection !== fallback.workspaceId) {
        const concurrent = directory.items.find(
          (entry) =>
            entry.workspaceId === winningSelection
            && entry.memberStatus === 'active'
            && entry.lifecycleState !== 'deleted',
        );
        return concurrent
          ? withUserIdentity(
              workspaceContextFromDirectoryItem(concurrent, selectedEnv),
              session,
            )
          : null;
      }
      return withUserIdentity(
        workspaceContextFromDirectoryItem(fallback, selectedEnv),
        session,
      );
    } catch {
      // Never let a workspace-context failure throw into collab — degrade to
      // single-player. A transient Hub outage must not break the local editor.
      return null;
    }
  }

  async function resolveExact(
    req: WorkspaceContextRequest & { workspaceId: string },
  ): Promise<WorkspaceCollabContext | null> {
    const selectedEnv = configuredEnv();
    const session = readSession(process.env, selectedEnv);
    const workspaceId = req.workspaceId.trim();
    if (!session || !session.controlKey || !session.apiUrl || !workspaceId) return null;
    try {
      const directory = await readWorkspaceDirectory(session, selectedEnv);
      if (!directory.ok) return null;
      const item = directory.items.find(
        (entry) =>
          entry.workspaceId === workspaceId
          && entry.memberStatus === 'active'
          && entry.lifecycleState !== 'deleted',
      );
      return item
        ? withUserIdentity(workspaceContextFromDirectoryItem(item, selectedEnv), session)
        : null;
    } catch {
      return null;
    }
  }

  return {
    current: resolveCurrent,
    resolveExact,
  };
}

/**
 * Synthesize a workspace context from the locally selected membership
 * directory item. The directory carries identity + role + lifecycle;
 * permissions are derived from the exact GitLab access level and lifecycle.
 */
export function workspaceContextFromDirectoryItem(
  item: WorkspaceDirectoryItem,
  _configuredEnv: Record<string, string> = {},
): WorkspaceCollabContext {
  const context: WorkspaceCollabContext = {
    workspaceId: item.workspaceId,
    workspaceType: item.workspaceType,
    workspaceMemberId: item.workspaceMemberId,
    role: item.role,
    gitlabAccessLevel: item.gitlabAccessLevel,
    memberStatus: item.memberStatus,
    lifecycleState: item.lifecycleState,
    permissions: buildWorkspacePermissions({
      role: item.role,
      gitlabAccessLevel: item.gitlabAccessLevel,
      lifecycleState: item.lifecycleState,
      memberStatus: item.memberStatus,
    }),
  };
  if (item.workspaceName) context.workspaceName = item.workspaceName;
  if (item.workspaceType === 'team') {
    context.teamId = item.workspaceId;
    context.teamName = item.workspaceName;
  }
  return context;
}

function withUserIdentity(
  context: WorkspaceCollabContext | null,
  session: { user: NativeHubUser },
): WorkspaceCollabContext | null {
  if (context && !context.displayName) {
    const displayName = nativeHubUserDisplayName(session.user);
    if (displayName) context.displayName = displayName;
  }
  if (context && context.avatarUrl === undefined) {
    const avatarUrl = str(session.user?.image);
    if (avatarUrl) context.avatarUrl = avatarUrl;
  }
  return context;
}

function nativeHubUserDisplayName(user: NativeHubUser): string {
  const name = str(user?.name);
  if (name) return name;
  const email = str(user?.email);
  if (email) return email;
  return str(user?.id);
}

/**
 * Result of a directory fetch attempt. `ok` is the load-bearing bit for
 * anything that decides whether to trust an absence as a CONFIRMED removal:
 * true only when the Hub answered with a valid 2xx response — false for a network error,
 * an abort/timeout, or any non-2xx status, regardless of what (if anything)
 * `items` ends up holding.
 */
export interface WorkspaceDirectoryFetchResult {
  ok: boolean;
  items: WorkspaceDirectoryItem[];
  reason?: 'unauthorized' | 'upstream' | 'network';
  status?: number;
}

/**
 * Cheap, non-secret cache partition for the Native Hub session. A credential
 * rotation/account switch must never reuse the prior member directory, even
 * within the short success TTL.
 */
export function nativeHubWorkspaceDirectoryIdentity(
  readSession: typeof readNativeHubControlApiContext = readNativeHubControlApiContext,
  configuredEnv: Record<string, string> = {},
): string {
  const session = readSession(process.env, configuredEnv);
  return nativeHubWorkspaceDirectoryIdentityForSession(session);
}

/**
 * Derive the cache/stream identity from an already captured control session.
 * Callers that also build an authenticated request should use this form so the
 * URL, credential, and identity can never be assembled from different env
 * snapshots.
 */
export function nativeHubWorkspaceDirectoryIdentityForSession(
  session: NativeHubControlApiContext | null,
): string {
  if (!session?.controlKey || !session.apiUrl) return 'signed-out';
  const credentialFingerprint = createHash('sha256')
    .update(session.controlKey)
    .digest('hex')
    .slice(0, 16);
  return [
    session.apiUrl,
    session.user?.id ?? '',
    credentialFingerprint,
  ].join(':');
}

/** Build one Hub event endpoint from one captured control session. */
export function createNativeHubWorkspaceEventsEndpoint(
  session: NativeHubControlApiContext | null,
  workspaceIdInput: string,
): HubEventsEndpoint | null {
  const workspaceId = workspaceIdInput.trim();
  if (!workspaceId || !session?.controlKey || !session.apiUrl) return null;
  return {
    url: new URL('/api/v1/collab/events', session.apiUrl).toString(),
    workspaceId,
    identityKey: nativeHubWorkspaceDirectoryIdentityForSession(session),
    headers: {
      authorization: `Bearer ${session.controlKey}`,
      [NATIVE_HUB_WORKSPACE_HEADER]: workspaceId,
      [NATIVE_HUB_INVOCATION_SOURCE_HEADER]: 'design-loom-daemon',
    },
  };
}

/**
 * Resolve a single merged session, then derive every authenticated hub field
 * from that immutable snapshot.
 */
export function resolveNativeHubWorkspaceEventsEndpoint(
  workspaceId: string,
  env: NodeJS.ProcessEnv = process.env,
  configuredEnv: Record<string, string> = {},
  // Single-user daemon session by default; multi-user never calls this (no
  // upstream stream this slice) and would pass the principal's reader.
  readSession?: typeof readNativeHubControlApiContext,
): HubEventsEndpoint | null {
  const read = readSession ?? readNativeHubControlApiContext;
  return createNativeHubWorkspaceEventsEndpoint(read(env, configuredEnv), workspaceId);
}

/**
 * One daemon-owned authority broker shared by idempotent reads and mutations.
 *
 * Successful authority reads seed a bounded display-read lease. General
 * mutations ignore that settled success lease and perform a fresh directory
 * read, while still sharing an already-unsettled request and a short outage
 * circuit from the same Hub session. The cached-only accessor never starts
 * I/O; its one production consumer may use a valid same-session lease for
 * personal local-only project cleanup, then falls back to fresh authority on
 * every miss. This keeps the 5s status poll off the control plane without
 * weakening Team/hub mutation freshness, and prevents a status/heartbeat
 * boundary from launching duplicate directory requests.
 */
export function createWorkspaceDirectoryAuthorityBroker(options: {
  fetchDirectory?: () => Promise<WorkspaceDirectoryFetchResult>;
  identityKey?: () => string;
  ttlMs?: number;
  failureBackoffMinMs?: number;
  failureBackoffMaxMs?: number;
  now?: () => number;
  random?: () => number;
  onDecision?: (input: {
    source: 'cache' | 'directory';
    reason:
      | 'cold'
      | 'lease_hit'
      | 'lease_expired'
      | 'in_flight'
      | 'failure_backoff'
      | 'fresh';
    outcome: 'allow' | 'deny' | 'unavailable' | 'fallback';
    ageMs?: number;
  }) => void;
  onSuppressedRequest?: (input: {
    source: 'directory';
    reason: 'lease_hit' | 'in_flight' | 'failure_backoff';
  }) => void;
  onInvalidation?: (input: {
    source: 'cache';
    reason: 'mutation' | 'event_dirty' | 'auth_reject' | 'catch_up';
  }) => void;
  /** Called only when a successful result belongs to the current generation. */
  onAcceptedResult?: (
    result: WorkspaceDirectoryFetchResult,
    identity: string,
  ) => void;
} = {}): {
  cached: () => Promise<WorkspaceDirectoryFetchResult>;
  read: () => Promise<WorkspaceDirectoryFetchResult>;
  /** User-initiated authority probe: ignores a settled outage circuit. */
  fresh: () => Promise<WorkspaceDirectoryFetchResult>;
  /** Background fresh read: shares the account-wide outage circuit. */
  backgroundFresh: () => Promise<WorkspaceDirectoryFetchResult>;
  /** Keep successful display reads alive while account-directory SSE is strict. */
  setRealtimeHealthy: (healthy: boolean) => void;
  /** Retire every identity partition and fence all unsettled directory reads. */
  resetIdentity: () => void;
  invalidate: (reason?: 'event_dirty' | 'auth_reject' | 'catch_up') => void;
  refreshAfterMutation: () => Promise<WorkspaceDirectoryFetchResult>;
} {
  const fetchDirectory =
    options.fetchDirectory ?? (() => fetchNativeHubWorkspaceDirectory());
  const identityKey = options.identityKey ?? nativeHubWorkspaceDirectoryIdentity;
  const ttlMs = Math.max(0, options.ttlMs ?? DEFAULT_DIRECTORY_CACHE_TTL_MS);
  const failureBackoffMinMs = Math.max(
    1,
    options.failureBackoffMinMs ?? DEFAULT_DIRECTORY_FAILURE_BACKOFF_MIN_MS,
  );
  const failureBackoffMaxMs = Math.max(
    failureBackoffMinMs,
    options.failureBackoffMaxMs ?? DEFAULT_DIRECTORY_FAILURE_BACKOFF_MAX_MS,
  );
  const now = options.now ?? Date.now;
  const random = options.random ?? Math.random;
  const cached = new Map<
    string,
    {
      generation: number;
      expiresAt: number;
      result: WorkspaceDirectoryFetchResult;
    }
  >();
  const inFlight = new Map<
    string,
    {
      generation: number;
      request: Promise<WorkspaceDirectoryFetchResult>;
    }
  >();
  const generations = new Map<string, number>();
  const failures = new Map<
    string,
    {
      result: WorkspaceDirectoryFetchResult;
      retryAt: number;
      nextDelayMs: number;
    }
  >();
  let realtimeHealthyIdentity: string | null = null;

  const generationFor = (identity: string): number =>
    generations.get(identity) ?? 0;

  const invalidateIdentity = (
    identity: string,
    preserveFailure = false,
  ): void => {
    generations.set(identity, generationFor(identity) + 1);
    cached.delete(identity);
    if (!preserveFailure) failures.delete(identity);
  };

  const resetIdentity = (): void => {
    const identities = new Set([
      ...generations.keys(),
      ...cached.keys(),
      ...inFlight.keys(),
      ...failures.keys(),
    ]);
    for (const identity of identities) invalidateIdentity(identity);
    realtimeHealthyIdentity = null;
  };

  const failureBackoffHit = (
    identity: string,
  ): WorkspaceDirectoryFetchResult | null => {
    const failure = failures.get(identity);
    if (!failure) return null;
    if (now() >= failure.retryAt) return null;
    recordDecision({
      source: 'cache',
      reason: 'failure_backoff',
      outcome: 'unavailable',
    });
    options.onSuppressedRequest?.({
      source: 'directory',
      reason: 'failure_backoff',
    });
    return failure.result;
  };

  const rememberFailure = (
    identity: string,
    result: WorkspaceDirectoryFetchResult,
  ): void => {
    // Authentication rejection has its own credential-revision state machine.
    // Do not hide a newly refreshed credential behind the old identity's
    // transport circuit if an integration returns the same fingerprint.
    if (result.reason === 'unauthorized') {
      failures.delete(identity);
      return;
    }
    const prior = failures.get(identity);
    const delayMs = prior?.nextDelayMs ?? failureBackoffMinMs;
    // Positive jitter in [100%, 150%) spreads a fleet-wide outage without ever
    // retrying faster than the configured base floor. `failureBackoffMaxMs`
    // caps the exponential base; keeping jitter above that base is what avoids
    // every daemon re-synchronizing once the streak reaches its ceiling.
    const jitteredDelayMs = Math.max(
      1,
      Math.floor(
        delayMs
        * (1 + Math.min(0.999_999, Math.max(0, random())) * 0.5),
      ),
    );
    failures.set(identity, {
      result,
      retryAt: now() + jitteredDelayMs,
      nextDelayMs: Math.min(delayMs * 2, failureBackoffMaxMs),
    });
  };

  const recordDecision = (
    input: Parameters<NonNullable<typeof options.onDecision>>[0],
  ): void => {
    options.onDecision?.(input);
  };

  const start = (
    identity: string,
    reason: 'cold' | 'lease_expired' | 'fresh',
  ): Promise<WorkspaceDirectoryFetchResult> => {
    const generation = generationFor(identity);
    const pending = inFlight.get(identity);
    if (pending?.generation === generation) {
      options.onSuppressedRequest?.({ source: 'directory', reason: 'in_flight' });
      return pending.request;
    }
    const request = fetchDirectory()
      .then((result) => {
        if (result.ok && generationFor(identity) === generation) {
          failures.delete(identity);
          cached.set(identity, {
            generation,
            expiresAt: now() + ttlMs,
            result,
          });
          options.onAcceptedResult?.(result, identity);
        } else if (!result.ok && generationFor(identity) === generation) {
          rememberFailure(identity, result);
        }
        recordDecision({
          source: 'directory',
          reason,
          outcome: result.ok ? 'allow' : 'unavailable',
        });
        return result;
      })
      .catch((error) => {
        recordDecision({
          source: 'directory',
          reason,
          outcome: 'unavailable',
        });
        throw error;
      })
      .finally(() => {
        if (inFlight.get(identity)?.request === request) {
          inFlight.delete(identity);
        }
      });
    inFlight.set(identity, { generation, request });
    return request;
  };

  return {
    cached: () => {
      const identity = identityKey();
      const cachedEntry = cached.get(identity);
      if (
        cachedEntry
        && cachedEntry.generation === generationFor(identity)
        && now() < cachedEntry.expiresAt
      ) {
        const ageMs = Math.max(0, ttlMs - (cachedEntry.expiresAt - now()));
        recordDecision({
          source: 'cache',
          reason: 'lease_hit',
          outcome: 'allow',
          ageMs,
        });
        options.onSuppressedRequest?.({ source: 'directory', reason: 'lease_hit' });
        return Promise.resolve(cachedEntry.result);
      }
      const reason = cachedEntry ? 'lease_expired' : 'cold';
      recordDecision({ source: 'cache', reason, outcome: 'fallback' });
      return Promise.resolve({ ok: false, items: [] });
    },
    read: () => {
      const identity = identityKey();
      const cachedEntry = cached.get(identity);
      if (
        cachedEntry
        && cachedEntry.generation === generationFor(identity)
        && (
          now() < cachedEntry.expiresAt
          || realtimeHealthyIdentity === identity
        )
      ) {
        const ageMs = Math.max(0, ttlMs - (cachedEntry.expiresAt - now()));
        recordDecision({
          source: 'cache',
          reason: 'lease_hit',
          outcome: 'allow',
          ageMs,
        });
        options.onSuppressedRequest?.({ source: 'directory', reason: 'lease_hit' });
        return Promise.resolve(cachedEntry.result);
      }
      const backoffResult = failureBackoffHit(identity);
      if (backoffResult) return Promise.resolve(backoffResult);
      const reason = cachedEntry ? 'lease_expired' : 'cold';
      cached.delete(identity);
      return start(identity, reason);
    },
    fresh: () => start(identityKey(), 'fresh'),
    backgroundFresh: () => {
      const identity = identityKey();
      const backoffResult = failureBackoffHit(identity);
      return backoffResult
        ? Promise.resolve(backoffResult)
        : start(identity, 'fresh');
    },
    setRealtimeHealthy: (healthy) => {
      const identity = identityKey();
      realtimeHealthyIdentity = healthy ? identity : null;
    },
    resetIdentity,
    invalidate: (reason = 'event_dirty') => {
      // A dirty event voids successful state, but a sustained event storm must
      // not punch through the account-wide outage circuit on every frame.
      // Explicit catch-up/auth boundaries and successful mutations remain
      // stronger signals and still clear the circuit immediately.
      invalidateIdentity(identityKey(), reason === 'event_dirty');
      options.onInvalidation?.({ source: 'cache', reason });
    },
    refreshAfterMutation: async () => {
      // A read that started before the remote mutation can still be in flight
      // after the mutation commits. Drain it, then deliberately start another
      // fetch so the settled lease is based on post-mutation authority.
      const identity = identityKey();
      // The mutation has already succeeded upstream, which is a stronger
      // recovery signal than the old failed directory probe. Refresh its
      // authority immediately instead of waiting behind the read circuit.
      failures.delete(identity);
      const pending = inFlight.get(identity)?.request;
      if (pending) await pending.catch(() => undefined);
      invalidateIdentity(identity);
      options.onInvalidation?.({ source: 'cache', reason: 'mutation' });
      return start(identityKey(), 'fresh');
    },
  };
}

/**
 * Read-only facade for callers that only need the bounded directory lease.
 * Production daemon wiring uses one shared broker for reads and mutations.
 */
export function createCachedWorkspaceDirectoryFetcher(options: {
  fetchDirectory?: () => Promise<WorkspaceDirectoryFetchResult>;
  identityKey?: () => string;
  ttlMs?: number;
  failureBackoffMinMs?: number;
  failureBackoffMaxMs?: number;
  now?: () => number;
  random?: () => number;
} = {}): () => Promise<WorkspaceDirectoryFetchResult> {
  return createWorkspaceDirectoryAuthorityBroker(options).read;
}

/**
 * Mutation authorization must not reuse a settled directory result, but
 * concurrent checks from the same Hub session may share one authority read.
 * Partitioning the in-flight request by session identity prevents an account
 * switch from authorizing account B with account A's membership directory.
 */
export function createFreshWorkspaceDirectoryFetcher(options: {
  fetchDirectory?: () => Promise<WorkspaceDirectoryFetchResult>;
  identityKey?: () => string;
} = {}): () => Promise<WorkspaceDirectoryFetchResult> {
  return createWorkspaceDirectoryAuthorityBroker(options).fresh;
}

export async function fetchNativeHubWorkspaceDirectory(
  options: NativeHubWorkspaceContextOptions = {},
): Promise<WorkspaceDirectoryFetchResult> {
  const fetchImpl = options.fetch ?? fetch;
  const readSession = options.readSession ?? readNativeHubControlApiContext;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const configuredEnv = typeof options.configuredEnv === 'function'
    ? options.configuredEnv()
    : (options.configuredEnv ?? {});
  const session = readSession(process.env, configuredEnv);
  // No local Hub session is an authoritative signed-out identity, not an
  // authority outage. Returning a successful empty directory lets clients
  // clear a previously cached Team selection instead of preserving it forever.
  if (!session || !session.controlKey || !session.apiUrl) return { ok: true, items: [] };
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const discovery = await fetchImpl(new URL('/api/v1/capabilities', session.apiUrl), {
      method: 'GET', headers: { accept: 'application/json', 'cache-control': 'no-store' },
      signal: controller.signal, redirect: 'error',
    });
    const native = discovery.status === 200 ? parseNativeHubCapabilities(await discovery.json()) : null;
    if (!native?.capabilities.includes('workspace-authority-fresh-v1')) return { ok: false, items: [], reason: 'upstream', status: 501 };
    const response = await fetchImpl(new URL('/api/v1/workspaces?fresh=required', session.apiUrl), {
      method: 'GET',
      headers: { authorization: `Bearer ${session.controlKey}`, [NATIVE_HUB_INVOCATION_SOURCE_HEADER]: 'design-loom-daemon', 'cache-control': 'no-store' },
      signal: controller.signal,
      redirect: 'error',
    });
    if (!response.ok) {
      recordDiagnosticFailure({ source: 'workspace-directory', status: response.status, env: process.env });
      if (response.status === 401 || response.status === 403) {
        if (!options.readSession) {
          markNativeHubAuthorizationExpired(process.env, configuredEnv);
        }
        return {
          ok: false,
          items: [],
          reason: 'unauthorized',
          status: response.status,
        };
      }
      return {
        ok: false,
        items: [],
        reason: 'upstream',
        status: response.status,
      };
    }
    const payload = await response.json() as unknown;
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      recordDiagnosticFailure({ source: 'workspace-directory', status: 502, env: process.env });
      return { ok: false, items: [], reason: 'upstream', status: 502 };
    }
    const envelope = payload as Record<string, unknown>;
    const expectedUserId = session.user?.id?.trim() || null;
    if (envelope.schemaVersion !== 1 || envelope.authority !== 'fresh'
      || typeof envelope.userId !== 'string' || !envelope.userId.trim()
      || (expectedUserId !== null && envelope.userId !== expectedUserId)) {
      recordDiagnosticFailure({ source: 'workspace-directory', status: 502, env: process.env });
      return { ok: false, items: [], reason: 'upstream', status: 502 };
    }
    const items = parseNativeHubWorkspaceDirectory(envelope);
    if (!items) {
      recordDiagnosticFailure({ source: 'workspace-directory', status: 502, env: process.env });
      return { ok: false, items: [], reason: 'upstream', status: 502 };
    }
    getDiagnosticsEvidence()?.observeDirectory(items);
    return { ok: true, items };
  } catch (error) {
    recordDiagnosticFailure({ source: 'workspace-directory', error, timedOut: controller.signal.aborted, env: process.env });
    return { ok: false, items: [], reason: 'network' };
  } finally {
    clearTimeout(timeout);
  }
}

export async function listNativeHubWorkspaceDirectory(
  options: NativeHubWorkspaceContextOptions = {},
): Promise<WorkspaceDirectoryItem[]> {
  return (await fetchNativeHubWorkspaceDirectory(options)).items;
}

/**
 * Select the workspace-context provider for this run. The native Hub source is
 * used in production and live end-to-end runs; every other value keeps the dev
 * stub, so demo and tools-dev runs driven by the dev PUT remain unaffected.
 */
export function createWorkspaceContextProviderFromEnv(
  env: NodeJS.ProcessEnv = process.env,
  options: Pick<
    NativeHubWorkspaceContextOptions,
    | 'configuredEnv'
    | 'fetchWorkspaceDirectory'
    | 'getActiveWorkspaceId'
    | 'readSession'
    | 'replaceLocalSelection'
  > = {},
): WorkspaceContextProvider {
  if (workspaceContextSourceIsHub(env)) {
    return createNativeHubWorkspaceContextProvider(options);
  }
  return createDevWorkspaceContextProvider();
}

function str(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}
