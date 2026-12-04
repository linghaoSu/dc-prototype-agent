// Composition root, WorkspaceAuthority cluster (#24b step 4 batch 2, moved out of
// `startServer` in `server.ts`).
//
// Pure move: bodies are the previous statements with `host.` on the root values
// they read. Values `startServer` declares after this cluster, and every
// root `let`, are getters on the host. Type-checked.

import { SESSION_COOKIE, clearCookie } from '../auth/cookies.js';
import type { PreparedMultiUserAuth } from '../auth/multi-user-preflight.js';
import { currentPrincipal, hasRequestPrincipal } from '../auth/principal-context.js';
import { requestPrincipal } from '../auth/principal.js';
import type { Principal, UserPrincipal } from '../auth/principal.js';
import type { PrincipalResolver } from '../auth/resolve-principal.js';
import type { SessionStore } from '../auth/session-store.js';
import { createActiveWorkspaceSelectionStore } from '../collab/active-workspace-selection.js';
import { createCreatedProjectWorkspaceResolver } from '../collab/created-project-workspace.js';
import { createWorkspaceSelectorMiddleware } from '../collab/default-workspace-headers.js';
import { createNativeHubCollabClientFromEnv } from '../collab/native-hub-collab-client.js';
import { createNativeHubTeamProjectCatalogClientFromEnv, createNativeHubTeamProjectCatalogFromEnv, createScopedNativeHubTeamProjectCatalogClientCache } from '../collab/native-hub-team-projects.js';
import { createWorkspaceContextProviderFromEnv, createWorkspaceDirectoryAuthorityBroker, fetchNativeHubWorkspaceDirectory, nativeHubWorkspaceDirectoryIdentity, workspaceContextFromDirectoryItem } from '../collab/native-hub-workspace-context.js';
import type { WorkspaceDirectoryFetchResult } from '../collab/native-hub-workspace-context.js';
import { nativeHubContextFor } from '../collab/principal-native-hub-context.js';
import { verifyWorkspaceRequestContext } from '../collab/request-workspace-context.js';
import { bindResourceHubSession, contextToResourceHubPrincipal as unboundResourceHubPrincipal } from '../collab/resource-principal.js';
import type { ResourceHubPrincipal } from '../collab/resource-principal.js';
import { createTeamResourceVersionStore } from '../collab/team-resource-version-store.js';
import { createWorkspaceTypeRegistry } from '../collab/team-share-scope.js';
import type { resolveWorkspaceAuthorityCacheMode } from '../collab/workspace-authority-health.js';
import { SINGLETON_IDENTITY_KEY, boundPrincipalOf, createWorkspaceAuthorityRegistry, readMaxActivePrincipals } from '../collab/workspace-authority-registry.js';
import type { WorkspaceAuthority } from '../collab/workspace-authority-registry.js';
import { workspaceContextSourceIsHub } from '../collab/workspace-context-source.js';
import { withLastKnownWorkspaceContext } from '../collab/workspace-context.js';
import type { WorkspaceContextProvider } from '../collab/workspace-context.js';
import { createWorkspaceExactAuthorityCache } from '../collab/workspace-exact-authority-cache.js';
import type { WorkspaceExactAuthorityCache } from '../collab/workspace-exact-authority-cache.js';
import { createWorkspaceExactContextCache } from '../collab/workspace-exact-context-cache.js';
import type { WorkspaceExactContextCache } from '../collab/workspace-exact-context-cache.js';
import type { WorkspaceHubSubscriptionManager } from '../collab/workspace-hub-subscriptions.js';
import { localWorkspaceAccessLevelForRole, workspaceResourceContextFromRequest } from '../collab/workspace-resource-mutation.js';
import type { resolveDataDir } from '../daemon-paths.js';
import { ensureWorkspaceResource, getProject, getWorkspaceProjectByProjectId } from '../db.js';
import type { openDatabase } from '../db.js';
import type { UserDesignSystemInput } from '../design-systems/index.js';
import { createWorkspaceOwnedDesignSystem as persistWorkspaceOwnedDesignSystem } from '../design-systems/workspace-owned-create.js';
import { designSystemLogicalResourceId } from '../design-systems/workspace-team-binding.js';
import { sendApiError } from '../http/api-errors.js';
import { readNativeHubControlApiContext } from '../integrations/native-hub-context.js';
import { recordWorkspaceAuthorityDecision, recordWorkspaceAuthorityInvalidation, recordWorkspaceAuthoritySuppressedRequest } from '../metrics/workspace-authority.js';
import { teamShareProjectId } from '../routes/share.js';
import type { WorkspaceCollabContext } from '@open-design/contracts';
import path from 'node:path';

/** What the WorkspaceAuthority cluster reads from the composition root. */
export interface WorkspaceAuthorityComposeContext {
  RUNTIME_DATA_DIR: ReturnType<typeof resolveDataDir>;
  PROJECTS_DIR: string;
  workspaceAuthorityCacheMode: ReturnType<typeof resolveWorkspaceAuthorityCacheMode>;
  multiUser: boolean;
  principalAuth: PreparedMultiUserAuth | null;
  readonly sessionStore: SessionStore | null;
  readonly principalResolver: PrincipalResolver | null;
  workspaceSelectorMiddleware: ReturnType<typeof createWorkspaceSelectorMiddleware> | null;
  evictWorkspaceAuthority: ((identityKey: string) => void) | null;
  readonly workspaceHubSubscriptions: WorkspaceHubSubscriptionManager | null;
  db: ReturnType<typeof openDatabase>;
}

export type WorkspaceAuthorityServices = Awaited<ReturnType<typeof composeWorkspaceAuthority>>;

export async function composeWorkspaceAuthority(host: WorkspaceAuthorityComposeContext) {

  // ---- Projects (DB-backed) -------------------------------------------------


  // Team collaboration subsystem: presence + author-side publish scheduler.
  // Product team workspaces publish and pull through the native Hub transport;
  // local mode retains the in-memory adapter for isolated development.
  const describeCollabProject = (projectId: string) => {
    const project = getProject(host.db, projectId);
    if (!project) return null;
    return {
      name: project.name,
      skillId: project.skillId ?? null,
      designSystemId: project.designSystemId ?? null,
      createdAt: project.createdAt,
      updatedAt: project.updatedAt,
      ...(project.metadata ? { metadata: project.metadata } : {}),
    };
  };
  const activeWorkspace = createActiveWorkspaceSelectionStore(host.RUNTIME_DATA_DIR);
  // What this daemon has learned about each workspace's type, memoized from
  // exact directory/context reads it already performs. It is the
  // second witness behind the team-share invariant: a team share may only be
  // recorded in — and a project-scoped collab call may only be pinned to — a
  // workspace that can actually host a team plane. See collab/team-share-scope.ts.
  const workspaceTypes = createWorkspaceTypeRegistry();
  // ---------------------------------------------------------------------------
  // F10d — per-principal workspace authority.
  //
  // Every broker/cache below used to be one process-wide object. They are now
  // built per `WorkspaceAuthority` by `buildWorkspaceAuthority` and looked up
  // through `workspaceAuthorities`. Single-user daemons only ever see the
  // singleton, which is the same objects built from the same closures as
  // before (I-E). Multi-user daemons build one bundle per presented control
  // key; the singleton there is a SIGNED-OUT authority with no key and an
  // empty directory, so principal-less work fails closed (I-A, I-H).
  // ---------------------------------------------------------------------------
  const buildWorkspaceAuthority = (opts: {
    identityKey: string;
    principalKind: 'user' | 'singleton';
    session: typeof readNativeHubControlApiContext;
    identity: () => string;
    fetchDirectory: () => Promise<WorkspaceDirectoryFetchResult>;
    activeWorkspaceStore: typeof activeWorkspace | null;
  }): WorkspaceAuthority => {
    const exactCache = createWorkspaceExactAuthorityCache({
      identity: opts.identity,
    });
    const directory = createWorkspaceDirectoryAuthorityBroker({
      fetchDirectory: async () => {
        const result = await opts.fetchDirectory();
        if (result.ok) workspaceTypes.learn(result.items);
        return result;
      },
      identityKey: opts.identity,
      onDecision: (input) => recordWorkspaceAuthorityDecision({
        mode: host.workspaceAuthorityCacheMode,
        ...input,
      }),
      onSuppressedRequest: (input) => recordWorkspaceAuthoritySuppressedRequest({
        mode: host.workspaceAuthorityCacheMode,
        ...input,
      }),
      onInvalidation: (input) => recordWorkspaceAuthorityInvalidation({
        mode: host.workspaceAuthorityCacheMode,
        ...input,
      }),
      onAcceptedResult: (result, identity) =>
        exactCache.observe(identity, result.items),
    });
    const entry: WorkspaceAuthority = {
      identityKey: opts.identityKey,
      principalKind: opts.principalKind,
      nativeHubSession: () => opts.session(process.env, {}),
      directoryIdentity: opts.identity,
      exactCache,
      directory,
      // Filled in below; the provider needs `directory.read` and the entry's pin.
      exactContextCache: null as unknown as WorkspaceExactContextCache,
      workspaceContext: null as unknown as WorkspaceContextProvider,
      activeWorkspaceId: null,
      lastUsedAt: 0,
    };
    // Preserve the read-only observation API for diagnostics and dev
    // tooling. Production data-plane routes never read current/lastKnown; they
    // verify the exact Workspace/member carried by each request.
    const workspaceContext = withLastKnownWorkspaceContext(
      createWorkspaceContextProviderFromEnv(process.env, {
        configuredEnv: {},
        fetchWorkspaceDirectory: directory.read,
        readSession: opts.session,
        ...(opts.activeWorkspaceStore
          ? {
              getActiveWorkspaceId: () => opts.activeWorkspaceStore!.get(),
              // The expected value keeps a directory-derived bootstrap/recovery
              // write from overwriting a newer user switch queued by another tab.
              replaceLocalSelection: (expectedWorkspaceId, workspaceId) =>
                opts.activeWorkspaceStore!.replaceIf(expectedWorkspaceId, workspaceId),
            }
          : {
              getActiveWorkspaceId: () => entry.activeWorkspaceId,
              replaceLocalSelection: async (_expected, workspaceId) => {
                entry.activeWorkspaceId = workspaceId;
                return workspaceId;
              },
            }),
      }),
    );
    const exactContextCache = createWorkspaceExactContextCache({
      provider: workspaceContext,
      identity: opts.identity,
      onDecision: (input) => recordWorkspaceAuthorityDecision({
        mode: host.workspaceAuthorityCacheMode,
        ...input,
      }),
      onSuppressedRequest: (input) => recordWorkspaceAuthoritySuppressedRequest({
        mode: host.workspaceAuthorityCacheMode,
        ...input,
      }),
      onInvalidation: (input) => recordWorkspaceAuthorityInvalidation({
        mode: host.workspaceAuthorityCacheMode,
        ...input,
      }),
    });
    Object.assign(entry, { workspaceContext, exactContextCache });
    return entry;
  };
  const singletonSession: typeof readNativeHubControlApiContext = host.multiUser
    ? () => null
    : readNativeHubControlApiContext;
  const singletonAuthority = buildWorkspaceAuthority({
    identityKey: SINGLETON_IDENTITY_KEY,
    principalKind: 'singleton',
    session: singletonSession,
    identity: host.multiUser
      ? () => SINGLETON_IDENTITY_KEY
      : () => nativeHubWorkspaceDirectoryIdentity(readNativeHubControlApiContext, {}),
    fetchDirectory: host.multiUser
      // Signed-out: an authoritative empty directory, never a hub call.
      ? async () => ({ ok: true, items: [] })
      : () => fetchNativeHubWorkspaceDirectory({ configuredEnv: {} }),
    activeWorkspaceStore: activeWorkspace,
  });
  const buildUserAuthority = (p: UserPrincipal): WorkspaceAuthority => {
    // `entryPrincipal` reads the principal most recently presented for this
    // partition (the registry rebinds it on every hit), so the key in flight is
    // always the one whose request is doing the work.
    let entry: WorkspaceAuthority | null = null;
    const entryPrincipal = (): UserPrincipal =>
      (entry ? boundPrincipalOf(entry) : null) ?? p;
    entry = buildWorkspaceAuthority({
      identityKey: p.identityKey,
      principalKind: 'user',
      session: () => nativeHubContextFor(entryPrincipal()),
      // CONSTANT per partition: never derived from process-global identity.
      identity: () => p.identityKey,
      // `readSession` keeps the lookup scoped to the current user, so one
      // user's revoked key cannot poison process-wide state.
      fetchDirectory: () => fetchNativeHubWorkspaceDirectory({
        readSession: () => nativeHubContextFor(entryPrincipal()),
        configuredEnv: {},
      }),
      activeWorkspaceStore: null,
    });
    return entry;
  };
  const isWorkspacePrincipalLive = (p: UserPrincipal): boolean => {
    if (p.source.via !== 'cookie' || !host.sessionStore) return true;
    const row = host.sessionStore.lookup(p.source.sessionId, Date.now());
    return row !== null && row.revoked_at === null && row.revoke_reason === null;
  };
  const workspaceAuthorities = createWorkspaceAuthorityRegistry({
    multiUser: host.multiUser,
    singleton: singletonAuthority,
    build: buildUserAuthority,
    maxActive: readMaxActivePrincipals(process.env),
    onEvict: (authority) => host.workspaceHubSubscriptions?.dropIdentity(authority.identityKey),
    // A cookie principal captured by a timer must not rebuild its partition
    // after logout; the session row (revoked/expired) is the truth (I-H).
    isPrincipalLive: isWorkspacePrincipalLive,
  });
  host.evictWorkspaceAuthority = (identityKey) => workspaceAuthorities.evict(identityKey);
  const authorityFor = (p: Principal): WorkspaceAuthority => workspaceAuthorities.for(p);
  const authorityForReq = (req: unknown): WorkspaceAuthority =>
    authorityFor(requestPrincipal((req ?? {}) as { principal?: Principal }));
  const resourceAuthorities = new WeakMap<ResourceHubPrincipal, WorkspaceAuthority>();
  const bindResourceAuthority = (resourcePrincipal: ResourceHubPrincipal, principal = currentPrincipal()): ResourceHubPrincipal => {
    const captured = authorityFor(principal);
    resourceAuthorities.set(resourcePrincipal, captured);
    return bindResourceHubSession(resourcePrincipal, () =>
      (principal.kind !== 'user' || isWorkspacePrincipalLive(principal)) && authorityFor(principal) === captured ? captured.nativeHubSession() : null,
    { identityKey: captured.identityKey, owner: captured });
  };
  const contextToResourceHubPrincipal = (context: WorkspaceCollabContext | null): ResourceHubPrincipal | null => {
    const resourcePrincipal = unboundResourceHubPrincipal(context);
    return resourcePrincipal ? bindResourceAuthority(resourcePrincipal) : null;
  };
  let singletonEscapeWarnings = 0;
  /**
   * The authority for whatever principal is doing the current work. Inside a
   * request this is the request principal (ALS); outside one it is the
   * singleton. In multi-user mode a singleton hit from principal-less work is
   * a fail-closed path worth knowing about, so it warns (rate-limited).
   */
  const currentAuthority = (): WorkspaceAuthority => {
    if (host.multiUser && !hasRequestPrincipal() && singletonEscapeWarnings++ < 20) {
      // `captureStackTrace(err, currentAuthority)` omits this frame (and the
      // forwarding-proxy arrow that called it is a one-liner below), so the
      // first line after the header is the real no-arg caller (I-H).
      const holder: { stack?: string } = {};
      Error.captureStackTrace(holder, currentAuthority);
      // Two frames: the one-line forwarding proxy (or a direct caller) and the
      // consumer that invoked it, so the line is actionable either way.
      const frames = (holder.stack ?? '').split('\n').slice(1, 3).map((line) => line.trim());
      console.warn(`[authority] singleton_used_in_multi_user stack=${frames.join(' <- ') || '-'}`);
    }
    return authorityFor(currentPrincipal());
  };
  // Forwarding proxies: every method dispatches to the current partition when
  // called, so the existing aliases (`fetchWorkspaceDirectory = ….read`, …)
  // stay textually unchanged and still resolve per request.
  const workspaceExactAuthorityCache: WorkspaceExactAuthorityCache = {
    observe: (...a) => currentAuthority().exactCache.observe(...a),
    cached: (...a) => currentAuthority().exactCache.cached(...a),
    setRealtimeHealthy: (...a) => currentAuthority().exactCache.setRealtimeHealthy(...a),
    resetIdentity: () => currentAuthority().exactCache.resetIdentity(),
    invalidate: (...a) => currentAuthority().exactCache.invalidate(...a),
  };
  const workspaceDirectoryAuthority: WorkspaceAuthority['directory'] = {
    cached: () => currentAuthority().directory.cached(),
    read: () => currentAuthority().directory.read(),
    fresh: () => currentAuthority().directory.fresh(),
    backgroundFresh: () => currentAuthority().directory.backgroundFresh(),
    setRealtimeHealthy: (healthy) => currentAuthority().directory.setRealtimeHealthy(healthy),
    resetIdentity: () => currentAuthority().directory.resetIdentity(),
    invalidate: (reason) => currentAuthority().directory.invalidate(reason),
    refreshAfterMutation: () => currentAuthority().directory.refreshAfterMutation(),
  };
  const workspaceExactContextCache: WorkspaceExactContextCache = {
    get provider() {
      return currentAuthority().exactContextCache.provider;
    },
    refresh: (...a) => currentAuthority().exactContextCache.refresh(...a),
    cached: (...a) => currentAuthority().exactContextCache.cached(...a),
    setRealtimeHealthy: (...a) => currentAuthority().exactContextCache.setRealtimeHealthy(...a),
    resetIdentity: () => currentAuthority().exactContextCache.resetIdentity(),
    invalidate: (...a) => currentAuthority().exactContextCache.invalidate(...a),
  };
  const fetchWorkspaceDirectory = workspaceDirectoryAuthority.read;
  const fetchFreshMutationWorkspaceDirectory =
    workspaceDirectoryAuthority.fresh;
  const fetchFreshBackgroundWorkspaceDirectory =
    workspaceDirectoryAuthority.backgroundFresh;
  if (host.multiUser) {
    host.workspaceSelectorMiddleware = createWorkspaceSelectorMiddleware({
      authorityFor,
      sendApiError,
      invalidateSession: (sessionId) => {
        host.sessionStore?.revoke(sessionId, 'hub_401');
        host.principalResolver?.invalidateSession(sessionId);
      },
      clearSessionCookie: (res) =>
        res.append('Set-Cookie', clearCookie(SESSION_COOKIE, '/', {
          secure: host.principalAuth!.publicOrigin.startsWith('https:'),
        })),
      debug: process.env.OD_AUTHORITY_DEBUG === '1',
      projectWorkspaceId: (projectId) => getWorkspaceProjectByProjectId(host.db, projectId)?.workspaceId ?? null,
      shareProjectId: (pathname) => teamShareProjectId(host.db, pathname),
    });
  }
  const verifyExplicitWorkspaceRequestContext = async (input: {
    req: any;
    requireTeam?: boolean;
  }, options: { fresh?: boolean; backgroundFresh?: boolean } = {}) => {
    if (workspaceContextSourceIsHub(process.env, host.multiUser)) {
      const auth = authorityForReq(input.req);
      let fetchDirectory = auth.directory.fresh;
      if (options.fresh === false) {
        fetchDirectory = auth.directory.read;
      } else if (options.backgroundFresh) {
        fetchDirectory = auth.directory.backgroundFresh;
      }
      return verifyWorkspaceRequestContext({
        ...input,
        fetchWorkspaceDirectory: fetchDirectory,
        configuredEnv: {},
      });
    }
    // Local/dev has no signed membership directory. Its explicit request
    // headers are the complete, static authority; still never consult the
    // daemon's mutable active-workspace context.
    const claimed = workspaceResourceContextFromRequest(input.req);
    if (claimed === null) {
      return {
        ok: false as const,
        status: 400 as const,
        code: 'WORKSPACE_CONTEXT_REQUIRED' as const,
        message: 'an explicit workspace context is required',
      };
    }
    if (claimed === 'missing') {
      return {
        ok: false as const,
        status: 400 as const,
        code: 'WORKSPACE_CONTEXT_INCOMPLETE' as const,
        message: 'both workspace and member identity are required',
      };
    }
    if (
      claimed.memberStatus !== 'active'
      || claimed.lifecycleState === 'deleted'
      || (input.requireTeam && claimed.workspaceType !== 'team')
    ) {
      return {
        ok: false as const,
        status: 403 as const,
        code: 'WORKSPACE_ACCESS_DENIED' as const,
        message: 'the requested workspace is not available to this member',
      };
    }
    return {
      ok: true as const,
      context: workspaceContextFromDirectoryItem({
        workspaceId: claimed.workspaceId,
        workspaceName: claimed.workspaceId,
        workspaceType: claimed.workspaceType,
        workspaceMemberId: claimed.workspaceMemberId,
        role: claimed.role,
        gitlabAccessLevel: localWorkspaceAccessLevelForRole(claimed.role),
        memberStatus: claimed.memberStatus,
        lifecycleState: claimed.lifecycleState,
      }, {}),
    };
  };
  const verifyWorkspaceReadAuthority = (req: unknown) =>
    verifyExplicitWorkspaceRequestContext({ req }, { fresh: false });
  const verifyWorkspaceRequestAuthority = (req: unknown) =>
    verifyExplicitWorkspaceRequestContext({ req });
  const verifyPersonalProjectDeleteLeaseAuthority =
    workspaceContextSourceIsHub(process.env, host.multiUser)
      ? (req: unknown) => verifyWorkspaceRequestContext({
          req,
          // A miss is intentionally returned as unavailable. The project gate
          // then falls through to the existing fresh authority verifier.
          fetchWorkspaceDirectory: authorityForReq(req).directory.cached,
          configuredEnv: {},
        })
      : undefined;
  // Project-creation writes must be authorized by the native workspace
  // directory in production, while local/dev clients keep local behavior.
  // Keep this separate from read-side directory fetches so an unconfigured
  // daemon never turns ordinary local creation into a network-dependent path.
  // Bound to the creating request: the fresh read runs on that principal's
  // partition explicitly, never through the ALS fallback (F10d).
  const fetchProjectCreationWorkspaceDirectory =
    workspaceContextSourceIsHub(process.env, host.multiUser)
      ? (req?: unknown) => (req ? authorityForReq(req) : currentAuthority()).directory.fresh()
      : undefined;
  const listWorkspaceDirectory = async (req?: unknown) => {
    const result = await (req ? authorityForReq(req) : currentAuthority()).directory.read();
    return result.items;
  };
  const resolveAuthoritativeTeamWorkspaceContext = async (
    workspaceId: string | null | undefined,
    options: { fresh?: boolean; backgroundFresh?: boolean } = {},
  ): Promise<WorkspaceCollabContext | null> => {
    const requestedWorkspaceId = workspaceId?.trim() ?? '';
    if (!requestedWorkspaceId) return null;
    let fetchDirectory = fetchWorkspaceDirectory;
    if (options.fresh) {
      fetchDirectory = options.backgroundFresh
        ? fetchFreshBackgroundWorkspaceDirectory
        : fetchFreshMutationWorkspaceDirectory;
    }
    const directory = await fetchDirectory().catch(() => ({
      ok: false as const,
      items: [],
    }));
    if (!directory.ok) return null;
    const membership = directory.items.find(
      (item) =>
        item.workspaceId === requestedWorkspaceId
        && item.workspaceType === 'team'
        && item.memberStatus === 'active'
        && item.lifecycleState === 'active',
    );
    return membership
      ? workspaceContextFromDirectoryItem(membership, {})
      : null;
  };
  const teamResourceVersions = createTeamResourceVersionStore(host.RUNTIME_DATA_DIR);
  /**
   * Resolve design-system ownership/filtering from this exact request.
   *
   * Catalog and create are data-plane operations. Daemon-global active/current
   * state can change between two tabs, so it is not authority for deciding
   * which Workspace a request reads or writes.
   */
  // The verified directory context (`WorkspaceCollabContext`); every consumer
  // reads only its workspace / member identity. It used to be annotated as the
  // header-claim shape, which it never was.
  async function resolveDesignSystemWorkspaceContext(
    req: any,
  ): Promise<WorkspaceCollabContext | null> {
    const claimed = workspaceResourceContextFromRequest(req);
    // A completely headerless local/signed-out request is the explicit legacy
    // lane: built-ins plus unclaimed local resources, and new resources remain
    // unbound. A half-specified identity is never that lane and is rejected by
    // the verifier below.
    if (claimed === null) return null;
    const verified = await verifyExplicitWorkspaceRequestContext({ req });
    if (!verified.ok) {
      throw Object.assign(new Error(verified.message), {
        status: verified.status,
        code: verified.code,
        ...(verified.retryable ? { retryable: true } : {}),
      });
    }
    return verified.context;
  }

  async function resolveDesignSystemWorkspaceScope(req: any): Promise<string | null> {
    const context = await resolveDesignSystemWorkspaceContext(req);
    return context?.workspaceId.trim() || null;
  }

  /**
   * Create a user design system CLAIMED by the workspace it was authored in.
   *
   * User design systems share one flat directory, so the claim written here is
   * the only thing that lets `GET /api/design-systems` keep one workspace's
   * library out of another's (#145). Stamping at creation is deliberate: it is
   * the one moment the authoring workspace is unambiguous, whereas deciding
   * ownership later (at read time, from whatever workspace happens to be
   * active) would re-home a system every time the user switched.
   *
   * Envelope double-write (spec 9.2): `metadata.json` stays the only thing
   * `listDesignSystems`'s filter reads, but a claimed system also gets a row
   * in the generic `workspace_resources` table — the same table plugin/skill
   * already bind into — so design systems stop being the one resource type
   * with zero rows there. Both writes happen from this single call site, so
   * they can never drift apart.
   */
  const reservedDesignSystemResourceIds = (): Set<string> => {
    const rows = host.db.prepare(
      `SELECT resource_id AS resourceId
         FROM workspace_resources
        WHERE resource_type = 'design_system'`,
    ).all() as Array<{ resourceId?: string }>;
    return new Set(rows.flatMap((row) => {
      const resourceId = row.resourceId?.trim();
      return resourceId ? [designSystemLogicalResourceId(resourceId)] : [];
    }));
  };
  const createWorkspaceOwnedDesignSystemForContext = (
    root: string,
    input: UserDesignSystemInput,
    context: Pick<WorkspaceCollabContext, 'workspaceId' | 'workspaceMemberId'> | null,
  ) => persistWorkspaceOwnedDesignSystem(root, input, context, {
    listReservedResourceIds: reservedDesignSystemResourceIds,
    ensureWorkspaceResource: (resourceType, workspaceId, resourceId, envelope) => {
      // The filesystem allocation awaited above, so another request could
      // have claimed this logical id in the meantime. Fail before reusing its
      // envelope; the wrapper removes only the directory it just allocated.
      if (reservedDesignSystemResourceIds().has(resourceId)) {
        throw new Error('DESIGN_SYSTEM_ID_CONFLICT');
      }
      return ensureWorkspaceResource(host.db, resourceType, workspaceId, resourceId, envelope);
    },
  });
  const createWorkspaceOwnedDesignSystem = async (
    root: string,
    input: UserDesignSystemInput,
    req: any,
  ) => {
    const context = await resolveDesignSystemWorkspaceContext(req);
    return createWorkspaceOwnedDesignSystemForContext(root, input, context);
  };
  // Collaboration uses the native Hub capability in both single- and
  // multi-user mode. The runner resolves the current request principal and
  // never consults a process-global CLI identity.
  const nativeHubCollabClient = createNativeHubCollabClientFromEnv(process.env);
  // (`supportsTeamProjects` used to be passed here under `@ts-nocheck`; the
  // factory has no such option and never read it.)
  const collabTeamProjectCatalog = createNativeHubTeamProjectCatalogFromEnv();
  // Legacy list/get remains off in multi-user mode; writes use captured authority.
  const nativeHubTeamProjectCatalog = host.multiUser ? null : collabTeamProjectCatalog;
  const nativeHubWorkspaceTeamProjectCatalog = createNativeHubTeamProjectCatalogClientFromEnv();
  // Generic stale-while-revalidate cache (with an `invalidate()` escape hatch)
  // — see collab/swr-cache.ts.
  // Cache the workspace-scoped team catalog behind /api/workspaces/:id/projects
  // ?view=… (the "All projects"/"Recent" pages) the same way. The wrapper keeps
  // the verified request principal in both its key and its upstream call, so
  // navigation stays instant without letting an active-workspace switch retarget
  // an in-flight read.
  const workspaceTeamProjectCatalog = nativeHubWorkspaceTeamProjectCatalog
    ? createScopedNativeHubTeamProjectCatalogClientCache(
        nativeHubWorkspaceTeamProjectCatalog,
      )
    : nativeHubWorkspaceTeamProjectCatalog;
  // Preserve the read-only observation API for diagnostics and dev
  // tooling. Production data-plane routes never read current/lastKnown; they
  // verify the exact Workspace/member carried by each request.
  // Native Hub endpoint/key changes are a SINGLE-USER concern. User partitions
  // are keyed by the presented key and never switch identity in place.
  let workspaceHubAccountIdentity = workspaceAuthorities.singleton.directoryIdentity();
  const resetWorkspaceIdentityCaches = (): void => {
    workspaceDirectoryAuthority.resetIdentity();
    workspaceExactAuthorityCache.resetIdentity();
    workspaceExactContextCache.resetIdentity();
  };
  const refreshWorkspaceHubAccountIdentity = (): void => {
    if (host.multiUser) return;
    const currentIdentity = nativeHubWorkspaceDirectoryIdentity(
      readNativeHubControlApiContext,
      {},
    );
    if (currentIdentity === workspaceHubAccountIdentity) return;
    workspaceHubAccountIdentity = currentIdentity;
    resetWorkspaceIdentityCaches();
    host.workspaceHubSubscriptions?.resetForEnvironmentChange();
  };
  const fetchWorkspaceDirectoryForAccountSurface = () => {
    refreshWorkspaceHubAccountIdentity();
    return fetchWorkspaceDirectory();
  };
  // Request-bound variant (F10d): the same account-identity refresh, then the
  // read on the caller's own partition rather than the ALS fallback.
  const fetchWorkspaceDirectoryForAccountSurfaceFor = (req?: unknown) => {
    if (!req) return fetchWorkspaceDirectoryForAccountSurface();
    refreshWorkspaceHubAccountIdentity();
    return authorityForReq(req).directory.read();
  };
  // Forwarding provider: `set` is forwarded only when the current partition's
  // provider has one (dev source, single-user only).
  const workspaceContextProvider: WorkspaceContextProvider = {
    current: (request) => currentAuthority().exactContextCache.provider.current(request),
    resolveExact: (request) => {
      const provider = currentAuthority().exactContextCache.provider;
      return provider.resolveExact
        ? provider.resolveExact(request)
        : provider.current(request);
    },
    lastKnown: () => currentAuthority().exactContextCache.provider.lastKnown?.() ?? null,
    lastKnownSnapshot: () =>
      currentAuthority().exactContextCache.provider.lastKnownSnapshot?.()
      ?? { context: null, generation: 0 },
    ...(workspaceContextSourceIsHub(process.env, host.multiUser)
      ? {}
      : {
          set: (context: WorkspaceCollabContext | null) =>
            currentAuthority().exactContextCache.provider.set?.(context),
        }),
  };
  const cachedWorkspaceContextForRequest = (
    req: unknown,
    requestedWorkspaceId?: string,
  ): WorkspaceCollabContext | null => {
    refreshWorkspaceHubAccountIdentity();
    const claimed = workspaceResourceContextFromRequest(req);
    if (!claimed || claimed === 'missing') return null;
    if (
      requestedWorkspaceId &&
      claimed.workspaceId !== requestedWorkspaceId.trim()
    ) {
      return null;
    }
    const cached = authorityForReq(req).exactContextCache.cached(claimed.workspaceId);
    return cached &&
      cached.workspaceMemberId === claimed.workspaceMemberId &&
      cached.memberStatus === 'active' &&
      cached.lifecycleState !== 'deleted'
      ? cached
      : null;
  };
  const verifyWorkspaceContextReadAuthority = async (req: unknown) => {
    refreshWorkspaceHubAccountIdentity();
    const claimed = workspaceResourceContextFromRequest(req);
    if (claimed && claimed !== 'missing') {
      const auth = authorityForReq(req);
      const cached = auth.exactCache.cached(
        claimed.workspaceId,
        claimed.workspaceMemberId,
      );
      if (cached) {
        return {
          ok: true as const,
          context: workspaceContextFromDirectoryItem(cached, {}),
        };
      }
    }
    // The exact cache is directory-sourced and usable only under strict SSE
    // health. Every miss preserves the legacy directory verification.
    return verifyWorkspaceReadAuthority(req);
  };
  /**
   * Where a created project belongs for the surfaces with no authorization gate
   * of their own. An explicit pair is verified through the same fresh directory
   * authority as `POST /api/projects`; a headerless legacy/local request remains
   * unbound. No active/current/last-known Workspace is consulted.
   */
  const resolveCreatedProjectHome = createCreatedProjectWorkspaceResolver({
    ...(fetchProjectCreationWorkspaceDirectory
      ? { fetchWorkspaceDirectory: fetchProjectCreationWorkspaceDirectory }
      : {}),
    configuredEnv: () => ({}),
  });
  return { describeCollabProject, activeWorkspace, workspaceTypes, buildWorkspaceAuthority, singletonSession, singletonAuthority, buildUserAuthority, isWorkspacePrincipalLive, workspaceAuthorities, authorityFor, authorityForReq, resourceAuthorities, bindResourceAuthority, contextToResourceHubPrincipal, singletonEscapeWarnings, currentAuthority, workspaceExactAuthorityCache, workspaceDirectoryAuthority, workspaceExactContextCache, fetchWorkspaceDirectory, fetchFreshMutationWorkspaceDirectory, fetchFreshBackgroundWorkspaceDirectory, verifyExplicitWorkspaceRequestContext, verifyWorkspaceReadAuthority, verifyWorkspaceRequestAuthority, verifyPersonalProjectDeleteLeaseAuthority, fetchProjectCreationWorkspaceDirectory, listWorkspaceDirectory, resolveAuthoritativeTeamWorkspaceContext, teamResourceVersions, resolveDesignSystemWorkspaceContext, resolveDesignSystemWorkspaceScope, reservedDesignSystemResourceIds, createWorkspaceOwnedDesignSystemForContext, createWorkspaceOwnedDesignSystem, nativeHubCollabClient, collabTeamProjectCatalog, nativeHubTeamProjectCatalog, nativeHubWorkspaceTeamProjectCatalog, workspaceTeamProjectCatalog, workspaceHubAccountIdentity, resetWorkspaceIdentityCaches, refreshWorkspaceHubAccountIdentity, fetchWorkspaceDirectoryForAccountSurface, fetchWorkspaceDirectoryForAccountSurfaceFor, workspaceContextProvider, cachedWorkspaceContextForRequest, verifyWorkspaceContextReadAuthority, resolveCreatedProjectHome };
}
