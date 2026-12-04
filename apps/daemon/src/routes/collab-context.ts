import { getDiagnosticsEvidence, recordDiagnosticFailure } from '../services/diagnostics-evidence.js';
import type { Express, Request, Response } from 'express';
import type {
  NativeHubMemberDirectoryEntry,
  NativeHubMembersResponse,
  WorkspaceDirectoryItem,
  WorkspaceDirectoryResponse,
  WorkspaceCollabContext,
  WorkspaceContextResponse,
  WorkspaceActiveResponse,
  WorkspaceMemberGrantItem,
  WorkspaceMemberGrantResult,
  WorkspaceMembersGrantResponse,
  WorkspaceInvalidationSsePayload,
} from '@open-design/contracts';
import {
  isGitLabUsername,
  isWorkspaceMemberAccessRole,
  normalizeGitLabUsername,
  parseWorkspaceMembersGrantResponse,
} from '@open-design/contracts';
import {
  parseWorkspaceCollabContext,
  type WorkspaceContextProvider,
} from '../collab/workspace-context.js';
import {
  listNativeHubWorkspaceDirectory,
  workspaceContextFromDirectoryItem,
  type WorkspaceDirectoryFetchResult,
} from '../collab/native-hub-workspace-context.js';
import {
  nativeHubAuthorizationFailureForRequest,
  verifyWorkspaceRequestContext,
  type VerifiedWorkspaceRequestContextResult,
} from '../collab/request-workspace-context.js';
import { requestWithWorkspaceNavigationScope } from '../collab/workspace-resource-mutation.js';
import { sendApiError } from '../http/api-errors.js';
import type { HubClient } from '../auth/hub-client.js';
import type { WorkspaceAuthority } from '../collab/workspace-authority-registry.js';
import { registerNativeHubMessageCenterRoutes } from './native-hub-message-center.js';

export type WorkspaceEventSink = (payload: WorkspaceInvalidationSsePayload) => void;
export type WorkspaceEventSinksByWorkspace =
  Map<string, Set<WorkspaceEventSink>>;

/**
 * Deliver one thin invalidation only to clients whose EventSource connection
 * was freshly verified for the affected Workspace. Member identity is still
 * verified at subscription time; delivery is workspace-wide because roster,
 * catalog, context, and membership changes legitimately invalidate every
 * active member's view of that Workspace.
 */
export function emitWorkspaceEventToScope(
  sinksByWorkspace: WorkspaceEventSinksByWorkspace,
  workspaceIdInput: string,
  payload: WorkspaceInvalidationSsePayload,
): boolean {
  const workspaceId = workspaceIdInput.trim();
  if (!workspaceId) return false;
  const sinks = sinksByWorkspace.get(workspaceId);
  if (!sinks || sinks.size === 0) return false;
  for (const sink of Array.from(sinks)) {
    try {
      sink(payload);
    } catch {
      sinks.delete(sink);
    }
  }
  if (sinks.size === 0) sinksByWorkspace.delete(workspaceId);
  return true;
}

/**
 * Deliver an account-level dirty signal through every already-authorized local
 * Workspace stream. The payload deliberately contains no Workspace id/content,
 * so this broad local nudge reveals no cross-workspace data; each browser then
 * re-reads the account directory through the daemon's current credential.
 */
export function emitWorkspaceEventToAllScopes(
  sinksByWorkspace: WorkspaceEventSinksByWorkspace,
  payload: Extract<
    WorkspaceInvalidationSsePayload,
    { type: 'workspace-directory-changed' }
  >,
): boolean {
  let emitted = false;
  for (const [workspaceId, sinks] of Array.from(sinksByWorkspace)) {
    for (const sink of Array.from(sinks)) {
      try {
        sink(payload);
        emitted = true;
      } catch {
        sinks.delete(sink);
      }
    }
    if (sinks.size === 0) sinksByWorkspace.delete(workspaceId);
  }
  return emitted;
}

export interface RegisterCollabContextRoutesDeps {
  workspaceContext: WorkspaceContextProvider;
  /** Current configured environment for synthesized contexts. */
  configuredEnv?: () => Record<string, string>;
  /** Optional settled verifier for exact-scoped display GETs. Mutations and
   * SSE subscriptions retain their fresh directory verification below. */
  verifyWorkspaceReadAuthority?: (
    req: Request,
  ) => Promise<VerifiedWorkspaceRequestContextResult>;
  /** Returns an exact, strict-SSE-backed membership only in adaptive mode.
   * Null preserves the legacy directory preflight byte-for-byte. */
  readCachedWorkspaceAuthority?: (
    req: Request,
    workspaceId: string,
  ) => WorkspaceCollabContext | null;
  /** Request-bound native Hub identity. Never falls back to another user's key. */
  nativeHubForRequest?: (req: Request) => {
    hub: Pick<HubClient, 'hubUrl' | 'workspaceMemberGrant' | 'workspaceMembers'>;
    controlKey: string;
  } | null;
  /**
   * The team's native Hub member directory (memberId → {displayName, role}),
   * so the web client can resolve comment authors + the shared-project owner to
   * a name + role.
   */
  listMembers?: (
    context: WorkspaceCollabContext,
    req?: Request,
  ) => Promise<NativeHubMemberDirectoryEntry[]>;
  /**
   * Client-local restart default. Data-plane routes never use it as authority;
   * each tab continues to carry its exact Workspace and member identity.
   */
  activeWorkspace?: {
    get(): string | null;
    set(workspaceId: string): Promise<void>;
    clear(): Promise<void>;
    clearIf(workspaceId: string): Promise<boolean>;
  };
  /**
   * Announce that one tab selected `workspaceId`, after a fresh membership
   * directory read confirms the exact Workspace/member pair.
   *
   * Caches are keyed by explicit scope, so this only warms the selected scope;
   * it never changes or checks daemon-global active/current state. It is
   * deliberately fire-and-forget: the response must not wait on warming.
   */
  onWorkspaceSwitched?: (workspaceId: string) => void;
  /** Injectable for tests; defaults to the native Hub workspace directory API. */
  listWorkspaceDirectory?: (req?: Request) => Promise<WorkspaceDirectoryItem[]>;
  /**
   * Directory read with an authoritative-success bit. An unavailable backend
   * must never be collapsed into a confirmed empty membership list.
   */
  fetchWorkspaceDirectory?: (req?: Request) => Promise<WorkspaceDirectoryFetchResult>;
  /**
   * Force-refresh membership authority after a GitLab Group mutation.
   */
  refreshWorkspaceDirectoryAfterMutation?: (req?: Request) => Promise<WorkspaceDirectoryFetchResult>;
  /**
   * Collab realtime hop-2 — the workspace-scoped invalidation SSE seams. When
   * both are provided the daemon registers `GET /api/workspace/events`; the route
   * adds its per-connection sink to `workspaceEventSinks` (fed by the
   * workspace-invalidation poller) and drops it on disconnect. Omitted in tests
   * that do not exercise the stream — the route then 404s cleanly.
   */
  createSseResponse?: (res: unknown, opts?: unknown) => {
    send: (event: string, data: unknown, id?: string | number | null) => boolean;
  };
  workspaceEventSinks?: WorkspaceEventSinksByWorkspace;
  /** Keep one native Hub event carrier while this local Workspace SSE is open. */
  retainWorkspaceEventInterest?: (workspaceId: string) => () => void;
  /** Best-effort PostHog group update; never affects the route response. */
  observeWorkspace?: (
    req: Request,
    context: WorkspaceCollabContext,
    properties?: Record<string, unknown>,
  ) => Promise<void> | void;
  /**
   * F10d: multi-user daemons derive every hub session from the request
   * principal. `PUT /api/workspace/context` is refused, the active-workspace
   * pin lives on the principal's authority entry (in memory) instead of the
   * daemon file store, and Group mutations use the caller's own key.
   */
  multiUser?: boolean;
  authorityFor?: (req: Request) => Pick<WorkspaceAuthority, 'activeWorkspaceId'> & { directory?: Pick<WorkspaceAuthority['directory'], 'refreshAfterMutation'> };
}

/**
 * Enrichment may add display metadata, but it must not rewrite the
 * exact Workspace authority already proven by the membership directory.
 */
function enrichVerifiedWorkspaceContext(
  verified: WorkspaceCollabContext,
  enriched: WorkspaceCollabContext | null | undefined,
): WorkspaceCollabContext {
  if (
    !enriched
    || enriched.workspaceId !== verified.workspaceId
    || enriched.workspaceMemberId !== verified.workspaceMemberId
  ) {
    return verified;
  }
  const { teamId: _enrichedTeamId, ...enrichedMetadata } = enriched;
  return {
    ...enrichedMetadata,
    workspaceId: verified.workspaceId,
    workspaceType: verified.workspaceType,
    workspaceMemberId: verified.workspaceMemberId,
    role: verified.role,
    memberStatus: verified.memberStatus,
    lifecycleState: verified.lifecycleState,
    permissions: verified.permissions,
    ...(verified.teamId ? { teamId: verified.teamId } : {}),
  };
}

function workspaceGroupProperties(
  context: WorkspaceCollabContext,
): Record<string, unknown> {
  return {
    workspace_type: context.workspaceType,
    workspace_lifecycle: context.lifecycleState,
  };
}

/**
 * Parse the direct GitLab Group member batch. Only the typed GitLab membership
 * request may reach GitLab.
 */
function parseWorkspaceMemberGrantItems(
  body: unknown,
): WorkspaceMemberGrantItem[] | null {
  if (!body || typeof body !== 'object') return null;
  const rows = (body as { members?: unknown }).members;
  if (!Array.isArray(rows) || rows.length === 0 || rows.length > 50) return null;
  const items: WorkspaceMemberGrantItem[] = [];
  for (const row of rows) {
    if (!row || typeof row !== 'object') return null;
    const candidate = row as { target?: unknown; accessRole?: unknown };
    if (!candidate.target || typeof candidate.target !== 'object') return null;
    const target = candidate.target as { kind?: unknown; username?: unknown };
    if (target.kind !== 'username' || typeof target.username !== 'string') return null;
    const username = normalizeGitLabUsername(target.username);
    if (!isGitLabUsername(username) || !isWorkspaceMemberAccessRole(candidate.accessRole)) return null;
    items.push({ target: { kind: 'username', username }, accessRole: candidate.accessRole });
  }
  return items;
}

/**
 * Workspace-context route: the daemon's native collaboration seam. The
 * web client fetches an explicitly selected workspace context here to decide
 * whether collab runs and who the present member is (resolveCollabSession). In
 * production the provider proxies the native Hub; the dev provider is settable
 * via PUT so a tools-dev run can exercise the path before a Hub is reachable.
 */
export function registerCollabContextRoutes(app: Express, deps: RegisterCollabContextRoutesDeps): void {
  const { workspaceContext } = deps;
  const configuredEnv = () => deps.configuredEnv?.() ?? {};
  const multiUser = deps.multiUser === true;
  const nativeHubForRequest = (req: Request) => deps.nativeHubForRequest?.(req) ?? null;
  registerNativeHubMessageCenterRoutes(app, {
    targetForRequest: (req) => {
      const target = nativeHubForRequest(req);
      return target ? { hubUrl: target.hub.hubUrl, controlKey: target.controlKey } : null;
    },
  });
  // Per-request active-workspace pin. Single-user: the daemon file store.
  // Multi-user: the principal's in-memory authority entry (F10d §6.2).
  const activeWorkspaceFor = (req: Request) => {
    if (!multiUser) return deps.activeWorkspace;
    const entry = deps.authorityFor?.(req);
    if (!entry) return undefined;
    return {
      get: () => entry.activeWorkspaceId,
      set: async (workspaceId: string) => { entry.activeWorkspaceId = workspaceId; },
      clear: async () => { entry.activeWorkspaceId = null; },
      clearIf: async (workspaceId: string) => {
        if (entry.activeWorkspaceId !== workspaceId) return false;
        entry.activeWorkspaceId = null;
        return true;
      },
    };
  };
  const listMembers = deps.listMembers ?? (async (context, req) => {
    if (!req) throw new Error('native hub request identity is required');
    const target = nativeHubForRequest(req);
    if (!target) throw new Error('native hub session is unavailable');
    const result = await target.hub.workspaceMembers(target.controlKey, context.workspaceId);
    if (result.status !== 200 || !('body' in result) || !result.body || typeof result.body !== 'object') {
      throw new Error(`native hub member directory failed (${result.status})`);
    }
    const rows = (result.body as { members?: unknown }).members;
    if (!Array.isArray(rows)) throw new Error('native hub member directory returned an invalid body');
    const members: NativeHubMemberDirectoryEntry[] = [];
    for (const row of rows) {
      if (!row || typeof row !== 'object') throw new Error('native hub member directory returned an invalid row');
      const member = row as Record<string, unknown>;
      const memberId = typeof member.memberId === 'string' ? member.memberId.trim() : '';
      const displayName = typeof member.displayName === 'string' ? member.displayName.trim() : '';
      const role = member.role;
      if (!memberId || !displayName || (role !== 'owner' && role !== 'admin' && role !== 'member')) {
        throw new Error('native hub member directory returned an invalid row');
      }
      members.push({ memberId, displayName, role });
    }
    return members;
  });
  const listWorkspaceDirectory =
    deps.listWorkspaceDirectory ?? ((_req?: Request) => listNativeHubWorkspaceDirectory());
  // Every directory read below is bound to the request that asked for it, so
  // the per-principal partition is selected explicitly rather than through
  // the ALS fallback (F10d).
  const fetchWorkspaceDirectory =
    deps.fetchWorkspaceDirectory ??
    (async (req?: Request): Promise<WorkspaceDirectoryFetchResult> => ({
      ok: true,
      items: await listWorkspaceDirectory(req),
    }));
  const fetchWorkspaceDirectoryFor = (req: Request) => () => fetchWorkspaceDirectory(req);
  const sendWorkspaceVerificationFailure = (
    res: Response,
    verified: Exclude<
      VerifiedWorkspaceRequestContextResult,
      { ok: true }
    >,
  ) => verified.code === 'PRINCIPAL_REQUIRED'
    || verified.code === 'HUB_LOGIN_REQUIRED'
    || verified.code === 'USER_PRINCIPAL_REQUIRED'
    ? sendApiError(res, verified.status, verified.code, verified.message, {
        retryable: false,
      })
    : res.status(verified.status).json({
        error: verified.code,
        message: verified.message,
        ...(verified.retryable ? { retryable: true } : {}),
      });

  // GitLab-native Group membership. Each row names an existing GitLab username
  // and one of GitLab's Reporter/Developer/Maintainer access roles. The Hub
  // performs the mutation with this requester's OAuth token; there is no email,
  // token, acceptance page, or desktop continuation.
  app.post('/api/workspace/members', async (req, res) => {
    res.setHeader('cache-control', 'no-store');
    const items = parseWorkspaceMemberGrantItems(req.body);
    if (!items) return res.status(400).json({ error: 'invalid_members' });

    const verified = await verifyWorkspaceRequestContext({
      req,
      fetchWorkspaceDirectory: fetchWorkspaceDirectoryFor(req),
      configuredEnv: configuredEnv(),
      requireTeam: true,
    });
    if (!verified.ok) return sendWorkspaceVerificationFailure(res, verified);
    const context = verified.context;
    if (!context.permissions.canManageMembers || !context.permissions.canInviteMembers) {
      return res.status(403).json({ error: 'forbidden' });
    }

    const target = nativeHubForRequest(req);
    if (!target?.controlKey) return res.status(401).json({ error: 'no_session' });

    const results: WorkspaceMemberGrantResult[] = [];
    let changed = false;
    for (let index = 0; index < items.length; index += 1) {
      const item = items[index]!;
      let response;
      try {
        response = await target.hub.workspaceMemberGrant(
          target.controlKey,
          context.workspaceId,
          item,
        );
      } catch {
        results.push({ target: item.target, ok: false, error: 'gitlab_unavailable' });
        continue;
      }
      if (response.status === 0 || !('body' in response)) {
        results.push({ target: item.target, ok: false, error: 'gitlab_unavailable' });
        continue;
      }
      if (response.status === 401) {
        const rawError = response.body && typeof response.body === 'object'
          ? (response.body as { error?: unknown }).error
          : null;
        const error = rawError === 'gitlab_session_revoked'
          ? rawError
          : 'no_session';
        // A batch may already have changed earlier members. Preserve those
        // successful results and mark every unattempted row explicitly rather
        // than turning the whole request into a misleading request-wide 401.
        // The revoked session cannot make a later row succeed, so stop here.
        for (let remaining = index; remaining < items.length; remaining += 1) {
          results.push({ target: items[remaining]!.target, ok: false, error });
        }
        break;
      }
      if (response.status < 200 || response.status >= 300) {
        const rawError = response.body && typeof response.body === 'object'
          ? (response.body as { error?: unknown }).error
          : null;
        const error = typeof rawError === 'string' && /^[a-z0-9_]{1,64}$/.test(rawError)
          ? rawError
          : `member_${response.status}`;
        results.push({ target: item.target, ok: false, error });
        continue;
      }
      const parsed = parseWorkspaceMembersGrantResponse({
        results: [{ target: item.target, ok: true, ...(response.body as object) }],
      });
      const result = parsed?.results[0];
      if (!result?.ok) {
        results.push({ target: item.target, ok: false, error: 'invalid_member_response' });
        continue;
      }
      results.push(result);
      changed = changed || result.outcome !== 'unchanged';
    }
    if (changed) {
      await deps.refreshWorkspaceDirectoryAfterMutation?.(req).catch(() => undefined);
    }
    const body: WorkspaceMembersGrantResponse = { results };
    return res.json(body);
  });

  app.get('/api/workspace/context', async (req, res) => {
    const authorization = req.header('authorization') ?? undefined;
    const verified = deps.verifyWorkspaceReadAuthority
      ? await deps.verifyWorkspaceReadAuthority(req)
      : await verifyWorkspaceRequestContext({
          req,
          fetchWorkspaceDirectory: fetchWorkspaceDirectoryFor(req),
          configuredEnv: configuredEnv(),
        });
    if (!verified.ok) {
      recordDiagnosticFailure({ source: 'workspace-context', status: verified.status });
      return sendWorkspaceVerificationFailure(res, verified);
    }
    const enriched = await workspaceContext.resolveExact?.({
      authorization,
      workspaceId: verified.context.workspaceId,
    }).catch(() => null);
    const context = enrichVerifiedWorkspaceContext(verified.context, enriched);
    getDiagnosticsEvidence()?.observeContext(context);
    const body: WorkspaceContextResponse = { context };
    void deps.observeWorkspace?.(req, context, workspaceGroupProperties(context));
    res.json(body);
  });

  // Collab realtime hop-2: workspace-scoped invalidation SSE. Browser-owned
  // EventSource cannot send custom headers, so it carries the exact
  // Workspace/member pair in the navigation query. The pair is promoted to
  // the normal request-header shape, freshly directory-verified, then used
  // only to select the sink partition; authority-bearing role/lifecycle bits
  // always come from the verified directory context.
  //
  // Carries thin
  // `WorkspaceInvalidationSsePayload` signals (`team-projects-changed`,
  // `members-changed`, `workspace-context-changed`); the web
  // re-fetches the affected resource on receipt. Modeled on the project events
  // SSE (`/api/projects/:id/events`): one flat sink set, dropped on disconnect
  // via `res.on('close')`. No event buffer — a disconnect gap is closed by the
  // client's reconnect snapshot re-fetch, not a server-side replay.
  const { createSseResponse, workspaceEventSinks } = deps;
  if (createSseResponse && workspaceEventSinks) {
    app.get('/api/workspace/events', async (req, res) => {
      const scopedRequest = requestWithWorkspaceNavigationScope(req);
      if (scopedRequest === 'conflict') {
        res.status(400).json({
          error: 'WORKSPACE_CONTEXT_CONFLICT',
          message: 'workspace header and navigation scope must match',
        });
        return;
      }
      const verified = await verifyWorkspaceRequestContext({
        req: scopedRequest,
        fetchWorkspaceDirectory: fetchWorkspaceDirectoryFor(req),
        configuredEnv: configuredEnv(),
      });
      if (!verified.ok) {
        sendWorkspaceVerificationFailure(res, verified);
        return;
      }
      const workspaceId = verified.context.workspaceId;
      const sse = createSseResponse(res);
      const sink: WorkspaceEventSink = (payload) => {
        const type =
          payload && typeof payload === 'object' && 'type' in payload
            ? String((payload as { type: unknown }).type)
            : 'message';
        sse.send(type, payload);
      };
      let workspaceSinks = workspaceEventSinks.get(workspaceId);
      if (!workspaceSinks) {
        workspaceSinks = new Set();
        workspaceEventSinks.set(workspaceId, workspaceSinks);
      }
      workspaceSinks.add(sink);
      const releaseWorkspaceEventInterest =
        deps.retainWorkspaceEventInterest?.(workspaceId) ?? (() => undefined);
      // Handshake so the client treats the stream as live and resets its
      // reconnect backoff immediately (mirrors the project stream's `ready`).
      sse.send('ready', { at: Date.now() });
      const cleanup = () => {
        workspaceSinks?.delete(sink);
        if (workspaceSinks?.size === 0) {
          workspaceEventSinks.delete(workspaceId);
        }
        releaseWorkspaceEventInterest();
      };
      res.on('close', cleanup);
      res.on('finish', cleanup);
    });
  }

  app.get('/api/workspace/directory', async (req, res) => {
    const directory = await fetchWorkspaceDirectory(req).catch(
      (): WorkspaceDirectoryFetchResult => ({ ok: false, items: [] }),
    );
    if (!directory.ok) {
      recordDiagnosticFailure({ source: 'local-api', operation: '/api/workspace/directory', status: directory.reason === 'unauthorized' ? 401 : 503 });
      if (directory.reason === 'unauthorized') {
        const failure = nativeHubAuthorizationFailureForRequest(req);
        return sendApiError(
          res,
          failure.status,
          failure.code,
          failure.message,
          { retryable: false },
        );
      }
      return res.status(503).json({
        error: 'WORKSPACE_AUTHORITY_UNAVAILABLE',
        message: 'workspace membership authority is temporarily unavailable',
        retryable: true,
      });
    }
    const items = directory.items;
    const claimed = await verifyWorkspaceRequestContext({
      req,
      fetchWorkspaceDirectory: async () => directory,
      configuredEnv: configuredEnv(),
    });
    const activeWorkspace = activeWorkspaceFor(req);
    const savedWorkspaceId = activeWorkspace?.get()?.trim() || null;
    const workspaceIsVisible = (workspaceId: string | null) => Boolean(
      workspaceId
      && items.some(
        (item) =>
          item.workspaceId === workspaceId
          && item.memberStatus === 'active'
          && item.lifecycleState !== 'deleted',
      ),
    );
    const savedWorkspaceIsVisible = workspaceIsVisible(savedWorkspaceId);
    if (savedWorkspaceId && !savedWorkspaceIsVisible) {
      await activeWorkspace?.clearIf(savedWorkspaceId).catch(() => false);
    }
    const currentWorkspaceId = activeWorkspace?.get()?.trim() || null;
    const currentWorkspaceIsVisible = workspaceIsVisible(currentWorkspaceId);
    let activeWorkspaceId = currentWorkspaceIsVisible ? currentWorkspaceId : null;
    // In multi-user mode the selector middleware injects the personal pair on a
    // headerless request; that default must not masquerade as a user pin.
    const selectorIsDefault = multiUser && req.workspaceSelector?.source === 'default';
    if (claimed.ok && !(selectorIsDefault && activeWorkspaceId)) {
      activeWorkspaceId = claimed.context.workspaceId;
    }
    const body: WorkspaceDirectoryResponse = { items, activeWorkspaceId };
    res.json(body);
  });

  app.put('/api/workspace/active', async (req, res) => {
    const raw = req.body as { workspaceId?: unknown; workspaceMemberId?: unknown } | null;
    const workspaceId = typeof raw?.workspaceId === 'string' ? raw.workspaceId.trim() : '';
    const workspaceMemberId =
      typeof raw?.workspaceMemberId === 'string' ? raw.workspaceMemberId.trim() : '';
    if (!workspaceId) return res.status(400).json({ error: 'missing_workspace_id' });
    if (!workspaceMemberId) {
      return res.status(400).json({ error: 'missing_workspace_member_id' });
    }

    const directoryResult = await fetchWorkspaceDirectory(req).catch(
      (): WorkspaceDirectoryFetchResult => ({ ok: false, items: [] }),
    );
    if (!directoryResult.ok) {
      if (directoryResult.reason === 'unauthorized') {
        const failure = nativeHubAuthorizationFailureForRequest(req);
        return sendApiError(
          res,
          failure.status,
          failure.code,
          failure.message,
          { retryable: false },
        );
      }
      return res.status(503).json({
        error: 'WORKSPACE_AUTHORITY_UNAVAILABLE',
        message: 'workspace membership authority is temporarily unavailable',
        retryable: true,
      });
    }
    const directory = directoryResult.items;
    // A directory row only authorizes a switch while it is a LIVE membership.
    // Matching on the id alone would let a listed-but-removed membership (or a
    // deleted workspace) through, and this entry is also what gets synthesized
    // into the response below — so an unfiltered match could describe a
    // workspace the caller no longer holds. This matches the context provider's
    // directory-selection predicate.
    const selected = directory.find(
      (item) =>
        item.workspaceId === workspaceId &&
        item.workspaceMemberId === workspaceMemberId &&
        item.memberStatus === 'active' &&
        item.lifecycleState !== 'deleted',
    );
    if (!selected) {
      return res.status(404).json({ error: 'workspace_not_visible' });
    }

    // The membership directory above is the authorization. Persist the choice
    // only as this client's next-start default; data-plane routes continue to
    // require the exact Workspace/member pair on every request, so another tab
    // already operating in a different workspace keeps its own scope.
    //
    // This used to PUT B's account-level active workspace first and fail the
    // user's click (502) when that write did not take. That row is keyed by app
    // user, so it can only ever name ONE workspace for an account whose clients
    // are in different ones: every switch yanked the other clients' server-side
    // scope. Workspace now travels per request, which is what makes N tabs and
    // clients of one account independent.
    const authorization = req.header('authorization') ?? undefined;
    const context = typeof workspaceContext.resolveExact === 'function'
      ? await workspaceContext.resolveExact!({
          authorization,
          workspaceId,
        }).catch(() => null)
      : null;
    if (
      context
      && (
        context.workspaceId !== workspaceId
        || context.workspaceMemberId !== workspaceMemberId
      )
    ) {
      return res.status(404).json({ error: 'workspace_no_longer_available' });
    }
    const resolved = context ?? workspaceContextFromDirectoryItem(selected, configuredEnv());
    try {
      await activeWorkspaceFor(req)?.set(workspaceId);
    } catch {
      return sendApiError(
        res,
        500,
        'INTERNAL_ERROR',
        'failed to persist the selected workspace',
      );
    }
    // F10d: a switch is a settled-lease boundary for THIS principal's
    // partition. Re-read its directory now, awaited inside the request so the
    // hub call carries the caller's key — the request-scoped analogue of the
    // single-user `refreshAfterMutation`. Failure is not a switch failure.
    if (multiUser && deps.authorityFor) {
      await deps.authorityFor(req).directory?.refreshAfterMutation().catch(() => undefined);
    }
    // Warm this exact workspace's cold caches before responding, but never
    // await them — a slow upstream must not delay the tab-local selection.
    deps.onWorkspaceSwitched?.(workspaceId);
    const body: WorkspaceActiveResponse = { activeWorkspaceId: workspaceId, context: resolved };
    void deps.observeWorkspace?.(req, resolved, workspaceGroupProperties(resolved));
    res.json(body);
  });

  // Member directory: the web client resolves comment authors (authorMemberId →
  // "琼羽 · Owner") and the shared-project owner name from this. Read from the
  // native Hub directory. A directory outage is retryable and must not be
  // represented as an authoritative empty roster: clients retain last-good
  // display metadata until a successful response says members really left.
  app.get('/api/workspace/members', async (req, res) => {
    const verified = deps.verifyWorkspaceReadAuthority
      ? await deps.verifyWorkspaceReadAuthority(req)
      : await verifyWorkspaceRequestContext({
          req,
          fetchWorkspaceDirectory: fetchWorkspaceDirectoryFor(req),
          configuredEnv: configuredEnv(),
          requireTeam: true,
        });
    if (!verified.ok) return sendWorkspaceVerificationFailure(res, verified);
    if (verified.context.workspaceType !== 'team') {
      return sendWorkspaceVerificationFailure(res, {
        ok: false,
        status: 403,
        code: 'WORKSPACE_ACCESS_DENIED',
        message: 'the requested workspace is not available to this member',
      });
    }
    try {
      const members = await listMembers(verified.context, req);
      const body: NativeHubMembersResponse = { members };
      return res.json(body);
    } catch {
      return sendApiError(
        res,
        503,
        'UPSTREAM_UNAVAILABLE',
        'team member directory is temporarily unavailable',
        { retryable: true },
      );
    }
  });

  // Dev/demo seam: override the in-memory context. A native Hub-backed provider does
  // not expose `set`, so this 404s in production instead of spoofing identity.
  app.put('/api/workspace/context', (req, res) => {
    if (multiUser) {
      res.setHeader('Cache-Control', 'no-store');
      return sendApiError(
        res,
        403,
        'NOT_AVAILABLE_IN_MULTI_USER',
        'the workspace context is derived from the signed-in principal',
      );
    }
    if (!workspaceContext.set) {
      return res.status(404).json({ error: 'workspace context is not settable' });
    }
    const body = req.body as unknown;
    // `null` explicitly clears the context (sign-out / leave team).
    if (body === null || (body && typeof body === 'object' && Object.keys(body).length === 0)) {
      workspaceContext.set(null);
      const cleared: WorkspaceContextResponse = { context: null };
      return res.json(cleared);
    }
    const context = parseWorkspaceCollabContext(body);
    if (!context) return res.status(400).json({ error: 'invalid workspace context' });
    workspaceContext.set(context);
    const response: WorkspaceContextResponse = { context };
    res.json(response);
  });
}
