/**
 * F14g — the clash resolver: a `ResolutionSession` per (project, user, own
 * line) while a publish is blocked by clashes. Shared by
 * `routes/project/resolve.ts`, the web `ClashResolver` and
 * `od project resolve status|pick|accept|discard`.
 *
 * Vocabulary the user reads: clash, your work, team version, Keep yours, Take
 * team's, Combine with the agent, Accept resolution. Every id here (`ownHead`,
 * `teamHead`, `mergeBase`, `staging`, blob ids) is an opaque token the UI feeds
 * back to the daemon and never renders. Never a token, never a host path.
 */

import type { ProjectVersionActor, ProjectVersionId, ProjectVersionSummary } from './project-history.js';
import type { PublishChangeKind } from './project-publish.js';

export type ResolutionClashKind = 'both-changed' | 'mine-deleted' | 'theirs-deleted' | 'both-added' | 'tree';

export interface ResolutionSide {
  /** Blob object id copied verbatim from the version's tree (K2). */
  blob: string;
  mode: '100644' | '100755';
  size: number;
}

/** The recorded request behind one side of a clash (F13e run trailers). */
export interface PromptRef {
  runId: string;
  versionId: ProjectVersionId;
  actor: ProjectVersionActor;
  createdAt: number;
  /** First sentence, markup stripped; the full body stays daemon-side. */
  excerpt: string;
}

export interface ResolutionClash {
  path: string;
  kind: ResolutionClashKind;
  fileKind: PublishChangeKind;
  mine: ResolutionSide | null;
  theirs: ResolutionSide | null;
  /** `binary` attribute by extension OR a NUL in the first 8 KiB of either side. */
  binary: boolean;
  /** Either side exceeds the readable blob limit. */
  large: boolean;
  prompts: { mine: PromptRef | null; theirs: PromptRef | null };
}

export type ResolutionUnresolvedReason = 'failed' | 'cancelled' | 'no-output' | 'unchanged' | 'markers' | 'too-large';

export type ResolutionPick =
  | { choice: 'mine' | 'theirs' }
  | { choice: 'combined'; blob: string; runId: string }
  | { choice: 'combining'; runId: string; conversationId: string }
  | { choice: 'unresolved'; lastRunId?: string; reason?: ResolutionUnresolvedReason };

export type ResolutionSessionState = 'picking' | 'combining' | 'ready' | 'accepted' | 'discarded' | 'stale' | 'expired' | 'failed';

export const RESOLUTION_TERMINAL_STATES: ReadonlySet<ResolutionSessionState> = new Set<ResolutionSessionState>(['accepted', 'discarded', 'stale', 'expired', 'failed']);

export interface ResolutionSession {
  id: string;
  projectId: string;
  ownHead: ProjectVersionId;
  teamHead: ProjectVersionId;
  mergeBase: ProjectVersionId;
  clashes: ResolutionClash[];
  /** Code paths git kept yours automatically (`merge=ours`), shown as context. */
  autoKept: string[];
  /** Every clash path is present; default `{ choice: 'mine' }`. */
  picks: Record<string, ResolutionPick>;
  /** Current staging commit that renders the Combined pane; null until first built. */
  staging: string | null;
  /** Clashes whose pick is not mine | theirs | combined. */
  pending: number;
  state: ResolutionSessionState;
  /** Files a combine run wrote outside its target path (ignored by the harvest; shown for transparency). `[]` when none. */
  extraWrites: string[];
  createdAt: number;
  updatedAt: number;
  expiresAt: number;
}

export interface ResolvePickRequest {
  path: string;
  choice: 'mine' | 'theirs';
}

export interface ResolveCombineRequest {
  path: string;
  note?: string;
}

export interface ResolveCombineResponse {
  runId: string;
  conversationId: string;
  session: ResolutionSession;
}

export interface ResolveAcceptRequest {
  expectedOwnHead: string;
  expectedTeamHead: string;
}

export interface ResolveAcceptResult {
  version: ProjectVersionSummary;
  pushed: boolean;
  /** Work-tree paths rewritten to the accepted resolution (K10). */
  materialized: string[];
}

/** SSE: the session changed (pick, combine start/finish, accept, discard, stale). */
export interface ProjectResolveChangedSsePayload {
  type: 'resolve-changed';
  projectId: string;
  sessionId: string;
  state: ResolutionSessionState;
  pending: number;
  at: number;
}

export const PROJECT_RESOLVE_PATH = (id: string): string => `/api/projects/${id}/resolve`;
export const PROJECT_RESOLVE_PICKS_PATH = (id: string): string => `/api/projects/${id}/resolve/picks`;
export const PROJECT_RESOLVE_COMBINE_PATH = (id: string): string => `/api/projects/${id}/resolve/combine`;
export const PROJECT_RESOLVE_ACCEPT_PATH = (id: string): string => `/api/projects/${id}/resolve/accept`;
