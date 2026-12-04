// F14i §3.1 — `POST /api/projects/:id/gitlab/connect`: move an existing
// managed local project into a GitLab namespace. Prelaunch team/CAS projects
// are rejected during preflight and are never migrated.
//
// Every gate runs before any row is written (M9), in the spec's order:
// multi-user → actor with a GitLab identity → the F14a scope → write authority
// → `preflightConnect` (M8/M9) → the group's hub workspace (503 on a miss) →
// `scaffold.start(…, { source })`. The route itself never writes
// `metadata.gitlab` (M4): it writes the pending connect record and the
// scaffold row, and the machine promotes both at READY.

import type { Express, Request, Response } from 'express';
import type { ConnectProjectResponse, GitLabRepositoriesResponse, GitLabRepositoryPreview } from '@open-design/contracts';

import type { RequireGitLabScope } from '../../auth/gitlab-scope.js';
import type { RunActor } from '../../auth/principal.js';
import { isSafeId } from '../../projects.js';
import type { ConnectSource } from '../../services/gitlab/connect.js';
import type { RepositoryAssociationInput } from '../../services/gitlab/associate.js';
import type { GitLabWorkspaceDestination } from '../../services/gitlab/workspace-destination.js';
import { GitCommandError, ProjectHistoryError } from '../../services/project-history/git.js';

const SLUG_RE = /^[a-z0-9][a-z0-9._-]{0,62}$/u;

export interface ConnectPreflightOutcome {
  source: ConnectSource;
  binding: { workspaceId: string; workspaceMemberId: string; createdByWorkspaceMemberId: string | null };
}

export interface ProjectGitLabConnectRouteDeps {
  multiUser: boolean;
  getProject: (id: string) => { id: string; metadata?: Record<string, unknown> | null } | null | undefined;
  sendApiError: (res: Response, status: number, code: string, message: string, extra?: Record<string, unknown>) => void;
  authorizeProjectRequest: (req: Request, res: Response, projectId: string, opts: { mode: 'read' }) => Promise<boolean>;
  enforceWriteFiles: (req: Request, res: Response, projectId: string) => Promise<boolean>;
  runActorForRequest: (req: Request) => RunActor | null;
  requireGitLabScope: RequireGitLabScope | null;
  /** §3.3 — the typed refusal table plus the head the connect is recorded from. */
  preflight: (req: Request, project: { id: string; metadata?: Record<string, unknown> | null }, actor: RunActor, options?: { readOnly: boolean }) => Promise<ConnectPreflightOutcome>;
  /** Resolve the namespace's exact destination through this request's fresh native Hub authority. */
  destinationWorkspace: (
    req: Request,
    namespace: 'personal' | { groupId: number },
    minAccessLevel?: 30 | 40,
  ) => Promise<GitLabWorkspaceDestination>;
  /** Writes the daemon-owned pending connect record (`metadata.gitlabConnect`), never `metadata.gitlab`. */
  beginConnect: (projectId: string, actor: RunActor, input: { namespace: 'personal' | { groupId: number }; workspaceId: string | null }) => void;
  /** Rolls the pending record back when `scaffold.start` refuses. */
  abortConnect: (projectId: string) => void;
  /** Removes a terminal failed plan only when no GitLab repository was created. */
  resetFailedConnect?: (projectId: string) => 'reset' | 'unsafe' | 'not-failed';
  start: (actor: RunActor, projectId: string, input: { namespace: 'personal' | { groupId: number }; slug: string; templateFiles: []; source: ConnectSource; association?: RepositoryAssociationInput }) => Promise<void>;
  association?: {
    /** Synchronous reservation check immediately before the pending writes. */
    assertAvailable: (repositoryId: number, exceptProjectId: string) => void;
    list: (actor: RunActor, projectId: string, namespace: 'personal' | { groupId: number }, search: string, cursor: string | null) => Promise<GitLabRepositoriesResponse>;
    inspect: (actor: RunActor, projectId: string, prior: string, repositoryId: number, destination: (namespace: 'personal' | { groupId: number }) => Promise<GitLabWorkspaceDestination>) => Promise<{ preview: GitLabRepositoryPreview; plan: RepositoryAssociationInput; namespace: 'personal' | { groupId: number }; destination: GitLabWorkspaceDestination }>;
  };
  /** The scaffold read model for the 202 body. */
  scaffoldStatus: (projectId: string) => ConnectProjectResponse['scaffold'] | null;
  /** The project row as it is NOW (no `metadata.gitlab` — M4). */
  projectBody: (projectId: string) => ConnectProjectResponse['project'] | null;
  /** A durable GitLab move owns repository/workspace authority until reconciled. */
  isRelocationActive?: (projectId: string) => boolean;
  slugify: (name: string) => string;
  log?: (message: string) => void;
}

export function registerProjectGitLabConnectRoutes(app: Express, deps: ProjectGitLabConnectRouteDeps): void {
  const { sendApiError } = deps;
  const log = deps.log ?? ((m: string) => console.warn(m));
  const validRepositoryId = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v > 0;
  const versionId = (v: unknown): v is string => typeof v === 'string' && /^[0-9a-f]{40}$/u.test(v);

  const sendGitLabError = (res: Response, err: unknown): void => {
    if (err instanceof ProjectHistoryError) {
      sendApiError(res, err.status, err.code, err.message, err.details ? { details: err.details } : undefined);
      return;
    }
    if (err && typeof err === 'object' && typeof (err as { code?: unknown }).code === 'string' && typeof (err as { status?: unknown }).status === 'number') {
      const e = err as { code: string; status: number; message?: string; details?: Record<string, unknown> };
      sendApiError(res, e.status, e.code, e.message ?? e.code, e.details ? { details: e.details } : undefined);
      return;
    }
    if (err instanceof GitCommandError) {
      // Never argv/stderr in the body (F14c I10).
      sendApiError(res, 503, 'GITLAB_UNAVAILABLE', 'GitLab operation failed', { retryable: true });
      return;
    }
    log(`[gitlab-connect] route failure: ${err instanceof Error ? err.message : String(err)}`);
    sendApiError(res, 500, 'INTERNAL_ERROR', 'internal error');
  };

  async function readGate(req: Request, res: Response) {
    res.setHeader('Cache-Control', 'no-store');
    const id = String(req.params.id);
    if (!isSafeId(id)) { sendApiError(res, 400, 'BAD_REQUEST', 'invalid project id'); return null; }
    const project = deps.getProject(id);
    if (!project) { sendApiError(res, 404, 'PROJECT_NOT_FOUND', 'project not found'); return null; }
    if (!(await deps.authorizeProjectRequest(req, res, id, { mode: 'read' }))) return null;
    if (deps.isRelocationActive?.(id)) {
      sendApiError(res, 409, 'GITLAB_TRANSFER_IN_PROGRESS', 'finish the repository transfer before connecting this project');
      return null;
    }
    if (!deps.multiUser) { sendApiError(res, 409, 'GITLAB_NOT_AVAILABLE_IN_LOCAL_MODE', 'GitLab projects need a multi-user daemon'); return null; }
    const actor = deps.runActorForRequest(req);
    if (!actor?.gitlab) { sendApiError(res, 403, 'GITLAB_ACTOR_REQUIRED', 'this action needs a signed-in GitLab identity'); return null; }
    if (deps.requireGitLabScope && !(await deps.requireGitLabScope(req, res))) return null;
    if (!(await deps.enforceWriteFiles(req, res, id))) return null;
    return { project, actor };
  }
  app.get('/api/projects/:id/gitlab/repositories', async (req, res) => {
    try {
      const context = await readGate(req, res); if (!context) return;
      if (!deps.association) throw new ProjectHistoryError('GITLAB_UNAVAILABLE', 503, 'repository association is unavailable');
      const namespace = req.query.namespace === 'personal' && req.query.groupId === undefined ? 'personal'
        : req.query.namespace === undefined && typeof req.query.groupId === 'string' && /^[1-9]\d*$/u.test(req.query.groupId) && validRepositoryId(Number(req.query.groupId)) ? { groupId: Number(req.query.groupId) } : null;
      if (!namespace || req.query.search !== undefined && typeof req.query.search !== 'string' || req.query.cursor !== undefined && typeof req.query.cursor !== 'string') { sendApiError(res, 400, 'BAD_REQUEST', 'select one repository namespace'); return; }
      await deps.preflight(req, context.project, context.actor, { readOnly: true });
      await deps.destinationWorkspace(req, namespace, 30);
      const result = await deps.association.list(context.actor, context.project.id, namespace, typeof req.query.search === 'string' ? req.query.search : '', typeof req.query.cursor === 'string' ? req.query.cursor : null);
      if (!(await deps.enforceWriteFiles(req, res, context.project.id))) return;
      res.json(result);
    } catch (error) { sendGitLabError(res, error); }
  });
  app.post('/api/projects/:id/gitlab/connect/preview', async (req, res) => {
    try {
      const context = await readGate(req, res); if (!context) return;
      const body = req.body as Record<string, unknown> | null;
      if (!body || Object.keys(body).some(k => k !== 'repositoryId') || !validRepositoryId(body.repositoryId)) { sendApiError(res, 400, 'BAD_REQUEST', 'repositoryId must be a positive integer'); return; }
      if (!deps.association) throw new ProjectHistoryError('GITLAB_UNAVAILABLE', 503, 'repository association is unavailable');
      const outcome = await deps.preflight(req, context.project, context.actor, { readOnly: true });
      const result = await deps.association.inspect(context.actor, context.project.id, outcome.source.priorHead, body.repositoryId, ns => deps.destinationWorkspace(req, ns, 30));
      if (!(await deps.enforceWriteFiles(req, res, context.project.id))) return;
      res.json(result.preview);
    } catch (error) { sendGitLabError(res, error); }
  });

  app.post('/api/projects/:id/gitlab/connect', async (req, res) => {
    try {
      res.setHeader('Cache-Control', 'no-store');
      const id = String(req.params.id);
      if (!isSafeId(id)) { sendApiError(res, 400, 'BAD_REQUEST', 'invalid project id'); return; }
      const project = deps.getProject(id);
      if (!project) { sendApiError(res, 404, 'PROJECT_NOT_FOUND', 'project not found'); return; }
      if (!(await deps.authorizeProjectRequest(req, res, project.id, { mode: 'read' }))) return;
      if (deps.isRelocationActive?.(id)) {
        sendApiError(res, 409, 'GITLAB_TRANSFER_IN_PROGRESS', 'finish the repository transfer before connecting this project');
        return;
      }
      if (!deps.multiUser) { sendApiError(res, 409, 'GITLAB_NOT_AVAILABLE_IN_LOCAL_MODE', 'GitLab projects need a multi-user daemon'); return; }
      const body = (req.body ?? {}) as Record<string, unknown>;
      if (body.repositoryId !== undefined) {
        if (Object.keys(body).some(k => !['repositoryId', 'expectedLocalVersionId', 'expectedRemoteVersionId'].includes(k)) || !validRepositoryId(body.repositoryId)
          || !versionId(body.expectedLocalVersionId) || !versionId(body.expectedRemoteVersionId)) { sendApiError(res, 400, 'BAD_REQUEST', 'existing repository requests require only repositoryId and both expected versions'); return; }
        const context = await readGate(req, res); if (!context) return;
        if (!deps.association) throw new ProjectHistoryError('GITLAB_UNAVAILABLE', 503, 'repository association is unavailable');
        const outcome = await deps.preflight(req, project, context.actor, { readOnly: true });
        const result = await deps.association.inspect(context.actor, id, outcome.source.priorHead, body.repositoryId, ns => deps.destinationWorkspace(req, ns, 30));
        if (result.preview.source.priorVersionId !== body.expectedLocalVersionId || result.preview.remoteVersionId !== body.expectedRemoteVersionId) throw new ProjectHistoryError('GITLAB_ASSOCIATION_REF_MOVED', 409, 'a version changed; check the association again');
        if (!result.preview.canAssociate) throw new ProjectHistoryError(result.preview.counts.conflicts ? 'GITLAB_ASSOCIATION_CONFLICTS' : 'GITLAB_ASSOCIATION_UNSUPPORTED', 409, 'this repository cannot be associated', { blockers: result.preview.blockers, conflicts: result.preview.conflicts });
        if (!(await deps.enforceWriteFiles(req, res, id))) return;
        const source: ConnectSource = { ...outcome.source, workspaceTransition: { source: outcome.binding, destination: result.destination } };
        // No await from this final check through start's durable metadata claim.
        deps.association.assertAvailable(body.repositoryId, id);
        deps.beginConnect(id, context.actor, { namespace: result.namespace, workspaceId: result.destination.workspaceId });
        try { await deps.start(context.actor, id, { namespace: result.namespace, slug: result.plan.ownRef.split('/').pop()!, templateFiles: [], source, association: result.plan }); }
        catch (error) { deps.abortConnect(id); throw error; }
        const scaffold = deps.scaffoldStatus(id), current = deps.projectBody(id);
        if (!scaffold || !current) throw new ProjectHistoryError('INTERNAL_ERROR', 500, 'association state is unavailable');
        const response: ConnectProjectResponse = { project: current, scaffold, source: { kind: 'managed', priorVersionId: outcome.source.priorHead }, destination: result.preview.destination, target: { kind: 'existing', repository: result.preview.repository, ownBranch: result.preview.ownBranch! } };
        res.status(202).json(response); return;
      }
      if (Object.keys(body).some(k => !['namespace', 'slug'].includes(k))) { sendApiError(res, 400, 'BAD_REQUEST', 'create repository requests require only namespace and optional slug'); return; }
      const ns = body.namespace;
      let namespace: 'personal' | { groupId: number };
      if (ns === 'personal') namespace = 'personal';
      else if (ns && typeof ns === 'object' && !Array.isArray(ns) && Number.isSafeInteger((ns as { groupId?: unknown }).groupId) && (ns as { groupId: number }).groupId > 0) namespace = { groupId: (ns as { groupId: number }).groupId };
      else { sendApiError(res, 400, 'BAD_REQUEST', "namespace must be 'personal' or { groupId }"); return; }
      const name = (project.metadata ?? {}).name;
      const slug = body.slug === undefined ? deps.slugify(typeof name === 'string' && name.trim() ? name : project.id) : body.slug;
      if (typeof slug !== 'string' || !SLUG_RE.test(slug)) { sendApiError(res, 400, 'BAD_REQUEST', 'slug must match /^[a-z0-9][a-z0-9._-]{0,62}$/'); return; }
      const actor = deps.runActorForRequest(req);
      if (!actor) { sendApiError(res, 403, 'GITLAB_ACTOR_REQUIRED', 'this action needs a signed-in user'); return; }
      if (!actor.gitlab) { sendApiError(res, 403, 'GITLAB_ACTOR_REQUIRED', 'this action needs a signed-in GitLab identity'); return; }
      if (deps.requireGitLabScope && !(await deps.requireGitLabScope(req, res))) return;
      if (!(await deps.enforceWriteFiles(req, res, project.id))) return;
      // M9: the typed refusal table, before anything is written.
      const outcome = await deps.preflight(req, project, actor);
      let destination: GitLabWorkspaceDestination;
      try {
        // Creating a repository inside a Group follows the group's own
        // `project_creation_level` (2026-10-31): the destination resolves for
        // every Developer membership and the scaffold's `verify_access` asks
        // GitLab live whether this member may create there.
        destination = await deps.destinationWorkspace(req, namespace, 30);
      } catch (error) {
        sendGitLabError(res, error);
        return;
      }
      // The directory read awaited the provider; the original source must still be writable.
      if (!(await deps.enforceWriteFiles(req, res, project.id))) return;
      const source: ConnectSource = { ...outcome.source, workspaceTransition: { source: outcome.binding, destination } };
      deps.beginConnect(project.id, actor, { namespace, workspaceId: destination.workspaceId });
      try {
        await deps.start(actor, project.id, { namespace, slug, templateFiles: [], source });
      } catch (err) {
        deps.abortConnect(project.id);
        throw err;
      }
      const scaffold = deps.scaffoldStatus(project.id);
      const projectBody = deps.projectBody(project.id);
      if (!scaffold || !projectBody) { sendApiError(res, 500, 'INTERNAL_ERROR', 'internal error'); return; }
      const response: ConnectProjectResponse = {
        project: projectBody,
        scaffold,
        source: { kind: 'managed', priorVersionId: outcome.source.priorHead },
        destination: { workspaceId: destination.workspaceId, workspaceMemberId: destination.workspaceMemberId },
      };
      res.status(202).json(response);
    } catch (err) {
      sendGitLabError(res, err);
    }
  });

  app.post('/api/projects/:id/gitlab/connect/reset', async (req, res) => {
    try {
      if (!deps.resetFailedConnect) {
        sendApiError(res, 404, 'NOT_FOUND', 'connect reset is unavailable');
        return;
      }
      const context = await readGate(req, res);
      if (!context) return;
      const outcome = deps.resetFailedConnect(context.project.id);
      if (outcome === 'unsafe') {
        sendApiError(res, 409, 'GITLAB_CONNECT_REBIND_UNSAFE', 'the failed setup already created a GitLab repository; retry the same plan');
        return;
      }
      if (outcome === 'not-failed') {
        sendApiError(res, 409, 'GITLAB_CONNECT_NOT_FAILED', 'only a failed setup can be reset');
        return;
      }
      res.json({ reset: true });
    } catch (error) {
      sendGitLabError(res, error);
    }
  });
}
