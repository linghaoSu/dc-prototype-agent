// F14e shared harness: two GitLab users (U Maintainer, V Developer) with a
// scaffolded project, real git, the fake GitLab, the work + history routes on
// one express app, and an injectable presence roster / health / active-run.

import { execFileSync } from 'node:child_process';
import http from 'node:http';
import { rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import express from 'express';
import { expect } from 'vitest';
import type { CollabPresenceMember } from '@open-design/contracts';

import type { RunActor } from '../../src/auth/principal.js';
import { getProjectGitLabScaffold } from '../../src/db.js';
import { __resetGitLabCloneResolverForTests, installGitLabCloneResolver } from '../../src/projects.js';
import { registerProjectGitLabPublishRoutes } from '../../src/routes/project/gitlab-publish.js';
import { registerProjectGitLabReviewRoutes } from '../../src/routes/project/gitlab-review.js';
import { registerProjectHistoryRoutes } from '../../src/routes/project/history.js';
import { registerProjectWorkRoutes } from '../../src/routes/project/work.js';
import { cloneRootFor, type GitLabProjectRecord } from '../../src/services/gitlab/clone.js';
import { createOwnLineService, type OwnLineService } from '../../src/services/gitlab/own-line.js';
import { createPublishService, type MergePolicy, type PublishService } from '../../src/services/gitlab/publish.js';
import { createReviewService, type ReviewDeps, type ReviewService } from '../../src/services/gitlab/review.js';
import { createWorkService, type WorkService } from '../../src/services/gitlab/work.js';
import { createProjectHistoryService, type ProjectHistoryService } from '../../src/services/project-history/index.js';
import { scaffoldHarness, type ScaffoldHarness } from './helpers.js';

export const U_LINE = 'od/42-user-u/main';
export const V_LINE = 'od/43-user-v/main';
export const NS = 'platform-design/p1';

export interface WorkHarness {
  h: ScaffoldHarness;
  history: ProjectHistoryService;
  ownLine: OwnLineService;
  work: WorkService;
  publish: PublishService;
  review: ReviewService;
  /** F14f: the merge policy the fake hub answers; mutable per test. */
  policy: { current: MergePolicy };
  /** F14f: every `reportReviewEvent` the services made. */
  reported: Array<{ actor: string; iid: number; kind: string; title?: string; approverGitlabIds?: number[] }>;
  project: () => GitLabProjectRecord;
  presence: CollabPresenceMember[];
  healthy: { current: boolean };
  /** An active run on the project; `userId` limits it to that user's runs (absent = everyone's). */
  running: { current: boolean; userId?: string };
  url: string;
  /** Which actor the routes see; null = anonymous. */
  actor: { current: RunActor | null };
  events: Array<Record<string, unknown>>;
  /** Waits for fire-and-forget pushes the history hooks started. */
  settle(): Promise<void>;
  run(actor: RunActor, file: string, body: string, runId: string): Promise<string>;
  get(route: string, actor?: RunActor | null): Promise<{ status: number; body: any }>;
  post(route: string, body: unknown, actor?: RunActor | null, headers?: Record<string, string>): Promise<{ status: number; body: any }>;
  local(actor: RunActor, ref: string): string;
  close(): Promise<void>;
}

export async function workHarness(opts: { id?: string; multiUser?: boolean; policy?: MergePolicy; hubUserIdForGitLabId?: ReviewDeps['hubUserIdForGitLabId'] } = {}): Promise<WorkHarness> {
  const id = opts.id ?? 'p1';
  const h = await scaffoldHarness();
  h.insertGitLabProject(id, { namespaceKind: 'group', groupId: 100, workspaceId: 'ws-100' });
  await h.scaffold.start(h.actorU, id, { namespace: { groupId: 100 }, slug: id, templateFiles: [{ name: 'index.html', content: '<h1>tpl</h1>' }, { name: 'pricing.html', content: '<h1>pricing tpl</h1>' }] });
  await h.scaffold.settle(id);
  expect(getProjectGitLabScaffold(h.db, id)?.state, h.logs.join(' | ')).toBe('ready');
  const dataDir = h.dataDir;
  installGitLabCloneResolver((projectId, actor) => cloneRootFor(dataDir, actor!.hubUserId, projectId).root);
  const events: Array<Record<string, unknown>> = [];
  const ownLine = createOwnLineService({ db: h.db, git: h.git, remote: h.remote, clones: h.clones, emit: (_id, p) => events.push(p as never), log: (m) => h.logs.push(m) });
  const project = () => h.project(id);
  const running: WorkHarness['running'] = { current: false };
  // Mirrors server.ts: with an actor only that actor's runs count; without one, any run.
  const hasActiveRun = (_projectId: string, a?: RunActor | null) => running.current && (!running.userId || !a || running.userId === a.hubUserId);
  const pending: Promise<void>[] = [];
  const history = await createProjectHistoryService({
    projectsDir: path.join(h.dataDir, 'projects'), dataDir: h.dataDir, multiUser: true, hasActiveRun, coalesceMs: 0, log: () => {},
    gitlab: {
      isScaffoldReady: (p) => (p.metadata?.gitlab as { scaffold?: { state?: string } })?.scaffold?.state === 'ready',
      ownRepo: (actor, p) => ownLine.ownRepo(actor, h.project(p.id)),
      // As server.ts wires it: manual edits (and F14e restores) push right after the commit.
      afterCommit: (actor, p, versionId, trigger) => { if (trigger === 'edit') pending.push(ownLine.push(actor, h.project(p.id), { versionId, trigger }).catch(() => undefined).then(() => undefined)); },
    },
  });
  const presence: CollabPresenceMember[] = [];
  const healthy = { current: true };
  const policy = { current: opts.policy ?? { mergePolicy: 'requires_approval', requiredApprovals: 1 } as MergePolicy };
  const reported: WorkHarness['reported'] = [];
  const publish = createPublishService({
    db: h.db, git: h.git, api: h.api, remote: h.remote, lease: h.lease, clones: h.clones, ownLine,
    limits: { maxFileBytes: 1024 * 1024 }, hasActiveRun: () => running.current,
    gitlabUrl: () => h.gitlab.url, mergePolicyFor: async () => policy.current,
    emit: (_id, p) => events.push(p as never), log: (m) => h.logs.push(m),
    reportReviewEvent: async (a, _p, _c, e) => { reported.push({ actor: a.hubUserId, iid: e.iid, kind: e.kind, title: e.title, ...(e.approverGitlabIds ? { approverGitlabIds: e.approverGitlabIds } : {}) }); },
  });
  const review = createReviewService({
    db: h.db, git: h.git, api: h.api, remote: h.remote, lease: h.lease, clones: h.clones, publish,
    mergePolicyFor: async () => policy.current,
    emit: (_id, p) => events.push(p as never), log: (m) => h.logs.push(m),
    reportReviewEvent: async (a, _p, _c, e) => { reported.push({ actor: a.hubUserId, iid: e.iid, kind: e.kind, title: e.title, ...(e.approverGitlabIds ? { approverGitlabIds: e.approverGitlabIds } : {}) }); },
    ...(opts.hubUserIdForGitLabId ? { hubUserIdForGitLabId: opts.hubUserIdForGitLabId } : {}),
  });
  const work = createWorkService({
    db: h.db, git: h.git, remote: h.remote, clones: h.clones, ownLine, limits: { maxFileBytes: 1024 * 1024, maxFilesPerCommit: 2000 },
    projectsDir: path.join(h.dataDir, 'projects'), multiUser: true,
    presence: () => presence, presenceHealthy: () => healthy.current, hasActiveRun,
    openReviews: (a, p, c) => review.openReviewsByRef(a, p, c),
    // As server.ts wires it: every `/work` read takes the team version into an own line with nothing ahead.
    autoSyncFromTeam: (a, p) => publish.autoSyncFromTeam(a, p),
    emit: (_id, p) => events.push(p as never), log: (m) => h.logs.push(m),
  });
  const actor = { current: h.actorU as RunActor | null };
  const app = express();
  app.use(express.json());
  const sendApiError = (res: express.Response, status: number, code: string, message: string, extra?: Record<string, unknown>) => { res.status(status).json({ error: { code, message, ...(extra ?? {}) } }); };
  const getProject = (pid: string) => { try { return h.project(pid); } catch { return null; } };
  registerProjectWorkRoutes(app, {
    multiUser: opts.multiUser ?? true, getProject, sendApiError,
    authorizeProjectRequest: async () => true, enforceWriteFiles: async () => true,
    runActorForRequest: () => actor.current, requireGitLabScope: null,
    isCloneBusy: (u, p) => h.clones.isBusy(u, p), work, controlKeyForRequest: () => 'odc_test', log: (m) => h.logs.push(m),
    updateFromTeam: (a, p, c, i) => publish.updateFromTeam(a, p, c, i),
  });
  const gateDeps = {
    multiUser: opts.multiUser ?? true, getProject, sendApiError,
    authorizeProjectRequest: async () => true, enforceWriteFiles: async () => true,
    runActorForRequest: () => actor.current, requireGitLabScope: null,
    isCloneBusy: (u: string, p: string) => h.clones.isBusy(u, p), log: (m: string) => h.logs.push(m),
    controlKeyForRequest: () => 'odc_test',
  };
  registerProjectGitLabPublishRoutes(app, { ...gateDeps, git: h.git, scaffold: h.scaffold, ownLine, publish, canRetryScaffold: async () => true });
  registerProjectGitLabReviewRoutes(app, { ...gateDeps, review });
  registerProjectHistoryRoutes(app, {
    projectHistory: history, getProject: (_db, pid) => getProject(pid), db: h.db, sendApiError,
    authorizeProjectRequest: async () => true, enforceWriteFiles: async () => true,
    runActorForRequest: () => actor.current, projectsDir: path.join(h.dataDir, 'projects'),
    applyUrlPreviewBridgesToHtml: (t) => t, setPreviewHeaders: () => {},
  });
  const server = await new Promise<http.Server>((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const call = async (method: string, route: string, body: unknown, as: RunActor | null | undefined, headers: Record<string, string> = {}) => {
    const previous = actor.current;
    if (as !== undefined) actor.current = as;
    try {
      const res = await fetch(`${url}${route}`, { method, headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...headers }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
      const text = await res.text();
      let parsed: unknown = text;
      try { parsed = JSON.parse(text); } catch { /* raw */ }
      return { status: res.status, body: parsed as any };
    } finally {
      actor.current = previous;
    }
  };
  return {
    h, history, ownLine, work, publish, review, policy, reported, project, presence, healthy, running, url, actor, events,
    settle: async () => { while (pending.length) await pending.splice(0).reduce((acc, p) => acc.then(() => p), Promise.resolve()); },
    async run(a, file, body, runId) {
      await h.clones.ensureUserClone(a, project());
      const root = h.clones.cloneRootFor(a.hubUserId, id).root;
      await writeFile(path.join(root, file), body);
      const r = await history.commitRun({ project: project(), runId, paths: [file], actor: a, prompt: runId });
      expect(r.kind, JSON.stringify(r)).toBe('committed');
      await ownLine.push(a, project(), { versionId: (r as { versionId: string }).versionId, trigger: 'run' });
      return (r as { versionId: string }).versionId;
    },
    get: (route, as) => call('GET', route, undefined, as),
    post: (route, body, as, headers) => call('POST', route, body, as, headers),
    local(a, ref) {
      const { root, gitDir } = h.clones.cloneRootFor(a.hubUserId, id);
      return execFileSync('git', ['rev-parse', '--verify', ref], { cwd: root, env: { ...process.env, GIT_DIR: gitDir }, encoding: 'utf8' }).trim();
    },
    close: async () => {
      __resetGitLabCloneResolverForTests();
      await new Promise<void>((resolve) => { server.closeAllConnections?.(); server.close(() => resolve()); });
      await h.gitlab.close();
      await rm(h.dataDir, { recursive: true, force: true });
    },
  };
}

/** The fake merges `source` into `target` in the bare repo (no MR): what F14f publishing produces. */
export function mergeIntoTeam(h: ScaffoldHarness, pathWithNamespace: string, source: string): string {
  const bare = h.gitlab.projects().find((p) => p.pathWithNamespace === pathWithNamespace)!.bareDir;
  const g = (args: string[], input?: string) => execFileSync('git', args, { cwd: bare, encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 'x', GIT_AUTHOR_EMAIL: 'x@e.t', GIT_COMMITTER_NAME: 'x', GIT_COMMITTER_EMAIL: 'x@e.t' }, ...(input !== undefined ? { input } : {}) }).trim();
  const target = g(['rev-parse', 'refs/heads/main']);
  const head = g(['rev-parse', source]);
  const tree = g(['merge-tree', '--write-tree', target, head]);
  const commit = g(['commit-tree', tree, '-p', target, '-p', head], `Merge ${source}\n`);
  g(['update-ref', 'refs/heads/main', commit, target]);
  return commit;
}
