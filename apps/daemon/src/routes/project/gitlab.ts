// F14c §8 — `/api/projects/:id/gitlab/{status,fetch}`. Both surfaces (web,
// `od project gitlab …`) call these; `ProjectGitLabStatus` never carries a
// host path or a token. `status` needs no lease; `fetch` needs the requester's
// actor (403), the F14a scope (428), and refuses while the clone lock is held
// (409 WORK_LINE_BUSY). Every error is a typed `GITLAB_*` code.

import type { Express, Request, Response } from 'express';
import { isGitLabVisibility, type GitLabScaffoldStatus, type ProjectGitLabFetchResponse, type ProjectGitLabPendingConnectStatus, type ProjectGitLabStatus, type ProjectGitLabTransferResponse, type ProjectGitLabVisibilityResponse } from '@open-design/contracts';

import type { RunActor } from '../../auth/principal.js';
import type { RequireGitLabScope } from '../../auth/gitlab-scope.js';
import { isGitLabBacked, isSafeId } from '../../projects.js';
import type { CloneService, GitLabProjectRecord } from '../../services/gitlab/clone.js';
import { GitCommandError, ProjectHistoryError } from '../../services/project-history/git.js';
import type { GitLabRelocationService, GitLabRelocationTarget } from '../../services/gitlab/relocate.js';
import type { GitLabVisibilityService } from '../../services/gitlab/visibility.js';

export interface ProjectGitLabRouteDeps {
  multiUser: boolean;
  clones: CloneService;
  getProject: (id: string) => { id: string; metadata?: Record<string, unknown> | null } | null | undefined;
  sendApiError: (res: Response, status: number, code: string, message: string, extra?: Record<string, unknown>) => void;
  authorizeProjectRequest: (req: Request, res: Response, projectId: string, opts: { mode: 'read' }) => Promise<boolean>;
  enforceWriteFiles: (req: Request, res: Response, projectId: string) => Promise<boolean>;
  /**
   * Project-level (not per-line) mutation gate: the project's creator only
   * (`projectMutationScope` → 'project'). Repository visibility is a
   * project-level setting, so it is not opened to every member who may work
   * on their own line. Omitted on harnesses → `enforceWriteFiles`.
   */
  enforceProjectLevelMutation?: (req: Request, res: Response, projectId: string) => Promise<boolean>;
  runActorForRequest: (req: Request) => RunActor | null;
  /** F14a gate; null on a single-user daemon. Writes the 428 itself and answers null. */
  requireGitLabScope: RequireGitLabScope | null;
  /** True while another fetch/clone holds this (user, project) lock. */
  isCloneBusy: (hubUserId: string, projectId: string) => boolean;
  /** F14d: true while the scaffold machine runs for this project (a fetch mid-scaffold would race the bootstrap writes). */
  isScaffoldRunning?: (projectId: string) => boolean;
  onSyncChanged: (projectId: string) => void;
  /** F14d §7.1: `scaffold`, `sync`, `review`, `pagesUrl`, `mergePolicy` for `GET …/status` (no network). */
  statusExtras?: (actor: RunActor | null, project: GitLabProjectRecord, req: Request) => Promise<Partial<Pick<ProjectGitLabStatus, 'scaffold' | 'sync' | 'review' | 'pagesUrl' | 'mergePolicy'>>>;
  /**
   * F14i §3.1 — `GET …/status` must still answer for a project that has a
   * `project_gitlab_scaffold` row but no `metadata.gitlab` yet (the whole
   * connect window, M4): the scaffold read model, keyed off the DB row
   * directly rather than the project's metadata. Absent → 404 `PROJECT_NOT_GITLAB`
   * exactly as before this slice.
   */
  scaffoldStatus?: (projectId: string) => GitLabScaffoldStatus | null;
  /** Cross-group repository relocation. Omitted on harnesses/older hosts. */
  relocation?: GitLabRelocationService;
  destinationWorkspace?: (req: Request, groupId: number) => Promise<Omit<GitLabRelocationTarget, 'groupId'>>;
  authorizeRelocation?: (req: Request, res: Response, projectId: string) => Promise<boolean>;
  /** Includes every user's clone lock, active runs and scaffold work. */
  isRelocationBusy?: (projectId: string) => boolean;
  /** F16b: GitLab-owned repository visibility (read + write with the requester's token). */
  visibility?: GitLabVisibilityService;
  log?: (message: string) => void;
}

export function registerProjectGitLabRoutes(app: Express, deps: ProjectGitLabRouteDeps): void {
  const { sendApiError } = deps;
  const log = deps.log ?? ((m: string) => console.warn(m));

  const sendGitLabError = (res: Response, err: unknown): void => {
    if (err instanceof ProjectHistoryError) {
      sendApiError(res, err.status, err.code, err.message, err.details ? { details: err.details, ...(err.details.retryable ? { retryable: true } : {}) } : undefined);
      return;
    }
    if (err && typeof err === 'object' && typeof (err as { code?: unknown }).code === 'string' && typeof (err as { status?: unknown }).status === 'number') {
      const e = err as { code: string; status: number; message?: string };
      sendApiError(res, e.status, e.code, e.message ?? e.code);
      return;
    }
    if (err instanceof GitCommandError) {
      // Never argv/stderr in the body (I10).
      sendApiError(res, 503, 'GITLAB_UNAVAILABLE', 'GitLab operation failed', { retryable: true });
      return;
    }
    log(`[gitlab] route failure: ${err instanceof Error ? err.message : String(err)}`);
    sendApiError(res, 500, 'INTERNAL_ERROR', 'internal error');
  };

  /** Shared preamble: project exists, is GitLab-backed, daemon is multi-user, read authorized. */
  async function gate(req: Request, res: Response): Promise<GitLabProjectRecord | null> {
    res.setHeader('Cache-Control', 'no-store');
    const id = String(req.params.id);
    if (!isSafeId(id)) {
      sendApiError(res, 400, 'BAD_REQUEST', 'invalid project id');
      return null;
    }
    const project = deps.getProject(id);
    if (!project) {
      sendApiError(res, 404, 'PROJECT_NOT_FOUND', 'project not found');
      return null;
    }
    if (!(await deps.authorizeProjectRequest(req, res, project.id, { mode: 'read' }))) return null;
    if (!deps.multiUser) {
      sendApiError(res, 409, 'GITLAB_NOT_AVAILABLE_IN_LOCAL_MODE', 'GitLab projects need a multi-user daemon');
      return null;
    }
    if (!isGitLabBacked(project.metadata)) {
      sendApiError(res, 404, 'PROJECT_NOT_GITLAB', 'this project is not backed by GitLab');
      return null;
    }
    return project as GitLabProjectRecord;
  }

  app.get('/api/projects/:id/gitlab/status', async (req, res) => {
    try {
      res.setHeader('Cache-Control', 'no-store');
      const id = String(req.params.id);
      if (!isSafeId(id)) { sendApiError(res, 400, 'BAD_REQUEST', 'invalid project id'); return; }
      const raw = deps.getProject(id);
      if (!raw) { sendApiError(res, 404, 'PROJECT_NOT_FOUND', 'project not found'); return; }
      if (!(await deps.authorizeProjectRequest(req, res, raw.id, { mode: 'read' }))) return;
      if (!deps.multiUser) { sendApiError(res, 409, 'GITLAB_NOT_AVAILABLE_IN_LOCAL_MODE', 'GitLab projects need a multi-user daemon'); return; }
      if (!isGitLabBacked(raw.metadata)) {
        // F14i §3.1 — a project mid-connect has no `metadata.gitlab` yet (M4),
        // but the pending view / `--wait` must still see the scaffold progress
        // instead of a hard 404 for the entire connect window.
        const scaffold = deps.scaffoldStatus ? deps.scaffoldStatus(raw.id) : null;
        if (!scaffold) { sendApiError(res, 404, 'PROJECT_NOT_GITLAB', 'this project is not backed by GitLab'); return; }
        const body: ProjectGitLabPendingConnectStatus = { projectId: raw.id, scaffold };
        res.json(body);
        return;
      }
      const project = raw as GitLabProjectRecord;
      const actor = deps.runActorForRequest(req);
      // Scope sufficiency is the hub's verdict (F14a); absent actor → unknown → false.
      let scopeSufficient = false;
      if (actor && deps.requireGitLabScope) {
        // Probe without writing a 428: a temporary response sink captures the gate's answer.
        const probe = await probeScope(deps.requireGitLabScope, req);
        scopeSufficient = probe;
      }
      const body: ProjectGitLabStatus = await deps.clones.cloneStatus(actor, project, scopeSufficient);
      const extras = deps.statusExtras ? await deps.statusExtras(actor, project, req) : {};
      res.json({ ...body, ...extras });
    } catch (err) {
      sendGitLabError(res, err);
    }
  });

  app.post('/api/projects/:id/gitlab/fetch', async (req, res) => {
    try {
      const project = await gate(req, res);
      if (!project) return;
      if (!(await deps.enforceWriteFiles(req, res, project.id))) return;
      const actor = deps.runActorForRequest(req);
      if (!actor) {
        sendApiError(res, 403, 'GITLAB_ACTOR_REQUIRED', 'this action needs a signed-in user');
        return;
      }
      if (deps.requireGitLabScope && !(await deps.requireGitLabScope(req, res))) return;
      if (deps.isCloneBusy(actor.hubUserId, project.id) || deps.isScaffoldRunning?.(project.id)) {
        sendApiError(res, 409, 'WORK_LINE_BUSY', 'another sync of this project is in progress; try again in a moment');
        return;
      }
      const scaffoldState = (project.metadata.gitlab as { scaffold?: { state?: string } }).scaffold?.state;
      if (scaffoldState && scaffoldState !== 'ready') {
        sendApiError(res, 409, 'PROJECT_SCAFFOLD_PENDING', scaffoldState === 'failed' ? 'the team space setup failed; retry it first' : 'the team space is still being set up');
        return;
      }
      const force = Boolean((req.body as { force?: unknown } | undefined)?.force === true);
      // `fetchUserClone` runs `ensureUserClone` first (init + first fetch count as this fetch).
      const result = await deps.clones.fetchUserClone(actor, project, { force });
      const body: ProjectGitLabFetchResponse = {
        fetched: !result.throttled,
        throttled: result.throttled,
        head: result.head,
        updatedRefs: result.updatedRefs,
        materializedFiles: result.materializedFiles,
        fetchedAt: result.fetchedAt,
      };
      if (!result.throttled) deps.onSyncChanged(project.id);
      res.json(body);
    } catch (err) {
      sendGitLabError(res, err);
    }
  });

  if (deps.visibility) {
    const visibility = deps.visibility;
    /**
     * F16b preamble: project exists and is readable, multi-user, linked to a
     * created GitLab repository (an unlinked project is fixed private → 409),
     * not a design system's hidden row, and a signed-in GitLab actor.
     */
    async function visibilityGate(req: Request, res: Response): Promise<{ project: GitLabProjectRecord; actor: RunActor } | null> {
      res.setHeader('Cache-Control', 'no-store');
      const id = String(req.params.id);
      if (!isSafeId(id)) { sendApiError(res, 400, 'BAD_REQUEST', 'invalid project id'); return null; }
      const project = deps.getProject(id);
      if (!project) { sendApiError(res, 404, 'PROJECT_NOT_FOUND', 'project not found'); return null; }
      if (!(await deps.authorizeProjectRequest(req, res, project.id, { mode: 'read' }))) return null;
      if (!deps.multiUser) { sendApiError(res, 409, 'GITLAB_NOT_AVAILABLE_IN_LOCAL_MODE', 'GitLab projects need a multi-user daemon'); return null; }
      if (!isGitLabBacked(project.metadata)) {
        sendApiError(res, 409, 'GITLAB_NOT_CONNECTED', 'connect this project to GitLab first; until then it stays private');
        return null;
      }
      const record = project as GitLabProjectRecord;
      if ((record.metadata.gitlab as { kind?: unknown }).kind === 'design-system') {
        sendApiError(res, 409, 'DESIGN_SYSTEM_GITLAB_ROUTE_REQUIRED', 'change this design system through its design-system GitLab routes');
        return null;
      }
      const scaffold = record.metadata.gitlab.scaffold;
      if ((scaffold && scaffold.state !== 'ready') || !(record.metadata.gitlab.projectId > 0)) {
        sendApiError(res, 409, 'PROJECT_SCAFFOLD_PENDING', scaffold?.state === 'failed' ? 'the team space setup failed; retry it first' : 'the team space is still being set up');
        return null;
      }
      const actor = deps.runActorForRequest(req);
      if (!actor?.gitlab) { sendApiError(res, 403, 'GITLAB_ACTOR_REQUIRED', 'this action needs a signed-in GitLab identity'); return null; }
      return { project: record, actor };
    }

    // Current visibility through an authenticated immutable-id read; a change
    // made directly in GitLab is adopted (and persisted) here.
    app.get('/api/projects/:id/gitlab/visibility', async (req, res) => {
      try {
        const gated = await visibilityGate(req, res);
        if (!gated) return;
        if (deps.requireGitLabScope && !(await deps.requireGitLabScope(req, res))) return;
        const out = await visibility.current(gated.actor, gated.project.id);
        const body: ProjectGitLabVisibilityResponse = { projectId: gated.project.id, ...out };
        res.json(body);
      } catch (err) {
        sendGitLabError(res, err);
      }
    });

    app.put('/api/projects/:id/gitlab/visibility', async (req, res) => {
      try {
        const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body)
          ? req.body as Record<string, unknown>
          : null;
        if (!body || Object.keys(body).some((key) => key !== 'visibility') || !isGitLabVisibility(body.visibility)) {
          sendApiError(res, 400, 'BAD_REQUEST', 'visibility must be one of private, internal, public');
          return;
        }
        const gated = await visibilityGate(req, res);
        if (!gated) return;
        // Design Loom write authority first; GitLab then decides the rest
        // (Maintainer role, namespace cap, instance policy) on the user's token.
        if (!(await (deps.enforceProjectLevelMutation ?? deps.enforceWriteFiles)(req, res, gated.project.id))) return;
        if (deps.requireGitLabScope && !(await deps.requireGitLabScope(req, res))) return;
        const out = await visibility.set(gated.actor, gated.project.id, body.visibility);
        const response: ProjectGitLabVisibilityResponse = { projectId: gated.project.id, ...out };
        deps.onSyncChanged(gated.project.id);
        res.json(response);
      } catch (err) {
        sendGitLabError(res, err);
      }
    });
  }

  if (deps.relocation && deps.destinationWorkspace && deps.authorizeRelocation) {
    app.post('/api/projects/:id/gitlab/transfer', async (req, res) => {
      try {
        const project = await gate(req, res);
        if (!project) return;
        if ((project.metadata.gitlab as { kind?: unknown }).kind === 'design-system') {
          sendApiError(res, 409, 'DESIGN_SYSTEM_GITLAB_ROUTE_REQUIRED', 'move this design system through its design-system GitLab lifecycle');
          return;
        }
        const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body)
          ? req.body as Record<string, unknown>
          : null;
        if (!body || Object.keys(body).some((key) => key !== 'groupId')
          || !Number.isSafeInteger(body.groupId) || (body.groupId as number) <= 0) {
          sendApiError(res, 400, 'BAD_REQUEST', 'groupId must be a positive integer');
          return;
        }
        if (!(await deps.enforceWriteFiles(req, res, project.id))) return;
        if (!(await deps.authorizeRelocation!(req, res, project.id))) return;
        const actor = deps.runActorForRequest(req);
        if (!actor) {
          sendApiError(res, 403, 'GITLAB_ACTOR_REQUIRED', 'this action needs a signed-in user');
          return;
        }
        if (deps.requireGitLabScope && !(await deps.requireGitLabScope(req, res))) return;
        const scaffoldState = (project.metadata.gitlab as { scaffold?: { state?: string } }).scaffold?.state;
        if (scaffoldState && scaffoldState !== 'ready') {
          sendApiError(res, 409, 'PROJECT_SCAFFOLD_PENDING', scaffoldState === 'failed' ? 'the team space setup failed; retry it first' : 'the team space is still being set up');
          return;
        }
        if (deps.isRelocationBusy?.(project.id)) {
          sendApiError(res, 409, 'WORK_LINE_BUSY', 'this project is currently in use; try again in a moment');
          return;
        }
        const groupId = body.groupId as number;
        const destination = await deps.destinationWorkspace!(req, groupId);
        // The fresh destination lookup awaited the hub. Re-check source
        // authority and activity before the remote mutation.
        if (!(await deps.authorizeRelocation!(req, res, project.id))) return;
        if (deps.isRelocationBusy?.(project.id)) {
          sendApiError(res, 409, 'WORK_LINE_BUSY', 'this project is currently in use; try again in a moment');
          return;
        }
        const result = await deps.relocation!.move(actor, project, { ...destination, groupId });
        const response: ProjectGitLabTransferResponse = result;
        deps.onSyncChanged(project.id);
        res.json(response);
      } catch (err) {
        sendGitLabError(res, err);
      }
    });
  }
}

/** Runs the F14a gate against a throwaway response so `status` can report `scopeSufficient` without answering 428. */
export async function probeScope(requireGitLabScope: RequireGitLabScope, req: Request): Promise<boolean> {
  let wrote = false;
  const sink = {
    setHeader() { return sink; },
    append() { return sink; },
    status() { wrote = true; return sink; },
    json() { wrote = true; return sink; },
    send() { wrote = true; return sink; },
    end() { wrote = true; return sink; },
    get headersSent() { return wrote; },
  } as unknown as Response;
  const access = await requireGitLabScope(req, sink).catch(() => null);
  return access !== null && !wrote;
}
