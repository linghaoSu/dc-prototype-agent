/**
 * `/api/daemon/isolation/*` — execution-isolation subject administration
 * (self-hosted hub slice F13c §6).
 *
 *   GET  /api/daemon/isolation/subjects                 the caller's subjects
 *                                                       (every user's when the
 *                                                       caller is in OD_ADMIN_USERS)
 *   POST /api/daemon/isolation/subjects/:hubUserId/stop  stop + remove the
 *                                                       subject; homes kept
 *   POST /api/daemon/isolation/subjects/:hubUserId/purge stop + release the uid
 *                                                       lease + delete the
 *                                                       per-user runtime trees
 *
 * Multi-user only: a single-user daemon answers `404 NOT_AVAILABLE_IN_LOCAL_MODE`
 * (same rule as `/api/user/*`). A user may act on their own subject; acting on
 * another user's requires `OD_ADMIN_USERS`. Both mutations answer
 * `409 ISOLATION_SUBJECT_BUSY` while the target user has a live run.
 * The web Settings → Account & keys block and `od daemon isolation …` call
 * the same routes.
 */
import type { AuthIsolationKind, AuthIsolationSubject } from './auth.js';

export const DAEMON_ISOLATION_SUBJECTS_PATH = '/api/daemon/isolation/subjects';

export type DaemonIsolationSubjectAction = 'stop' | 'purge';

export function daemonIsolationSubjectActionPath(hubUserId: string, action: DaemonIsolationSubjectAction): string {
  return `${DAEMON_ISOLATION_SUBJECTS_PATH}/${encodeURIComponent(hubUserId)}/${action}`;
}

/** One isolation subject as `GET /api/auth/me.isolation.subjects[]` already reports it. */
export type DaemonIsolationSubject = AuthIsolationSubject;

export interface DaemonIsolationSubjectsResponse {
  kind: AuthIsolationKind;
  /** Whether the caller is in `OD_ADMIN_USERS` (and therefore sees every user). */
  admin: boolean;
  /** Pinned agent image (Kubernetes mode only). */
  image?: { ref: string; digest: string } | null;
  subjects: DaemonIsolationSubject[];
}

export interface DaemonIsolationSubjectActionResponse {
  ok: true;
  action: DaemonIsolationSubjectAction;
  hubUserId: string;
  /** Subjects that were removed (may be empty when nothing was live in memory). */
  removed: string[];
  /** Always false since the uid mode was retired; kept for wire compatibility. */
  leaseReleased?: boolean;
}
