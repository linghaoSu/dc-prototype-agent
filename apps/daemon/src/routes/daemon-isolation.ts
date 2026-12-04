/**
 * `/api/daemon/isolation/*` — execution-isolation subject administration
 * (F13c §6 follow-up).
 *
 *   GET  /api/daemon/isolation/subjects                  caller's subjects
 *                                                        (all when admin)
 *   POST /api/daemon/isolation/subjects/:hubUserId/stop   destroy the subject,
 *                                                        keep homes
 *   POST /api/daemon/isolation/subjects/:hubUserId/purge  destroy + delete
 *                                                        per-user runtime trees
 *
 * Rules: multi-user only (`404 NOT_AVAILABLE_IN_LOCAL_MODE`, the `/api/user/*`
 * pattern); a hub user may read/act on their own subject, `OD_ADMIN_USERS`
 * may act on anyone's; service principals are refused
 * (`403 USER_PRINCIPAL_REQUIRED`). Both mutations answer
 * `409 ISOLATION_SUBJECT_BUSY` while the target user has a live run — checked
 * against the run registry first (a run can be live before its subject has
 * spawned), then again inside the isolation layer.
 *
 * The web Settings → Account & keys block and `od daemon isolation …` are the
 * two consumers of these routes (AGENTS.md capability dual-track).
 */
import type { Express, Request, Response } from 'express';
import type {
  DaemonIsolationSubjectAction,
  DaemonIsolationSubjectActionResponse,
  DaemonIsolationSubjectsResponse,
} from '@open-design/contracts';
import { DAEMON_ISOLATION_SUBJECTS_PATH } from '@open-design/contracts';

import { requestPrincipal, type UserPrincipal } from '../auth/principal.js';
import { sendApiError } from '../http/api-errors.js';
import { isIsolationError, type ExecutionIsolation } from '../services/execution-isolation/index.js';
import { isValidHubUserId } from '../services/user-runtime-homes.js';

export type RegisterDaemonIsolationRoutesDeps = {
  multiUser: boolean;
  isolation: ExecutionIsolation;
  /** `OD_ADMIN_USERS` membership (shared with routines DELETE, F13b D-1). */
  isAdminUser: (hubUserId: string) => boolean;
  /** Pinned agent image (Kubernetes mode); null/undefined otherwise. */
  image: () => { ref: string; digest: string } | null | undefined;
  /** Live (non-terminal) runs whose actor is this user, from the run registry. */
  liveRunCountForUser: (hubUserId: string) => number;
};

function noStore(res: Response): void {
  res.setHeader('Cache-Control', 'no-store');
}

export function registerDaemonIsolationRoutes(app: Express, deps: RegisterDaemonIsolationRoutesDeps): void {
  const localMode = (res: Response): boolean => {
    if (deps.multiUser) return false;
    noStore(res);
    sendApiError(res, 404, 'NOT_AVAILABLE_IN_LOCAL_MODE', 'execution isolation administration is not available on a single-user daemon');
    return true;
  };

  const requireUser = (req: Request, res: Response): UserPrincipal | null => {
    const principal = requestPrincipal(req);
    if (principal.kind !== 'user') {
      sendApiError(res, 403, 'USER_PRINCIPAL_REQUIRED', 'this route requires a signed-in hub user');
      return null;
    }
    return principal;
  };

  app.get(DAEMON_ISOLATION_SUBJECTS_PATH, (req, res) => {
    if (localMode(res)) return;
    noStore(res);
    const principal = requireUser(req, res);
    if (!principal) return;
    const admin = deps.isAdminUser(principal.hubUserId);
    const subjects = deps.isolation.subjects().filter((s) => admin || s.hubUserId === principal.hubUserId);
    const image = deps.image();
    const body: DaemonIsolationSubjectsResponse = {
      kind: deps.isolation.kind,
      admin,
      ...(deps.isolation.kind === 'kubernetes' ? { image: image ?? null } : {}),
      subjects,
    };
    res.json(body);
  });

  const mutate = (action: DaemonIsolationSubjectAction) => async (req: Request, res: Response) => {
    if (localMode(res)) return;
    noStore(res);
    const principal = requireUser(req, res);
    if (!principal) return;
    const hubUserId = String(req.params.hubUserId ?? '');
    if (!isValidHubUserId(hubUserId)) {
      sendApiError(res, 400, 'VALIDATION_FAILED', 'hubUserId is not a valid hub user id');
      return;
    }
    if (hubUserId !== principal.hubUserId && !deps.isAdminUser(principal.hubUserId)) {
      sendApiError(res, 403, 'FORBIDDEN', `only the user or an admin (OD_ADMIN_USERS) may ${action} this subject`);
      return;
    }
    const live = deps.liveRunCountForUser(hubUserId);
    if (live > 0) {
      sendApiError(res, 409, 'ISOLATION_SUBJECT_BUSY', `user has ${live} live run(s); cancel them first`, { details: { hubUserId, liveRuns: live } });
      return;
    }
    try {
      const result = action === 'stop' ? await deps.isolation.stop(hubUserId) : await deps.isolation.purge(hubUserId);
      const body: DaemonIsolationSubjectActionResponse = {
        ok: true,
        action,
        hubUserId,
        removed: result.removed,
        ...(action === 'purge' ? { leaseReleased: result.leaseReleased } : {}),
      };
      res.json(body);
    } catch (error) {
      if (isIsolationError(error)) {
        const status = error.code === 'ISOLATION_SUBJECT_BUSY' ? 409 : error.code === 'ISOLATION_ACTOR_REQUIRED' ? 400 : 503;
        sendApiError(res, status, error.code, error.message, { retryable: error.retryable });
        return;
      }
      sendApiError(res, 500, 'INTERNAL_ERROR', error instanceof Error ? error.message : String(error));
    }
  };

  app.post(`${DAEMON_ISOLATION_SUBJECTS_PATH}/:hubUserId/stop`, mutate('stop'));
  app.post(`${DAEMON_ISOLATION_SUBJECTS_PATH}/:hubUserId/purge`, mutate('purge'));
}
