// RoutineService — multi-routine scheduler. Generalizes the single-routine
// pattern: a list of user-defined routines, each with its
// own schedule, that fires the registered run handler. Schedule kinds
// covered: hourly (every hour at minute M), daily (HH:MM in timezone),
// weekdays (Mon-Fri at HH:MM in timezone), weekly (one weekday at HH:MM in
// timezone). The run handler (wired by server.ts) is responsible for
// project/conversation creation and dispatch into startChatRun.

import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import path from 'node:path';

import type { HubUserSummary, RunActor } from './auth/principal.js';

// Local mirror of the @open-design/contracts routine types. Kept here so
// this service typechecks under NodeNext (the contracts dist re-exports are
// extension-less, which only works under bundler-mode resolution). The
// shapes must stay aligned with packages/contracts/src/api/routines.ts.

export type RoutineRunStatus =
  | 'queued'
  | 'running'
  | 'succeeded'
  | 'failed'
  | 'canceled';

export type RoutineRunTrigger = 'manual' | 'scheduled';

export type Weekday = 0 | 1 | 2 | 3 | 4 | 5 | 6;

export type RoutineSchedule =
  | { kind: 'hourly'; minute: number }
  | { kind: 'daily'; time: string; timezone: string }
  | { kind: 'weekdays'; time: string; timezone: string }
  | { kind: 'weekly'; time: string; timezone: string; weekday: Weekday };

export type RoutineProjectTarget =
  | { mode: 'create_each_run' }
  | { mode: 'reuse'; projectId: string };

export interface RoutineContextSelection {
  skillIds?: string[];
  pluginIds?: string[];
  workspaceScope?: {
    workspaceId: string;
    workspaceMemberId: string;
  } | null;
}

// F13b — owner binding. NULL owner = local mode or a legacy multi-user row.
export type RoutineSkipReason = 'no_owner' | 'owner_signed_out';

export interface RoutineOwnerSnapshot {
  hubUserId: string;
  user: HubUserSummary | null;
  claimedAt: number | null;
}

export interface RoutineLastSkip {
  at: number;
  slotAt: number;
  reason: RoutineSkipReason;
}

export interface Routine {
  id: string;
  name: string;
  prompt: string;
  schedule: RoutineSchedule;
  target: RoutineProjectTarget;
  skillId: string | null;
  agentId: string | null;
  context: RoutineContextSelection;
  enabled: boolean;
  nextRunAt: number | null;
  lastRun: unknown;
  owner: RoutineOwnerSnapshot | null;
  lastSkip: RoutineLastSkip | null;
  createdAt: number;
  updatedAt: number;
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
  /** F13b audit: hub user whose key the run used (null on a local daemon). */
  actorUserId: string | null;
}

export interface RoutineRunHandlerStart {
  projectId: string;
  conversationId: string;
  agentRunId: string;
  completion: Promise<RoutineRunCompletion>;
  prepare?: (run: RoutineRun) => void | Promise<void>;
  start?: () => void;
  // Tear-down for the case where the handler returned a start handle but
  // `RoutineService` later reached `prepare()` and it failed — i.e. the
  // routine_run row exists, prepare may have partially mutated project /
  // conversation / snapshot state, and the in-memory chat run still needs
  // to terminate as `canceled`. Callers MUST surface failures rather than
  // swallow them (the loser-retry path depends on it).
  discard?: () => void;
  // Tear-down for the case where the run was NEVER durably inserted —
  // either `insertRun()` threw, or `insertRun()` returned `false` because
  // a sibling daemon already won the scheduled slot. Prepare has not run,
  // so no project / conversation / snapshot writes need rolling back. The
  // in-memory chat run must also be removed from the registry instead of
  // being finalized as `canceled`, otherwise duplicate-loser slots would
  // surface phantom canceled runs on `/api/runs`. Falls back to `discard`
  // when the handler does not distinguish the two cases.
  discardUnstarted?: () => void;
}

export interface RoutineRunCompletion {
  status: RoutineRunStatus;
  summary?: string;
  error?: string;
  errorCode?: string | null;
}

export type RoutineRunHandler = (input: {
  routine: Routine;
  trigger: RoutineRunTrigger;
  startedAt: number;
  runId: string;
  /** F13b: the actor approved for this run (owner session for scheduled, requester for manual; null local). */
  actor: RunActor | null;
}) => Promise<RoutineRunHandlerStart>;

/**
 * F13b — consulted before a SCHEDULED slot starts a run; per routine, yields
 * the approved actor. Local: `{ skip:false, actor: backgroundRunActor() }`.
 * Multi-user: the owner's most recent valid session actor, or a skip with
 * `no_owner` / `owner_signed_out`. A skip is persisted on the routine row and
 * logged; it is never a run (I6). Manual `runNow` is never gated here (the
 * HTTP request carries its own principal).
 */
export type ScheduledRunGateResult =
  | {
      skip: false;
      actor: RunActor | null;
      /**
       * F13b §4: the owner's live-session user summary. When the run
       * succeeds, `owner_user_json` is refreshed from it so the owner chip
       * follows hub-side name/email changes without a re-claim.
       */
      ownerUser?: HubUserSummary | null;
    }
  | { skip: true; reason: RoutineSkipReason };
export type ScheduledRunGate = (routine: Routine, slotAt: number) => ScheduledRunGateResult;

export interface RoutineSkipped {
  routineId: string;
  slotAt: number;
  reason: RoutineSkipReason;
  ownerHubUserId: string | null;
}

export interface RoutinePersistence {
  list(): Routine[];
  insertRun(run: RoutineRun, options?: { scheduledSlotAt?: number }): boolean | void;
  updateRun(id: string, patch: Partial<RoutineRun>): void;
  getLatestRun(routineId: string): RoutineRun | null;
  /** F13b: persist the most recent skip on the routine row (one slot deep). */
  recordSkip(routineId: string, skip: RoutineSkipped, at: number): void;
  /** F13b: clear skip state after a successful scheduled insert. */
  clearSkip(routineId: string): void;
  /** F13b §4: refresh `owner_user_json` after a successful owner run (owner unchanged). */
  refreshOwnerUser(routineId: string, hubUserId: string, user: HubUserSummary): void;
}

interface ScheduledTimer {
  routineId: string;
  timer: NodeJS.Timeout;
  fireAt: Date;
}

function clearRoutinePlaceholderId(value: string): string {
  return value.startsWith('routine-pending-') ? '' : value;
}

class ScheduledRunPersistenceError extends Error {
  constructor(
    readonly routineId: string,
    readonly slotAt: number,
    readonly originalError: unknown,
  ) {
    super(`Routine ${routineId} scheduled slot ${slotAt} could not be persisted`);
    this.name = 'ScheduledRunPersistenceError';
  }
}

function isScheduledRunPersistenceError(error: unknown): error is ScheduledRunPersistenceError {
  return error instanceof ScheduledRunPersistenceError;
}

// ---------- timezone math ----------

// Returns the wall-clock parts of `atUtc` rendered in `timezone`. Uses
// Intl.DateTimeFormat which Node ships with full-icu by default. If the
// timezone is invalid the formatter throws — we catch upstream.
function partsInTimezone(timezone: string, atUtc: Date): {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
  weekday: Weekday;
} {
  const dtf = new Intl.DateTimeFormat('en-US', {
    timeZone: timezone,
    hour12: false,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    weekday: 'short',
  });
  const parts = dtf.formatToParts(atUtc);
  const get = (type: string) =>
    parts.find((p) => p.type === type)?.value ?? '0';
  const weekdayStr = get('weekday');
  const weekdayMap: Record<string, Weekday> = {
    Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6,
  };
  let h = Number(get('hour'));
  // Intl emits "24" at midnight in some locales/zones; normalize to 0.
  if (h === 24) h = 0;
  return {
    year: Number(get('year')),
    month: Number(get('month')),
    day: Number(get('day')),
    hour: h,
    minute: Number(get('minute')),
    second: Number(get('second')),
    weekday: weekdayMap[weekdayStr] ?? 0,
  };
}

// Returns every UTC instant at which the wall clock in `timezone` reads
// the requested Y-M-D h:m, sorted ascending. Most days have exactly one
// match. On a fall-back transition day the requested time inside the
// repeated hour has two matches (one before the transition, one after);
// outside that hour it still has one. On a spring-forward gap the
// requested time inside the gap has zero matches — callers fall back to
// `tzWallToUtcGapFallback` to land on a post-gap instant the same day.
// Probes offsets at three reference points across the day so that both
// pre- and post-transition offsets are sampled regardless of which side
// of the transition `tentative` happens to land on. Returns [] if
// `timezone` is invalid.
function tzWallToUtcCandidates(
  timezone: string,
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
): Date[] {
  try {
    const tentative = Date.UTC(year, month - 1, day, hour, minute, 0);
    const probeOffsetsMs = [-12, 0, 12].map((h) => h * 60 * 60_000);
    const seen = new Set<number>();
    const out: Date[] = [];
    for (const dms of probeOffsetsMs) {
      const off = tzOffsetMinutes(timezone, new Date(tentative + dms));
      const cand = new Date(tentative - off * 60_000);
      const t = cand.getTime();
      if (seen.has(t)) continue;
      if (matchesWallClock(timezone, cand, year, month, day, hour, minute)) {
        seen.add(t);
        out.push(cand);
      }
    }
    return out.sort((a, b) => a.getTime() - b.getTime());
  } catch {
    return [];
  }
}

// Spring-forward gap fallback: when the requested wall time doesn't
// exist in `timezone` on this day (clocks jumped over it), return the
// later of the two probe candidates. That instant has crossed the
// transition and renders as the first valid post-gap wall time, so a
// routine still fires today instead of firing an hour early before the
// gap. Returns null if `timezone` is invalid.
function tzWallToUtcGapFallback(
  timezone: string,
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
): Date | null {
  try {
    const tentative = Date.UTC(year, month - 1, day, hour, minute, 0);
    const t1 = tzOffsetMinutes(timezone, new Date(tentative));
    const candidate1 = new Date(tentative - t1 * 60_000);
    const t2 = tzOffsetMinutes(timezone, candidate1);
    const candidate2 = new Date(tentative - t2 * 60_000);
    return candidate1.getTime() > candidate2.getTime() ? candidate1 : candidate2;
  } catch {
    return null;
  }
}

function matchesWallClock(
  timezone: string,
  at: Date,
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
): boolean {
  const p = partsInTimezone(timezone, at);
  return (
    p.year === year &&
    p.month === month &&
    p.day === day &&
    p.hour === hour &&
    p.minute === minute
  );
}

// Minutes east of UTC for `timezone` at instant `at`. e.g. Asia/Shanghai
// returns 480.
function tzOffsetMinutes(timezone: string, at: Date): number {
  const p = partsInTimezone(timezone, at);
  const asIfUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return Math.round((asIfUtc - at.getTime()) / 60_000);
}

// ---------- next-fire calculation ----------

export function nextHourlyRunAt(minute: number, now = new Date()): Date {
  const next = new Date(now);
  next.setSeconds(0, 0);
  next.setMinutes(minute);
  if (next.getTime() <= now.getTime()) {
    next.setHours(next.getHours() + 1);
  }
  return next;
}

// Returns the next instant at which the wall-clock in `timezone` reads
// "HH:MM" on a day where `predicate(weekday)` holds. Walks forward at most
// 14 calendar days as a safety bound (covers any weekday-based pattern).
function nextWallTimeMatching(
  timezone: string,
  time: string,
  predicate: (weekday: Weekday) => boolean,
  now: Date,
): Date | null {
  const m = /^(\d{2}):(\d{2})$/.exec(time);
  if (!m) return null;
  const hour = Number(m[1]);
  const minute = Number(m[2]);
  if (!Number.isFinite(hour) || hour < 0 || hour > 23) return null;
  if (!Number.isFinite(minute) || minute < 0 || minute > 59) return null;

  // Walk day by day in the target timezone.
  for (let offset = 0; offset < 14; offset += 1) {
    const probe = new Date(now.getTime() + offset * 24 * 60 * 60_000);
    const parts = partsInTimezone(timezone, probe);
    if (!predicate(parts.weekday)) continue;
    const candidates = tzWallToUtcCandidates(
      timezone, parts.year, parts.month, parts.day, hour, minute,
    );
    if (candidates.length === 0) {
      // Spring-forward gap: no valid wall instant exists today; pick the
      // synthesized post-gap fallback so the routine still fires today.
      const fallback = tzWallToUtcGapFallback(
        timezone, parts.year, parts.month, parts.day, hour, minute,
      );
      if (!fallback) return null;
      if (fallback.getTime() > now.getTime()) return fallback;
      continue;
    }
    // Iterate candidates in ascending order so that on a fall-back overlap
    // day, when `now` already passed the first occurrence (EDT), we still
    // pick the second one (EST) before walking to the next day.
    for (const candidate of candidates) {
      if (candidate.getTime() > now.getTime()) return candidate;
    }
  }
  return null;
}

export function nextRunAtForSchedule(
  schedule: RoutineSchedule,
  now = new Date(),
): Date | null {
  if (schedule.kind === 'hourly') {
    return nextHourlyRunAt(schedule.minute, now);
  }
  if (schedule.kind === 'daily') {
    return nextWallTimeMatching(schedule.timezone, schedule.time, () => true, now);
  }
  if (schedule.kind === 'weekdays') {
    // Mon=1 .. Fri=5
    return nextWallTimeMatching(
      schedule.timezone,
      schedule.time,
      (w) => w >= 1 && w <= 5,
      now,
    );
  }
  if (schedule.kind === 'weekly') {
    return nextWallTimeMatching(
      schedule.timezone,
      schedule.time,
      (w) => w === schedule.weekday,
      now,
    );
  }
  return null;
}

// ---------- validation ----------

export function isValidWallTime(time: string): boolean {
  const m = /^(\d{2}):(\d{2})$/.exec(time);
  if (!m) return false;
  const h = Number(m[1]);
  const mm = Number(m[2]);
  return h >= 0 && h <= 23 && mm >= 0 && mm <= 59;
}

export function isValidTimezone(tz: string): boolean {
  if (!tz || typeof tz !== 'string') return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

export function validateSchedule(schedule: RoutineSchedule): void {
  if (!schedule || typeof schedule !== 'object') {
    throw new Error('schedule is required');
  }
  if (schedule.kind === 'hourly') {
    const m = schedule.minute;
    if (!Number.isInteger(m) || m < 0 || m > 59) {
      throw new Error('hourly.minute must be an integer 0-59');
    }
    return;
  }
  if (
    schedule.kind === 'daily' ||
    schedule.kind === 'weekdays' ||
    schedule.kind === 'weekly'
  ) {
    if (!isValidWallTime(schedule.time)) {
      throw new Error(`Invalid time: ${schedule.time}`);
    }
    if (!isValidTimezone(schedule.timezone)) {
      throw new Error(`Invalid timezone: ${schedule.timezone}`);
    }
    if (schedule.kind === 'weekly') {
      const w = schedule.weekday;
      if (!Number.isInteger(w) || w < 0 || w > 6) {
        throw new Error('weekly.weekday must be 0-6');
      }
    }
    return;
  }
  throw new Error(`Unsupported schedule kind: ${(schedule as { kind: string }).kind}`);
}

export function validateTarget(target: RoutineProjectTarget): void {
  if (!target || typeof target !== 'object') {
    throw new Error('target is required');
  }
  if (target.mode === 'create_each_run') return;
  if (target.mode === 'reuse') {
    if (!target.projectId || typeof target.projectId !== 'string') {
      throw new Error('Reuse target requires a projectId');
    }
    return;
  }
  throw new Error(
    `Unsupported routine target mode: ${(target as { mode: string }).mode}`,
  );
}

// ---------- service ----------

/**
 * True when some `PATH` entry is this repository's mock-CLI overlay
 * (`mocks/bin`, sibling of `mocks/mock-agent.mjs`, containing the `claude`
 * wrapper). The e2e suite prepends that directory so every agent CLI the
 * daemon spawns is a replay mock; its presence is therefore proof that runs
 * cannot reach a real provider.
 */
export function mockCliOverlayOnPath(env: NodeJS.ProcessEnv): boolean {
  const entries = (env.PATH ?? '').split(path.delimiter).filter(Boolean);
  for (const entry of entries) {
    const dir = path.resolve(entry);
    if (path.basename(dir) !== 'bin' || path.basename(path.dirname(dir)) !== 'mocks') continue;
    if (existsSync(path.join(dir, 'claude')) && existsSync(path.join(path.dirname(dir), 'mock-agent.mjs'))) {
      return true;
    }
  }
  return false;
}

export interface RoutineTestFireInterval {
  /** Effective override cadence, or null when the knob is absent, invalid, or refused. */
  intervalMs: number | null;
  /** Non-null when the knob was set but the daemon refused to honour it (log this). */
  refused: string | null;
}

/**
 * F13b e2e knob — `OD_ROUTINES_TEST_FIRE_INTERVAL_MS` makes every enabled
 * routine fire on that cadence instead of its schedule, so an end-to-end
 * spec can observe real scheduled slots (owner actor, skips, self-heal)
 * without waiting for a wall-clock minute.
 *
 * Honoured ONLY when the daemon is provably in test mode: either its
 * existing test detection (`NODE_ENV=test` / `VITEST=true`, cf.
 * the runtime definition or the mock-CLI overlay actually present on
 * `PATH` (`mockCliOverlayOnPath`). `OD_MOCKS_TRACE` alone is a recording
 * selector consumed by the mocks, not a daemon test-mode marker — a
 * production environment that merely carries these variables must not fire
 * every routine every second against real CLIs with owners' hub credentials.
 * Floor 1 s (the scheduler's own).
 */
export function resolveRoutineTestFireIntervalMs(
  env: NodeJS.ProcessEnv,
  overlayOnPath: (env: NodeJS.ProcessEnv) => boolean = mockCliOverlayOnPath,
): RoutineTestFireInterval {
  const raw = env.OD_ROUTINES_TEST_FIRE_INTERVAL_MS;
  if (raw === undefined || raw.trim() === '') return { intervalMs: null, refused: null };
  const isTestProcess = env.NODE_ENV === 'test' || env.VITEST === 'true';
  if (!isTestProcess && !overlayOnPath(env)) {
    return {
      intervalMs: null,
      refused:
        'OD_ROUTINES_TEST_FIRE_INTERVAL_MS is set but the daemon is not in test mode (needs NODE_ENV=test / VITEST=true or the repository mocks/bin overlay on PATH); ignoring',
    };
  }
  const ms = Number(raw);
  if (!Number.isFinite(ms) || ms <= 0) return { intervalMs: null, refused: null };
  return { intervalMs: Math.max(1_000, Math.floor(ms)), refused: null };
}

export interface RoutineServiceOptions {
  /** See `resolveRoutineTestFireIntervalMs`. */
  testFireIntervalMs?: number | null;
}

export class RoutineService {
  private timers = new Map<string, ScheduledTimer>();
  private inflight = new Map<string, Promise<RoutineRunHandlerStart>>();
  private runHandler: RoutineRunHandler | null = null;
  private started = false;

  private scheduledRunGate: ScheduledRunGate | null = null;
  private onScheduledRunSkipped: ((skipped: RoutineSkipped) => void) | null = null;
  private readonly testFireIntervalMs: number | null;

  constructor(private readonly persistence: RoutinePersistence, options: RoutineServiceOptions = {}) {
    this.testFireIntervalMs = options.testFireIntervalMs ?? null;
  }

  setRunHandler(handler: RoutineRunHandler): void {
    this.runHandler = handler;
  }

  setScheduledRunGate(gate: ScheduledRunGate | null, onSkipped?: (skipped: RoutineSkipped) => void): void {
    this.scheduledRunGate = gate;
    this.onScheduledRunSkipped = onSkipped ?? null;
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    this.rescheduleAll();
  }

  stop(): void {
    for (const entry of this.timers.values()) clearTimeout(entry.timer);
    this.timers.clear();
    this.started = false;
  }

  rescheduleAll(): void {
    for (const entry of this.timers.values()) clearTimeout(entry.timer);
    this.timers.clear();
    if (!this.started) return;
    for (const routine of this.persistence.list()) {
      this.scheduleRoutine(routine);
    }
  }

  rescheduleOne(routineId: string): void {
    const existing = this.timers.get(routineId);
    if (existing) {
      clearTimeout(existing.timer);
      this.timers.delete(routineId);
    }
    if (!this.started) return;
    const routine = this.persistence.list().find((r) => r.id === routineId);
    if (routine) this.scheduleRoutine(routine);
  }

  unschedule(routineId: string): void {
    const existing = this.timers.get(routineId);
    if (existing) {
      clearTimeout(existing.timer);
      this.timers.delete(routineId);
    }
  }

  private scheduleRoutine(routine: Routine): void {
    if (!routine.enabled) return;
    const fireAt = this.testFireIntervalMs !== null
      ? new Date(Date.now() + this.testFireIntervalMs)
      : nextRunAtForSchedule(routine.schedule);
    if (!fireAt) return;
    this.scheduleRoutineAt(routine, fireAt);
  }

  private retryScheduledSlot(routineId: string, fireAt: Date): void {
    if (!this.started) return;
    const routine = this.persistence.list().find((candidate) => candidate.id === routineId);
    if (!routine?.enabled) return;
    this.scheduleRoutineAt(routine, fireAt);
  }

  private scheduleRoutineAt(routine: Routine, fireAt: Date): void {
    // setTimeout can't carry past 2^31 ms (~24.8 days); we cap and use
    // a chained re-schedule. Routines fire within hours/days, but a
    // misconfigured "next month" weekly value could otherwise overflow.
    const delay = Math.max(1_000, Math.min(2_000_000_000, fireAt.getTime() - Date.now()));
    const timer = setTimeout(() => {
      this.timers.delete(routine.id);
      const slotAt = fireAt.getTime();
      // Re-read the routine so a claim that landed after this timer was
      // armed is honoured by the gate.
      const current = this.persistence.list().find((r) => r.id === routine.id) ?? routine;
      const gate: ScheduledRunGateResult = this.scheduledRunGate
        ? this.scheduledRunGate(current, slotAt)
        : { skip: false, actor: null };
      if (gate.skip) {
        const skipped: RoutineSkipped = {
          routineId: current.id,
          slotAt,
          reason: gate.reason,
          ownerHubUserId: current.owner?.hubUserId ?? null,
        };
        try {
          this.persistence.recordSkip(current.id, skipped, Date.now());
        } catch (error) {
          console.error(
            `[od] routine ${current.id} skip could not be persisted:`,
            error instanceof Error ? error.message : error,
          );
        }
        this.onScheduledRunSkipped?.(skipped);
        this.rescheduleOne(current.id);
        return;
      }
      this.start_(current.id, 'scheduled', { scheduledSlotAt: slotAt, actor: gate.actor, ownerUser: gate.ownerUser ?? null })
        .then(() => {
          // Always reschedule so a single fire keeps the cadence alive.
          this.rescheduleOne(routine.id);
        })
        .catch((error) => {
          console.error(
            `[od] routine ${routine.id} scheduled run failed:`,
            error instanceof ScheduledRunPersistenceError
              ? error.originalError instanceof Error
                ? error.originalError.message
                : error.originalError
              : error instanceof Error ? error.message : error,
          );
          if (isScheduledRunPersistenceError(error)) {
            this.retryScheduledSlot(routine.id, fireAt);
          } else {
            this.rescheduleOne(routine.id);
          }
        });
    }, delay);
    if (typeof timer.unref === 'function') timer.unref();
    this.timers.set(routine.id, { routineId: routine.id, timer, fireAt });
  }

  /**
   * F13b §4 — `owner_user_json` is refreshed on claim and on every
   * successful owner run. Only a run that succeeded, whose actor IS the
   * routine's owner, and for which the gate supplied a live user summary
   * qualifies; the owner id itself is never changed here.
   */
  private refreshOwnerUserAfterSuccess(
    routine: Routine,
    status: RoutineRunStatus,
    actor: RunActor | null,
    ownerUser: HubUserSummary | null,
  ): void {
    if (status !== 'succeeded' || !ownerUser || !actor) return;
    const ownerHubUserId = routine.owner?.hubUserId;
    if (!ownerHubUserId || actor.hubUserId !== ownerHubUserId) return;
    try {
      this.persistence.refreshOwnerUser(routine.id, ownerHubUserId, ownerUser);
    } catch (error) {
      console.error(
        `[od] routine ${routine.id} owner user snapshot could not be refreshed:`,
        error instanceof Error ? error.message : error,
      );
    }
  }

  nextRunAt(routineId: string): Date | null {
    return this.timers.get(routineId)?.fireAt ?? null;
  }

  async runNow(routineId: string, options: { actor: RunActor | null }): Promise<RoutineRunHandlerStart> {
    return this.start_(routineId, 'manual', { actor: options.actor });
  }

  private async start_(
    routineId: string,
    trigger: RoutineRunTrigger,
    options: { scheduledSlotAt?: number; actor: RunActor | null; ownerUser?: HubUserSummary | null },
  ): Promise<RoutineRunHandlerStart> {
    if (!this.runHandler) throw new Error('Routine run handler is not configured');
    const inflight = this.inflight.get(routineId);
    if (inflight) return inflight;

    const routine = this.persistence.list().find((r) => r.id === routineId);
    if (!routine) throw new Error(`Routine ${routineId} not found`);

    const startedAt = Date.now();
    const runId = `routine-run-${randomUUID()}`;
    const promise = (async () => {
      const handler = this.runHandler;
      if (!handler) throw new Error('Routine run handler is not configured');
      const actor = options.actor;
      const handlerStart = await handler({ routine, trigger, startedAt, runId, actor });
      const run: RoutineRun = {
        id: runId,
        routineId: routine.id,
        trigger,
        status: 'running',
        projectId: handlerStart.projectId,
        conversationId: handlerStart.conversationId,
        agentRunId: handlerStart.agentRunId,
        startedAt,
        completedAt: null,
        summary: null,
        error: null,
        errorCode: null,
        actorUserId: actor?.hubUserId ?? null,
      };
      const scheduledSlotAt = options.scheduledSlotAt;
      const wasScheduled = scheduledSlotAt != null;
      const publicProjectId = () => clearRoutinePlaceholderId(run.projectId);
      const publicConversationId = () => clearRoutinePlaceholderId(run.conversationId);
      const publicAgentRunId = () => clearRoutinePlaceholderId(run.agentRunId);
      const scrubRoutinePlaceholders = () => {
        run.projectId = publicProjectId();
        run.conversationId = publicConversationId();
        run.agentRunId = publicAgentRunId();
      };
      // Tear-down to use when the durable routine_run row was never
      // inserted (insertRun threw, or another daemon already won the slot).
      // Prefer the explicit `discardUnstarted` callback when the handler
      // distinguishes the two cases — that one drops the in-memory chat run
      // entirely instead of finalizing it as `canceled`, so duplicate
      // scheduled losers do not surface phantom runs on `/api/runs`.
      // Handlers that do not implement the split still see `discard`.
      const discardUnstarted = handlerStart.discardUnstarted ?? handlerStart.discard;
      let inserted = true;
      try {
        inserted = this.persistence.insertRun(run, wasScheduled ? { scheduledSlotAt } : {}) !== false;
      } catch (error) {
        try {
          discardUnstarted?.();
        } catch (discardError) {
          if (wasScheduled) {
            throw new ScheduledRunPersistenceError(routine.id, scheduledSlotAt, discardError);
          }
          throw discardError;
        }
        if (wasScheduled) {
          throw new ScheduledRunPersistenceError(routine.id, scheduledSlotAt, error);
        }
        throw error;
      }
      if (!inserted) {
        try {
          discardUnstarted?.();
        } catch (discardError) {
          if (wasScheduled) {
            throw new ScheduledRunPersistenceError(routine.id, scheduledSlotAt, discardError);
          }
          throw discardError;
        }
        return handlerStart;
      }
      if (wasScheduled) {
        // A healthy scheduled fire clears the one-slot-deep skip state so
        // the owner chip turns green again.
        try {
          this.persistence.clearSkip(routine.id);
        } catch (error) {
          console.error(
            `[od] routine ${routine.id} skip state could not be cleared:`,
            error instanceof Error ? error.message : error,
          );
        }
      }
      try {
        await handlerStart.prepare?.(run);
        const preparedIdsChanged =
          run.projectId !== handlerStart.projectId
          || run.conversationId !== handlerStart.conversationId
          || run.agentRunId !== handlerStart.agentRunId;
        handlerStart.projectId = run.projectId;
        handlerStart.conversationId = run.conversationId;
        handlerStart.agentRunId = run.agentRunId;
        if (wasScheduled || preparedIdsChanged) {
          this.persistence.updateRun(runId, {
            projectId: run.projectId,
            conversationId: run.conversationId,
            agentRunId: run.agentRunId,
          });
        }
      } catch (error) {
        // Terminate the in-memory chat run created by `handler(...)` so its
        // `completion` promise resolves instead of waiting forever on a
        // run that will never start. Surface any cleanup failure rather
        // than swallow it, but still finalize the persisted row.
        let discardError: unknown = null;
        try {
          handlerStart.discard?.();
        } catch (err) {
          discardError = err;
        }
        if (discardError != null) {
          console.error(
            `[od] routine ${routine.id} prepare cleanup failed:`,
            discardError instanceof Error ? discardError.message : discardError,
          );
        }
        // Persist IDs only after `prepare()` has replaced routine
        // placeholders with real resources. If preparation failed before
        // enrichment, clear the sentinels so the terminal row does not point
        // at fabricated project/conversation IDs. For scheduled runs the
        // slot claim was already accepted at `insertRun()`, so retrying the
        // same slot is not appropriate — let the error propagate so the
        // scheduler advances to the next cadence.
        scrubRoutinePlaceholders();
        this.persistence.updateRun(runId, {
          status: 'failed',
          completedAt: Date.now(),
          summary: null,
          error: error instanceof Error ? error.message : String(error),
          errorCode: null,
          projectId: run.projectId,
          conversationId: run.conversationId,
          agentRunId: run.agentRunId,
        });
        throw error;
      }
      handlerStart.completion
        .then((completion) => {
          this.persistence.updateRun(runId, {
            status: completion.status,
            completedAt: Date.now(),
            summary: completion.summary ?? null,
            error: completion.error ?? null,
            errorCode: completion.errorCode ?? null,
          });
          this.refreshOwnerUserAfterSuccess(routine, completion.status, actor, options.ownerUser ?? null);
        })
        .catch((error) => {
          this.persistence.updateRun(runId, {
            status: 'failed',
            completedAt: Date.now(),
            summary: null,
            error: error instanceof Error ? error.message : String(error),
            errorCode: null,
          });
        });
      try {
        handlerStart.start?.();
      } catch (error) {
        this.persistence.updateRun(runId, {
          status: 'failed',
          completedAt: Date.now(),
          summary: null,
          error: error instanceof Error ? error.message : String(error),
          errorCode: null,
        });
        throw error;
      }
      return handlerStart;
    })();
    this.inflight.set(routineId, promise);
    // The trailing `finally(...)` returns a new promise that mirrors the
    // original rejection; without `.catch` it would surface as an
    // unhandled rejection (fatal in modern Node) when the handler rejects
    // before producing a start handle. The original `promise` is still
    // returned to callers, who handle the rejection there.
    promise
      .finally(() => {
        this.inflight.delete(routineId);
      })
      .catch(() => {});
    return promise;
  }
}

/** Local `YYYY-MM-DD HH:mm` stamp used in routine-created project names. */
export function formatLocalProjectTimestamp(iso: string): string {
  const d = new Date(iso);
  const yyyy = d.getFullYear();
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  const hh = String(d.getHours()).padStart(2, '0');
  const mi = String(d.getMinutes()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd} ${hh}:${mi}`;
}
