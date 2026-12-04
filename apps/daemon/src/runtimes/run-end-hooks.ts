// Run-end hooks of a chat run (#24b step 1, moved out of `startChatRun`).
//
// Everything here runs after the agent child has exited and before the run's
// terminal SSE frame: the hooks read the filesystem diff the run-start baseline
// makes possible, then annotate, capture, snapshot, merge, guard and commit
// the run's work. `startChatRun` builds the hooks once per attempt with
// `createRunEndHooks(deps)` and only calls them; it owns neither their order
// (the success chain is spelled in `runEndSuccessChainOrder` below) nor their
// error handling.
//
// Contract: no hook fails the run except `snapshotAiHtmlVersionsBeforeSuccess`,
// whose caller turns `AiHtmlVersionSnapshotError` into the run's failure. Every
// other `catch` emits a `diagnostic` run event (`<feature>_failed` with the
// message): the run's own event stream is what a test and a user can see, a
// `console.warn` alone is not. The one shape that stays silent is a probe whose
// catch IS its answer (`exists`/`readText` below, a `realpath` fallback). Every
// dependency is a parameter: this file is type-checked, so a name that is not
// in scope is a compile error here, not a silent `ReferenceError` inside a
// catch (H2's run-end backfill, cefdde6176).

import fs from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import type Database from 'better-sqlite3';
import type {
  ChatArtifactCaptureResultProps,
  ChatArtifactRefsChangedSsePayload,
  ChatRunStatus,
  DesignComponentCatalog,
  DesignTemplatePromptContext,
  MergeProjectSpecResult,
  ProjectFlowResponse,
  ProjectSpecRequest,
  PageVariantOf,
  PageVariantsIndex,
  DesignConformanceSummary,
  ChatRequirementsDocRef,
  PageDesignedFrom,
} from '@open-design/contracts';
import {
  SPEC_VARIANT_AXIS_ID,
  VARIANT_COPY_OF_ATTRIBUTE,
  discoverPageStates,
  extractProjectSpecDraftArtifact,
  mergePageDesignedFrom,
  parseRequirementsPath,
  readPageDesignedFrom,
  readPageRequirementIds,
  isRequirementsMetaPath,
  isRequirementsVersionPath,
  requirementsRefReqId,
  variantCopyFile,
} from '@open-design/contracts';
import type { AnalyticsContext } from '../analytics.js';
import type { RunActor } from '../auth/principal.js';
import { setMessageHistoryVersionId } from '../db.js';
import {
  diffRunArtifacts,
  snapshotProjectArtifacts,
  snapshotProjectArtifactsAsync,
  type ArtifactSnapshot,
  type RunArtifactBaseline,
  type RunArtifactDiff,
} from '../run-artifact-fs.js';
import {
  runArtifactCountForRun,
  runDesignSystemCreatedForRun,
  runFilesWrittenForRun,
  runPreviewModuleCountForRun,
  runWrittenPathsForRun,
} from './run-lifecycle-analytics.js';
import {
  artifactOriginForRun,
  snapshotAiHtmlVersionsForRun,
} from '../run-html-version-snapshots.js';
import { chatArtifactCaptureResultProps } from '../chat-artifacts/telemetry.js';
import {
  captureRunChatArtifactSnapshots,
  type CaptureRunChatArtifactsReport,
} from '../chat-artifacts/run-capture.js';
import { freezeAndRenderChatArtifactCovers, type ChatArtifactCoverRenderer } from '../chat-artifacts/cover.js';
import type { ChatArtifactCaptureDeps } from '../chat-artifacts/capture.js';
import { setMessageArtifactHtmlVersionIds } from '../chat-artifacts/store.js';
import { annotateProjectHtmlFiles } from '../services/design-components/index.js';
import { designTemplatePromptContext, planDesignTemplateBasedOn } from '../services/design-templates/index.js';
import type { DesignTemplatePageLoader } from '../services/design-templates/loader.js';
import type { ProjectHistoryService } from '../services/project-history/index.js';
import { cssLocalRefs, htmlLocalRefs } from '../services/project-history/html-local-refs.js';
import type { ProjectSpecContext } from '../services/project-spec/index.js';
import type { DesignConformanceService } from '../services/design-conformance/index.js';
import type { OwnLineService } from '../services/gitlab/own-line.js';
import type { GitLabProjectRecord } from '../services/gitlab/clone.js';
import { isGitLabBacked, patchArtifactManifestMetadata, reconcileHtmlArtifactManifest } from '../projects.js';
import { reconstructAssistantText } from './run-artifacts.js';
import { associateRunProducedFiles } from './run-produced-files.js';
import { runOwnerIdentity } from './run-owner.js';
import type { ChatRun, ProjectMetadata } from './chat-run-records.js';

/** How long the run-finish path waits for the own-line push before emitting `end` without its verdict. */
export const RUN_PUSH_DIAGNOSTIC_WAIT_MS = 15_000;

/** The project row `startChatRun` resolved for the run (`getProject`), or null for a project-less run. */
export interface RunEndProjectRecord {
  id: string;
  metadata?: ProjectMetadata;
  designSystemId?: string | null;
}

/** H3: how the request's template resolved, reported as `design_template_unresolved` when not `resolved`. */
export interface RunEndDesignTemplateResolution {
  status: 'resolved' | 'no_design_system' | 'design_system_mismatch' | 'not_found';
  templateId: string;
  designSystemId: string | null;
}

/** The run-start authority a `project-document` merge must still hold at run end. */
export interface RunEndDesignAuthority {
  scope: unknown;
}

/** The subset of the run-start closure the hooks read. All fixed before the agent child starts. */
export interface RunEndHookInputs {
  /** The project cwd the run executed in (null for a project-less run). */
  cwd: string | null;
  /** The request's `currentPrompt` / `message`, in that order of preference for version provenance. */
  currentPrompt: unknown;
  message: unknown;
  /** The runtime definition: a `plain` stream carries the spec draft as a text artifact. */
  streamFormat: string | null | undefined;
  /** The request's `designTemplate` field, when the prompt composer did not resolve it (OD Next). */
  designTemplate: unknown;
  /** Document-first: the request's `requirementsDoc` (parsed); a `design` run records `designedFrom` on its pages. */
  requirementsDoc?: ChatRequirementsDocRef | null;
  projectRecord: RunEndProjectRecord | null;
  designSystemSelection: { id?: string | null; requestedId?: string | null } | null | undefined;
  designSystemComponentCatalog: DesignComponentCatalog | null | undefined;
  designTemplatePage: DesignTemplatePromptContext | null | undefined;
  designTemplateResolution: RunEndDesignTemplateResolution | null | undefined;
  designAuthority: RunEndDesignAuthority | null;
  strategyTaskAtStart: { taskExecutionId?: string | null; runs?: Array<{ runId?: string | null }> } | null | undefined;
}

/** The composition-root services the hooks call. `startChatRun` passes the daemon's singletons. */
export interface RunEndHookServices {
  db: Database.Database;
  projectsDir: string;
  runs: {
    emit(run: ChatRun, event: 'diagnostic', data: Record<string, unknown>): void;
    isTerminal(status: ChatRunStatus): boolean;
    persistState(run: ChatRun): void;
  };
  /** `AnalyticsService.capture`; the properties are the telemetry builder's object verbatim. */
  /** The hooks send `ChatArtifactCaptureResultProps`; the daemon's `AnalyticsService` declares the wider record, so both shapes are admitted. */
  analytics: { capture(args: { eventName: string; context: AnalyticsContext; appVersion: string; properties: ChatArtifactCaptureResultProps | Record<string, unknown>; insertId: string }): unknown } | null | undefined;
  getAppVersion: (() => string) | undefined;
  runArtifactBaselines: {
    peek(runId: string): RunArtifactBaseline | undefined;
    take(runId: string): RunArtifactBaseline | undefined;
  };
  strategyWriteEvidence: { finish(run: ChatRun): void };
  chatArtifacts: Pick<ChatArtifactCaptureDeps, 'blobs' | 'quota'>;
  /** Absent in a web-only daemon (no cover, no failure). */
  desktopArtifactExporter: ChatArtifactCoverRenderer | null;
  emitProjectEvent: (projectId: string, payload: ChatArtifactRefsChangedSsePayload) => void;
  loadDesignTemplatePage: DesignTemplatePageLoader;
  /** Document-first: the text a `design` run was given (null = the version no longer resolves). */
  loadRequirementsDesignedFrom?: (ctx: { projectId: string; metadata: unknown; actor: RunActor | null }, ref: ChatRequirementsDocRef) => Promise<PageDesignedFrom | null>;
  /** Requirement ids renumbered away on the run owner's line that a run must not write back (`reid`). */
  loadRetiredRequirementIds?: (ctx: { projectId: string; metadata: unknown; actor: RunActor | null }) => Promise<Set<string>>;
  /** Old id → new id for renumberings made after the run's conversation started (its prompt may name the old path). */
  loadRequirementRelocations?: (ctx: { projectId: string; metadata: unknown; actor: RunActor | null }, conversationId: string | null) => Promise<Map<string, { to: string; draftSha256: string | null }>>;
  projectSpecService: {
    revertUnmanagedWrites(ctx: ProjectSpecContext, input: { touchedPaths: readonly string[]; allow?: readonly string[]; alsoRevert?: ((rel: string) => boolean) | undefined }): Promise<{ reverted: string[]; unmanaged: string[] }>;
    refreshAfterRun(ctx: ProjectSpecContext): Promise<{ count: number; report: { newScreens: unknown[] } } | null>;
    mergeDraft(ctx: ProjectSpecContext, input: {
      request: ProjectSpecRequest;
      run: { id: string; agentId: string; startVersionId: string | null; assistantMessageId?: string | null; conversationId?: string | null };
      draftText?: string | null;
      migrateFrom?: string | null;
    }): Promise<MergeProjectSpecResult>;
    /** H5 D4: the spec screen's state machine for a page, and the write-back of `pageState` for an agent-built state. */
    stateMachineForFile?(ctx: ProjectSpecContext, file: string): Promise<{ screenId: string; stateMachine: { states: Array<{ id: string; pageState?: string | undefined }> } } | null>;
    patchSpecStates?(ctx: ProjectSpecContext, patches: Array<{ screenId: string; stateId: string; pageState?: string | null }>): Promise<unknown>;
  };
  acquireDesignRuntimeSourceAuthority: (projectId: string, actor: RunActor | null) => Promise<{ projectRoot: string; assertCurrent: () => Promise<void> }>;
  generationScope: (projectId: string, workspaceScope: undefined, actor: RunActor | null) => unknown;
  projectHistory: Pick<ProjectHistoryService, 'available' | 'list' | 'commitRun'>;
  projectFlowService: { status(ctx: { projectId: string; metadata: unknown; actor: RunActor | null }): Promise<ProjectFlowResponse> };
  gitlabProjectRecord: (projectId: string) => GitLabProjectRecord | null;
  gitlabOwnLine: Pick<OwnLineService, 'push'>;
  /** H5 V2: per-state conformance summaries after an agent added states; absent → states are recorded unchecked. */
  designConformance?: Pick<DesignConformanceService, 'checker' | 'designSystemIdFor'> | null;
}

export interface RunEndHookDeps extends RunEndHookServices, RunEndHookInputs {
  run: ChatRun;
}

export type RunArtifactOutcome = NonNullable<ChatRun['artifactOutcome']>;

/** Order of the success chain, as `startChatRun` calls it. Documentation, pinned by a test. */
export const runEndSuccessChainOrder = [
  'annotateDesignComponentsBeforeSuccess',
  'recordDesignTemplateBasedOnBeforeSuccess',
  'recordVariantStatesBeforeSuccess',
  'captureChatArtifactsBeforeSuccess',
  'snapshotAiHtmlVersionsBeforeSuccess',
  'mergeProjectSpecBeforeSuccess',
  'guardProjectSpecWritesBeforeSuccess',
  'commitRunVersionBeforeSuccess',
  'refreshProjectSpecOutdatedAfterCommit',
] as const;

export interface RunEndHooks {
  /** Consumes the run's filesystem baseline (once) into `run.artifactOutcome`; safe to call from the finalize chokepoint. */
  resolveRunArtifactOutcomeBeforeFinish(afterSnapshot?: ArtifactSnapshot): RunArtifactOutcome | null;
  resolveRunArtifactOutcomeBeforeFinishAsync(): Promise<RunArtifactOutcome | null>;
  annotateDesignComponentsBeforeSuccess(): Promise<void>;
  recordDesignTemplateBasedOnBeforeSuccess(): Promise<void>;
  /** H5 V2: did the page gain the states the run was asked for? Records them, checks them, reports the missing ones. */
  recordVariantStatesBeforeSuccess(): Promise<void>;
  captureChatArtifactsBeforeSuccess(): Promise<void>;
  /** The one hook that throws: `AiHtmlVersionSnapshotError` fails the run at the caller. */
  snapshotAiHtmlVersionsBeforeSuccess(): Promise<void>;
  mergeProjectSpecBeforeSuccess(): Promise<void>;
  guardProjectSpecWritesBeforeSuccess(): Promise<void>;
  commitRunVersionBeforeSuccess(): Promise<void>;
  refreshProjectSpecOutdatedAfterCommit(): Promise<void>;
}

const requirementDirIdOf = (rel: string): string | null => /^docs\/requirements\/([^/]+)\//u.exec(rel)?.[1] ?? null;

/**
 * Many requirements — a run of a conversation that predates a renumbering
 * (its frozen prompt names the old directory) wrote under an old id that no
 * requirement uses any more: those writes are copied into the renumbered
 * requirement, never over later work. The draft is copied only while the
 * target draft is still as the renumbering left it (`draftSha256`), any other
 * file only where none exists yet (or where it already holds the same bytes).
 * Nothing is lost: a write that would land on later work is KEPT beside the
 * target as `<name>.conflict-<runId><ext>` for the user to merge by hand
 * (`refused[].savedAs`). Version and metadata files never move. The old files
 * are put back by the caller's revert either way.
 */
export async function relocateRequirementWrites(projectRoot: string, touched: readonly string[], relocate: ReadonlyMap<string, { to: string; draftSha256: string | null }>, runId = 'run'): Promise<{ relocated: string[]; refused: Array<{ path: string; target: string; reason: 'target-edited' | 'target-exists'; savedAs: string | null }> }> {
  const relocated: string[] = [];
  const refused: Array<{ path: string; target: string; reason: 'target-edited' | 'target-exists'; savedAs: string | null }> = [];
  const safeRunId = runId.replace(/[^A-Za-z0-9_-]+/g, '').slice(0, 40) || 'run';
  const shaOf = async (abs: string): Promise<string | null> => {
    try { return createHash('sha256').update(await fs.promises.readFile(abs)).digest('hex'); } catch { return null; }
  };
  for (const rel of new Set(touched)) {
    const from = requirementDirIdOf(rel);
    const move = from ? relocate.get(from) : undefined;
    if (!from || !move || isRequirementsVersionPath(rel) || isRequirementsMetaPath(rel)) continue;
    try {
      const source = path.join(projectRoot, rel);
      const stats = await fs.promises.lstat(source);
      if (!stats.isFile()) continue;
      const target = `docs/requirements/${move.to}/${rel.slice(`docs/requirements/${from}/`.length)}`;
      const targetAbs = path.join(projectRoot, target);
      const isDraft = rel === `docs/requirements/${from}/requirements.md`;
      const [targetSha, sourceSha] = await Promise.all([shaOf(targetAbs), shaOf(source)]);
      if (targetSha !== null && targetSha === sourceSha) continue; // already there
      const safe = isDraft ? targetSha === null || (move.draftSha256 !== null && targetSha === move.draftSha256) : targetSha === null;
      if (!safe) {
        // Keep what the run wrote next to the target instead of dropping it.
        const ext = path.posix.extname(target);
        const savedAs = `${ext ? target.slice(0, -ext.length) : target}.conflict-${safeRunId}${ext}`;
        let saved: string | null = null;
        try {
          await fs.promises.mkdir(path.dirname(path.join(projectRoot, savedAs)), { recursive: true });
          await fs.promises.copyFile(source, path.join(projectRoot, savedAs));
          saved = savedAs;
        } catch { /* reported without a copy */ }
        refused.push({ path: rel, target, reason: isDraft ? 'target-edited' : 'target-exists', savedAs: saved });
        continue;
      }
      await fs.promises.mkdir(path.dirname(targetAbs), { recursive: true });
      await fs.promises.copyFile(source, targetAbs);
      relocated.push(target);
    } catch { /* nothing to move */ }
  }
  return { relocated, refused };
}

/**
 * Document-first — what a requirements run may NOT write, enforced at run end
 * (the prompt asks the same; this makes it hold): a `design` run never changes
 * any requirement's draft, and an `author` or `sync-from-pages` run for
 * requirement X writes only X's draft — never pages, never another
 * requirement's draft. Version and metadata files of every requirement are
 * protected for every run anyway (`requirements-doc/protected.ts`).
 */
export function requirementsRunWriteScope(ref: ChatRequirementsDocRef | null): ((rel: string) => boolean) | undefined {
  if (!ref) return undefined;
  const draftOf = (rel: string) => {
    const parsed = parseRequirementsPath(rel);
    return parsed?.kind === 'draft' ? parsed.reqId : null;
  };
  if (ref.mode === 'design') return (rel) => draftOf(rel) !== null;
  const own = requirementsRefReqId(ref);
  return (rel) => /\.html?$/i.test(rel) || (draftOf(rel) !== null && draftOf(rel) !== own);
}

const isInsideProject = (rel: string): boolean =>
  rel.length > 0 && rel !== '..' && !rel.startsWith('../') && !path.isAbsolute(rel);

/**
 * Relativizes agent-reported absolute paths against the project root. The
 * agent reports paths from its own cwd, which on macOS/containers is the
 * realpath (`/private/var/…`) while the daemon holds the symlinked spelling;
 * so both spellings are tried.
 */
const relativizer = (projectRoot: string, projectRootReal: string) => (absolute: string): string => {
  const direct = path.relative(projectRoot, absolute).replaceAll('\\', '/');
  if (isInsideProject(direct)) return direct;
  return path.relative(projectRootReal, absolute).replaceAll('\\', '/');
};

const isVariantsIndex = (value: unknown): value is PageVariantsIndex =>
  Boolean(value) && typeof value === 'object' && (value as { version?: unknown }).version === 1 && Array.isArray((value as { states?: unknown }).states);

const errorMessage = (err: unknown): string => (err instanceof Error ? err.message : String(err));
const errorCode = (err: unknown): string | null =>
  typeof (err as { code?: unknown } | null)?.code === 'string' ? (err as { code: string }).code : null;

export function createRunEndHooks(deps: RunEndHookDeps): RunEndHooks {
  const { run, db, runs, projectRecord } = deps;

  /** Emits on the run's own event stream; a run already finalized may refuse, which is not an error here. */
  const emitDiagnostic = (data: Record<string, unknown>): void => {
    try {
      runs.emit(run, 'diagnostic', data);
    } catch (err) {
      // The run is already finalized (a late hook after a direct cancel): the
      // event stream is closed, so the daemon log is the last place left.
      console.warn(`[run-end-hooks] run ${run.id}: diagnostic ${String(data.type)} not emitted (${errorMessage(err)})`, data);
    }
  };

  const latestRunPromptForHtmlVersionSnapshot = (): { prompt: string | null; promptSource?: 'message' } => {
    if (run.conversationId) {
      try {
        const row = db.prepare(
          `SELECT content
             FROM messages
            WHERE conversation_id = ?
              AND role = 'user'
              AND LENGTH(TRIM(content)) > 0
            ORDER BY COALESCE(ended_at, started_at, created_at, 0) DESC,
                     position DESC
            LIMIT 1`,
        ).get(run.conversationId) as { content?: unknown } | undefined;
        if (typeof row?.content === 'string' && row.content.trim()) {
          return { prompt: row.content.trim(), promptSource: 'message' };
        }
      } catch (err) {
        // Version prompt provenance is best-effort: the request text below stands in.
        emitDiagnostic({ type: 'version_prompt_lookup_failed', message: errorMessage(err) });
      }
    }
    const requestPrompt =
      typeof deps.currentPrompt === 'string' && deps.currentPrompt.trim()
        ? deps.currentPrompt.trim()
        : typeof deps.message === 'string' && deps.message.trim()
          ? deps.message.trim()
          : null;
    return requestPrompt ? { prompt: requestPrompt, promptSource: 'message' } : { prompt: null };
  };

  const resolveRunArtifactOutcomeBeforeFinish = (afterSnapshot?: ArtifactSnapshot): RunArtifactOutcome | null => {
    if (!run?.id) return null;
    if (run.artifactOutcome) return run.artifactOutcome;

    const artifactBaseline = deps.runArtifactBaselines.take(run.id);
    const fallbackOutcome = (): RunArtifactOutcome => ({
      artifactCount: runArtifactCountForRun(run),
      designSystemCreated: runDesignSystemCreatedForRun(run),
      previewModuleCount: runPreviewModuleCountForRun(run),
      filesWritten: runFilesWrittenForRun(run),
      filesWrittenSource: 'tool_stream',
      filesWrittenUnknown: true,
    });
    let outcome: RunArtifactOutcome;
    if (artifactBaseline?.contended) run.artifactBaselineContended = true;
    if (!artifactBaseline || artifactBaseline.contended) {
      outcome = fallbackOutcome();
    } else {
      try {
        const diff = diffRunArtifacts(
          artifactBaseline.before,
          afterSnapshot ?? snapshotProjectArtifacts(artifactBaseline.cwd),
        );
        outcome = {
          artifactCount: diff.touched,
          artifactsCreated: diff.created,
          artifactsModified: diff.modified,
          designSystemCreated: diff.designSystemCreated,
          previewModuleCount: diff.previewModuleCount,
          filesWritten: diff.filesWritten,
          filesWrittenSource: 'filesystem',
          filesWrittenUnknown: diff.filesWrittenUnknown === true,
          projectRoot: artifactBaseline.cwd,
          diff,
        };
        run.artifactPaths = diff.touchedPaths
          .map((filePath) => path.relative(artifactBaseline.cwd, filePath))
          .map((filePath) => filePath.replaceAll('\\', '/'))
          .filter((filePath) =>
            filePath.length > 0 &&
            filePath !== '..' &&
            !filePath.startsWith('../') &&
            !path.isAbsolute(filePath),
          );
      } catch (err) {
        // The tool-stream counts stand in; `filesWrittenUnknown: true` says so.
        emitDiagnostic({ type: 'artifact_diff_failed', message: errorMessage(err) });
        outcome = fallbackOutcome();
      }
    }
    run.artifactCount = outcome.artifactCount;
    run.artifactOutcome = outcome;
    deps.strategyWriteEvidence.finish(run);
    return outcome;
  };

  const resolveRunArtifactOutcomeBeforeFinishAsync = async (): Promise<RunArtifactOutcome | null> => {
    if (!run?.id || run.artifactOutcome) return resolveRunArtifactOutcomeBeforeFinish();
    const artifactBaseline = deps.runArtifactBaselines.peek(run.id);
    if (!artifactBaseline || artifactBaseline.contended) {
      return resolveRunArtifactOutcomeBeforeFinish();
    }
    // Keep the baseline registered until the async read completes. A direct
    // cancellation may finalize synchronously in the meantime; the resolver
    // below then observes run.artifactOutcome and discards this late result.
    const afterSnapshot = await snapshotProjectArtifactsAsync(artifactBaseline.cwd);
    return resolveRunArtifactOutcomeBeforeFinish(afterSnapshot);
  };

  /** The run's touched paths relative to the project root (both spellings), from a resolved outcome. */
  const touchedRelPaths = async (outcome: RunArtifactOutcome & { projectRoot: string; diff: RunArtifactDiff }) => {
    const projectRoot = outcome.projectRoot;
    const projectRootReal = await fs.promises.realpath(projectRoot).catch(() => projectRoot);
    const toRel = relativizer(projectRoot, projectRootReal);
    return { projectRoot, toRel };
  };

  // Design §10.3. The properties object is the builder's return value
  // VERBATIM — nothing is spread in or added here, so what the builder's own
  // tests assert on is exactly what reaches the sink.
  const emitChatArtifactCaptureTelemetry = (
    captureRun: { id: string; projectId?: string | null; analyticsContext?: AnalyticsContext | null },
    report: CaptureRunChatArtifactsReport,
  ): void => {
    try {
      const context = captureRun.analyticsContext ?? null;
      if (!context || !captureRun.projectId || !deps.analytics?.capture) return;
      const properties = chatArtifactCaptureResultProps({
        projectId: captureRun.projectId,
        runId: captureRun.id,
        report,
      });
      if (!properties) return;
      void deps.analytics.capture({
        eventName: 'chat_artifact_capture_result',
        context,
        appVersion: deps.getAppVersion?.() ?? 'unknown',
        properties,
        insertId: `chat_artifact_capture_result:${captureRun.id}`,
      });
    } catch (err) {
      // Telemetry never changes the turn's outcome.
      emitDiagnostic({ type: 'chat_artifact_telemetry_failed', message: errorMessage(err) });
    }
  };

  // Freeze this turn's artifact evidence while the daemon still owns the
  // moment: at the terminal chokepoint, BEFORE the terminal SSE frame goes
  // out and before any client can see the message as done. A snapshot taken
  // after that races the next turn's overwrite, which is exactly the bug this
  // exists to close. Never throws — a failed capture degrades one card, it
  // does not fail the run.
  const captureChatArtifactsBeforeSuccess = async (): Promise<void> => {
    try {
      if (!run?.projectId || !run.assistantMessageId) return;
      const outcome = await resolveRunArtifactOutcomeBeforeFinishAsync();
      const touchedPaths = Array.isArray(outcome?.diff?.touchedPaths)
        ? outcome.diff.touchedPaths
        : [];
      if (!outcome?.projectRoot || touchedPaths.length === 0) return;
      // Attach the turn's deliverable to the turn, before anything else here
      // can fail. `produced_files_json` otherwise has exactly one writer — a
      // closure inside the browser's `ProjectView` — so a run whose viewer
      // navigated away finishes with its artifacts orphaned, and the client's
      // own repair window has closed by the time the user returns
      // (OPEND-2598 / OPEND-2608). This only fills a column that is still
      // NULL, so the client's list stays authoritative when it does arrive.
      // Its own try: a produced-file miss must not cost the snapshot capture
      // below, and vice versa.
      try {
        await associateRunProducedFiles(db, {
          messageId: run.assistantMessageId,
          projectRoot: outcome.projectRoot,
          touchedPaths,
        });
      } catch (err) {
        console.warn('[chat-artifacts] produced-file association failed', err);
        emitDiagnostic({ type: 'chat_artifact_produced_files_failed', message: errorMessage(err) });
      }
      const captureDeps: ChatArtifactCaptureDeps = { db, blobs: deps.chatArtifacts.blobs, ...(deps.chatArtifacts.quota ? { quota: deps.chatArtifacts.quota } : {}) };
      const captured = await captureRunChatArtifactSnapshots(captureDeps, {
        projectId: run.projectId,
        projectRoot: outcome.projectRoot,
        messageId: run.assistantMessageId,
        runId: run.id,
        touchedPaths,
      });
      emitChatArtifactCaptureTelemetry(run, captured);
      // Same chokepoint, same reason (spec §6.3). The image path above froze
      // BYTES here; this freezes the HTML card's RENDERER INPUT here, so the
      // cover render that follows can take its seconds without the file it is
      // drawing being allowed to change underneath it. Only the freeze is
      // awaited — the render deliberately outlives the turn.
      await freezeAndRenderChatArtifactCovers(captureDeps, {
        projectRoot: outcome.projectRoot,
        rows: captured.rows,
        renderer: deps.desktopArtifactExporter,
        /*
         * The cover outlives the turn by design, so it lands into a message
         * the client already filed as done — after the single post-run
         * re-read (`ProjectView.scheduleConversationMessageRefresh`, 150ms)
         * has been and gone. Without this nudge the card keeps the
         * live-iframe degrade branch until a full reload, which is the
         * regression spec line 505 exists to forbid.
         *
         * Thin on purpose: it names the stale message and nothing else, so
         * `listMessages` stays the only thing that decides what a ref is.
         */
        onRefsChanged: (row) => {
          if (!run.projectId || !run.conversationId) return;
          deps.emitProjectEvent(run.projectId, {
            type: 'chat-artifact-refs-changed',
            projectId: run.projectId,
            conversationId: run.conversationId,
            messageId: row.messageId,
            at: Date.now(),
          });
        },
      });
    } catch (err) {
      console.warn('[chat-artifacts] run terminal capture failed', err);
      emitDiagnostic({ type: 'chat_artifact_capture_failed', message: errorMessage(err) });
    }
  };

  // H2 component annotations, run-end fallback: the prompt asked for
  // `data-od-component` on every design-system component root; whatever the
  // model left unmarked is backfilled here from the same catalog, BEFORE the
  // artifact captures and version snapshots read the files, so the recorded
  // version and the working copy agree. Best effort: never fails the run.
  const annotateDesignComponentsBeforeSuccess = async (): Promise<void> => {
    try {
      const catalog = deps.designSystemComponentCatalog ?? null;
      if (!run?.projectId || !deps.designSystemSelection?.id || !catalog) return;
      if (run.resolve || projectRecord?.metadata?.intent === 'web-clone') return;
      // An imported folder is the user's own source tree; never write
      // attributes into it behind their back.
      if (projectRecord?.metadata?.importedFrom === 'folder') return;
      const outcome = await resolveRunArtifactOutcomeBeforeFinishAsync();
      if (!outcome?.diff || !outcome.projectRoot || run.artifactBaselineContended === true) return;
      const { projectRoot, toRel } = await touchedRelPaths({ ...outcome, projectRoot: outcome.projectRoot, diff: outcome.diff });
      const relPaths = [...outcome.diff.touchedPaths, ...outcome.diff.contentTouchedPaths]
        .map(toRel)
        .filter((rel) => rel.length > 0 && !rel.startsWith('..') && !path.isAbsolute(rel));
      const skipped: Array<{ path: string; message: string }> = [];
      const result = await annotateProjectHtmlFiles({
        projectRoot,
        relPaths,
        catalog,
        onError: (relPath, error) => {
          skipped.push({ path: relPath, message: errorMessage(error) });
        },
      });
      if (result.written.length > 0 || skipped.length > 0) {
        emitDiagnostic({
          type: 'design_components_annotated',
          files: result.written,
          added: result.added,
          ...(skipped.length > 0 ? { skipped } : {}),
        });
      }
    } catch (err) {
      // Never fails the run, but never silent either: the run's own event
      // stream carries the failure so a test (and a user) can see it.
      console.warn('[design-components] run-end annotate failed', err);
      emitDiagnostic({ type: 'design_components_annotate_failed', message: errorMessage(err) });
    }
  };

  // H3 — record which template page the run's pages follow. Reads the
  // template resolved at prompt time (`composeDaemonSystemPrompt`), or, on
  // the OD Next path whose prompt is composed later by the bundle service,
  // re-resolves the request's template against the run's design system.
  const recordTemplateBasedOn = async (): Promise<void> => {
    try {
      if (!run?.projectId) return;
      let context = deps.designTemplatePage ?? null;
      let resolution = deps.designTemplateResolution ?? null;
      const designTemplate = deps.designTemplate && typeof deps.designTemplate === 'object'
        ? (deps.designTemplate as { templateId?: unknown; designSystemId?: unknown })
        : null;
      const requestedTemplateId = typeof designTemplate?.templateId === 'string' ? designTemplate.templateId.trim() : '';
      if (!context && requestedTemplateId && !resolution) {
        const dsId = deps.designSystemSelection?.id ?? deps.designSystemSelection?.requestedId ?? null;
        const requestedDs =
          typeof designTemplate?.designSystemId === 'string' && designTemplate.designSystemId.trim()
            ? designTemplate.designSystemId.trim()
            : dsId;
        if (!dsId) {
          resolution = { status: 'no_design_system', templateId: requestedTemplateId, designSystemId: requestedDs };
        } else if (requestedDs !== dsId) {
          resolution = { status: 'design_system_mismatch', templateId: requestedTemplateId, designSystemId: requestedDs };
        } else {
          // Same partition the run itself resolved its design system in.
          const detail = await deps.loadDesignTemplatePage(dsId, requestedTemplateId, projectRecord ?? null, run.actor ?? null);
          if (detail) {
            context = designTemplatePromptContext(dsId, detail);
            resolution = { status: 'resolved', templateId: detail.template.id, designSystemId: dsId };
          } else {
            resolution = { status: 'not_found', templateId: requestedTemplateId, designSystemId: dsId };
          }
        }
      }
      if (resolution && resolution.status !== 'resolved') {
        emitDiagnostic({ type: 'design_template_unresolved', ...resolution });
      }
      if (!context) return;
      if (run.resolve || projectRecord?.metadata?.intent === 'web-clone') return;
      // Imported-folder projects are NOT skipped here, on purpose: unlike the
      // H2 attribute backfill this writes only the `.artifact.json` sidecar
      // (daemon-owned metadata beside the page), the same thing the H1
      // conformance cache already writes for those projects.
      const outcome = await resolveRunArtifactOutcomeBeforeFinishAsync();
      if (!outcome?.diff || !outcome.projectRoot || run.artifactBaselineContended === true) return;
      const { projectRoot, toRel } = await touchedRelPaths({ ...outcome, projectRoot: outcome.projectRoot, diff: outcome.diff });
      const relPaths = Array.from(new Set(
        [...outcome.diff.touchedPaths, ...outcome.diff.contentTouchedPaths]
          .map(toRel)
          .filter((rel) => /\.html?$/i.test(rel) && rel.length > 0 && !rel.startsWith('..') && !path.isAbsolute(rel))
          .filter((rel) => !rel.split('/').some((segment) => segment.startsWith('.'))),
      ));
      const files: Array<{ relPath: string; html: string }> = [];
      const skipped: Array<{ path: string; message: string }> = [];
      for (const relPath of relPaths) {
        try {
          const stats = await fs.promises.lstat(path.join(projectRoot, relPath));
          if (!stats.isFile()) continue;
          files.push({ relPath, html: await fs.promises.readFile(path.join(projectRoot, relPath), 'utf8') });
        } catch (err) {
          // A file the run deleted or moved is not a page to attribute; any
          // other read failure is reported with the pages it cost.
          if (errorCode(err) === 'ENOENT' || errorCode(err) === 'ENOTDIR') continue;
          skipped.push({ path: relPath, message: errorMessage(err) });
        }
      }
      const plan = planDesignTemplateBasedOn({ files, context, runId: run.id, now: () => new Date() });
      const written: Array<{ path: string; missingRegions: unknown }> = [];
      for (const entry of plan) {
        try {
          const result = await patchArtifactManifestMetadata(
            deps.projectsDir,
            run.projectId,
            entry.relPath,
            { basedOn: entry.basedOn },
            projectRecord?.metadata ?? undefined,
            { actor: runOwnerIdentity(run) },
          );
          if (result) written.push({ path: entry.relPath, missingRegions: entry.missingRegions });
          else skipped.push({ path: entry.relPath, message: 'sidecar not written' });
        } catch (err) {
          skipped.push({ path: entry.relPath, message: errorMessage(err) });
        }
      }
      emitDiagnostic({
        type: 'design_template_based_on_recorded',
        designSystemId: context.designSystemId,
        templateId: context.template.id,
        files: written,
        ...(skipped.length > 0 ? { skipped } : {}),
      });
    } catch (err) {
      console.warn('[design-templates] run-end based-on failed', err);
      emitDiagnostic({ type: 'design_template_based_on_failed', message: errorMessage(err) });
    }
  };

  // Document-first — a design run started from the requirements document
  // records which version (or the unconfirmed draft) each page it wrote was
  // designed from, in the page's sidecar like H3 `basedOn`. The source is
  // re-resolved here: a confirmed version is immutable, so this is the text the
  // prompt carried; for a draft it is the draft as the run ends.
  const recordRequirementsDesignedFrom = async (): Promise<void> => {
    try {
      const ref = deps.requirementsDoc ?? null;
      if (!run?.projectId || !ref || ref.mode !== 'design') return;
      if (run.resolve || projectRecord?.metadata?.teamMirrorRevokedAt) return;
      // The text the run was GIVEN, fixed when it was created (routes/runs.ts). Only a run
      // created before that snapshot existed falls back to re-reading the source here.
      let snapshot = readPageDesignedFrom(run.requirementsDesignedFrom);
      if (!snapshot && deps.loadRequirementsDesignedFrom) {
        snapshot = await deps.loadRequirementsDesignedFrom({ projectId: run.projectId, metadata: projectRecord?.metadata ?? null, actor: (run.actor as RunActor | null | undefined) ?? null }, ref);
      }
      if (!snapshot) {
        emitDiagnostic({ type: 'requirements_designed_from_unresolved', ref });
        return;
      }
      const outcome = await resolveRunArtifactOutcomeBeforeFinishAsync();
      if (!outcome?.diff || !outcome.projectRoot || run.artifactBaselineContended === true) return;
      const { toRel } = await touchedRelPaths({ ...outcome, projectRoot: outcome.projectRoot, diff: outcome.diff });
      const relPaths = Array.from(new Set(
        [...outcome.diff.touchedPaths, ...outcome.diff.contentTouchedPaths]
          .map(toRel)
          .filter((rel) => /\.html?$/i.test(rel) && isInsideProject(rel))
          .filter((rel) => !rel.split('/').some((segment) => segment.startsWith('.'))),
      ));
      // One entry per requirement the run was designed from; a page's links to OTHER requirements are kept
      // (merged under the sidecar lock).
      const at = new Date().toISOString();
      const sources = Object.values(snapshot.requirements).map((source) => ({ ...source, at, runId: run.id }));
      const written: string[] = [];
      const skipped: Array<{ path: string; message: string }> = [];
      for (const relPath of relPaths) {
        try {
          const stats = await fs.promises.lstat(path.join(outcome.projectRoot, relPath));
          if (!stats.isFile()) continue;
          // Several requirements: link the page only to those it declares (`<meta name="od-requirements">`);
          // a page that declares nothing is linked to all of them, marked `assumed`.
          let pageSources = sources;
          if (sources.length > 1) {
            const declared = stats.size <= 4 * 1024 * 1024 ? readPageRequirementIds(await fs.promises.readFile(path.join(outcome.projectRoot, relPath), 'utf8')) : null;
            pageSources = declared === null
              ? sources.map((source) => ({ ...source, assumed: true as const }))
              : sources.filter((source) => declared.includes(source.reqId));
            if (pageSources.length === 0) { skipped.push({ path: relPath, message: 'declares none of the requirements this run was designed from' }); continue; }
          }
          const result = await patchArtifactManifestMetadata(deps.projectsDir, run.projectId, relPath, (existing: Record<string, unknown>) => ({ designedFrom: mergePageDesignedFrom(existing.designedFrom, pageSources) }), projectRecord?.metadata ?? undefined, { actor: runOwnerIdentity(run) });
          if (result) written.push(relPath);
          else skipped.push({ path: relPath, message: 'sidecar not written' });
        } catch (err) {
          if (errorCode(err) === 'ENOENT' || errorCode(err) === 'ENOTDIR') continue;
          skipped.push({ path: relPath, message: errorMessage(err) });
        }
      }
      emitDiagnostic({ type: 'requirements_designed_from_recorded', requirements: sources.map((s) => ({ reqId: s.reqId, docVersion: s.docVersion, scope: s.scope })), files: written, ...(skipped.length > 0 ? { skipped } : {}) });
    } catch (err) {
      console.warn('[requirements-doc] run-end designed-from failed', err);
      emitDiagnostic({ type: 'requirements_designed_from_failed', message: errorMessage(err) });
    }
  };

  /** H3 template `basedOn`, then the document-first `designedFrom` (same sidecar, same moment in the chain). */
  const recordDesignTemplateBasedOnBeforeSuccess = async (): Promise<void> => {
    await recordTemplateBasedOn();
    await recordRequirementsDesignedFrom();
  };

  // H5 V2 — the other half of the page-states contract. The prompt asked for
  // named states; this reads the page back and records what actually exists:
  // `add-state` → the states the page now declares (`discoverPageStates`),
  // `copy-page` → the copies under `<page>.variants/`. Each found state goes
  // into the page's sidecar index (`source: 'agent'`) with a conformance
  // summary when the project has a design system; each requested state the
  // page still lacks is reported as `variant_state_missing`. Never fails the run.
  const recordVariantStatesBeforeSuccess = async (): Promise<void> => {
    const request = run.variantExpansion;
    if (!request || !run.projectId) return;
    try {
      const outcome = await resolveRunArtifactOutcomeBeforeFinishAsync();
      const projectRoot = outcome?.projectRoot ?? deps.cwd;
      if (!projectRoot) return;
      const readPage = async (relPath: string): Promise<string | null> => {
        try {
          const stats = await fs.promises.lstat(path.join(projectRoot, relPath));
          if (!stats.isFile()) return null;
          return await fs.promises.readFile(path.join(projectRoot, relPath), 'utf8');
        } catch (err) {
          if (errorCode(err) === 'ENOENT' || errorCode(err) === 'ENOTDIR') return null;
          throw err;
        }
      };
      const at = new Date().toISOString();
      const actor = runOwnerIdentity(run);
      const project = { id: run.projectId, designSystemId: projectRecord?.designSystemId ?? null, metadata: projectRecord?.metadata ?? null };
      const designSystemId = deps.designConformance?.designSystemIdFor(project) ?? null;
      // The design system is loaded and prepared ONCE for the run; every
      // document below is checked with the same checker.
      let checkHtml: ((input: { html: string; file?: string }) => { summary: DesignConformanceSummary }) | null = null;
      if (designSystemId && deps.designConformance) {
        try {
          checkHtml = await deps.designConformance.checker(designSystemId, project, actor);
        } catch (err) {
          emitDiagnostic({ type: 'variant_state_check_failed', file: request.file, message: errorMessage(err) });
        }
      }
      const summarize = (html: string, file: string, state: string): DesignConformanceSummary | null => {
        if (!checkHtml) return null;
        try {
          return checkHtml({ html, file }).summary;
        } catch (err) {
          emitDiagnostic({ type: 'variant_state_check_failed', file: request.file, state, message: errorMessage(err) });
          return null;
        }
      };

      const found: Array<{ state: string; label: string; axes: Record<string, string>; file?: string; html: string }> = [];
      const missing: string[] = [];
      if (request.mode === 'add-state') {
        const html = await readPage(request.file);
        const declared = new Set(html ? discoverPageStates(html) : []);
        for (const entry of request.states) {
          if (html && declared.has(entry.state)) found.push({ ...entry, html });
          else missing.push(entry.state);
        }
      } else {
        for (const entry of request.states) {
          const copyPath = variantCopyFile(request.file, entry.state);
          const html = await readPage(copyPath);
          // The marker is what attributes the copy; a copy the agent wrote
          // without it is still the state's copy when it sits at the agreed path.
          if (html) found.push({ ...entry, file: copyPath, html });
          else missing.push(entry.state);
        }
      }
      for (const state of missing) emitDiagnostic({ type: 'variant_state_missing', file: request.file, mode: request.mode, state });
      if (found.length === 0) return;

      const manifest = await reconcileHtmlArtifactManifest(deps.projectsDir, run.projectId, request.file, projectRecord?.metadata ?? undefined, { actor }) as { metadata?: Record<string, unknown> } | null;
      const previous = isVariantsIndex(manifest?.metadata?.variants) ? manifest!.metadata!.variants : null;
      // add-state: the branches are JavaScript, so the static page is ONE
      // document — checked once, recorded on every state as a page-level
      // result. copy-page: each copy is its own document and gets its own.
      const pageSummary = request.mode === 'add-state' && found[0] ? summarize(found[0].html, request.file, found[0].state) : null;
      const recorded: PageVariantsIndex['states'] = found.map((entry) => {
        const conformance = request.mode === 'add-state' ? pageSummary : summarize(entry.html, entry.file!, entry.state);
        return {
          state: entry.state, label: entry.label, axes: entry.axes, source: 'agent' as const, at, runId: run.id,
          ...(conformance ? { conformance, conformanceScope: request.mode === 'add-state' ? 'page' as const : 'copy' as const, checkedAt: at } : {}),
        };
      });
      const foundStates = new Set(found.map((entry) => entry.state));
      const copies = request.mode === 'copy-page'
        ? [...(previous?.copies ?? []).filter((copy) => !foundStates.has(copy.state)), ...found.map((entry) => ({ state: entry.state, file: entry.file! }))]
        : previous?.copies;
      const nextIndex: PageVariantsIndex = {
        version: 1,
        states: [...(previous?.states ?? []).filter((entry) => !foundStates.has(entry.state)), ...recorded],
        ...(copies && copies.length > 0 ? { copies } : {}),
        ...(previous?.manualAxes ? { manualAxes: previous.manualAxes } : {}),
      };
      await patchArtifactManifestMetadata(deps.projectsDir, run.projectId, request.file, { variants: nextIndex }, projectRecord?.metadata ?? undefined, { actor });
      if (request.mode === 'copy-page') {
        for (const entry of found) {
          const variantOf: PageVariantOf = { version: 1, file: request.file, state: entry.state, axes: entry.axes, at, runId: run.id };
          await patchArtifactManifestMetadata(deps.projectsDir, run.projectId, entry.file!, { variantOf }, projectRecord?.metadata ?? undefined, { actor });
        }
      }
      // D4: an agent-built state that stands for a spec state (`axes.spec` is
      // the spec state id) records itself on that spec state. Best effort.
      const specMapped: string[] = [];
      if (deps.projectSpecService.stateMachineForFile && deps.projectSpecService.patchSpecStates) {
        const specCtx = projectSpecRunContext(run.projectId);
        const machine = await deps.projectSpecService.stateMachineForFile(specCtx, request.file).catch(() => null);
        const patches: Array<{ screenId: string; stateId: string; pageState: string }> = [];
        for (const entry of machine ? found : []) {
          const specId = entry.axes[SPEC_VARIANT_AXIS_ID];
          const spec = specId ? machine!.stateMachine.states.find((state) => state.id === specId) : undefined;
          if (!spec || spec.pageState === entry.state) continue;
          patches.push({ screenId: machine!.screenId, stateId: spec.id, pageState: entry.state });
        }
        if (patches.length > 0) {
          try {
            // One spec write for the run's states.
            await deps.projectSpecService.patchSpecStates(specCtx, patches);
            specMapped.push(...patches.map((patch) => patch.stateId));
          } catch (err) {
            // A spec run merging at the same moment makes the write stale (CAS); the states are still recorded on the page.
            emitDiagnostic({ type: 'variant_spec_state_not_recorded', file: request.file, specStateIds: patches.map((patch) => patch.stateId), message: errorMessage(err) });
          }
        }
      }
      emitDiagnostic({
        type: 'variant_states_recorded',
        file: request.file,
        mode: request.mode,
        states: recorded.map((entry) => entry.state),
        ...(specMapped.length > 0 ? { specStates: specMapped } : {}),
        ...(missing.length > 0 ? { missing } : {}),
        ...(request.mode === 'copy-page' ? { copies: found.map((entry) => entry.file) } : {}),
        checked: designSystemId !== null,
        unmarkedCopies: request.mode === 'copy-page' ? found.filter((entry) => !entry.html.includes(VARIANT_COPY_OF_ATTRIBUTE)).map((entry) => entry.state) : [],
      });
    } catch (err) {
      console.warn('[variant-expansion] run-end states failed', err);
      emitDiagnostic({ type: 'variant_states_failed', file: request.file, message: errorMessage(err) });
    }
  };

  const snapshotAiHtmlVersionsBeforeSuccess = async (): Promise<void> => {
    const origin = artifactOriginForRun({
      runId: run.id,
      externalPluginAnalytics: run.externalPluginAnalytics ?? null,
    });
    if (origin) {
      // A successful Plugin run starts pessimistically. Only the exact
      // versions returned by the snapshot writer may promote it to matched.
      run.artifactOriginStatus = 'missing_version';
      run.artifactVersionId = undefined;
    }
    const outcome = await resolveRunArtifactOutcomeBeforeFinishAsync();
    if (!outcome?.diff || !outcome.projectRoot || !run.projectId) return;
    const promptInfo = latestRunPromptForHtmlVersionSnapshot();
    const result = await snapshotAiHtmlVersionsForRun({
      projectsRoot: deps.projectsDir,
      projectId: run.projectId,
      projectRoot: outcome.projectRoot,
      diff: outcome.diff,
      prompt: promptInfo.prompt,
      ...(promptInfo.promptSource ? { promptSource: promptInfo.promptSource } : {}),
      ...(origin ? { origin } : {}),
      metadata: projectRecord?.metadata,
    });
    // §3.2 lineage, backfilled rather than reordered: the chat-artifact refs
    // were written a few lines above, before these versions existed. Never
    // allowed to fail the run — a card without lineage is still a card.
    if (run.assistantMessageId && result.snapshots.length > 0) {
      try {
        setMessageArtifactHtmlVersionIds(
          db,
          run.assistantMessageId,
          new Map(result.snapshots.map(({ fileName, version }) => [fileName, version.id])),
        );
      } catch (err) {
        console.warn('[chat-artifacts] html version lineage backfill failed', err);
        emitDiagnostic({ type: 'chat_artifact_lineage_failed', message: errorMessage(err) });
      }
    }
    if (origin) {
      const matching = result.snapshots.filter(({ version }) =>
        version.origin?.entrySurface === origin.entrySurface
        && version.origin.externalPluginId === origin.externalPluginId
        && version.origin.pluginWorkflowId === origin.pluginWorkflowId
        && version.origin.runId === origin.runId,
      );
      if (matching.length > 0) {
        run.artifactOriginStatus = 'matched';
        const configuredEntry =
          typeof projectRecord?.metadata?.entryFile === 'string'
            ? projectRecord.metadata.entryFile.replaceAll('\\', '/')
            : null;
        const selected =
          (configuredEntry
            ? matching.find(({ fileName }) => fileName === configuredEntry)
            : undefined)
          ?? (matching.length === 1 ? matching[0] : undefined);
        run.artifactVersionId = selected?.version.id;
      }
    }
  };

  // F13e H1/H2 — one project version per successful physical run, recorded
  // after the HTML snapshot AND the deliverable check (both may still
  // fail the run) and before the terminal frame. Never throws: a git failure
  // becomes a `diagnostic` and the run still ends `succeeded`.
  const withRenderDependencies = async (root: string, rels: string[]): Promise<string[]> => {
    const out = new Set(rels);
    const readText = async (rel: string): Promise<string | null> => {
      try {
        const abs = path.join(root, rel);
        const st = await fs.promises.stat(abs);
        if (!st.isFile() || st.size > 2 * 1024 * 1024) return null;
        return await fs.promises.readFile(abs, 'utf8');
      } catch { return null; }
    };
    const exists = async (rel: string) => { try { return (await fs.promises.stat(path.join(root, rel))).isFile(); } catch { return false; } };
    for (const page of rels.filter((r) => /\.html?$/i.test(r))) {
      const html = await readText(page);
      if (html === null) continue;
      for (const dep of htmlLocalRefs(page, html)) {
        if (out.has(dep) || !(await exists(dep))) continue;
        out.add(dep);
        if (/\.css$/i.test(dep)) {
          const css = await readText(dep);
          if (css !== null) for (const nested of cssLocalRefs(dep, css)) if (!out.has(nested) && (await exists(nested))) out.add(nested);
        }
      }
    }
    return [...out];
  };

  // H4: the run context the requirement-spec service works in.
  const projectSpecRunContext = (projectId: string): ProjectSpecContext => ({
    projectId,
    metadata: projectRecord?.metadata ?? null,
    actor: run.actor ?? null,
    workspace: run.workspaceScope?.workspaceId
      ? { workspaceId: run.workspaceScope.workspaceId, workspaceMemberId: run.workspaceScope.workspaceMemberId ?? '' }
      : null,
  });

  /**
   * H4 agent write filter: the model may only write `od-spec/draft.json`; a
   * spec.json (or the HTML of an existing spec) it wrote directly is put back
   * before the version is recorded. Paths a merge of this run wrote are exempt.
   * Runs on the failed path too; idempotent.
   */
  let projectSpecWritesGuarded = false;
  const guardProjectSpecWritesBeforeSuccess = async (): Promise<void> => {
    try {
      if (projectSpecWritesGuarded) return;
      projectSpecWritesGuarded = true;
      if (!run?.projectId || !projectRecord || run.resolve) return;
      if (projectRecord.metadata?.teamMirrorRevokedAt) return;
      const outcome = await resolveRunArtifactOutcomeBeforeFinishAsync();
      if (!outcome?.diff || !outcome.projectRoot) return;
      const { toRel } = await touchedRelPaths({ ...outcome, projectRoot: outcome.projectRoot, diff: outcome.diff });
      const touched = [
        ...runWrittenPathsForRun(run).map((p) => (path.isAbsolute(p) ? toRel(p) : p.replaceAll('\\', '/'))),
        ...(outcome.diff.writtenPaths ?? []).map(toRel),
        ...outcome.diff.touchedPaths.map(toRel),
        ...outcome.diff.contentTouchedPaths.map(toRel),
        // A protected file the agent removed (e.g. `rm` in a shell) is written back too: the
        // filesystem diff reports it as deleted, never as written.
        ...(outcome.diff.deletedPaths ?? []).map(toRel),
      ].filter(isInsideProject);
      if (touched.length === 0) return;
      // A run (a retry, an answer to an open question with a frozen prompt) that still names a
      // requirement renumbered away since never writes its old directory back. When its conversation
      // started before the renumbering, what it wrote there was meant for the renumbered requirement:
      // it is moved to the new directory first, never silently dropped.
      const ownerCtx = { projectId: run.projectId, metadata: projectRecord.metadata ?? null, actor: (run.actor as RunActor | null | undefined) ?? null };
      const retired = deps.loadRetiredRequirementIds
        ? await deps.loadRetiredRequirementIds(ownerCtx).catch(() => new Set<string>())
        : new Set<string>();
      const relocate = deps.loadRequirementRelocations
        ? await deps.loadRequirementRelocations(ownerCtx, typeof run.conversationId === 'string' ? run.conversationId : null).catch(() => new Map<string, { to: string; draftSha256: string | null }>())
        : new Map<string, { to: string; draftSha256: string | null }>();
      const oldIdOf = requirementDirIdOf;
      const { relocated, refused } = await relocateRequirementWrites(outcome.projectRoot, touched, relocate, run.id);
      const keptCopies = refused.flatMap((r) => (r.savedAs ? [r.savedAs] : []));
      if (relocated.length > 0 || keptCopies.length > 0) {
        run.projectSpecWrittenPaths = [...(Array.isArray(run.projectSpecWrittenPaths) ? run.projectSpecWrittenPaths : []), ...relocated, ...keptCopies];
      }
      if (relocated.length > 0) {
        emitDiagnostic({ type: 'requirements_writes_relocated', files: relocated });
      }
      if (refused.length > 0) {
        emitDiagnostic({
          type: 'requirements_writes_refused',
          files: refused,
          // The web renders its own localized line from `files`; this text is for the CLI and logs.
          message: `This conversation predates a requirement renumbering. ${refused.map((r) => `${r.path} was not applied to ${r.target} (${r.reason === 'target-edited' ? 'it was edited since the renumbering' : 'a different file is already there'})${r.savedAs ? `; kept as ${r.savedAs}` : ''}`).join('. ')}. Merge it by hand.`,
        });
      }
      const moving = new Set(relocate.keys());
      const scope = requirementsRunWriteScope(deps.requirementsDoc ?? null);
      const alsoRevert = retired.size === 0 && moving.size === 0 ? scope : (rel: string) => {
        const id = oldIdOf(rel);
        return (id !== null && (retired.has(id) || (moving.has(id) && !isRequirementsVersionPath(rel) && !isRequirementsMetaPath(rel)))) || scope?.(rel) === true;
      };
      const result = await deps.projectSpecService.revertUnmanagedWrites(projectSpecRunContext(run.projectId), {
        touchedPaths: touched,
        allow: Array.isArray(run.projectSpecWrittenPaths) ? run.projectSpecWrittenPaths : [],
        alsoRevert,
      });
      if (result.reverted.length > 0 || result.unmanaged.length > 0) {
        emitDiagnostic({ type: 'project_spec_write_reverted', reverted: result.reverted, unmanaged: result.unmanaged });
      }
    } catch (err) {
      console.warn('[project-spec] run-end write guard failed', err);
      emitDiagnostic({ type: 'project_spec_guard_failed', message: errorMessage(err) });
    }
  };

  /** H4 §5.1: after the version is recorded, re-measure which sections went stale and tell the project. */
  const refreshProjectSpecOutdatedAfterCommit = async (): Promise<void> => {
    try {
      if (!run?.projectId || !projectRecord || run.resolve) return;
      if (projectRecord.metadata?.teamMirrorRevokedAt) return;
      const refreshed = await deps.projectSpecService.refreshAfterRun(projectSpecRunContext(run.projectId));
      if (refreshed) emitDiagnostic({ type: 'project_spec_outdated_refreshed', count: refreshed.count, newScreens: refreshed.report.newScreens.length });
    } catch (err) {
      console.warn('[project-spec] run-end outdated refresh failed', err);
      emitDiagnostic({ type: 'project_spec_outdated_failed', message: errorMessage(err) });
    }
  };

  /**
   * H4 §3.5: a `project-document` run ends by merging its draft into the
   * spec — before the write guard (so the merge's own paths are allow-listed)
   * and before the version commit (so spec.json/html land in this run's
   * version). The verdict is stamped on the run as `projectDocumentDelivery`
   * whatever happens; a thrown merge is a diagnostic plus `incomplete`, never
   * silence.
   */
  let projectSpecMerged = false;
  const mergeProjectSpecBeforeSuccess = async (): Promise<void> => {
    if (run.deliveryIntent !== 'project-document' || projectSpecMerged) return;
    projectSpecMerged = true;
    type Verdict = NonNullable<ChatRun['projectDocumentDelivery']>;
    const verdict = (status: Verdict['status'], issues: Verdict['issues'], extra: Partial<Verdict> = {}): void => {
      if (run.cancelRequested || runs.isTerminal(run.status)) return;
      run.projectDocumentDelivery = { runId: run.id, projectId: run.projectId ?? '', conversationId: run.conversationId ?? '', status, issues: [...new Set(issues)], ...extra };
    };
    try {
      if (!run?.projectId || !projectRecord || run.resolve) return verdict('incomplete', ['validation_unavailable']);
      if (projectRecord.metadata?.teamMirrorRevokedAt) return verdict('incomplete', ['validation_unavailable']);
      const projectId = run.projectId;
      const specRequest: ProjectSpecRequest & { migrateFrom?: unknown } =
        run.specRequest && typeof run.specRequest === 'object' ? run.specRequest : { mode: 'full', baseFingerprint: null };
      // The merge writes project files: it runs under the same source
      // authority the retired HTML validator held (project root, generation
      // scope, run still live), rechecked before every write.
      const outcome = run.artifactOutcome;
      const authority = await deps.acquireDesignRuntimeSourceAuthority(projectId, run.actor ?? null);
      const assertAuthorized = async () => {
        await authority.assertCurrent();
        if (projectRecord.metadata?.teamMirrorRevokedAt || run.cancelRequested || runs.isTerminal(run.status)
          || !deps.designAuthority || JSON.stringify(deps.generationScope(projectId, undefined, run.actor ?? null)) !== JSON.stringify(deps.designAuthority.scope)
          || !outcome?.projectRoot || authority.projectRoot !== await fs.promises.realpath(outcome.projectRoot)) throw new Error('Document delivery authority changed');
      };
      await assertAuthorized();
      const context: ProjectSpecContext = { ...projectSpecRunContext(projectId), assertAuthorized };
      // A text_artifact run has no file system: the draft is the artifact block in its reply.
      const textArtifactRun = (deps.streamFormat ?? 'plain') === 'plain';
      // A plain runtime's reply is its stdout (`stdout` frames, accumulated in
      // `plainArtifactStdout` up to the artifact cap); other runtimes stream text frames.
      const plainText = typeof run.plainArtifactStdout === 'string' && run.plainArtifactStdout.length > 0
        ? run.plainArtifactStdout
        : (run.events ?? [])
          .map((e) => (e?.event === 'stdout' ? (e.data as { chunk?: unknown } | null)?.chunk : undefined))
          .filter((chunk): chunk is string => typeof chunk === 'string')
          .join('');
      const draftText = textArtifactRun ? extractProjectSpecDraftArtifact(plainText || reconstructAssistantText(run.events ?? [])) : undefined;
      // `startVersionId` was recorded when the run was prepared; a run started
      // through POST /api/runs falls back to the version current at merge time.
      let startVersionId = typeof run.specStartVersionId === 'string' ? run.specStartVersionId : null;
      if (!startVersionId && deps.projectHistory?.available) {
        try {
          const history = await deps.projectHistory.list({ id: projectId, metadata: projectRecord.metadata ?? null }, { limit: 1, actor: run.actor ?? null });
          startVersionId = history.available ? history.current : null;
        } catch (err) {
          // The merge then compares against no base; the spec service reports `spec_conflict` if that was wrong.
          startVersionId = null;
          emitDiagnostic({ type: 'project_spec_start_version_unavailable', message: errorMessage(err) });
        }
      }
      const result = await deps.projectSpecService.mergeDraft(context, {
        request: specRequest,
        run: { id: run.id, agentId: run.agentId ?? 'unknown', startVersionId, assistantMessageId: run.assistantMessageId ?? null, conversationId: run.conversationId ?? null },
        ...(draftText !== undefined ? { draftText } : {}),
        migrateFrom: typeof specRequest.migrateFrom === 'string' ? specRequest.migrateFrom : null,
      });
      run.projectSpecWrittenPaths = result.written;
      run.projectSpecMerge = result;
      const issues: Verdict['issues'] = [...result.issues];
      // §7.2: a full generation still keeps the Flow relationship summary
      // current. It is judged against the Flow the run was given: when the
      // merge itself moved the Flow digest (a migration retires the legacy
      // document's snapshot nodes), the model could not have known the new
      // digest and the next outdated report carries `flow-changed` instead.
      if (specRequest.mode === 'full' && result.status !== 'incomplete' && !textArtifactRun) {
        try {
          const flow = await deps.projectFlowService.status({ projectId, metadata: projectRecord.metadata ?? null, actor: run.actor ?? null });
          const flowMoved = typeof run.specFlowSourceDigest === 'string' && run.specFlowSourceDigest !== flow.sourceDigest;
          const summary = flow.semanticSummary;
          if (!summary) issues.push('missing_summary');
          else if (summary.status !== 'ready' && !(flowMoved && summary.status === 'stale')) issues.push(summary.status === 'stale' ? 'stale_summary' : 'invalid_summary');
        } catch (err) {
          issues.push('validation_unavailable');
          emitDiagnostic({ type: 'project_spec_flow_check_failed', message: errorMessage(err) });
        }
      }
      const status = result.status === 'incomplete' ? 'incomplete' : issues.length > 0 ? 'partial' : 'delivered';
      const sections = result.sections.map((row) => ({ id: row.id, outcome: row.outcome, ...(row.issue ? { issue: row.issue } : {}) }));
      verdict(status, issues, { sections, written: result.written });
      emitDiagnostic({ type: 'project_spec_merged', status, issues: [...new Set(issues)], written: result.written, sections });
    } catch (err) {
      console.warn('[project-spec] run-end merge failed', err);
      verdict('incomplete', [errorCode(err) === 'CONFLICT' ? 'spec_conflict' : 'validation_unavailable']);
      emitDiagnostic({ type: 'project_spec_merge_failed', message: errorMessage(err), code: errorCode(err) });
    }
  };

  const commitRunVersionBeforeSuccess = async (): Promise<void> => {
    try {
      if (!run?.projectId || !projectRecord) return;
      // F14g §5.3: a combine run's bytes enter history only through accept (harvest hook below).
      if (run.resolve) return;
      if (projectRecord.metadata?.teamMirrorRevokedAt) return;
      const projectId = run.projectId;
      const outcome = await resolveRunArtifactOutcomeBeforeFinishAsync();
      const projectRoot = typeof outcome?.projectRoot === 'string'
        ? outcome.projectRoot
        : (deps.cwd ?? null);
      if (!projectRoot) return;
      const projectRootReal = await fs.promises.realpath(projectRoot).catch(() => projectRoot);
      const toRel = relativizer(projectRoot, projectRootReal);
      const contended = run.artifactBaselineContended === true;
      // The tool stream names every file the agent reported writing (any
      // type — briefs, data, code); the filesystem diff adds files the agent
      // produced without a tool call and the deletions. Together they are
      // the run's exact path set (H6); stagePaths drops what does not exist.
      const streamPaths = runWrittenPathsForRun(run)
        .map((p) => (path.isAbsolute(p) ? toRel(p) : p.replaceAll('\\', '/')))
        .filter(isInsideProject);
      let paths: string[] = streamPaths;
      if (outcome?.diff && !contended) {
        paths = [
          ...streamPaths,
          // Every file whose bytes the snapshot saw change: an agent that edits
          // data files (manifest.json, Markdown, fonts) from the shell emits no
          // write event and they are not artifact types, yet they are the run's
          // work. Unknown coverage keeps the narrower artifact-only set.
          ...(outcome.diff.filesWrittenUnknown !== true ? (outcome.diff.writtenPaths ?? []).map(toRel) : []),
          ...outcome.diff.touchedPaths.map(toRel),
          ...outcome.diff.contentTouchedPaths.map(toRel),
          ...outcome.diff.renderDependencyTouchedPaths.map(toRel),
          ...(Array.isArray(outcome.diff.deletedPaths) ? outcome.diff.deletedPaths.map(toRel) : []),
        ].filter(isInsideProject);
      }
      // H4: the files the spec merge wrote for this run belong to its version
      // even when the snapshot diff did not see them (the merge runs after the
      // diff was resolved).
      if (Array.isArray(run.projectSpecWrittenPaths)) paths.push(...run.projectSpecWrittenPaths.filter((p) => typeof p === 'string' && isInsideProject(p)));
      paths = Array.from(new Set(paths));
      if (paths.length === 0) return;
      // A page's stylesheets/scripts/images may have been written by an
      // earlier run that never recorded a version (it failed); include the
      // local files the touched pages reference so the version renders.
      paths = await withRenderDependencies(projectRoot, paths);
      const promptInfo = latestRunPromptForHtmlVersionSnapshot();
      const strategyTask = deps.strategyTaskAtStart ?? null;
      const strategyRuns = strategyTask?.runs ?? [];
      const result = await deps.projectHistory.commitRun({
        project: { id: projectId, metadata: projectRecord.metadata ?? null },
        runId: run.id,
        conversationId: run.conversationId ?? null,
        messageId: run.assistantMessageId ?? null,
        agentId: run.agentId ?? null,
        model: run.model ?? null,
        prompt: promptInfo.prompt,
        paths,
        endedAt: Date.now(),
        actor: run.actor ?? null,
        contended,
        taskId: strategyTask?.taskExecutionId ?? null,
        parentRunId: strategyTask && strategyRuns.length > 1
          ? (strategyRuns[strategyRuns.length - 2]?.runId ?? null)
          : null,
      });
      if (result.kind === 'skipped' && result.reason === 'unavailable') {
        // The repo exists but the daemon refuses it (gitfile/symlink `.git`,
        // git missing): the user must learn no version was recorded (H2).
        emitDiagnostic({ type: 'history_commit_failed', code: 'HISTORY_UNAVAILABLE', message: 'version history is unavailable for this project; no version was recorded' });
        return;
      }
      if (result.kind !== 'committed') return;
      run.historyVersionId = result.versionId;
      run.historyFilesChanged = result.filesChanged;
      // Annotation back-links: the compare's "before" and the changed paths.
      if (result.parentVersionId !== undefined) run.historyParentVersionId = result.parentVersionId ?? null;
      if (Array.isArray(result.changes)) run.historyChanges = result.changes.slice(0, 200);
      try {
        runs.persistState(run);
      } catch (err) {
        // The in-memory run carries the version id; a stale state.json only costs a restart its recovery of it.
        emitDiagnostic({ type: 'run_state_persist_failed', versionId: result.versionId, message: errorMessage(err) });
      }
      if (run.assistantMessageId) {
        try {
          setMessageHistoryVersionId(db, run.assistantMessageId, result.versionId);
        } catch (err) {
          console.warn('[project-history] message stamp failed', err);
          emitDiagnostic({ type: 'history_message_stamp_failed', versionId: result.versionId, message: errorMessage(err) });
        }
      }
      // F14d §4.3 / J5: the version is recorded and the run is decided; the push
      // to the own line follows and can only add a diagnostic, never fail the run.
      // The push is awaited with a bound so a failure's `team_sync_failed` lands
      // BEFORE the run's `end` frame (after it, no SSE client or events.jsonl sees
      // it); past the bound the push keeps going and `gitlab-sync-changed` +
      // `/gitlab/status` carry the outcome.
      if (isGitLabBacked(projectRecord.metadata) && run.actor) {
        const record = deps.gitlabProjectRecord(projectId);
        if (record) {
          const versionId = result.versionId;
          const pushing = deps.gitlabOwnLine.push(run.actor, record, { versionId, trigger: 'run' }).then(() => 'pushed' as const, (err: unknown) => {
            const code = errorCode(err) ?? 'GITLAB_UNAVAILABLE';
            console.warn(`[gitlab-own-line] ${projectId}: push after run ${run.id} failed: ${code}`);
            return { code };
          });
          let timer: NodeJS.Timeout | null = null;
          const bounded = await Promise.race([
            pushing,
            new Promise<'timeout'>((resolve) => { timer = setTimeout(() => resolve('timeout'), RUN_PUSH_DIAGNOSTIC_WAIT_MS); }),
          ]);
          if (timer) clearTimeout(timer);
          if (bounded !== 'pushed' && bounded !== 'timeout') {
            emitDiagnostic({ type: 'team_sync_failed', code: bounded.code, versionId, retryable: true, message: 'your version was saved here but not yet to the team space' });
          }
        }
      }
    } catch (err) {
      console.warn('[project-history] run commit failed', err);
      emitDiagnostic({ type: 'history_commit_failed', code: errorCode(err) ?? 'HISTORY_COMMIT_FAILED', message: errorMessage(err) });
    }
  };

  return {
    resolveRunArtifactOutcomeBeforeFinish,
    resolveRunArtifactOutcomeBeforeFinishAsync,
    annotateDesignComponentsBeforeSuccess,
    recordDesignTemplateBasedOnBeforeSuccess,
    recordVariantStatesBeforeSuccess,
    captureChatArtifactsBeforeSuccess,
    snapshotAiHtmlVersionsBeforeSuccess,
    mergeProjectSpecBeforeSuccess,
    guardProjectSpecWritesBeforeSuccess,
    commitRunVersionBeforeSuccess,
    refreshProjectSpecOutdatedAfterCommit,
  };
}
