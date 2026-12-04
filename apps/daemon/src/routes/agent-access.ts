/**
 * `GET /api/agents/access` (docs/next/agent-access.md, step 3): the
 * requester's integration state for Codex, Claude and Cursor. Read-only; the
 * same service gates every user-requested run start (424 AGENT_NOT_CONNECTED).
 * `?projectId=` adds that project's and its workspace's credential bindings
 * to the answer; the caller must be allowed to read the project (`projectScope`,
 * which also resolves the workspace). A run's tool token reads as the run's
 * actor and only for the run's own project (the default when none is given).
 */
import type { Express, Request, Response } from 'express';
import { AGENT_ACCESS_PATH } from '@open-design/contracts';

import type { HubTarget, HubTargetOutcome } from '../auth/hub-target.js';
import type { AgentAccessScope, AgentAccessService } from '../services/agent-access.js';

export interface RegisterAgentAccessRoutesDeps {
  multiUser: boolean;
  access: AgentAccessService;
  hubTargetFor: (req: Request) => HubTargetOutcome;
  /** A tool-token request (inside a run) reads as the run's actor. */
  actorTargetFor?: (req: Request) => HubTarget | null;
  /**
   * Authorize reading `projectId` and resolve its workspace; null after the
   * refusal has been sent.
   */
  projectScope: (req: Request, res: Response, projectId: string) => Promise<AgentAccessScope | null>;
  /** The project a tool-token request belongs to (its run's project). */
  implicitProjectId?: (req: Request) => string | null;
  sendApiError: (res: Response, status: number, code: string, message: string, init?: Record<string, unknown>) => unknown;
}

const PROJECT_ID_RE = /^[A-Za-z0-9._-]{1,128}$/;

export function registerAgentAccessRoutes(app: Express, deps: RegisterAgentAccessRoutesDeps): void {
  app.get(AGENT_ACCESS_PATH, async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const rawProject = typeof req.query.projectId === 'string' ? req.query.projectId : null;
    if (rawProject !== null && !PROJECT_ID_RE.test(rawProject)) {
      deps.sendApiError(res, 400, 'BAD_REQUEST', 'projectId is not a project id');
      return;
    }
    let target: HubTarget | null = null;
    if (deps.multiUser) {
      const outcome = deps.hubTargetFor(req);
      if (outcome.ok) {
        target = outcome.target;
      } else {
        target = deps.actorTargetFor?.(req) ?? null;
        if (!target) {
          deps.sendApiError(res, outcome.status, outcome.code, outcome.message);
          return;
        }
      }
    }
    const projectId = rawProject ?? deps.implicitProjectId?.(req) ?? null;
    let scope: AgentAccessScope = {};
    if (projectId) {
      const resolved = await deps.projectScope(req, res, projectId);
      if (!resolved) return;
      scope = resolved;
    }
    try {
      res.json(await deps.access.forTarget(target, scope));
    } catch (error) {
      deps.sendApiError(res, 500, 'INTERNAL_ERROR', error instanceof Error ? error.message : String(error));
    }
  });
}
