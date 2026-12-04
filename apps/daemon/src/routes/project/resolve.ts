// F14g §7 — `/api/projects/:id/resolve{,/picks,/combine,/accept}`. Same gates
// as `gitlab-publish.ts`: project exists, GitLab-backed, multi-user, read
// authority; every mutation needs the requester's GitLab actor (403), the F14a
// scope (428) and a `ready` scaffold (409). Only `combine` and `accept` — the
// two verbs that start a run or move the own ref — also refuse while a
// fetch/clone of the same clone is in flight (409 WORK_LINE_BUSY); `open`,
// `get`, `picks` and `discard` take the repo lock in the service and simply
// wait (the route-level gate raced the own-line push of the previous run).
// Bodies carry no host path, sha-shaped fields are validated before any spawn;
// errors go through the shared `ProjectHistoryError` mapper.

import type { Express, Request, Response } from 'express';
import type {
  ResolutionSession,
  ResolveAcceptRequest,
  ResolveAcceptResult,
  ResolveCombineRequest,
  ResolveCombineResponse,
  ResolvePickRequest,
} from '@open-design/contracts';

import type { RequireGitLabScope } from '../../auth/gitlab-scope.js';
import type { RunActor } from '../../auth/principal.js';
import { isGitLabBacked, isSafeId } from '../../projects.js';
import type { GitLabProjectRecord } from '../../services/gitlab/clone.js';
import type { PublishContext } from '../../services/gitlab/publish.js';
import type { ResolveService } from '../../services/gitlab/resolve.js';
import { GitCommandError, ProjectHistoryError } from '../../services/project-history/git.js';

const SHA_RE = /^[0-9a-f]{40}$/u;
const PATH_MAX = 1024;
const NOTE_MAX = 4000;

export interface ProjectResolveRouteDeps {
  multiUser: boolean;
  getProject: (id: string) => { id: string; metadata?: Record<string, unknown> | null } | null | undefined;
  sendApiError: (res: Response, status: number, code: string, message: string, extra?: Record<string, unknown>) => void;
  authorizeProjectRequest: (req: Request, res: Response, projectId: string, opts: { mode: 'read' }) => Promise<boolean>;
  enforceWriteFiles: (req: Request, res: Response, projectId: string) => Promise<boolean>;
  runActorForRequest: (req: Request) => RunActor | null;
  controlKeyForRequest: (req: Request) => string | null;
  requireGitLabScope: RequireGitLabScope | null;
  isCloneBusy: (hubUserId: string, projectId: string) => boolean;
  resolve: ResolveService;
  log?: (message: string) => void;
}

export function registerProjectResolveRoutes(app: Express, deps: ProjectResolveRouteDeps): void {
  const { sendApiError } = deps;
  const log = deps.log ?? ((m: string) => console.warn(m));

  const sendError = (res: Response, err: unknown): void => {
    if (err instanceof ProjectHistoryError) {
      sendApiError(res, err.status, err.code, err.message, err.details ? { details: err.details, ...(err.details.retryable ? { retryable: true } : {}) } : undefined);
      return;
    }
    if (err && typeof err === 'object' && typeof (err as { code?: unknown }).code === 'string' && typeof (err as { status?: unknown }).status === 'number') {
      const e = err as { code: string; status: number; message?: string; details?: Record<string, unknown> };
      sendApiError(res, e.status, e.code, e.message ?? e.code, e.details ? { details: e.details } : undefined);
      return;
    }
    if (err instanceof GitCommandError) {
      sendApiError(res, 503, 'GITLAB_UNAVAILABLE', 'GitLab operation failed', { retryable: true });
      return;
    }
    log(`[gitlab-resolve] route failure: ${err instanceof Error ? err.message : String(err)}`);
    sendApiError(res, 500, 'INTERNAL_ERROR', 'internal error');
  };

  async function gate(req: Request, res: Response): Promise<GitLabProjectRecord | null> {
    res.setHeader('Cache-Control', 'no-store');
    const id = String(req.params.id);
    if (!isSafeId(id)) { sendApiError(res, 400, 'BAD_REQUEST', 'invalid project id'); return null; }
    const project = deps.getProject(id);
    if (!project) { sendApiError(res, 404, 'PROJECT_NOT_FOUND', 'project not found'); return null; }
    if (!(await deps.authorizeProjectRequest(req, res, project.id, { mode: 'read' }))) return null;
    if (!deps.multiUser) { sendApiError(res, 409, 'GITLAB_NOT_AVAILABLE_IN_LOCAL_MODE', 'GitLab projects need a multi-user daemon'); return null; }
    if (!isGitLabBacked(project.metadata)) { sendApiError(res, 404, 'PROJECT_NOT_GITLAB', 'this project is not backed by GitLab'); return null; }
    return project as GitLabProjectRecord;
  }

  async function mutationGate(req: Request, res: Response, project: GitLabProjectRecord, opts: { busyGate: boolean } = { busyGate: false }): Promise<RunActor | null> {
    if (!(await deps.enforceWriteFiles(req, res, project.id))) return null;
    const actor = deps.runActorForRequest(req);
    if (!actor) { sendApiError(res, 403, 'GITLAB_ACTOR_REQUIRED', 'this action needs a signed-in user'); return null; }
    if (!actor.gitlab) { sendApiError(res, 403, 'GITLAB_ACTOR_REQUIRED', 'this action needs a signed-in GitLab identity'); return null; }
    if (deps.requireGitLabScope && !(await deps.requireGitLabScope(req, res))) return null;
    const g = project.metadata.gitlab;
    if ((g.scaffold && g.scaffold.state !== 'ready') || !g.projectId) {
      sendApiError(res, 409, 'PROJECT_SCAFFOLD_PENDING', 'the team space is still being set up', g.scaffold ? { details: { scaffold: g.scaffold } } : undefined);
      return null;
    }
    if (opts.busyGate && deps.isCloneBusy(actor.hubUserId, project.id)) { sendApiError(res, 409, 'WORK_LINE_BUSY', 'another sync of this project is in progress; try again in a moment'); return null; }
    return actor;
  }

  const ctxOf = (req: Request): PublishContext => ({ controlKey: deps.controlKeyForRequest(req) });

  function checkPath(res: Response, raw: unknown): string | null {
    if (typeof raw !== 'string' || raw.length === 0 || raw.length > PATH_MAX || raw.includes('\0')) { sendApiError(res, 400, 'BAD_REQUEST', 'path is required'); return null; }
    return raw;
  }

  app.post('/api/projects/:id/resolve', async (req, res) => {
    try {
      const project = await gate(req, res);
      if (!project) return;
      const actor = await mutationGate(req, res, project);
      if (!actor) return;
      const body: ResolutionSession = await deps.resolve.open(actor, project, ctxOf(req));
      res.json(body);
    } catch (err) {
      sendError(res, err);
    }
  });

  app.get('/api/projects/:id/resolve', async (req, res) => {
    try {
      const project = await gate(req, res);
      if (!project) return;
      const actor = deps.runActorForRequest(req);
      if (!actor?.gitlab) { sendApiError(res, 403, 'GITLAB_ACTOR_REQUIRED', 'this action needs a signed-in GitLab identity'); return; }
      const body: ResolutionSession = await deps.resolve.get(actor, project);
      res.json(body);
    } catch (err) {
      sendError(res, err);
    }
  });

  app.put('/api/projects/:id/resolve/picks', async (req, res) => {
    try {
      const project = await gate(req, res);
      if (!project) return;
      const actor = await mutationGate(req, res, project);
      if (!actor) return;
      const body = (req.body ?? {}) as Partial<ResolvePickRequest>;
      const p = checkPath(res, body.path);
      if (p === null) return;
      if (body.choice !== 'mine' && body.choice !== 'theirs') { sendApiError(res, 400, 'BAD_REQUEST', 'choice must be mine or theirs'); return; }
      const out: ResolutionSession = await deps.resolve.pick(actor, project, { path: p, choice: body.choice });
      res.json(out);
    } catch (err) {
      sendError(res, err);
    }
  });

  app.post('/api/projects/:id/resolve/combine', async (req, res) => {
    try {
      const project = await gate(req, res);
      if (!project) return;
      const actor = await mutationGate(req, res, project, { busyGate: true });
      if (!actor) return;
      const body = (req.body ?? {}) as Partial<ResolveCombineRequest>;
      const p = checkPath(res, body.path);
      if (p === null) return;
      if (body.note !== undefined && (typeof body.note !== 'string' || body.note.length > NOTE_MAX)) { sendApiError(res, 400, 'BAD_REQUEST', 'note is too long'); return; }
      const out: ResolveCombineResponse = await deps.resolve.combine(actor, project, { path: p, ...(body.note ? { note: body.note } : {}) });
      res.status(202).json(out);
    } catch (err) {
      sendError(res, err);
    }
  });

  app.post('/api/projects/:id/resolve/accept', async (req, res) => {
    try {
      const project = await gate(req, res);
      if (!project) return;
      const actor = await mutationGate(req, res, project, { busyGate: true });
      if (!actor) return;
      const body = (req.body ?? {}) as Partial<ResolveAcceptRequest>;
      if (typeof body.expectedOwnHead !== 'string' || !SHA_RE.test(body.expectedOwnHead) || typeof body.expectedTeamHead !== 'string' || !SHA_RE.test(body.expectedTeamHead)) {
        sendApiError(res, 400, 'BAD_REQUEST', 'expectedOwnHead and expectedTeamHead are required');
        return;
      }
      const out: ResolveAcceptResult = await deps.resolve.accept(actor, project, ctxOf(req), { expectedOwnHead: body.expectedOwnHead, expectedTeamHead: body.expectedTeamHead });
      res.json(out);
    } catch (err) {
      sendError(res, err);
    }
  });

  app.delete('/api/projects/:id/resolve', async (req, res) => {
    try {
      const project = await gate(req, res);
      if (!project) return;
      const actor = await mutationGate(req, res, project);
      if (!actor) return;
      await deps.resolve.discard(actor, project);
      res.status(204).end();
    } catch (err) {
      sendError(res, err);
    }
  });
}
