// F14e §4 — `GET /api/projects/:id/work` and `POST /api/projects/:id/work/copy-page`.
// Registered beside `registerProjectGitLabPublishRoutes` with the same gate:
// project exists, read-authorized, multi-user (409 GITLAB_NOT_AVAILABLE_IN_LOCAL_MODE),
// GitLab-backed (404 PROJECT_NOT_GITLAB). `/work` takes no `force`; copy-page
// needs write authority, a GitLab actor, a ready scaffold and a free clone.
// Every `fromRef`/`paths` input passes the grammar before anything spawns; no
// body carries a host path or token. `POST /work/update` (§4.3, Update from
// team) has copy-page's gate and hands off to the F14d publish service.

import type { Express, Request, Response } from 'express';
import type { CopyPagesRequest, ProjectWorkResponse, WorkUpdateRequest, WorkUpdateResult } from '@open-design/contracts';

import type { RequireGitLabScope } from '../../auth/gitlab-scope.js';
import type { RunActor } from '../../auth/principal.js';
import { isGitLabBacked, isSafeId } from '../../projects.js';
import type { GitLabProjectRecord } from '../../services/gitlab/clone.js';
import { COPY_PAGES_MAX, type WorkService } from '../../services/gitlab/work.js';
import { GitCommandError, ProjectHistoryError } from '../../services/project-history/git.js';

export interface ProjectWorkRouteDeps {
  multiUser: boolean;
  getProject: (id: string) => { id: string; metadata?: Record<string, unknown> | null } | null | undefined;
  sendApiError: (res: Response, status: number, code: string, message: string, extra?: Record<string, unknown>) => void;
  authorizeProjectRequest: (req: Request, res: Response, projectId: string, opts: { mode: 'read' }) => Promise<boolean>;
  enforceWriteFiles: (req: Request, res: Response, projectId: string) => Promise<boolean>;
  runActorForRequest: (req: Request) => RunActor | null;
  requireGitLabScope: RequireGitLabScope | null;
  isCloneBusy: (hubUserId: string, projectId: string) => boolean;
  work: WorkService;
  /** F14f: the requester's hub control key for the policy lookup behind teammate review facts; null → no review facts. */
  controlKeyForRequest?: (req: Request) => string | null;
  /** F14e §4.3: `publish.updateFromTeam`; absent → the route answers 404. */
  updateFromTeam?: (actor: RunActor, project: GitLabProjectRecord, ctx: { controlKey: string | null }, input: { expectedOwnHead?: string | null }) => Promise<WorkUpdateResult>;
  log?: (message: string) => void;
}

export function registerProjectWorkRoutes(app: Express, deps: ProjectWorkRouteDeps): void {
  const { sendApiError } = deps;
  const log = deps.log ?? ((m: string) => console.warn(m));

  const sendWorkError = (res: Response, err: unknown): void => {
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
      sendApiError(res, 503, 'GITLAB_UNAVAILABLE', 'GitLab operation failed', { retryable: true });
      return;
    }
    log(`[gitlab-work] route failure: ${err instanceof Error ? err.message : String(err)}`);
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

  app.get('/api/projects/:id/work', async (req, res) => {
    try {
      const project = await gate(req, res);
      if (!project) return;
      const body: ProjectWorkResponse = await deps.work.list(deps.runActorForRequest(req), project, { controlKey: deps.controlKeyForRequest?.(req) ?? null });
      res.json(body);
    } catch (err) {
      sendWorkError(res, err);
    }
  });

  /** Own-line writes: write authority, a GitLab actor, the F14a scope, a ready scaffold, a free clone. */
  async function writeGate(req: Request, res: Response): Promise<{ project: GitLabProjectRecord; actor: RunActor } | null> {
    const project = await gate(req, res);
    if (!project) return null;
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
    if (deps.isCloneBusy(actor.hubUserId, project.id)) { sendApiError(res, 409, 'WORK_LINE_BUSY', 'another sync of this project is in progress; try again in a moment'); return null; }
    return { project, actor };
  }

  app.post('/api/projects/:id/work/update', async (req, res) => {
    try {
      if (!deps.updateFromTeam) { sendApiError(res, 404, 'NOT_FOUND', 'not found'); return; }
      const body = (req.body ?? {}) as Partial<WorkUpdateRequest>;
      if (body.expectedOwnHead !== undefined && typeof body.expectedOwnHead !== 'string') { sendApiError(res, 400, 'BAD_REQUEST', 'expectedOwnHead must be a string'); return; }
      const ok = await writeGate(req, res);
      if (!ok) return;
      const result = await deps.updateFromTeam(ok.actor, ok.project, { controlKey: deps.controlKeyForRequest?.(req) ?? null }, { expectedOwnHead: body.expectedOwnHead ?? null });
      res.json(result);
    } catch (err) {
      sendWorkError(res, err);
    }
  });

  app.post('/api/projects/:id/work/copy-page', async (req, res) => {
    try {
      const ok = await writeGate(req, res);
      if (!ok) return;
      const { project, actor } = ok;
      const body = (req.body ?? {}) as Partial<CopyPagesRequest>;
      if (typeof body.fromRef !== 'string' || !body.fromRef) { sendApiError(res, 400, 'GITLAB_REF_INVALID', 'fromRef is required'); return; }
      if (!Array.isArray(body.paths) || body.paths.length === 0 || body.paths.length > COPY_PAGES_MAX || body.paths.some((p) => typeof p !== 'string')) {
        sendApiError(res, 400, 'BAD_REQUEST', `paths must list 1–${COPY_PAGES_MAX} files`);
        return;
      }
      if (body.expectedOwnHead !== undefined && typeof body.expectedOwnHead !== 'string') { sendApiError(res, 400, 'BAD_REQUEST', 'expectedOwnHead must be a string'); return; }
      const result = await deps.work.copyPages(actor, project, {
        fromRef: body.fromRef,
        paths: body.paths,
        ...(body.expectedOwnHead !== undefined ? { expectedOwnHead: body.expectedOwnHead } : {}),
        ...(body.acknowledgePresence !== undefined ? { acknowledgePresence: body.acknowledgePresence === true } : {}),
      });
      res.json(result);
    } catch (err) {
      sendWorkError(res, err);
    }
  });
}
