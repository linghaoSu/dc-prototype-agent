// Composition root, execution-isolation cluster (#24b step 4 batch 2, moved
// out of `startServer` in `server.ts`).
//
// F13c: constructs the daemon's `ExecutionIsolation` through the injected
// factory (single-user: the static `process` implementation; multi-user: the
// preflight-validated kind, with the preflight run here so a misconfigured
// sandbox rejects `startServer`), the probe transport for runtime detection,
// the admin set and the per-user isolation summary the auth routes report.
// `executionIsolation` is a root `let` assigned through the host's setter.
//
// Pure move: bodies are the previous statements with `host.` on the root values
// they read. Type-checked.

import type { PreparedMultiUserAuth } from '../auth/multi-user-preflight.js';
import { setRuntimeProbeTransport } from '../runtimes/detection.js';
import { isolationErrorCode } from '../services/execution-isolation/index.js';
import type { CreateExecutionIsolationDeps, ExecutionIsolation, IsolationDb, IsolationHandle } from '../services/execution-isolation/index.js';
import type { LoginFileWriteBacks } from '../services/login-file-writeback.js';
import path from 'node:path';

import type Database from 'better-sqlite3';
import type { AppVersionInfo } from '../app-version.js';
/** What the Isolation cluster reads from the composition root. */
export interface IsolationComposeContext {
  PROJECT_ROOT: string;
  SKILLS_DIR: string;
  DESIGN_SYSTEMS_DIR: string;
  DESIGN_TEMPLATES_DIR: string;
  CRAFT_DIR: string;
  RUNTIME_DATA_DIR: string;
  PROJECTS_DIR: string;
  USER_SKILLS_DIR: string;
  USER_DESIGN_SYSTEMS_DIR: string;
  USER_DESIGN_TEMPLATES_DIR: string;
  readonly isolationFactory: (deps: CreateExecutionIsolationDeps) => Promise<ExecutionIsolation>;
  multiUser: boolean;
  principalAuth: PreparedMultiUserAuth | null;
  executionIsolation: ExecutionIsolation;
  readonly loginFileWriteBacks: LoginFileWriteBacks | null;
  db: Database.Database;
  currentAppVersionInfo: () => AppVersionInfo | null;
  daemonInstanceId: string;
}

export type IsolationServices = Awaited<ReturnType<typeof composeIsolation>>;

export async function composeIsolation(host: IsolationComposeContext) {
  // F13c — single-user constructs the `process` implementation unconditionally
  // (a static import; no Kubernetes module is loaded). Multi-user follows the
  // preflight-validated `OD_EXECUTION_ISOLATION` kind and runs its own
  // preflight here so a misconfigured sandbox rejects startServer.
  host.executionIsolation = await host.isolationFactory({
    kind: host.principalAuth?.isolation.kind ?? 'process',
    dataDir: host.RUNTIME_DATA_DIR,
    projectsDir: host.PROJECTS_DIR,
    resourceDirs: {
      skills: host.SKILLS_DIR,
      designSystems: host.DESIGN_SYSTEMS_DIR,
      craft: host.CRAFT_DIR,
      designTemplates: host.DESIGN_TEMPLATES_DIR,
      userSkills: host.USER_SKILLS_DIR,
      userDesignSystems: host.USER_DESIGN_SYSTEMS_DIR,
      userDesignTemplates: host.USER_DESIGN_TEMPLATES_DIR,
      projectRoot: host.PROJECT_ROOT,
    },
    odNextRunInputsRoot: path.join(host.RUNTIME_DATA_DIR, 'od-next-run-inputs'),
    uploadDir: path.join(host.RUNTIME_DATA_DIR, 'uploads'),
    daemonInstanceId: host.daemonInstanceId,
    // `IsolationDb` is the minimal surface; better-sqlite3's `transaction` returns `Transaction<F>` (callable as `F`).
    db: host.db as IsolationDb,
    env: process.env,
    daemonRevision: host.currentAppVersionInfo()?.version ?? null,
    log: (line) => console.log(`[isolation] ${line}`),
    // F14c §6.3 (process kind, multi-user only): no-credentials askpass for agent children.
    subjectGitAskpass: host.multiUser ? path.join(host.RUNTIME_DATA_DIR, 'git-home', process.platform === 'win32' ? 'no-credentials.cmd' : 'no-credentials') : null,
    // F15 G5: flush deferred login-file write-backs before any per-user tree is touched.
    beforeDestroy: async (hubUserId) => {
      await host.loginFileWriteBacks?.flushPending(hubUserId);
    },
    // F15 M5: a user's last live run is gone — retry deferred write-backs now.
    afterLastRelease: async (hubUserId) => {
      await host.loginFileWriteBacks?.flushPending(hubUserId);
    },
  });
  let isolationPreflightReport: Awaited<ReturnType<ExecutionIsolation['preflight']>> | null = null;
  if (host.multiUser) {
    try {
      isolationPreflightReport = await host.executionIsolation.preflight();
    } catch (error) {
      // Same shape as the F10c preflight banner so an operator (and the
      // Kubernetes-gated e2e) can grep the code out of the startup log.
      const code = isolationErrorCode(error);
      const message = error instanceof Error ? error.message : String(error);
      console.error(`[od] OD_EXECUTION_ISOLATION=${host.executionIsolation.kind} preflight failed:\n - ${code}: ${message}`);
      throw new Error(`execution isolation preflight failed: ${code}: ${message}`);
    }
    for (const warning of isolationPreflightReport.warnings) console.warn(`[isolation] ${warning}`);
    if (isolationPreflightReport.image) {
      console.log(`[isolation] agent image ${isolationPreflightReport.image.ref} (${isolationPreflightReport.image.digest})`);
    }
  }
  // F13c S3 — `/api/auth/me.isolation`: the static preflight summary plus the
  // live report (image, scope, the caller's subjects, documented weaknesses).
  const isolationSubjectScope: 'user' | 'project' =
    host.executionIsolation.kind === 'kubernetes' || process.env.OD_ISOLATION_SUBJECT_SCOPE === 'project' ? 'project' : 'user';
  const isolationAdminUsers = new Set(
    (process.env.OD_ADMIN_USERS ?? '').split(',').map((v) => v.trim()).filter(Boolean),
  );
  // `OD_ADMIN_USERS` also grants routine DELETE (F13b D-1).
  const isAdminUser = (hubUserId: string): boolean => isolationAdminUsers.has(hubUserId);
  const isolationNotes: string[] = host.executionIsolation.kind === 'kubernetes'
    ? isolationPreflightReport?.warnings ?? []
    : host.principalAuth?.isolation.sharedProcessAcknowledged
      ? ['shared process: every user\'s agent runs as the daemon principal']
      : [];
  const isolationSummaryFor = (hubUserId: string | null) => ({
    ...(host.principalAuth?.isolation ?? { kind: 'process' as const, sharedProcessAcknowledged: true }),
    ...(host.executionIsolation.kind === 'kubernetes' ? { image: isolationPreflightReport?.image ?? null } : {}),
    subjectScope: isolationSubjectScope,
    subjects: host.executionIsolation
      .subjects()
      .filter((subject) => hubUserId !== null && (subject.hubUserId === hubUserId || isolationAdminUsers.has(hubUserId))),
    notes: isolationNotes,
  });
  if (host.executionIsolation.kind !== 'process') {
    // F13c: detection probes (`--version`/`--help`/models) and launch
    // resolution run in the shared probe subject, keyed by image digest —
    // never on the daemon host. The process kind installs nothing.
    // Launch resolution is per image (manifest), not per subject: the
    // Kubernetes implementation ignores the handle argument.
    const probeHandle: IsolationHandle = {
      kind: host.executionIsolation.kind,
      subjectId: 'probe',
      hubUserId: null,
      projectId: null,
      cacheScope: '',
      hostRoots: null,
      envOverrides: {},
    };
    setRuntimeProbeTransport({
      resolveLaunch: (def, configuredEnv) =>
        host.executionIsolation.resolveAgentLaunch(probeHandle, def, configuredEnv),
      exec: (command, args, options) => host.executionIsolation.exec(null, command, args, options),
      hideAgentImageUnsupported: host.executionIsolation.kind === 'kubernetes',
    });
  }
  host.executionIsolation.on('subject', (event) => {
    console.log(`[isolation] ${event.type} subject=${event.subjectId} user=${event.hubUserId}${event.reason ? ` reason=${event.reason}` : ''}${event.runIds?.length ? ` runs=${event.runIds.join(',')}` : ''}`);
  });
  return { isolationPreflightReport, isolationSubjectScope, isolationAdminUsers, isAdminUser, isolationNotes, isolationSummaryFor };
}
