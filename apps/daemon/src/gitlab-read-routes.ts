// #27 G1 — `/api/gitlab/*`: agent read-only access to other repositories on
// the configured GitLab instance (specs/current/agent-gitlab-access.md §2.2).
//
// Every route is a GET-shaped read (the two POSTs carry a request body, not a
// write): there is no route that could branch, tag, push, comment, approve or
// merge. Callers are a signed-in user principal (web, `od` with a control key)
// or an agent child carrying its run's tool token with the `gitlab:read`
// operation; either way the read happens AS that user via the agent read seam.
// G2: `POST …/clone` takes a tool token with `gitlab:clone` only — a snapshot
// lands in the run's own scratch dir, so a caller without a run gets
// `GITLAB_READ_RUN_REQUIRED`. The single-user credential source (G3) is not here.

import type { Express, Request, Response } from 'express';
import type { GitLabAgentReadsResponse, GitLabCloneRequest, GitLabReadFilesRequest } from '@open-design/contracts';

import { projectActorFromPrincipal, requestPrincipal } from './auth/principal.js';
import type { HubHttpResult } from './auth/hub-client.js';
import type { AgentGitLabRead, AgentReadContext } from './services/gitlab/agent-read/index.js';
import type { SnapshotScratch } from './services/gitlab/agent-read/clone.js';
import { ProjectHistoryError } from './services/project-history/git.js';
import { GITLAB_CLONE_TOOL_OPERATION, GITLAB_READ_TOOL_OPERATION } from './tool-tokens.js';

export interface GitLabReadRouteDeps {
  service: AgentGitLabRead;
  sendApiError: (res: Response, status: number, code: string, message: string, init?: Record<string, unknown>) => unknown;
  /** OD project id → its own GitLab repository id (`metadata.gitlab.projectId`), or null. */
  ownRepositoryIdForProject: (projectId: string) => number | null;
  /** Hub `GET /api/v1/me/gitlab-reads` with the caller's control key; null when the hub has no such route. */
  agentReads: ((controlKey: string, query: { limit?: number; cursor?: string }) => Promise<HubHttpResult>) | null;
  /**
   * G2: the live run's scratch dir (`executionIsolation.runTmpDir(run.isolationHandle, run.id)`),
   * or null when the run is gone or has not spawned yet.
   */
  scratchForRun?: (runId: string) => SnapshotScratch | null;
  log?: (message: string) => void;
}

export function registerGitLabReadRoutes(app: Express, deps: GitLabReadRouteDeps): void {
  const { service, sendApiError } = deps;
  const log = deps.log ?? ((m: string) => console.warn(m));

  function sendError(res: Response, err: unknown): void {
    if (err instanceof ProjectHistoryError) {
      const details = err.details;
      sendApiError(res, err.status, err.code, err.message, {
        ...(details ? { details } : {}),
        ...(details?.retryable ? { retryable: true } : {}),
      });
      return;
    }
    log(`[gitlab-read] route failure: ${err instanceof Error ? err.name : typeof err}`);
    sendApiError(res, 503, 'GITLAB_UNAVAILABLE', 'GitLab is temporarily unavailable', { retryable: true });
  }

  /**
   * The request's read context, or null after answering. A tool token must
   * carry `gitlab:read`; its run and project come from the grant, never the body.
   */
  function contextFor(req: Request, res: Response, operation: string = GITLAB_READ_TOOL_OPERATION): AgentReadContext | null {
    const grant = req.toolGrant ?? null;
    if (grant && !grant.allowedOperations.includes(operation)) {
      sendApiError(res, 403, 'TOOL_OPERATION_DENIED', 'tool operation is not allowed for this run', { details: { operation } });
      return null;
    }
    const actor = projectActorFromPrincipal(requestPrincipal(req));
    // Only a run's grant names the project (its own repository → `isOwnProject`).
    // A user request never supplies one: an unchecked id would let a caller make
    // claims about a project it may not read.
    const projectId = grant?.projectId ?? null;
    return {
      actor,
      runId: grant?.runId ?? null,
      projectId,
      ownRepositoryId: projectId ? deps.ownRepositoryIdForProject(projectId) : null,
    };
  }

  const query = (req: Request, name: string): string | undefined => (typeof req.query[name] === 'string' ? (req.query[name] as string) : undefined);
  const flag = (req: Request, name: string): boolean => ['1', 'true', 'yes'].includes(query(req, name) ?? '');
  const cursor = (req: Request): string | null => query(req, 'cursor') ?? null;
  const listQuery = (req: Request): { state?: string; search?: string } => {
    const state = query(req, 'state');
    const search = query(req, 'search');
    return { ...(state ? { state } : {}), ...(search ? { search } : {}) };
  };
  const iid = (req: Request): number => (/^[1-9][0-9]{0,9}$/u.test(String(req.params.iid)) ? Number(req.params.iid) : 0);

  function handle(run: (ctx: AgentReadContext, req: Request) => Promise<unknown>, operation: string = GITLAB_READ_TOOL_OPERATION) {
    return async (req: Request, res: Response) => {
      res.setHeader('Cache-Control', 'no-store');
      const ctx = contextFor(req, res, operation);
      if (!ctx) return;
      try {
        res.json(await run(ctx, req));
      } catch (err) {
        sendError(res, err);
      }
    };
  }

  app.post('/api/gitlab/resolve', handle((ctx, req) => service.resolve(ctx, typeof req.body?.reference === 'string' ? req.body.reference : '')));
  app.get('/api/gitlab/repos', handle((ctx, req) => service.repos(ctx, { search: query(req, 'search') ?? '', cursor: cursor(req) })));
  app.get('/api/gitlab/repos/:repo/refs', handle((ctx, req) => service.refs(ctx, String(req.params.repo), {
    type: query(req, 'type') === 'tag' ? 'tag' : 'branch',
    search: query(req, 'search') ?? '',
    cursor: cursor(req),
  })));
  app.get('/api/gitlab/repos/:repo/tree', handle((ctx, req) => {
    const ref = query(req, 'ref');
    const path = query(req, 'path');
    return service.tree(ctx, String(req.params.repo), { ...(ref ? { ref } : {}), ...(path ? { path } : {}), recursive: flag(req, 'recursive'), cursor: cursor(req) });
  }));
  app.post('/api/gitlab/repos/:repo/files/read', handle((ctx, req) => service.readFiles(ctx, String(req.params.repo), (req.body ?? {}) as GitLabReadFilesRequest)));
  // Only a run's tool token reaches a scratch dir; a user principal has no run.
  app.post('/api/gitlab/repos/:repo/clone', handle((ctx, req) => {
    const scratch = ctx.runId && req.toolGrant ? deps.scratchForRun?.(ctx.runId) ?? null : null;
    return service.clone(ctx, String(req.params.repo), (req.body ?? {}) as GitLabCloneRequest, scratch);
  }, GITLAB_CLONE_TOOL_OPERATION));
  app.get('/api/gitlab/repos/:repo/issues', handle((ctx, req) => service.issues(ctx, String(req.params.repo), {
    ...listQuery(req),
    cursor: cursor(req),
  })));
  app.get('/api/gitlab/repos/:repo/issues/:iid', handle((ctx, req) => service.issue(ctx, String(req.params.repo), iid(req), { notes: flag(req, 'notes') })));
  app.get('/api/gitlab/repos/:repo/merge-requests', handle((ctx, req) => service.mergeRequests(ctx, String(req.params.repo), {
    ...listQuery(req),
    cursor: cursor(req),
  })));
  app.get('/api/gitlab/repos/:repo/merge-requests/:iid', handle((ctx, req) => service.mergeRequest(ctx, String(req.params.repo), iid(req), { notes: flag(req, 'notes'), diffs: flag(req, 'diffs') })));

  // §6: the signed-in user's own read audit (hub `secret_read` rows with
  // `operation:'read'`). User principals only: an agent run never lists it.
  app.get('/api/gitlab/agent-reads', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const principal = requestPrincipal(req);
    if (principal.kind !== 'user' || req.toolGrant) {
      sendApiError(res, 403, 'GITLAB_ACTOR_REQUIRED', 'the read history is available to a signed-in user only');
      return;
    }
    if (service.mode === 'off') {
      sendApiError(res, 409, 'GITLAB_READ_DISABLED', 'reading GitLab repositories is turned off on this Design Loom (OD_AGENT_GITLAB_READ=off)');
      return;
    }
    if (!deps.agentReads) {
      sendApiError(res, 409, 'GITLAB_READ_NOT_CONFIGURED', 'this Design Loom server keeps no GitLab read history');
      return;
    }
    const limitRaw = query(req, 'limit');
    const cursorRaw = query(req, 'cursor');
    const limit = limitRaw === undefined ? undefined : Number(limitRaw);
    if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1 || limit > 200)) {
      sendApiError(res, 400, 'BAD_REQUEST', 'limit must be between 1 and 200');
      return;
    }
    if (cursorRaw !== undefined && !/^[1-9][0-9]{0,15}$/u.test(cursorRaw)) {
      sendApiError(res, 400, 'BAD_REQUEST', 'cursor is not valid');
      return;
    }
    try {
      const result = await deps.agentReads(principal.controlKey, { ...(limit !== undefined ? { limit } : {}), ...(cursorRaw !== undefined ? { cursor: cursorRaw } : {}) });
      if (result.status === 200 && 'body' in result) {
        const body = result.body as Partial<GitLabAgentReadsResponse> | null;
        res.json({ items: Array.isArray(body?.items) ? body!.items : [], nextCursor: typeof body?.nextCursor === 'string' ? body.nextCursor : null } satisfies GitLabAgentReadsResponse);
        return;
      }
      if (result.status === 401 || result.status === 403) {
        sendApiError(res, 401, 'GITLAB_SESSION_REVOKED', 'sign in again to see your GitLab read history');
        return;
      }
      if (result.status === 400) {
        sendApiError(res, 400, 'BAD_REQUEST', 'the hub refused that page request');
        return;
      }
      sendApiError(res, 503, 'GITLAB_UNAVAILABLE', 'the read history is temporarily unavailable', { retryable: true });
    } catch (err) {
      sendError(res, err);
    }
  });
}
