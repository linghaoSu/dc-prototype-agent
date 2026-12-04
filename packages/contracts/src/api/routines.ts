// Routines: scheduled, unattended agent sessions. Each routine fires on a
// schedule, mints a conversation (in either an existing project or a freshly
// created one), and runs the configured prompt as an agent task.

import type { AutomationSourceIngestionResponse } from './automations.js';
import type { RunContextSelection } from './context.js';
import type { AutomationWorkspaceScope } from './app-config.js';
import type { AuthHubUser } from './auth.js';

export type RoutineScheduleKind =
  | 'hourly'
  | 'daily'
  | 'weekdays'
  | 'weekly';

// Sunday=0 .. Saturday=6, mirroring JS Date.getDay().
export type Weekday = 0 | 1 | 2 | 3 | 4 | 5 | 6;

export interface RoutineHourlySchedule {
  kind: 'hourly';
  // 0-59. The minute of every hour at which the routine fires (UTC-equivalent
  // since hour boundaries are universal — we don't take a timezone here).
  minute: number;
}

export interface RoutineDailySchedule {
  kind: 'daily';
  // 24h "HH:MM" wall-clock time in `timezone`.
  time: string;
  // IANA timezone identifier (e.g. "Asia/Shanghai", "UTC").
  timezone: string;
}

export interface RoutineWeekdaysSchedule {
  kind: 'weekdays';
  // 24h "HH:MM" wall-clock time in `timezone`. Fires Mon-Fri only.
  time: string;
  timezone: string;
}

export interface RoutineWeeklySchedule {
  kind: 'weekly';
  // 24h "HH:MM" wall-clock time in `timezone`. Fires once a week.
  time: string;
  timezone: string;
  weekday: Weekday;
}

export type RoutineSchedule =
  | RoutineHourlySchedule
  | RoutineDailySchedule
  | RoutineWeekdaysSchedule
  | RoutineWeeklySchedule;

export type RoutineProjectMode = 'create_each_run' | 'reuse';

export interface RoutineCreateEachRunTarget {
  mode: 'create_each_run';
}

export interface RoutineReuseProjectTarget {
  mode: 'reuse';
  projectId: string;
}

export type RoutineProjectTarget =
  | RoutineCreateEachRunTarget
  | RoutineReuseProjectTarget;

export type RoutineRunStatus =
  | 'queued'
  | 'running'
  | 'succeeded'
  | 'failed'
  | 'canceled';

export type RoutineRunTrigger = 'manual' | 'scheduled';

// F13b — routine owner binding (multi-user daemon). A routine is a standing
// authorization to spend ONE hub user's credentials while they are away; the
// owner is always the claimant (`POST /api/routines/:id/claim`), never a body
// field. Skips (no owner / owner signed out) persist one slot deep on the
// routine row and are not runs.
export type RoutineSkipReason = 'no_owner' | 'owner_signed_out';

/**
 * 'not_applicable' local daemon · 'present' owner has a valid daemon session ·
 * 'signed_out' owner set but no valid session · 'absent' no owner (legacy row).
 */
export type RoutineOwnerState = 'not_applicable' | 'present' | 'signed_out' | 'absent';

export interface RoutineOwner {
  hubUserId: string;
  /** Snapshot taken at claim / last successful run; never carries keys. */
  user: AuthHubUser | null;
  claimedAt: number | null;
}

export interface RoutineLastSkip {
  at: number;
  slotAt: number;
  reason: RoutineSkipReason;
}

export interface RoutineClaimResponse {
  routine: Routine;
  warnings?: Array<'owner_has_no_browser_session'>;
}

export const ROUTINE_CLAIM_PATH = (id: string) => `/api/routines/${encodeURIComponent(id)}/claim`;

export interface RoutineLastRunSummary {
  runId: string;
  status: RoutineRunStatus;
  trigger: RoutineRunTrigger;
  startedAt: number;
  completedAt?: number;
  projectId: string;
  conversationId: string;
  agentRunId: string;
  summary?: string;
  error?: string;
  errorCode?: string;
  /** F13b: hub user whose key the run used (null on a local daemon). */
  actorUserId?: string | null;
}

export interface Routine {
  id: string;
  name: string;
  prompt: string;
  schedule: RoutineSchedule;
  target: RoutineProjectTarget;
  skillId: string | null;
  agentId: string | null;
  context?: RoutineContextSelection;
  enabled: boolean;
  nextRunAt: number | null;
  lastRun: RoutineLastRunSummary | null;
  /** F13b: null in local mode and on legacy multi-user rows. */
  owner: RoutineOwner | null;
  ownerState: RoutineOwnerState;
  lastSkip: RoutineLastSkip | null;
  createdAt: number;
  updatedAt: number;
}

export interface RoutineContextSelection extends RunContextSelection {
  /**
   * Persisted only for create_each_run. Reuse routines derive their Workspace
   * from the target project's binding instead of this field.
   */
  workspaceScope?: AutomationWorkspaceScope | null;
}

export interface RoutineRun {
  id: string;
  routineId: string;
  trigger: RoutineRunTrigger;
  status: RoutineRunStatus;
  projectId: string;
  conversationId: string;
  agentRunId: string;
  startedAt: number;
  completedAt: number | null;
  summary: string | null;
  error: string | null;
  errorCode: string | null;
  /** F13b: hub user whose key the run used (null on a local daemon). */
  actorUserId: string | null;
}

export interface CreateRoutineRequest {
  name: string;
  prompt: string;
  schedule: RoutineSchedule;
  target: RoutineProjectTarget;
  skillId?: string | null;
  agentId?: string | null;
  context?: RoutineContextSelection;
  enabled?: boolean;
}

export interface UpdateRoutineRequest {
  name?: string;
  prompt?: string;
  schedule?: RoutineSchedule;
  target?: RoutineProjectTarget;
  skillId?: string | null;
  agentId?: string | null;
  context?: RoutineContextSelection;
  enabled?: boolean;
}

export interface RoutinesResponse {
  routines: Routine[];
}

export interface RoutineResponse {
  routine: Routine;
}

export interface RoutineRunResponse {
  routine: Routine;
  run: RoutineRun;
}

export interface RoutineRunsResponse {
  runs: RoutineRun[];
}

export interface RoutineRunCrystallizeResponse extends AutomationSourceIngestionResponse {
  routineId: string;
  runId: string;
}
