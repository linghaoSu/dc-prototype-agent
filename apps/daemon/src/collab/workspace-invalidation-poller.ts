// Collab realtime hop-2 — daemon-side change source for the WORKSPACE-scoped
// thin invalidation events (`/api/workspace/events`).
//
// The daemon learns cross-user workspace changes from its collaboration
// authorities. Today the web POLLS the daemon for each of those. This poller
// lets the daemon PUSH instead: it periodically reads the same sources the web
// reads, diffs them against the last-seen value, and emits a thin `{ type }`
// signal only when something actually changed. The web then re-fetches the
// affected resource through its existing loader.
//
// Design invariants:
//   - THIN events only. We diff to decide WHETHER to emit; we never ship the
//     diff or the list. The web re-fetches.
//   - Poll-as-floor safe. This runs in ADDITION to the web polls; a client whose
//     SSE never connects keeps polling with zero regression. This poller only
//     accelerates delivery, it is not the sole source of truth.
//   - Personal-user cheap. Members are only read when the current context is a
//     team workspace; off-team the poller only reads the workspace context to
//     notice a team join.
//
// The team-project catalog diff (`team-projects-changed`) and its
// missing-project recovery floor belonged to the hub-shared project lane and
// were retired with it in Q-A (2026-11-16).

import { runWithoutPrincipal } from '../auth/principal-context.js';
import type {
  NativeHubMemberDirectoryEntry,
  WorkspaceCollabContext,
  WorkspaceInvalidationSsePayload,
} from '@open-design/contracts';

export interface WorkspaceInvalidationPollerDeps {
  /** Current workspace context (proxies native Hub authority in prod). Gates team reads and
   *  drives `workspace-context-changed`. Returns null off-team / signed out. */
  getWorkspaceContext: () => Promise<WorkspaceCollabContext | null>;
  /** Team member directory. Only called on a team context when a background-safe authority exists. */
  listMembers?: (
    context: WorkspaceCollabContext,
  ) => Promise<NativeHubMemberDirectoryEntry[]>;
  /** Emit a thin workspace invalidation to the connected web sinks. */
  emit: (
    payload: WorkspaceInvalidationSsePayload,
    context: WorkspaceCollabContext | null,
  ) => void;
  /** Poll cadence; defaults to 15s. */
  pollIntervalMs?: number;
  /** While the exact-workspace realtime stream is proven healthy, keep a
   *  bounded authoritative poll floor instead of running every base tick. */
  realtimePollFloorMs?: number;
  /** Injectable wall clock for deterministic poll-floor tests. */
  now?: () => number;
  /** Bounded observability hook; one callback equals one upstream poll cycle
   * avoided by the strict realtime safety floor. */
  onPollSuppressed?: () => void;
  onError?: (error: unknown) => void;
}

const DEFAULT_POLL_INTERVAL_MS = 15_000;

/** Stable signature of the workspace context — any change to these fields is a
 *  meaningful `workspace-context-changed`. Whole-object stringify is fine here:
 *  the context is small and we only need change-detection, not a minimal diff. */
function contextSignature(context: WorkspaceCollabContext | null): string {
  if (!context) return 'null';
  return JSON.stringify(context);
}

/** Is this a team workspace we should read members for? */
function isTeamContext(
  context: WorkspaceCollabContext | null,
): context is WorkspaceCollabContext {
  if (!context) return false;
  if (context.workspaceType === 'team') return true;
  return typeof context.teamId === 'string' && context.teamId.trim().length > 0;
}

function membersSignature(members: NativeHubMemberDirectoryEntry[]): string {
  const rows = members
    .map((m) => ({ id: m.memberId, name: m.displayName ?? '', role: m.role ?? '' }))
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return JSON.stringify(rows);
}

export interface WorkspaceInvalidationPoller {
  /** Run one diff cycle (context → member read → emit on change). */
  pollOnce(): Promise<void>;
  /** Enable the slower poll floor only after strict realtime health is proven. */
  setRealtimeHealthy(healthy: boolean): void;
  start(): void;
  stop(): void;
}

export function createWorkspaceInvalidationPoller(
  deps: WorkspaceInvalidationPollerDeps,
): WorkspaceInvalidationPoller {
  const pollIntervalMs = deps.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  const realtimePollFloorMs = Math.max(
    pollIntervalMs,
    deps.realtimePollFloorMs ?? 60_000,
  );
  const now = deps.now ?? Date.now;
  let timer: NodeJS.Timeout | null = null;
  let running = false;
  let realtimeHealthy = false;
  let lastPollStartedAt: number | null = null;

  // `undefined` = never observed (first cycle establishes the baseline WITHOUT
  // emitting, so a fresh daemon does not spam a synthetic "changed" on boot).
  let contextSig: string | undefined;
  let membersSig: string | undefined;

  const emitIfChanged = (
    previous: string | undefined,
    next: string,
    payload: WorkspaceInvalidationSsePayload,
    context: WorkspaceCollabContext | null,
  ): string => {
    if (previous !== undefined && previous !== next) deps.emit(payload, context);
    return next;
  };

  async function pollOnce(): Promise<void> {
    const observedAt = now();
    lastPollStartedAt = observedAt;
    const context = await deps.getWorkspaceContext().catch((error) => {
      deps.onError?.(error);
      return null;
    });
    contextSig = emitIfChanged(contextSig, contextSignature(context), {
      type: 'workspace-context-changed',
      at: observedAt,
    }, context);

    if (!isTeamContext(context)) {
      // Off-team: fold members to empty so RE-entering a team re-emits, but
      // never spawn the team read for a personal user.
      membersSig = emitIfChanged(membersSig, membersSignature([]), {
        type: 'members-changed',
        at: observedAt,
      }, context);
      return;
    }

    const members = deps.listMembers
      ? await deps.listMembers(context).catch((error) => {
          deps.onError?.(error);
          return null;
        })
      : null;
    // A transient read failure returns null — keep the last baseline rather than
    // emitting a spurious "changed" or clearing the view.
    if (members) {
      membersSig = emitIfChanged(membersSig, membersSignature(members), {
        type: 'members-changed',
        at: observedAt,
      }, context);
    }
  }

  function tick(): void {
    if (running) return;
    if (
      realtimeHealthy &&
      lastPollStartedAt != null &&
      now() - lastPollStartedAt < realtimePollFloorMs
    ) {
      deps.onPollSuppressed?.();
      return;
    }
    running = true;
    void pollOnce()
      .catch((error) => deps.onError?.(error))
      .finally(() => {
        running = false;
      });
  }

  return {
    pollOnce,
    setRealtimeHealthy(healthy): void {
      const wasHealthy = realtimeHealthy;
      realtimeHealthy = healthy;
      // Losing realtime authority is a fail-open-for-freshness transition:
      // resume the 15s fallback immediately rather than waiting for its timer.
      if (wasHealthy && !healthy) tick();
    },
    start(): void {
      if (timer) return;
      // The interval never inherits the request principal that started it
      // (F10d I-H): polling is background work of the signed-out singleton.
      timer = setInterval(() => runWithoutPrincipal(tick), pollIntervalMs);
      // Do not keep the event loop alive solely for polling.
      timer.unref?.();
    },
    stop(): void {
      if (timer) {
        clearInterval(timer);
        timer = null;
      }
    },
  };
}
