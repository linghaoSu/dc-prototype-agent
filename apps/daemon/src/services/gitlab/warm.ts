// F14c §5.2 #39 — project-open clone warm ("F" trigger). GET /api/projects/:id
// is a READ route, so the warm must be cheap on every poll and must never
// bypass the fetch route's gates (§8). The policy here is pure so it can be
// unit-tested without a hub or a git remote:
//
//   1. multi-user + GitLab-backed + actor present, else nothing;
//   2. a clone that already exists is never re-fetched from a read route
//      (the explicit POST …/gitlab/fetch owns re-syncs and its 30 s throttle);
//   3. a fetch already in flight for this (user, project) is joined, not raced
//      (so the explicit route never sees WORK_LINE_BUSY caused by a warm);
//   4. the hub's scope verdict is probed BEFORE any lease (a 428 user never
//      triggers a reveal per page load);
//   5. a failed warm is remembered per (user, project) for a cool-down so a
//      non-member polling the project does not re-run init+reveal+fetch+rm;
//   6. the error surfaces as a typed code in the log and a `gitlab-sync-changed`
//      event so the UI can re-read `/gitlab/status`.
//
// `ready()` is the file-read side of the same policy: a member's first open
// fires the warm without waiting, so the page's first raw reads used to land
// before the clone existed and 404 on files that were there a moment later.
// A read joins the in-flight warm (or starts it, under the same gates) and
// waits, bounded, for the first materialization. It never throws: a failed or
// slow clone leaves the read to answer as it would have.

import type { RunActor } from '../../auth/principal.js';

export const WARM_FAILURE_COOLDOWN_MS = 5 * 60_000;
/** Longest a file read waits for the requester's first clone before answering anyway. */
export const READY_WAIT_MS = 30_000;

export interface WarmCloneDeps {
  multiUser: boolean;
  isGitLabBacked(metadata: unknown): boolean;
  actorFor(req: unknown): RunActor | null;
  /** Local-only: the clone's git-dir state for this user (no network). */
  cloneState(actor: RunActor, project: { id: string; metadata?: unknown }): Promise<'absent' | 'ready' | 'invalid'>;
  isBusy(hubUserId: string, projectId: string): boolean;
  /** The F14a gate against a throwaway response; false = 428/other, no lease taken. */
  scopeSufficient(req: unknown): Promise<boolean>;
  ensureUserClone(actor: RunActor, project: { id: string; metadata?: unknown }): Promise<unknown>;
  onChanged(projectId: string): void;
  log(message: string): void;
  now?: () => number;
}

export type WarmOutcome =
  | 'skipped:not-gitlab' | 'skipped:scaffold' | 'skipped:no-actor' | 'skipped:present' | 'skipped:busy'
  | 'skipped:cooldown' | 'skipped:scope' | 'joined' | 'started';

export function createWarmGitLabClone(deps: WarmCloneDeps) {
  const now = deps.now ?? Date.now;
  const inflight = new Map<string, Promise<unknown>>();
  const failedAt = new Map<string, number>();
  const key = (hubUserId: string, projectId: string) => `${hubUserId}\0${projectId}`;

  /** Fire-and-forget entry point for the read route; returns the decision for tests. */
  async function warm(req: unknown, project: { id: string; metadata?: unknown }): Promise<WarmOutcome> {
    if (!deps.multiUser || !deps.isGitLabBacked(project?.metadata)) return 'skipped:not-gitlab';
    // F14d: while the scaffold has not landed (no pathWithNamespace yet) a warm would throw and arm the cool-down for the teammate who opened the link.
    const scaffold = (project.metadata as { gitlab?: { scaffold?: { state?: string } } } | undefined)?.gitlab?.scaffold;
    if (scaffold && scaffold.state !== 'ready') return 'skipped:scaffold';
    const actor = deps.actorFor(req);
    if (!actor) return 'skipped:no-actor';
    const k = key(actor.hubUserId, project.id);
    if (inflight.has(k)) return 'joined';
    if (deps.isBusy(actor.hubUserId, project.id)) return 'skipped:busy';
    const lastFailure = failedAt.get(k);
    if (lastFailure !== undefined && now() - lastFailure < WARM_FAILURE_COOLDOWN_MS) return 'skipped:cooldown';
    let state: 'absent' | 'ready' | 'invalid';
    try {
      state = await deps.cloneState(actor, project);
    } catch {
      return 'skipped:present';
    }
    if (state !== 'absent') return 'skipped:present';
    if (!(await deps.scopeSufficient(req))) return 'skipped:scope';
    const p = deps.ensureUserClone(actor, project)
      .then(() => {
        failedAt.delete(k);
        deps.onChanged(project.id);
      })
      .catch((err: unknown) => {
        failedAt.set(k, now());
        const code = (err as { code?: unknown })?.code;
        deps.log(`[gitlab-clone] warm ${project.id} for ${actor.hubUserId} failed: ${typeof code === 'string' ? code : 'INTERNAL_ERROR'}`);
        deps.onChanged(project.id);
      })
      .finally(() => {
        inflight.delete(k);
      });
    inflight.set(k, p);
    return 'started';
  }

  /**
   * Resolve once the requester's clone of `project` is materialized (or the
   * warm policy decided not to make one). Joins an in-flight warm, otherwise
   * runs the same gated warm and waits for it, bounded by `waitMs`.
   */
  async function ready(req: unknown, project: { id: string; metadata?: unknown }, waitMs = READY_WAIT_MS): Promise<void> {
    if (!deps.multiUser || !deps.isGitLabBacked(project?.metadata)) return;
    const actor = deps.actorFor(req);
    if (!actor) return;
    const k = key(actor.hubUserId, project.id);
    if (!inflight.has(k)) {
      try {
        await warm(req, project);
      } catch {
        return;
      }
    }
    const pending = inflight.get(k);
    if (!pending) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      pending.catch(() => undefined),
      new Promise<void>((resolve) => { timer = setTimeout(resolve, waitMs); }),
    ]);
    if (timer) clearTimeout(timer);
  }

  return { warm, ready, inflight: () => inflight.size };
}
