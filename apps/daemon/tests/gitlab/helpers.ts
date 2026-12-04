// Shared F14c clone-test harness: a fake GitLab (git http-backend behind Basic
// auth), a stub hub that reveals per-user tokens, a token lease service, the
// git-remote seam and the clone service, all rooted at one temp data dir.

import { execFile, execFileSync } from 'node:child_process';
import { promises as fs, } from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { sealRunActor, type RunActor } from '../../src/auth/principal.js';
import { insertProject, openDatabase } from '../../src/db.js';
import { createCloneService, type CloneService, type GitLabProjectRecord } from '../../src/services/gitlab/clone.js';
import { createGitRemote } from '../../src/services/gitlab/git-remote.js';
import { createTokenLeaseService } from '../../src/services/gitlab/token-lease.js';
import { createGitTool, prepareGitHome, type GitTool } from '../../src/services/project-history/git.js';
import { startFakeGitLabServer, type FakeGitLabServer } from './fake-gitlab-server.js';

export const T = 'glpat-fake-user-u-0001-SECRET-abcdefgh';
export const TV = 'glpat-fake-user-v-0001-SECRET-ijklmnop';
/** F14f: a third member (C, Developer 30 in group 100) for `required:2` cases. */
export const TC = 'glpat-fake-user-c-0001-SECRET-qrstuvwx';

export function gitAvailable(): boolean {
  try { execFileSync('git', ['--version'], { stdio: 'ignore' }); return true; } catch { return false; }
}

export function actorFor(id: string, gitlabId: number): RunActor {
  return sealRunActor({ hubUserId: id, hubUrl: 'https://hub.example.test', username: id, origin: 'principal', runtimeKey: `odr_${id}`, gitlab: { id: gitlabId, username: id.replace(/[^a-z0-9._-]/gu, '') } });
}

export interface Harness {
  dataDir: string;
  db: ReturnType<typeof openDatabase>;
  git: GitTool;
  gitlab: FakeGitLabServer;
  clones: CloneService;
  spawned: Array<{ argv: string[]; env: Record<string, string> }>;
  /** Every `log` line the lease / remote / clone services emitted. */
  logs: string[];
  reveals: number;
  project: GitLabProjectRecord;
  revoked: string[];
  setMaxBytes(n: number): void;
}

export async function harness(opts: { seed?: Record<string, string>; maxBytes?: number; oldGit?: boolean; assertProjectAvailable?: (projectId: string) => void; onFetched?: (...args: any[]) => Promise<void> } = {}): Promise<Harness> {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'od-clone-'));
  const db = openDatabase(dataDir, { dataDir });
  const gitlab = await startFakeGitLabServer({ root: path.join(dataDir, 'gitlab'), validTokens: (t) => t === T || t === TV });
  const created = await gitlab.createProject({ pathWithNamespace: 'g/p', seed: opts.seed ?? { 'index.html': '<h1>hi</h1>', 'assets/app.css': 'body{}', '.gitignore': 'x\n' } });
  const home = await prepareGitHome(dataDir, { env: { OD_GITLAB_ALLOW_INSECURE_TEST: '1' }, warn: () => {} });
  const spawned: Harness['spawned'] = [];
  const logs: string[] = [];
  const log = (m: string) => { logs.push(m); };
  const git = createGitTool({
    config: { gitBin: 'git', ...home },
    execFileImpl: ((file: string, argv: string[], options: { env: Record<string, string> }, cb: (...a: unknown[]) => void) => {
      spawned.push({ argv: [...argv], env: { ...options.env } });
      // `oldGit`: behave like git < 2.41 (bookworm 2.39), which has no `fetch --porcelain`.
      if (opts.oldGit && argv.includes('fetch') && argv.includes('--porcelain')) {
        return execFile('sh', ['-c', "echo \"error: unknown option \\`porcelain'\" >&2; exit 129"], options as never, cb as never);
      }
      return execFile(file, argv, options as never, cb as never);
    }) as never,
  });
  const state = { reveals: 0, revoked: [] as string[], maxBytes: opts.maxBytes ?? 4 * 1024 * 1024 * 1024 };
  const lease = createTokenLeaseService({
    hub: {
      async reveal(runtimeKey) {
        state.reveals += 1;
        const token = runtimeKey === 'odr_user-u' ? T : runtimeKey === 'odr_user-v' ? TV : null;
        if (!token) return { status: 401, body: {} };
        return { status: 200, body: { values: { GITLAB_ACCESS_TOKEN: token }, unavailable: [], reasons: {}, expiresAt: { GITLAB_ACCESS_TOKEN: new Date(Date.now() + 3_600_000).toISOString() } } };
      },
    },
    multiUser: true,
    daemonInstanceId: 'd1',
    timeoutMs: 5_000,
    onSessionRevoked: (id) => state.revoked.push(id),
    log,
  });
  const remote = createGitRemote({ git, lease, gitlabUrl: () => gitlab.url, log });
  const clones = createCloneService({
    db, dataDir, git, remote, lease,
    limits: { maxFileBytes: 1024 * 1024, maxFilesPerCommit: 2000 },
    get maxBytes() { return state.maxBytes; },
    assertProjectAvailable: opts.assertProjectAvailable,
    onFetched: opts.onFetched,
    log,
  } as never);
  const project: GitLabProjectRecord = {
    id: 'p1',
    metadata: { kind: 'prototype', gitlab: { provider: 'gitlab', projectId: created.id, pathWithNamespace: 'g/p', webUrl: `${gitlab.url}/g/p`, defaultBranch: 'main', visibility: 'private', namespaceId: 100 } },
  };
  insertProject(db, { id: 'p1', name: 'P', metadata: project.metadata, createdAt: 1, updatedAt: 1 });
  return {
    dataDir, db, git, gitlab, clones, spawned, project, logs,
    get reveals() { return state.reveals; },
    get revoked() { return state.revoked; },
    setMaxBytes(n) { state.maxBytes = n; },
  };
}

// ---------------------------------------------------------------------------
// F14d — scaffold / own-line / publish harness: the fake GitLab with its REST
// surface + memberOf, a purpose-logging hub, the REST client, the scaffold
// store and service, and the row-writing glue the daemon's `server.ts` owns.

import { getProject, updateProject } from '../../src/db.js';
import { createGitLabApi, type GitLabApi } from '../../src/services/gitlab/gitlab-api.js';
import { finishConnectMetadata, patchScaffoldMetadata, projectRecordForScaffold, type ConnectSource } from '../../src/services/gitlab/connect.js';
import { createProjectHistoryService, type ProjectHistoryService } from '../../src/services/project-history/index.js';
import { createScaffoldService, createScaffoldStore, type ScaffoldService, type ScaffoldStore } from '../../src/services/gitlab/scaffold-index.js';
import type { GitLabProjectMetadata, GitLabScaffoldStep } from '@open-design/contracts';

export const MEMBERS: Record<string, { id: number; username: string }> = {
  [T]: { id: 42, username: 'user-u' },
  [TV]: { id: 43, username: 'user-v' },
  [TC]: { id: 44, username: 'user-c' },
};

export interface ScaffoldHarness {
  dataDir: string;
  db: ReturnType<typeof openDatabase>;
  git: GitTool;
  gitlab: FakeGitLabServer;
  api: GitLabApi;
  clones: CloneService;
  remote: ReturnType<typeof createGitRemote>;
  lease: ReturnType<typeof createTokenLeaseService>;
  store: ScaffoldStore;
  scaffold: ScaffoldService;
  /** hub reveal purposes, in order (`operation` strings). */
  purposes: string[];
  /** F14f T-rv-g: every reveal with who asked and the full purpose. */
  leases: Array<{ runtimeKey: string; purpose: Record<string, unknown> }>;
  events: Array<Record<string, unknown>>;
  logs: string[];
  spawned: Array<{ argv: string[]; env: Record<string, string> }>;
  actorU: RunActor;
  actorV: RunActor;
  actorC: RunActor;
  /** Inserts the local project row the create route would write (gitlab pending). */
  insertGitLabProject(id: string, opts: { name?: string; namespaceKind: 'personal' | 'group'; groupId?: number | null; workspaceId?: string | null; scaffoldedBy?: string }): GitLabProjectRecord;
  project(id: string): GitLabProjectRecord;
  beforeStep: { current: ((step: GitLabScaffoldStep, attempt: number) => Promise<void> | void) | null };
  afterPush: { current: ((step: 'bootstrap' | 'own_line', attempt: number) => Promise<void> | void) | null };
  now: { value: number | null };
  /** A fresh scaffold service over the SAME db/store/clones (a daemon restart: in-memory maps empty). */
  restartScaffold(): ScaffoldService;
  // ---- F14i connect ----
  /** `PROJECTS_DIR` of this harness (in-tree F13e repos live under it). */
  projectsDir: string;
  /** F13e history service over `projectsDir` (multi-user, single-user actor semantics for managed repos). */
  history: ProjectHistoryService;
  /** Inserts a plain managed project row (no `metadata.gitlab`) with `history.mode:'managed'`. */
  insertManagedProject(id: string, opts?: { name?: string }): GitLabProjectRecord;
  /** Every `onReady` the machine reported for a connect. */
  readies: Array<{ projectId: string; source: ConnectSource; hubUserId: string }>;
  /** Starts a connect the way the route does: writes the pending record, then `scaffold.start` with `source`. */
  connect(actor: RunActor, id: string, input: { namespace: 'personal' | { groupId: number }; slug: string; source: ConnectSource }): Promise<void>;
}

export async function scaffoldHarness(opts: { pagesUrl?: string | null; groupVisibility?: 'private' | 'internal' | 'public' } = {}): Promise<ScaffoldHarness> {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'od-scaffold-'));
  const db = openDatabase(dataDir, { dataDir });
  const gitlab = await startFakeGitLabServer({ root: path.join(dataDir, 'gitlab'), validTokens: (t) => t === T || t === TV || t === TC, memberOf: (t) => MEMBERS[t] ?? null });
  gitlab.addGroup({
    id: 100,
    fullPath: 'platform-design',
    ...(opts.groupVisibility === undefined ? {} : { visibility: opts.groupVisibility }),
    members: { 42: 40, 43: 30, 44: 30 },
  });
  gitlab.addGroup({ id: 200, fullPath: 'marketing/web', members: { 42: 30, 43: 40 } });
  const home = await prepareGitHome(dataDir, { env: { OD_GITLAB_ALLOW_INSECURE_TEST: '1' }, warn: () => {} });
  const spawned: ScaffoldHarness['spawned'] = [];
  const logs: string[] = [];
  const log = (m: string) => { logs.push(m); };
  const git = createGitTool({
    config: { gitBin: 'git', ...home },
    execFileImpl: ((file: string, argv: string[], options: { env: Record<string, string> }, cb: (...a: unknown[]) => void) => {
      spawned.push({ argv: [...argv], env: { ...options.env } });
      return execFile(file, argv, options as never, cb as never);
    }) as never,
  });
  const purposes: string[] = [];
  const leases: ScaffoldHarness['leases'] = [];
  const lease = createTokenLeaseService({
    hub: {
      async reveal(runtimeKey, body) {
        purposes.push(String((body.purpose as { operation: string }).operation));
        leases.push({ runtimeKey, purpose: body.purpose as Record<string, unknown> });
        const token = runtimeKey === 'odr_user-u' ? T : runtimeKey === 'odr_user-v' ? TV : runtimeKey === 'odr_user-c' ? TC : null;
        if (!token) return { status: 401, body: {} };
        return { status: 200, body: { values: { GITLAB_ACCESS_TOKEN: token }, unavailable: [], reasons: {}, expiresAt: { GITLAB_ACCESS_TOKEN: new Date(Date.now() + 3_600_000).toISOString() } } };
      },
    },
    multiUser: true,
    daemonInstanceId: 'd1',
    timeoutMs: 5_000,
    onSessionRevoked: () => {},
    log,
  });
  const remote = createGitRemote({ git, lease, gitlabUrl: () => gitlab.url, log });
  const clones = createCloneService({ db, dataDir, git, remote, lease, limits: { maxFileBytes: 1024 * 1024, maxFilesPerCommit: 2000 }, maxBytes: 4 * 1024 * 1024 * 1024, log } as never);
  const api = createGitLabApi({ gitlabUrl: () => gitlab.url });
  const events: ScaffoldHarness['events'] = [];
  const nowRef = { value: null as number | null };
  const now = () => nowRef.value ?? Date.now();
  const store = createScaffoldStore({ db, now });
  const projectsDir = path.join(dataDir, 'projects');
  await fs.mkdir(projectsDir, { recursive: true });
  const history = await createProjectHistoryService({ projectsDir, dataDir, multiUser: true, hasActiveRun: () => false, clock: now, coalesceMs: 0, log: () => {}, execFileImpl: ((file: string, argv: string[], options: { env: Record<string, string> }, cb: (...a: unknown[]) => void) => {
    spawned.push({ argv: [...argv], env: { ...options.env } });
    return execFile(file, argv, options as never, cb as never);
  }) as never });
  const readies: ScaffoldHarness['readies'] = [];
  const beforeStep: ScaffoldHarness['beforeStep'] = { current: null };
  const afterPush: ScaffoldHarness['afterPush'] = { current: null };
  const project = (id: string): GitLabProjectRecord => {
    const p = getProject(db, id);
    if (!p) throw new Error(`no project ${id}`);
    return p as unknown as GitLabProjectRecord;
  };
  const makeScaffold = () => createScaffoldService({
    db, git, api, remote, lease, clones, store,
    limits: { maxFileBytes: 1024 * 1024, maxFilesPerCommit: 2000 },
    gitlabUrl: () => gitlab.url,
    pagesUrlOverride: () => opts.pagesUrl ?? null,
    getProject: (id) => projectRecordForScaffold(getProject(db, id) as { id: string; metadata?: Record<string, unknown> | null } | null) as unknown as GitLabProjectRecord | null,
    patchGitLabMetadata: (id, patch) => {
      const p = getProject(db, id);
      if (!p) return;
      const next = patchScaffoldMetadata((p.metadata ?? {}) as Record<string, unknown>, patch);
      if (next) updateProject(db, id, { metadata: next, updatedAt: now() });
    },
    emit: (_id, payload) => { events.push(payload as Record<string, unknown>); },
    now,
    log,
    beforeStep: (step, attempt) => beforeStep.current?.(step, attempt),
    afterPush: (step, attempt) => afterPush.current?.(step, attempt),
    // F14i: the wiring `server.ts` owns — in-tree root, edit flush, and the READY projection.
    connect: {
      projectRoot: (id) => path.join(projectsDir, id),
      flushEdits: (id) => history.flushEdits(id),
      onReady: (id, source, actor) => {
        readies.push({ projectId: id, source, hubUserId: actor.hubUserId });
        const p = getProject(db, id);
        if (!p) return;
        const meta = (p.metadata ?? {}) as Record<string, unknown>;
        updateProject(db, id, { metadata: finishConnectMetadata(meta, source, now()), updatedAt: now() });
      },
    },
  });
  const scaffold = makeScaffold();
  return {
    dataDir, db, git, gitlab, api, clones, remote, lease, store, scaffold, purposes, leases, events, logs, spawned,
    actorU: actorFor('user-u', 42),
    actorV: actorFor('user-v', 43),
    actorC: actorFor('user-c', 44),
    insertGitLabProject(id, o) {
      const gitlabMeta: GitLabProjectMetadata = {
        provider: 'gitlab', projectId: 0, pathWithNamespace: '', webUrl: '', defaultBranch: 'main',
        visibility: null,
        namespaceId: 0,
        namespaceKind: o.namespaceKind, groupId: o.groupId ?? null, workspaceId: o.workspaceId ?? null,
        pagesMode: 'unknown', pagesUrl: null, scaffoldedBy: o.scaffoldedBy ?? 'user-u',
      };
      insertProject(db, { id, name: o.name ?? 'Checkout redesign', metadata: { kind: 'prototype', name: o.name ?? 'Checkout redesign', gitlab: gitlabMeta, history: { mode: 'gitlab' } }, createdAt: now(), updatedAt: now() });
      return project(id);
    },
    project,
    beforeStep,
    afterPush,
    now: nowRef,
    restartScaffold: makeScaffold,
    projectsDir,
    history,
    insertManagedProject(id, o = {}) {
      insertProject(db, { id, name: o.name ?? 'Checkout redesign', metadata: { kind: 'prototype', name: o.name ?? 'Checkout redesign', history: { mode: 'managed', enabledAt: now() } }, createdAt: now(), updatedAt: now() });
      return getProject(db, id) as unknown as GitLabProjectRecord;
    },
    async connect(actor, id, input) {
      // What `routes/project/gitlab-connect.ts` does after preflight: the pending record + `scaffold.start` with `source`.
      const p = getProject(db, id)!;
      const meta = (p.metadata ?? {}) as Record<string, unknown>;
      const pending: GitLabProjectMetadata = {
        provider: 'gitlab', projectId: 0, pathWithNamespace: '', webUrl: '', defaultBranch: 'main',
        visibility: null,
        namespaceId: 0,
        namespaceKind: input.namespace === 'personal' ? 'personal' : 'group', groupId: input.namespace === 'personal' ? null : input.namespace.groupId,
        workspaceId: input.namespace === 'personal' ? null : `ws-${input.namespace.groupId}`, pagesMode: 'unknown', pagesUrl: null, scaffoldedBy: actor.hubUserId,
      };
      updateProject(db, id, { metadata: { ...meta, gitlabConnect: pending }, updatedAt: now() });
      await scaffold.start(actor, id, { namespace: input.namespace, slug: input.slug, templateFiles: [], source: input.source });
    },
    readies,
  };
}
