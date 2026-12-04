// F14h §6.1 — `/api/design-systems/:id/{publish,publish/finish,versions,dependents,upgrades}`
// and `/api/design-systems/updates`. Reads run under the DS read auth the
// catalogue already uses; writes need the requester's actor with a GitLab
// identity (403), the F14a scope (428), `canMutateUserDesignSystem` and, for
// `upgrades`, write authority on every target project. Multi-user only
// (409 GITLAB_NOT_AVAILABLE_IN_LOCAL_MODE). No body ever carries a token, a
// host path, a tag name or a ref; every DS_* code is a contracts error.

import type { Express, Request, Response } from 'express';
import {
  DesignSystemConnectRequestSchema,
  DesignSystemGitLabConnectRequestSchema,
  DesignSystemGitLabCopyRequestSchema,
  DesignSystemGitLabTransferRequestSchema,
  DesignSystemPublishFinishRequestSchema,
  DesignSystemPublishRequestSchema,
  DesignSystemRepairRequestSchema,
  DesignSystemUpgradesRequestSchema,
  type DesignSystemCatalogueRefreshResponse,
  type DesignSystemDependentsResponse,
  type DesignSystemPublishResult,
  type DesignSystemRepairCheckResponse,
  type DesignSystemRepairResponse,
  type DesignSystemUpdatesResponse,
  type DesignSystemUpgradesResponse,
  type DesignSystemVersionsResponse,
  type DesignSystemGitLabMutationResponse,
  type GitLabVisibility,
  isGitLabVisibility,
} from '@open-design/contracts';

import type { RequireGitLabScope } from '../auth/gitlab-scope.js';
import type { RunActor } from '../auth/principal.js';
import { isSafeId } from '../projects.js';
import type { BulkUpgradeService } from '../services/design-systems/gitlab/bulk-upgrade.js';
import type { DesignSystemGitLabRecord } from '../services/design-systems/gitlab/layout.js';
import type { DesignSystemGitLabRegistry } from '../services/design-systems/gitlab/registry.js';
import type { DesignSystemRepairService } from '../services/design-systems/gitlab/repair.js';
import type { DesignSystemVersionsService } from '../services/design-systems/gitlab/versions.js';
import type { GitLabRelocationTarget } from '../services/gitlab/relocate.js';
import type { PublishContext } from '../services/gitlab/publish.js';
import { GitCommandError, ProjectHistoryError } from '../services/project-history/git.js';

export interface DesignSystemGitLabRouteDeps {
  multiUser: boolean;
  sendApiError: (res: Response, status: number, code: string, message: string, extra?: Record<string, unknown>) => void;
  authorizeDesignSystemRead: (req: Request, res: Response, id: string) => Promise<boolean>;
  authorizeDesignSystemMutation: (req: Request, res: Response, id: string) => Promise<boolean>;
  canMutateUserDesignSystem: (id: string, req: Request) => Promise<boolean>;
  /** Fresh read authority; Reporter membership is sufficient for a provider metadata refresh. */
  assertGitLabReadAuthority: (req: Request, res: Response, ds: DesignSystemGitLabRecord) => Promise<boolean>;
  /** Fresh mutation authority; Developer membership plus the exact three-authority binding. */
  assertGitLabAuthority: (req: Request, res: Response, ds: DesignSystemGitLabRecord) => Promise<boolean>;
  destinationForGroup: (req: Request, groupId: number) => Promise<GitLabRelocationTarget>;
  /** Fresh immutable-project-id read; must reject a changed namespace binding. */
  refreshDesignSystem: (actor: RunActor, ds: DesignSystemGitLabRecord) => Promise<DesignSystemGitLabMutationResponse>;
  /**
   * "Refresh from team": fetch the requester's clone now (unthrottled) and
   * realign the catalogue to the fetched team version, even one that does not
   * descend from the catalogue's recorded commit.
   */
  refreshCatalogue: (actor: RunActor, ds: DesignSystemGitLabRecord) => Promise<Omit<DesignSystemCatalogueRefreshResponse, 'designSystemId'>>;
  /**
   * F16b: write the backing repository's visibility with the requester's own
   * token and answer the persisted read model. Absent on harnesses that do
   * not wire it (the route is then not registered).
   */
  setVisibility?: (actor: RunActor, ds: DesignSystemGitLabRecord, visibility: GitLabVisibility) => Promise<DesignSystemGitLabMutationResponse>;
  connectDesignSystem: (actor: RunActor, designSystemId: string, input: { slug?: string }, target: GitLabRelocationTarget) => Promise<DesignSystemGitLabMutationResponse>;
  moveDesignSystem: (actor: RunActor, ds: DesignSystemGitLabRecord, target: GitLabRelocationTarget) => Promise<DesignSystemGitLabMutationResponse>;
  copyDesignSystem: (actor: RunActor, ds: Pick<DesignSystemGitLabRecord, 'designSystemId'>, input: { title?: string; slug?: string }, target: GitLabRelocationTarget) => Promise<DesignSystemGitLabMutationResponse>;
  /** Write authority on a target project of a bulk upgrade (`writeFiles`). */
  enforceWriteFiles: (req: Request, res: Response, projectId: string) => Promise<boolean>;
  runActorForRequest: (req: Request) => RunActor | null;
  controlKeyForRequest: (req: Request) => string | null;
  requireGitLabScope: RequireGitLabScope | null;
  /** The requester's active workspace (for `/updates`); null when the request names none. */
  workspaceIdForRequest: (req: Request) => Promise<string | null>;
  isCloneBusy: (hubUserId: string, cloneId: string) => boolean;
  /** Whether a user design system package exists locally under this bare id. */
  hasUserDesignSystem: (designSystemId: string) => Promise<boolean>;
  registry: DesignSystemGitLabRegistry;
  versions: DesignSystemVersionsService;
  upgrades: BulkUpgradeService;
  /** #65: damaged-binary check and repair; the route is not registered without it. */
  repair?: DesignSystemRepairService;
  /** #65: Maintainer (40) on the repository — the repair rewrites the team version's package bytes. */
  assertGitLabMaintainerAuthority?: (req: Request, res: Response, ds: DesignSystemGitLabRecord) => Promise<boolean>;
  /** #65: the same Maintainer test, answered without a response (the check's `canRepair`). */
  isGitLabMaintainer?: (req: Request, ds: DesignSystemGitLabRecord) => Promise<boolean>;
  /** #65: may this request read that design system? (No response written; repair sources must pass it.) */
  canReadDesignSystem?: (req: Request, catalogueId: string) => Promise<boolean>;
  log?: (message: string) => void;
}

export function registerDesignSystemGitLabRoutes(app: Express, deps: DesignSystemGitLabRouteDeps): void {
  const { sendApiError } = deps;
  const log = deps.log ?? ((m: string) => console.warn(m));

  const sendGitLabError = (res: Response, err: unknown): void => {
    if (err instanceof ProjectHistoryError) {
      sendApiError(res, err.status, err.code, err.message, err.details ? { details: err.details, ...(err.details.retryable ? { retryable: true } : {}) } : undefined);
      return;
    }
    if (err && typeof err === 'object' && typeof (err as { code?: unknown }).code === 'string' && typeof (err as { status?: unknown }).status === 'number') {
      const e = err as { code: string; status: number; message?: string; details?: Record<string, unknown> };
      sendApiError(
        res,
        e.status,
        e.code,
        e.message ?? e.code,
        e.details
          ? { details: e.details, ...(e.details.retryable ? { retryable: true } : {}) }
          : undefined,
      );
      return;
    }
    if (err instanceof GitCommandError) {
      sendApiError(res, 503, 'GITLAB_UNAVAILABLE', 'GitLab operation failed', { retryable: true });
      return;
    }
    log(`[ds-gitlab] route failure: ${err instanceof Error ? err.message : String(err)}`);
    sendApiError(res, 500, 'INTERNAL_ERROR', 'internal error');
  };

  function parseBody<T>(schema: { safeParse(input: unknown): { success: true; data: T } | { success: false; error: { issues: Array<{ path: (string | number)[]; message: string }> } } }, body: unknown, res: Response): T | null {
    const parsed = schema.safeParse(body ?? {});
    if (parsed.success) return parsed.data;
    const first = parsed.error.issues[0];
    const versionIssue = first?.path[0] === 'version';
    sendApiError(res, 400, versionIssue ? 'DS_VERSION_INVALID' : 'BAD_REQUEST', versionIssue ? 'version must be <major>.<minor>.<patch>' : (first?.message ?? 'invalid request'), { details: { issues: parsed.error.issues } });
    return null;
  }

  function bareDesignSystemId(req: Request, res: Response): string | null {
    const raw = String(req.params.id);
    const id = raw.startsWith('user:') ? raw.slice(5) : raw;
    if (!isSafeId(id)) {
      sendApiError(res, 400, 'BAD_REQUEST', 'invalid design system id');
      return null;
    }
    return id;
  }

  /** Read gate: id grammar, read auth, multi-user, DS lives in GitLab. */
  async function gate(req: Request, res: Response): Promise<DesignSystemGitLabRecord | null> {
    res.setHeader('Cache-Control', 'no-store');
    // The catalogue addresses a user design system as `user:<id>`; the registry, the lock and the
    // package use the bare id. Either spelling reaches the same record.
    const id = bareDesignSystemId(req, res);
    if (!id) return null;
    // Workspace bindings are keyed by the catalogue id, so authorize that
    // spelling whichever one the caller used.
    if (!(await deps.authorizeDesignSystemRead(req, res, `user:${id}`))) return null;
    if (!deps.multiUser) { sendApiError(res, 409, 'GITLAB_NOT_AVAILABLE_IN_LOCAL_MODE', 'design systems in GitLab need a multi-user daemon'); return null; }
    const record = deps.registry.record(id);
    if (!record) { sendApiError(res, 409, 'DS_NOT_GITLAB', 'this design system does not live in GitLab'); return null; }
    return record;
  }

  /** Mutation preamble after `gate`: mutate authority, actor with GitLab identity, scope, ready scaffold, free clone lock. */
  async function mutationGate(
    req: Request,
    res: Response,
    ds: DesignSystemGitLabRecord,
    options: { requireReady?: boolean } = {},
  ): Promise<RunActor | null> {
    if (!(await deps.authorizeDesignSystemMutation(req, res, `user:${ds.designSystemId}`))) return null;
    if (!(await deps.canMutateUserDesignSystem(`user:${ds.designSystemId}`, req))) { sendApiError(res, 403, 'WORKSPACE_ACCESS_DENIED', 'you cannot change this design system'); return null; }
    if (!(await deps.assertGitLabAuthority(req, res, ds))) return null;
    const actor = deps.runActorForRequest(req);
    if (!actor) { sendApiError(res, 403, 'GITLAB_ACTOR_REQUIRED', 'this action needs a signed-in user'); return null; }
    if (!actor.gitlab) { sendApiError(res, 403, 'GITLAB_ACTOR_REQUIRED', 'this action needs a signed-in GitLab identity'); return null; }
    if (deps.requireGitLabScope && !(await deps.requireGitLabScope(req, res))) return null;
    const scaffold = ds.metadata.gitlab.scaffold;
    if (options.requireReady !== false && ((scaffold && scaffold.state !== 'ready') || !ds.metadata.gitlab.projectId)) {
      sendApiError(res, 409, 'PROJECT_SCAFFOLD_PENDING', 'the team space is still being set up', scaffold ? { details: { scaffold } } : undefined);
      return null;
    }
    if (deps.isCloneBusy(actor.hubUserId, ds.id)) { sendApiError(res, 409, 'WORK_LINE_BUSY', 'another sync of this design system is in progress; try again in a moment'); return null; }
    return actor;
  }

  /** Read-side provider refresh: signed-in GitLab actor + exact three-authority binding. */
  async function refreshGate(
    req: Request,
    res: Response,
    ds: DesignSystemGitLabRecord,
  ): Promise<RunActor | null> {
    if (!(await deps.assertGitLabReadAuthority(req, res, ds))) return null;
    const actor = deps.runActorForRequest(req);
    if (!actor?.gitlab) {
      sendApiError(res, 403, 'GITLAB_ACTOR_REQUIRED', 'this action needs a signed-in GitLab identity');
      return null;
    }
    if (deps.requireGitLabScope && !(await deps.requireGitLabScope(req, res))) return null;
    return actor;
  }

  app.get('/api/design-systems/:id/gitlab', async (req, res) => {
    try {
      const ds = await gate(req, res);
      if (!ds) return;
      const actor = await refreshGate(req, res, ds);
      if (!actor) return;
      // Before create_repo there is no provider project to query. Return the
      // exact local pending record; its null visibility cannot enable sharing.
      if (ds.metadata.gitlab.projectId <= 0) {
        const gitlab = deps.registry.metadata(ds.designSystemId);
        if (!gitlab) {
          sendApiError(res, 409, 'DS_GITLAB_AUTHORITY_STALE', 'the design-system GitLab binding changed; refresh and try again');
          return;
        }
        res.json({ designSystemId: ds.designSystemId, backingProjectId: ds.id, gitlab } satisfies DesignSystemGitLabMutationResponse);
        return;
      }
      res.json(await deps.refreshDesignSystem(actor, ds));
    } catch (err) {
      sendGitLabError(res, err);
    }
  });

  // DS_CATALOGUE_STALE recovery: the catalogue follows the team version again.
  app.post('/api/design-systems/:id/gitlab/catalogue/refresh', async (req, res) => {
    try {
      const ds = await gate(req, res);
      if (!ds) return;
      const actor = await refreshGate(req, res, ds);
      if (!actor) return;
      const scaffold = ds.metadata.gitlab.scaffold;
      if ((scaffold && scaffold.state !== 'ready') || !(ds.metadata.gitlab.projectId > 0)) {
        sendApiError(res, 409, 'PROJECT_SCAFFOLD_PENDING', 'the team space is still being set up', scaffold ? { details: { scaffold } } : undefined);
        return;
      }
      if (deps.isCloneBusy(actor.hubUserId, ds.id)) { sendApiError(res, 409, 'WORK_LINE_BUSY', 'another sync of this design system is in progress; try again in a moment'); return; }
      const out = await deps.refreshCatalogue(actor, ds);
      res.json({ designSystemId: ds.designSystemId, ...out } satisfies DesignSystemCatalogueRefreshResponse);
    } catch (err) {
      sendGitLabError(res, err);
    }
  });

  if (deps.setVisibility) {
    const setVisibility = deps.setVisibility;
    app.put('/api/design-systems/:id/gitlab/visibility', async (req, res) => {
      try {
        res.setHeader('Cache-Control', 'no-store');
        const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body)
          ? req.body as Record<string, unknown>
          : null;
        if (!body || Object.keys(body).some((key) => key !== 'visibility') || !isGitLabVisibility(body.visibility)) {
          sendApiError(res, 400, 'BAD_REQUEST', 'visibility must be one of private, internal, public');
          return;
        }
        const id = bareDesignSystemId(req, res);
        if (!id) return;
        if (!(await deps.authorizeDesignSystemRead(req, res, `user:${id}`))) return;
        if (!deps.multiUser) { sendApiError(res, 409, 'GITLAB_NOT_AVAILABLE_IN_LOCAL_MODE', 'design systems in GitLab need a multi-user daemon'); return; }
        const ds = deps.registry.record(id);
        // An unlinked design system is private and stays so until it is connected.
        if (!ds) { sendApiError(res, 409, 'GITLAB_NOT_CONNECTED', 'connect this design system to GitLab first; until then it stays private'); return; }
        const actor = await mutationGate(req, res, ds);
        if (!actor) return;
        res.json(await setVisibility(actor, ds, body.visibility));
      } catch (err) {
        sendGitLabError(res, err);
      }
    });
  }

  app.post('/api/design-systems/:id/gitlab', async (req, res) => {
    try {
      res.setHeader('Cache-Control', 'no-store');
      const id = bareDesignSystemId(req, res);
      if (!id) return;
      if (!deps.multiUser) {
        sendApiError(res, 409, 'GITLAB_NOT_AVAILABLE_IN_LOCAL_MODE', 'design systems in GitLab need a multi-user daemon');
        return;
      }
      if (!(await deps.authorizeDesignSystemMutation(req, res, `user:${id}`))) return;
      if (!(await deps.canMutateUserDesignSystem(`user:${id}`, req))) {
        sendApiError(res, 403, 'WORKSPACE_ACCESS_DENIED', 'you cannot change this design system');
        return;
      }
      if (deps.registry.record(id)) {
        sendApiError(res, 409, 'DS_ALREADY_GITLAB', 'this design system already lives in GitLab');
        return;
      }
      const actor = deps.runActorForRequest(req);
      if (!actor?.gitlab) {
        sendApiError(res, 403, 'GITLAB_ACTOR_REQUIRED', 'this action needs a signed-in GitLab identity');
        return;
      }
      if (deps.requireGitLabScope && !(await deps.requireGitLabScope(req, res))) return;
      const body = parseBody(DesignSystemGitLabConnectRequestSchema, req.body, res);
      if (!body) return;
      const target = await deps.destinationForGroup(req, body.groupId);
      // Destination discovery is a provider round trip. Re-read the source
      // authority after it so a workspace move/revocation (or a concurrent
      // GitLab connect) cannot be followed by a stale create mutation.
      if (!(await deps.authorizeDesignSystemMutation(req, res, `user:${id}`))) return;
      if (!(await deps.canMutateUserDesignSystem(`user:${id}`, req))) {
        sendApiError(res, 403, 'WORKSPACE_ACCESS_DENIED', 'you cannot change this design system');
        return;
      }
      if (deps.registry.record(id)) {
        sendApiError(res, 409, 'DS_ALREADY_GITLAB', 'this design system already lives in GitLab');
        return;
      }
      res.status(202).json(await deps.connectDesignSystem(
        actor,
        id,
        body.slug ? { slug: body.slug } : {},
        target,
      ));
    } catch (err) {
      sendGitLabError(res, err);
    }
  });

  app.post('/api/design-systems/:id/gitlab/scaffold/retry', async (req, res) => {
    try {
      const ds = await gate(req, res);
      if (!ds) return;
      const actor = await mutationGate(req, res, ds, { requireReady: false });
      if (!actor) return;
      const scaffold = ds.metadata.gitlab.scaffold;
      if (!scaffold || scaffold.state !== 'failed') {
        sendApiError(res, 409, 'PROJECT_SCAFFOLD_NOT_RETRYABLE', 'the team space is not waiting for a retry', scaffold ? { details: { scaffold } } : undefined);
        return;
      }
      const metadata = await deps.registry.retry(actor, ds.designSystemId);
      res.status(202).json({ designSystemId: ds.designSystemId, backingProjectId: ds.id, gitlab: metadata } satisfies DesignSystemGitLabMutationResponse);
    } catch (err) {
      sendGitLabError(res, err);
    }
  });

  app.post('/api/design-systems/:id/gitlab/transfer', async (req, res) => {
    try {
      const ds = await gate(req, res);
      if (!ds) return;
      const actor = await mutationGate(req, res, ds);
      if (!actor) return;
      const body = parseBody(DesignSystemGitLabTransferRequestSchema, req.body, res);
      if (!body) return;
      const target = await deps.destinationForGroup(req, body.groupId);
      // The destination lookup awaited a different authority domain. Re-run
      // every source gate against the exact original binding before transfer.
      const currentActor = await mutationGate(req, res, ds);
      if (!currentActor) return;
      res.json(await deps.moveDesignSystem(currentActor, ds, target));
    } catch (err) {
      sendGitLabError(res, err);
    }
  });

  /**
   * Copy reads only the local package, so its source need not live in the
   * design-system registry: a design system whose project was connected to
   * GitLab as an ordinary project (or never connected) copies the same way.
   * Such a source still needs read and change rights and a GitLab identity.
   */
  async function copySourceGate(req: Request, res: Response): Promise<{ ds: Pick<DesignSystemGitLabRecord, 'designSystemId'>; actor: RunActor } | null> {
    res.setHeader('Cache-Control', 'no-store');
    const id = bareDesignSystemId(req, res);
    if (!id) return null;
    if (!(await deps.authorizeDesignSystemRead(req, res, `user:${id}`))) return null;
    if (!deps.multiUser) { sendApiError(res, 409, 'GITLAB_NOT_AVAILABLE_IN_LOCAL_MODE', 'design systems in GitLab need a multi-user daemon'); return null; }
    const record = deps.registry.record(id);
    if (record) {
      const actor = await mutationGate(req, res, record);
      return actor ? { ds: record, actor } : null;
    }
    if (!(await deps.hasUserDesignSystem(id))) { sendApiError(res, 404, 'DESIGN_SYSTEM_NOT_FOUND', 'design system not found'); return null; }
    if (!(await deps.authorizeDesignSystemMutation(req, res, `user:${id}`))) return null;
    if (!(await deps.canMutateUserDesignSystem(`user:${id}`, req))) { sendApiError(res, 403, 'WORKSPACE_ACCESS_DENIED', 'you cannot change this design system'); return null; }
    const actor = deps.runActorForRequest(req);
    if (!actor?.gitlab) { sendApiError(res, 403, 'GITLAB_ACTOR_REQUIRED', 'this action needs a signed-in GitLab identity'); return null; }
    if (deps.requireGitLabScope && !(await deps.requireGitLabScope(req, res))) return null;
    return { ds: { designSystemId: id }, actor };
  }

  app.post('/api/design-systems/:id/gitlab/copy', async (req, res) => {
    try {
      const source = await copySourceGate(req, res);
      if (!source) return;
      const { ds } = source;
      const body = parseBody(DesignSystemGitLabCopyRequestSchema, req.body, res);
      if (!body) return;
      const target = await deps.destinationForGroup(req, body.groupId);
      // Copy reads source package content, so revocation while discovering the
      // destination must stop before any target package or repository exists.
      const current = await copySourceGate(req, res);
      if (!current) return;
      const currentActor = current.actor;
      const result = await deps.copyDesignSystem(currentActor, ds, {
        ...(body.title ? { title: body.title } : {}),
        ...(body.slug ? { slug: body.slug } : {}),
      }, target);
      res.status(202).json(result);
    } catch (err) {
      sendGitLabError(res, err);
    }
  });

  // #65 — damaged binary package files from the first team version: check (any reader with a
  // GitLab identity) and repair (Maintainer+: own-line commit, then the ordinary publish/merge).
  if (deps.repair && deps.assertGitLabMaintainerAuthority && deps.isGitLabMaintainer && deps.canReadDesignSystem) {
    const { repair, assertGitLabMaintainerAuthority, isGitLabMaintainer, canReadDesignSystem } = deps;
    const sourceOptions = (req: Request, value: unknown) => {
      const raw = typeof value === 'string' ? value.trim() : '';
      return {
        ...(raw ? { sourceDesignSystemId: raw } : {}),
        canReadSource: (id: string) => canReadDesignSystem(req, `user:${id}`),
      };
    };
    app.get('/api/design-systems/:id/repair', async (req, res) => {
      try {
        const ds = await gate(req, res);
        if (!ds) return;
        const actor = await refreshGate(req, res, ds);
        if (!actor) return;
        if (!(ds.metadata.gitlab.projectId > 0)) { sendApiError(res, 409, 'PROJECT_SCAFFOLD_PENDING', 'the team space is still being set up'); return; }
        if (deps.isCloneBusy(actor.hubUserId, ds.id)) { sendApiError(res, 409, 'WORK_LINE_BUSY', 'another sync of this design system is in progress; try again in a moment'); return; }
        const report = await repair.check(actor, ds, sourceOptions(req, req.query.source));
        const canRepair = report.repairable.length > 0
          && await deps.canMutateUserDesignSystem(`user:${ds.designSystemId}`, req)
          && await isGitLabMaintainer(req, ds);
        res.json({ ...report, canRepair } satisfies DesignSystemRepairCheckResponse);
      } catch (err) {
        sendGitLabError(res, err);
      }
    });
    app.post('/api/design-systems/:id/repair', async (req, res) => {
      try {
        const ds = await gate(req, res);
        if (!ds) return;
        const actor = await mutationGate(req, res, ds);
        if (!actor) return;
        if (!(await assertGitLabMaintainerAuthority(req, res, ds))) return;
        const body = parseBody(DesignSystemRepairRequestSchema, req.body, res);
        if (!body) return;
        const ctx: PublishContext = { controlKey: deps.controlKeyForRequest(req) };
        const out = await repair.repair(actor, ds, ctx, sourceOptions(req, body.sourceDesignSystemId));
        // Every repairable file was just written; what is left needs a manual upload.
        res.json({ ...out, canRepair: false } satisfies DesignSystemRepairResponse);
      } catch (err) {
        sendGitLabError(res, err);
      }
    });
  }

  // §3.3 — propose a version (own-line version commit + publish; tag inside the same lease on direct merge).
  app.post('/api/design-systems/:id/publish', async (req, res) => {
    try {
      const ds = await gate(req, res);
      if (!ds) return;
      const actor = await mutationGate(req, res, ds);
      if (!actor) return;
      const body = parseBody(DesignSystemPublishRequestSchema, req.body, res);
      if (!body) return;
      const ctx: PublishContext = { controlKey: deps.controlKeyForRequest(req) };
      // Same requester workspace as `/dependents`, so "offered to N projects" matches the count shown before publishing.
      const alsoWorkspaceId = await deps.workspaceIdForRequest(req).catch(() => null);
      const result: DesignSystemPublishResult = await deps.versions.proposeVersion(actor, ds, ctx, { version: body.version, ...(body.notes !== undefined ? { notes: body.notes } : {}), alsoWorkspaceId });
      res.json(result);
    } catch (err) {
      sendGitLabError(res, err);
    }
  });

  // §3.4 third path — merged elsewhere; THIS requester's `tag` lease turns the proposal into a version.
  app.post('/api/design-systems/:id/publish/finish', async (req, res) => {
    try {
      const ds = await gate(req, res);
      if (!ds) return;
      const actor = await mutationGate(req, res, ds);
      if (!actor) return;
      const body = parseBody(DesignSystemPublishFinishRequestSchema, req.body, res);
      if (!body) return;
      const out = await deps.versions.finishPublishing(actor, ds, body.version);
      res.json({ version: out.version, commit: out.commit, digest: out.digest, adopted: out.adopted, latest: deps.registry.metadata(ds.designSystemId)?.latest ?? null });
    } catch (err) {
      sendGitLabError(res, err);
    }
  });

  // F16 — every version tag the daemon has seen (current / retracted / invalid), newest first.
  // `?refresh=1` runs the requester's tag fetch (and discovery) first, like the dependents refresh.
  app.get('/api/design-systems/:id/versions', async (req, res) => {
    try {
      const ds = await gate(req, res);
      if (!ds) return;
      const actor = deps.runActorForRequest(req);
      if (actor && (req.query.refresh === '1' || req.query.refresh === 'true')) {
        try { await deps.versions.refresh(actor, ds); } catch (err) { (deps.log ?? console.warn)(`[ds-gitlab] versions refresh failed: ${err instanceof Error ? err.message : String(err)}`); }
      }
      const body: DesignSystemVersionsResponse = {
        designSystemId: ds.designSystemId,
        latest: deps.registry.metadata(ds.designSystemId)?.latest ?? null,
        versions: deps.versions.list(ds.designSystemId),
      };
      res.json(body);
    } catch (err) {
      sendGitLabError(res, err);
    }
  });

  // §5.2 — dependents of one DS (a Maintainer's read also finishes a merged-in-GitLab proposal via `refresh`).
  app.get('/api/design-systems/:id/dependents', async (req, res) => {
    try {
      const ds = await gate(req, res);
      if (!ds) return;
      const actor = deps.runActorForRequest(req);
      const refresh = req.query.refresh === '1' || req.query.refresh === 'true';
      // The requester's active workspace too: a personal project using a team design system is a dependent.
      const alsoWorkspaceId = await deps.workspaceIdForRequest(req).catch(() => null);
      const body: DesignSystemDependentsResponse = await deps.upgrades.dependents(actor, ds.designSystemId, { refresh, alsoWorkspaceId });
      res.json(body);
    } catch (err) {
      sendGitLabError(res, err);
    }
  });

  // §5.1 — review / apply per target project.
  app.post('/api/design-systems/:id/upgrades', async (req, res) => {
    try {
      const ds = await gate(req, res);
      if (!ds) return;
      const body = parseBody(DesignSystemUpgradesRequestSchema, req.body, res);
      if (!body) return;
      const actor = deps.runActorForRequest(req);
      if (!actor) { sendApiError(res, 403, 'GITLAB_ACTOR_REQUIRED', 'this action needs a signed-in user'); return; }
      if (body.mode === 'apply') {
        if (!actor.gitlab) { sendApiError(res, 403, 'GITLAB_ACTOR_REQUIRED', 'this action needs a signed-in GitLab identity'); return; }
        if (deps.requireGitLabScope && !(await deps.requireGitLabScope(req, res))) return;
      }
      if (body.targets !== 'all') {
        for (const projectId of body.targets) {
          if (!isSafeId(projectId)) { sendApiError(res, 400, 'BAD_REQUEST', 'invalid project id in targets'); return; }
          if (!(await deps.enforceWriteFiles(req, res, projectId))) return;
        }
      }
      const ctx: PublishContext = { controlKey: deps.controlKeyForRequest(req) };
      const out: DesignSystemUpgradesResponse = await deps.upgrades.upgrade(actor, ctx, ds.designSystemId, { targets: body.targets, mode: body.mode, ...(body.version ? { version: body.version } : {}) });
      res.json(out);
    } catch (err) {
      sendGitLabError(res, err);
    }
  });

  // Pin one project to the team version (gitlab tag lock), following the team or pinned. Write authority on the project.
  app.post('/api/design-systems/:id/connect', async (req, res) => {
    try {
      const ds = await gate(req, res);
      if (!ds) return;
      const body = parseBody(DesignSystemConnectRequestSchema, req.body, res);
      if (!body) return;
      if (!isSafeId(body.projectId)) { sendApiError(res, 400, 'BAD_REQUEST', 'invalid project id'); return; }
      if (!(await deps.enforceWriteFiles(req, res, body.projectId))) return;
      const actor = deps.runActorForRequest(req);
      const out = await deps.upgrades.connectTeamVersion(actor, body.projectId, ds.designSystemId, body.version, body.mode);
      res.json(out);
    } catch (err) {
      sendGitLabError(res, err);
    }
  });

  app.get('/api/design-systems/:id/upgrades', async (req, res) => {
    try {
      const ds = await gate(req, res);
      if (!ds) return;
      const version = typeof req.query.version === 'string' ? req.query.version : undefined;
      res.json({ jobs: deps.upgrades.jobs(ds.designSystemId, version) });
    } catch (err) {
      sendGitLabError(res, err);
    }
  });

  app.get('/api/design-systems/:id/upgrades/:jobId', async (req, res) => {
    try {
      const ds = await gate(req, res);
      if (!ds) return;
      const job = deps.upgrades.job(String(req.params.jobId));
      if (!job || job.designSystemId !== ds.designSystemId) { sendApiError(res, 404, 'NOT_FOUND', 'upgrade job not found'); return; }
      res.json(job);
    } catch (err) {
      sendGitLabError(res, err);
    }
  });
}

/**
 * `GET /api/design-systems/updates` must be registered BEFORE the catalogue's
 * `GET /api/design-systems/:id` (Express matches in order), so it is a separate
 * registration the server calls first.
 */
export function registerDesignSystemUpdatesRoute(app: Express, deps: Pick<DesignSystemGitLabRouteDeps, 'multiUser' | 'sendApiError' | 'runActorForRequest' | 'workspaceIdForRequest' | 'upgrades' | 'log'>): void {
  app.get('/api/design-systems/updates', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    try {
      if (!deps.multiUser) { deps.sendApiError(res, 409, 'GITLAB_NOT_AVAILABLE_IN_LOCAL_MODE', 'design systems in GitLab need a multi-user daemon'); return; }
      const workspaceId = await deps.workspaceIdForRequest(req);
      if (!workspaceId) { res.json({ designSystems: [] } satisfies DesignSystemUpdatesResponse); return; }
      const actor = deps.runActorForRequest(req);
      const body: DesignSystemUpdatesResponse = { designSystems: await deps.upgrades.updates(actor, workspaceId) };
      res.json(body);
    } catch (err) {
      (deps.log ?? console.warn)(`[ds-gitlab] updates failure: ${err instanceof Error ? err.message : String(err)}`);
      deps.sendApiError(res, 500, 'INTERNAL_ERROR', 'internal error');
    }
  });
}
