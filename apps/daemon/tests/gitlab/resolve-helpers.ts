// F14g test harness: the F14d scaffold harness + own line + history + publish
// for two users (U, V), with helpers to land a run on a line, publish V to the
// team version, and read blobs/refs straight from a clone's git dir.

import { execFileSync } from 'node:child_process';
import { writeFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { expect } from 'vitest';

import type { RunActor } from '../../src/auth/principal.js';
import { getProjectGitLabScaffold } from '../../src/db.js';
import { installGitLabCloneResolver } from '../../src/projects.js';
import type { GitLabProjectRecord } from '../../src/services/gitlab/clone.js';
import { cloneRootFor } from '../../src/services/gitlab/clone.js';
import { createOwnLineService, type OwnLineService } from '../../src/services/gitlab/own-line.js';
import { createPublishService, type MergePolicy, type PublishService } from '../../src/services/gitlab/publish.js';
import { createProjectHistoryService, type ProjectHistoryService } from '../../src/services/project-history/index.js';
import { scaffoldHarness, type ScaffoldHarness } from './helpers.js';

export interface ResolveHarness {
  h: ScaffoldHarness;
  history: ProjectHistoryService;
  ownLine: OwnLineService;
  publish: PublishService;
  policy: { current: MergePolicy };
  project: () => GitLabProjectRecord;
  ctx: { controlKey: string };
  /** Writes `file` in the actor's clone, records a run version with `prompt`, pushes the own line. */
  run(actor: RunActor, files: Record<string, string | Buffer>, runId: string, prompt?: string): Promise<string>;
  /** git plumbing against a user's clone (test-side reads only). */
  local(actor: RunActor, args: string[]): string;
  localBuf(actor: RunActor, args: string[]): Buffer;
  cloneRoot(actor: RunActor): { root: string; gitDir: string };
  hasActiveRun: { current: boolean; for: string };
}

export async function resolveHarness(policy: MergePolicy = { mergePolicy: 'direct_merge', requiredApprovals: 0 }, id = 'p1'): Promise<ResolveHarness> {
  const h = await scaffoldHarness();
  h.insertGitLabProject(id, { namespaceKind: 'group', groupId: 100, workspaceId: 'ws-100' });
  await h.scaffold.start(h.actorU, id, { namespace: { groupId: 100 }, slug: id, templateFiles: [{ name: 'index.html', content: '<h1>tpl</h1>' }, { name: 'notes.md', content: 'base\n' }, { name: 'tokens.js', content: 'export const a = 1;\n' }] });
  await h.scaffold.settle(id);
  expect(getProjectGitLabScaffold(h.db, id)?.state, h.logs.join(' | ')).toBe('ready');
  const dataDir = h.dataDir;
  installGitLabCloneResolver((projectId, actor) => cloneRootFor(dataDir, actor!.hubUserId, projectId).root);
  const ownLine = createOwnLineService({ db: h.db, git: h.git, remote: h.remote, clones: h.clones, emit: (_id, p) => h.events.push(p as never), log: (m) => h.logs.push(m) });
  const hasActiveRun = { current: false, for: 'user-u' };
  const history = await createProjectHistoryService({
    projectsDir: path.join(h.dataDir, 'projects'), dataDir: h.dataDir, multiUser: true, hasActiveRun: () => hasActiveRun.current, coalesceMs: 0, log: () => {},
    gitlab: {
      isScaffoldReady: (project) => (project.metadata?.gitlab as { scaffold?: { state?: string } })?.scaffold?.state === 'ready',
      ownRepo: (actor, project) => ownLine.ownRepo(actor, h.project(project.id)),
    },
  });
  const pol = { current: policy };
  const publish = createPublishService({
    db: h.db, git: h.git, api: h.api, remote: h.remote, lease: h.lease, clones: h.clones, ownLine,
    limits: { maxFileBytes: 1024 * 1024 }, hasActiveRun: () => false,
    gitlabUrl: () => h.gitlab.url,
    mergePolicyFor: async () => pol.current,
    emit: (_id, p) => h.events.push(p as never),
    log: (m) => h.logs.push(m),
  });
  const project = () => h.project(id);
  const cloneRoot = (actor: RunActor) => h.clones.cloneRootFor(actor.hubUserId, id);
  const localBuf = (actor: RunActor, args: string[]) => {
    const r = cloneRoot(actor);
    return execFileSync('git', args, { cwd: r.root, env: { ...process.env, GIT_DIR: r.gitDir, GIT_CONFIG_NOSYSTEM: '1' } });
  };
  return {
    h, history, ownLine, publish, policy: pol, project, ctx: { controlKey: 'odc_test' }, hasActiveRun,
    async run(actor, files, runId, prompt) {
      await h.clones.ensureUserClone(actor, project());
      const root = cloneRoot(actor).root;
      for (const [file, body] of Object.entries(files)) {
        await mkdir(path.dirname(path.join(root, file)), { recursive: true });
        await writeFile(path.join(root, file), body);
      }
      const r = await history.commitRun({ project: project(), runId, paths: Object.keys(files), actor, prompt: prompt ?? `Prompt for ${runId}` });
      expect(r.kind, JSON.stringify(r)).toBe('committed');
      await ownLine.push(actor, project(), { versionId: (r as { versionId: string }).versionId, trigger: 'run' });
      return (r as { versionId: string }).versionId;
    },
    local: (actor, args) => localBuf(actor, args).toString('utf8').trim(),
    localBuf,
    cloneRoot,
  };
}

export const ownRefU = 'refs/heads/od/42-user-u/main';
export const ownRefV = 'refs/heads/od/43-user-v/main';
