// F14d §7.1 — `/api/projects/:id/gitlab/{scaffold/retry,push,branches}` and
// `/api/projects/:id/publish{,/preflight}`. Registered beside
// `registerProjectGitLabRoutes` with the same `gate()` semantics: project
// exists, GitLab-backed, multi-user, read-authorized; every mutation needs the
// requester's actor (403), the F14a scope (428), a `ready` scaffold (409) and a
// free clone lock (409 WORK_LINE_BUSY). Every `:ref`/`slug` input passes the
// grammar before anything spawns; no body ever carries a host path or token.

import type { Express, Request, Response } from 'express';
import { DESIGN_SYSTEM_VERSION_INPUT_RE } from '@open-design/contracts';
import type {
  CreateProjectBranchRequest,
  ProjectBranches,
  ProjectGitLabPushRequest,
  ProjectGitLabPushResponse,
  PublishPreflight,
  PublishRequest,
  PublishResult,
} from '@open-design/contracts';

import type { RequireGitLabScope } from '../../auth/gitlab-scope.js';
import type { RunActor } from '../../auth/principal.js';
import { isGitLabBacked, isSafeId } from '../../projects.js';
import type { GitLabProjectRecord } from '../../services/gitlab/clone.js';
import type { OwnLineService } from '../../services/gitlab/own-line.js';
import type { PublishContext, PublishService } from '../../services/gitlab/publish.js';
import { assertOwnBranchRef, ownBranchFor } from '../../services/gitlab/refs.js';
import type { ScaffoldService } from '../../services/gitlab/scaffold-index.js';
import { projectRecordForScaffold } from '../../services/gitlab/connect.js';
import { GitCommandError, ProjectHistoryError, type GitTool } from '../../services/project-history/git.js';
import { readHead } from '../../services/project-history/repo.js';

const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,62}$/u;
const SHA_RE = /^[0-9a-f]{40}$/u;

export interface ProjectGitLabPublishRouteDeps {
  multiUser: boolean;
  getProject: (id: string) => { id: string; metadata?: Record<string, unknown> | null } | null | undefined;
  sendApiError: (res: Response, status: number, code: string, message: string, extra?: Record<string, unknown>) => void;
  authorizeProjectRequest: (req: Request, res: Response, projectId: string, opts: { mode: 'read' }) => Promise<boolean>;
  enforceWriteFiles: (req: Request, res: Response, projectId: string) => Promise<boolean>;
  runActorForRequest: (req: Request) => RunActor | null;
  /** The requester's hub control key (odc_) for policy lookups; null for non-user principals. */
  controlKeyForRequest: (req: Request) => string | null;
  requireGitLabScope: RequireGitLabScope | null;
  isCloneBusy: (hubUserId: string, projectId: string) => boolean;
  git: GitTool;
  scaffold: ScaffoldService;
  ownLine: OwnLineService;
  publish: PublishService;
  /**
   * F14h one-approval publish: a design-system project's review also carries
   * the version commit; merging it tags the version. Absent → the option is refused.
   */
  publishDesignSystemVersion?: (actor: RunActor, project: GitLabProjectRecord, ctx: PublishContext, input: { version: string; notes?: string; title?: string; note?: string; expectedOwnHead: string }) => Promise<PublishResult>;
  /** The same authority `POST /api/design-systems/:id/publish` requires (change rights on the design system). */
  canPublishDesignSystemVersion?: (req: Request, project: GitLabProjectRecord) => Promise<boolean>;
  /** `OD_ADMIN_USERS` / workspace owner check for retry by someone other than the creator. */
  canRetryScaffold: (req: Request, actor: RunActor, project: GitLabProjectRecord) => Promise<boolean>;
  log?: (message: string) => void;
}

export function registerProjectGitLabPublishRoutes(app: Express, deps: ProjectGitLabPublishRouteDeps): void {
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
    log(`[gitlab-publish] route failure: ${err instanceof Error ? err.message : String(err)}`);
    sendApiError(res, 500, 'INTERNAL_ERROR', 'internal error');
  };

  async function gate(req: Request, res: Response, allowConnecting = false): Promise<GitLabProjectRecord | null> {
    res.setHeader('Cache-Control', 'no-store');
    const id = String(req.params.id);
    if (!isSafeId(id)) { sendApiError(res, 400, 'BAD_REQUEST', 'invalid project id'); return null; }
    const project = deps.getProject(id);
    if (!project) { sendApiError(res, 404, 'PROJECT_NOT_FOUND', 'project not found'); return null; }
    if (!(await deps.authorizeProjectRequest(req, res, project.id, { mode: 'read' }))) return null;
    if (!deps.multiUser) { sendApiError(res, 409, 'GITLAB_NOT_AVAILABLE_IN_LOCAL_MODE', 'GitLab projects need a multi-user daemon'); return null; }
    if (!isGitLabBacked(project.metadata)) {
      if (allowConnecting) {
        const connecting = projectRecordForScaffold(project);
        if (connecting) return connecting as GitLabProjectRecord;
      }
      sendApiError(res, 404, 'PROJECT_NOT_GITLAB', 'this project is not backed by GitLab'); return null;
    }
    return project as GitLabProjectRecord;
  }

  /** Mutation preamble after `gate`: write authority, actor with GitLab identity, scope, not busy. */
  async function mutationGate(req: Request, res: Response, project: GitLabProjectRecord, opts: { requireReady: boolean }): Promise<RunActor | null> {
    if (!(await deps.enforceWriteFiles(req, res, project.id))) return null;
    const actor = deps.runActorForRequest(req);
    if (!actor) { sendApiError(res, 403, 'GITLAB_ACTOR_REQUIRED', 'this action needs a signed-in user'); return null; }
    if (!actor.gitlab) { sendApiError(res, 403, 'GITLAB_ACTOR_REQUIRED', 'this action needs a signed-in GitLab identity'); return null; }
    if (deps.requireGitLabScope && !(await deps.requireGitLabScope(req, res))) return null;
    if (opts.requireReady && project.metadata.gitlab.scaffold && project.metadata.gitlab.scaffold.state !== 'ready') {
      sendApiError(res, 409, 'PROJECT_SCAFFOLD_PENDING', 'the team space is still being set up', { details: { scaffold: project.metadata.gitlab.scaffold } });
      return null;
    }
    if (opts.requireReady && !project.metadata.gitlab.projectId) {
      sendApiError(res, 409, 'PROJECT_SCAFFOLD_PENDING', 'the team space is not set up yet');
      return null;
    }
    if (deps.isCloneBusy(actor.hubUserId, project.id)) { sendApiError(res, 409, 'WORK_LINE_BUSY', 'another sync of this project is in progress; try again in a moment'); return null; }
    return actor;
  }

  app.post('/api/projects/:id/gitlab/scaffold/retry', async (req, res) => {
    try {
      const project = await gate(req, res, true);
      if (!project) return;
      const actor = await mutationGate(req, res, project, { requireReady: false });
      if (!actor) return;
      const scaffold = project.metadata.gitlab.scaffold;
      if (deps.scaffold.isRunning(project.id)) { sendApiError(res, 409, 'SCAFFOLD_IN_PROGRESS', 'the team space is still being set up'); return; }
      // A `pending` row with no machine behind it is an orphan (restart/crash): the service flips it and resumes.
      if (!scaffold || (scaffold.state !== 'failed' && scaffold.state !== 'pending')) { sendApiError(res, 409, 'SCAFFOLD_IN_PROGRESS', 'nothing to retry: the team space is already set up'); return; }
      if (project.metadata.gitlab.scaffoldedBy && project.metadata.gitlab.scaffoldedBy !== actor.hubUserId && !(await deps.canRetryScaffold(req, actor, project))) {
        sendApiError(res, 403, 'WORKSPACE_ACCESS_DENIED', 'only the creator or a workspace owner can retry this setup');
        return;
      }
      await deps.scaffold.retry(actor, project.id);
      const after = projectRecordForScaffold(deps.getProject(project.id)) as GitLabProjectRecord | null;
      res.status(202).json({ scaffold: after?.metadata.gitlab.scaffold ?? { state: 'pending', step: scaffold.step, code: null, attempt: scaffold.attempt + 1, updatedAt: Date.now() } });
    } catch (err) {
      sendGitLabError(res, err);
    }
  });

  app.post('/api/projects/:id/gitlab/push', async (req, res) => {
    try {
      const project = await gate(req, res);
      if (!project) return;
      const actor = await mutationGate(req, res, project, { requireReady: true });
      if (!actor) return;
      const body = (req.body ?? {}) as ProjectGitLabPushRequest;
      let ref: string | undefined;
      if (body.ref !== undefined) {
        if (typeof body.ref !== 'string') { sendApiError(res, 400, 'BAD_REQUEST', 'ref must be a string'); return; }
        // Grammar + ownership before any spawn (T10-b).
        ref = assertOwnBranchRef(actor, body.ref).ref;
      }
      const at = Date.now();
      const { repo } = await deps.ownLine.ensure(actor, project, ref ? ref.split('/').pop() : undefined);
      const head = await readHead(deps.git, repo);
      const outcome = await deps.ownLine.push(actor, project, { versionId: head, trigger: 'manual', ...(ref ? { ref } : {}) });
      const out: ProjectGitLabPushResponse = { pushed: outcome.kind === 'pushed', versionId: head, at };
      res.json(out);
    } catch (err) {
      sendGitLabError(res, err);
    }
  });

  app.get('/api/projects/:id/gitlab/branches', async (req, res) => {
    try {
      const project = await gate(req, res);
      if (!project) return;
      const actor = deps.runActorForRequest(req);
      const body: ProjectBranches = await deps.ownLine.listLines(actor, project);
      res.json(body);
    } catch (err) {
      sendGitLabError(res, err);
    }
  });

  app.post('/api/projects/:id/gitlab/branches', async (req, res) => {
    try {
      const project = await gate(req, res);
      if (!project) return;
      const actor = await mutationGate(req, res, project, { requireReady: true });
      if (!actor) return;
      const body = (req.body ?? {}) as CreateProjectBranchRequest;
      if (typeof body.slug !== 'string' || !SLUG_RE.test(body.slug)) { sendApiError(res, 400, 'GITLAB_REF_INVALID', 'work line name must be lowercase letters, digits and dashes'); return; }
      const own = ownBranchFor(actor, body.slug);
      const { created } = await deps.ownLine.ensure(actor, project, body.slug);
      await deps.ownLine.push(actor, project, { versionId: null, trigger: 'manual', ref: own.ref });
      const lines = await deps.ownLine.listLines(actor, project);
      const line = lines.mine.find((l) => l.slug === body.slug) ?? { slug: body.slug, ref: own.ref, head: '', ahead: 0, behind: 0, review: null, isCurrent: false };
      res.status(created ? 201 : 200).json(line);
    } catch (err) {
      sendGitLabError(res, err);
    }
  });

  app.post('/api/projects/:id/publish/preflight', async (req, res) => {
    try {
      const project = await gate(req, res);
      if (!project) return;
      const actor = await mutationGate(req, res, project, { requireReady: true });
      if (!actor) return;
      const ctx: PublishContext = { controlKey: deps.controlKeyForRequest(req) };
      const body: PublishPreflight = await deps.publish.preflight(actor, project, ctx);
      res.json(body);
    } catch (err) {
      sendGitLabError(res, err);
    }
  });

  app.post('/api/projects/:id/publish', async (req, res) => {
    try {
      const project = await gate(req, res);
      if (!project) return;
      const actor = await mutationGate(req, res, project, { requireReady: true });
      if (!actor) return;
      const body = (req.body ?? {}) as Partial<PublishRequest>;
      if (typeof body.expectedOwnHead !== 'string' || !SHA_RE.test(body.expectedOwnHead)) { sendApiError(res, 400, 'BAD_REQUEST', 'expectedOwnHead is required'); return; }
      if (body.title !== undefined && (typeof body.title !== 'string' || body.title.length > 255)) { sendApiError(res, 400, 'BAD_REQUEST', 'title must be a string of at most 255 characters'); return; }
      if (body.note !== undefined && (typeof body.note !== 'string' || body.note.length > 16_000)) { sendApiError(res, 400, 'BAD_REQUEST', 'note is too long'); return; }
      const ctx: PublishContext = { controlKey: deps.controlKeyForRequest(req) };
      if (body.designSystemVersion !== undefined) {
        const v = body.designSystemVersion as unknown;
        const versionInput = v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : null;
        if (!versionInput || Object.keys(versionInput).some((k) => k !== 'version' && k !== 'notes')
          || typeof versionInput.version !== 'string' || !DESIGN_SYSTEM_VERSION_INPUT_RE.test(versionInput.version)) {
          sendApiError(res, 400, 'DS_VERSION_INVALID', 'version must be <major>.<minor>.<patch> or a whole number');
          return;
        }
        if (versionInput.notes !== undefined && (typeof versionInput.notes !== 'string' || versionInput.notes.length > 16_000)) { sendApiError(res, 400, 'BAD_REQUEST', 'notes are too long'); return; }
        if ((project.metadata.gitlab as { kind?: string }).kind !== 'design-system' || !deps.publishDesignSystemVersion) {
          sendApiError(res, 400, 'BAD_REQUEST', 'only a design system publishes versions');
          return;
        }
        if (deps.canPublishDesignSystemVersion && !(await deps.canPublishDesignSystemVersion(req, project))) {
          sendApiError(res, 403, 'WORKSPACE_ACCESS_DENIED', 'you cannot publish versions of this design system');
          return;
        }
        const result = await deps.publishDesignSystemVersion(actor, project, ctx, {
          version: versionInput.version,
          ...(typeof versionInput.notes === 'string' ? { notes: versionInput.notes } : {}),
          ...(body.title !== undefined ? { title: body.title } : {}),
          ...(body.note !== undefined ? { note: body.note } : {}),
          expectedOwnHead: body.expectedOwnHead,
        });
        res.json(result);
        return;
      }
      if (body.requireReview !== undefined && typeof body.requireReview !== 'boolean') { sendApiError(res, 400, 'BAD_REQUEST', 'requireReview must be a boolean'); return; }
      const result: PublishResult = await deps.publish.publish(actor, project, ctx, { ...(body.title !== undefined ? { title: body.title } : {}), ...(body.note !== undefined ? { note: body.note } : {}), expectedOwnHead: body.expectedOwnHead, ...(body.requireReview === true ? { requireReview: true } : {}) });
      res.json(result);
    } catch (err) {
      sendGitLabError(res, err);
    }
  });
}
