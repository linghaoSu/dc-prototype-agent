// F14f §3–4 — `/api/projects/:id/reviews[/:iid]` and the four actions.
// Registered beside `registerProjectGitLabPublishRoutes` with the same `gate()`
// (project exists, GitLab-backed, multi-user, read-authorized) and
// `mutationGate()` (write authority, actor with GitLab identity, F14a scope,
// scaffold ready, clone not busy). Every action re-derives its predicates
// server-side (R1); the DTO the client saw is never trusted.

import type { Express, Request, Response } from 'express';
import type { ProjectReview, ProjectReviewList, ReviewApproveRequest, ReviewMergeRequest, ReviewRequestChangesRequest } from '@open-design/contracts';

import type { RequireGitLabScope } from '../../auth/gitlab-scope.js';
import type { RunActor } from '../../auth/principal.js';
import { isGitLabBacked, isSafeId } from '../../projects.js';
import type { GitLabProjectRecord } from '../../services/gitlab/clone.js';
import type { PublishContext } from '../../services/gitlab/publish.js';
import type { ReviewService } from '../../services/gitlab/review.js';
import { GitCommandError, ProjectHistoryError } from '../../services/project-history/git.js';

const SHA_RE = /^[0-9a-f]{40}$/u;

export interface ProjectGitLabReviewRouteDeps {
  multiUser: boolean;
  getProject: (id: string) => { id: string; metadata?: Record<string, unknown> | null } | null | undefined;
  sendApiError: (res: Response, status: number, code: string, message: string, extra?: Record<string, unknown>) => void;
  authorizeProjectRequest: (req: Request, res: Response, projectId: string, opts: { mode: 'read' }) => Promise<boolean>;
  enforceWriteFiles: (req: Request, res: Response, projectId: string) => Promise<boolean>;
  runActorForRequest: (req: Request) => RunActor | null;
  controlKeyForRequest: (req: Request) => string | null;
  requireGitLabScope: RequireGitLabScope | null;
  isCloneBusy: (hubUserId: string, projectId: string) => boolean;
  review: ReviewService;
  log?: (message: string) => void;
}

export function registerProjectGitLabReviewRoutes(app: Express, deps: ProjectGitLabReviewRouteDeps): void {
  const { sendApiError } = deps;
  const log = deps.log ?? ((m: string) => console.warn(m));

  const sendGitLabError = (res: Response, err: unknown): void => {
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
    log(`[gitlab-review] route failure: ${err instanceof Error ? err.message : String(err)}`);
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

  /** Reads still lease with the requester's token: a non-user principal is 403 like every F14 GitLab read. */
  function readActor(req: Request, res: Response): RunActor | null {
    const actor = deps.runActorForRequest(req);
    if (!actor) { sendApiError(res, 403, 'GITLAB_ACTOR_REQUIRED', 'this action needs a signed-in user'); return null; }
    if (!actor.gitlab) { sendApiError(res, 403, 'GITLAB_ACTOR_REQUIRED', 'this action needs a signed-in GitLab identity'); return null; }
    return actor;
  }

  async function mutationGate(req: Request, res: Response, project: GitLabProjectRecord): Promise<RunActor | null> {
    if (!(await deps.enforceWriteFiles(req, res, project.id))) return null;
    const actor = readActor(req, res);
    if (!actor) return null;
    if (deps.requireGitLabScope && !(await deps.requireGitLabScope(req, res))) return null;
    if (project.metadata.gitlab.scaffold && project.metadata.gitlab.scaffold.state !== 'ready') {
      sendApiError(res, 409, 'PROJECT_SCAFFOLD_PENDING', 'the team space is still being set up', { details: { scaffold: project.metadata.gitlab.scaffold } });
      return null;
    }
    if (!project.metadata.gitlab.projectId) { sendApiError(res, 409, 'PROJECT_SCAFFOLD_PENDING', 'the team space is not set up yet'); return null; }
    if (deps.isCloneBusy(actor.hubUserId, project.id)) { sendApiError(res, 409, 'WORK_LINE_BUSY', 'another sync of this project is in progress; try again in a moment'); return null; }
    return actor;
  }

  function iidOf(req: Request, res: Response): number | null {
    const raw = String(req.params.iid);
    if (!/^\d{1,9}$/u.test(raw)) { sendApiError(res, 400, 'BAD_REQUEST', 'invalid review id'); return null; }
    return Number(raw);
  }

  const ctxOf = (req: Request): PublishContext => ({ controlKey: deps.controlKeyForRequest(req) });

  app.get('/api/projects/:id/reviews', async (req, res) => {
    try {
      const project = await gate(req, res);
      if (!project) return;
      const actor = readActor(req, res);
      if (!actor) return;
      const body: ProjectReviewList = await deps.review.list(actor, project, ctxOf(req));
      res.json(body);
    } catch (err) {
      sendGitLabError(res, err);
    }
  });

  app.get('/api/projects/:id/reviews/:iid', async (req, res) => {
    try {
      const project = await gate(req, res);
      if (!project) return;
      const actor = readActor(req, res);
      if (!actor) return;
      const iid = iidOf(req, res);
      if (iid === null) return;
      const body: ProjectReview = await deps.review.get(actor, project, ctxOf(req), iid);
      res.json(body);
    } catch (err) {
      sendGitLabError(res, err);
    }
  });

  const action = (name: 'approve' | 'unapprove', fn: ReviewService['approve']) => {
    app.post(`/api/projects/:id/reviews/:iid/${name}`, async (req, res) => {
      try {
        const project = await gate(req, res);
        if (!project) return;
        const actor = await mutationGate(req, res, project);
        if (!actor) return;
        const iid = iidOf(req, res);
        if (iid === null) return;
        // Approve: the head the reviewer looked at (optional; the daemon approves exactly that head).
        const raw = (req.body ?? {}) as Partial<ReviewApproveRequest>;
        if (raw.expectedLineHead !== undefined && (typeof raw.expectedLineHead !== 'string' || !SHA_RE.test(raw.expectedLineHead))) { sendApiError(res, 400, 'BAD_REQUEST', 'expectedLineHead must be a version id'); return; }
        res.json(await fn(actor, project, ctxOf(req), iid, raw.expectedLineHead));
      } catch (err) {
        sendGitLabError(res, err);
      }
    });
  };
  action('approve', (a, p, c, i, h) => deps.review.approve(a, p, c, i, h));
  action('unapprove', (a, p, c, i) => deps.review.unapprove(a, p, c, i));

  app.post('/api/projects/:id/reviews/:iid/request-changes', async (req, res) => {
    try {
      const project = await gate(req, res);
      if (!project) return;
      const actor = await mutationGate(req, res, project);
      if (!actor) return;
      const iid = iidOf(req, res);
      if (iid === null) return;
      const body = (req.body ?? {}) as Partial<ReviewRequestChangesRequest>;
      if (typeof body.note !== 'string' || body.note.trim().length === 0 || body.note.length > 16_000) { sendApiError(res, 400, 'BAD_REQUEST', 'note must be 1–16000 characters'); return; }
      res.json(await deps.review.requestChanges(actor, project, ctxOf(req), iid, body.note));
    } catch (err) {
      sendGitLabError(res, err);
    }
  });

  app.post('/api/projects/:id/reviews/:iid/merge', async (req, res) => {
    try {
      const project = await gate(req, res);
      if (!project) return;
      const actor = await mutationGate(req, res, project);
      if (!actor) return;
      const iid = iidOf(req, res);
      if (iid === null) return;
      const body = (req.body ?? {}) as Partial<ReviewMergeRequest>;
      if (typeof body.expectedLineHead !== 'string' || !SHA_RE.test(body.expectedLineHead)) { sendApiError(res, 400, 'BAD_REQUEST', 'expectedLineHead is required'); return; }
      res.json(await deps.review.merge(actor, project, ctxOf(req), iid, body.expectedLineHead));
    } catch (err) {
      sendGitLabError(res, err);
    }
  });
}
