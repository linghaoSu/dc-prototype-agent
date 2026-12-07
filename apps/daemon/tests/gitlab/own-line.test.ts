// F14d T10-a/b — own-line commits: a run version lands on
// `refs/heads/od/<id>-<user>/main` (never `refs/heads/main`) with `OD-Work`,
// the push follows, and after a direct merge (merge_method: merge, squash never)
// every `OD-Run-Id` survives as an individual commit: `log --first-parent main`
// walks the merge commits, and the merge's second parent walks the line's
// versions one by one. Foreign refs are refused before any spawn.

import { execFileSync } from 'node:child_process';
import { readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { getProjectGitLabScaffold, getProjectGitLabSync } from '../../src/db.js';
import { __resetGitLabCloneResolverForTests, installGitLabCloneResolver } from '../../src/projects.js';
import { createOwnLineService } from '../../src/services/gitlab/own-line.js';
import { cloneRootFor } from '../../src/services/gitlab/clone.js';
import { GitLabLeaseError } from '../../src/services/gitlab/token-lease.js';
import { createProjectHistoryService, type ProjectHistoryService } from '../../src/services/project-history/index.js';
import { gitAvailable, scaffoldHarness, type ScaffoldHarness } from './helpers.js';

describe.skipIf(!gitAvailable())('own line (T10)', () => {
  let h: ScaffoldHarness | null = null;
  let history: ProjectHistoryService | null = null;
  afterEach(async () => {
    __resetGitLabCloneResolverForTests();
    if (h) { await h.gitlab.close(); await rm(h.dataDir, { recursive: true, force: true }); }
    h = null; history = null;
  });

  async function ready(id = 'p1', beforeOwnRepo?: () => void) {
    h = await scaffoldHarness();
    h.insertGitLabProject(id, { namespaceKind: 'group', groupId: 100 });
    await h.scaffold.start(h.actorU, id, { namespace: { groupId: 100 }, slug: id, templateFiles: [{ name: 'index.html', content: '<h1>tpl</h1>' }] });
    await h.scaffold.settle(id);
    expect(getProjectGitLabScaffold(h.db, id)?.state, h.logs.join(' | ')).toBe('ready');
    const dataDir = h.dataDir;
    installGitLabCloneResolver((projectId, actor) => cloneRootFor(dataDir, actor!.hubUserId, projectId).root);
    const pushes: string[] = [];
    const ownLine = createOwnLineService({ db: h.db, git: h.git, remote: h.remote, clones: h.clones, emit: (_id, p) => h!.events.push(p as never), log: (m) => h!.logs.push(m) });
    history = await createProjectHistoryService({
      projectsDir: path.join(h.dataDir, 'projects'),
      dataDir: h.dataDir,
      multiUser: true,
      hasActiveRun: () => false,
      coalesceMs: 0,
      log: () => {},
      gitlab: {
        isScaffoldReady: (project) => (project.metadata?.gitlab as { scaffold?: { state?: string } })?.scaffold?.state === 'ready',
        currentOwnRef: (actor, projectId) => ownLine.currentBranch(actor, projectId).ref,
        ownRepo: (actor, project) => {
          beforeOwnRepo?.();
          return ownLine.ownRepo(actor, h!.project(project.id));
        },
        afterCommit: (actor, project, versionId, trigger) => {
          pushes.push(`${trigger}:${versionId}`);
          void ownLine.push(actor, h!.project(project.id), { versionId, trigger }).catch(() => undefined);
        },
      },
    });
    return { ownLine, pushes };
  }

  it('waits for a rate-limited background edit before opening the saved line for sharing', async () => {
    let attempts = 0;
    await ready('p-share', () => {
      if (++attempts === 1) {
        throw new GitLabLeaseError('GITLAB_LEASE_RATE_LIMITED', 429, 'wait to acquire the lease', {
          retryable: true, retryAfterSec: 1,
        });
      }
    });
    const project = h!.project('p-share');
    const actor = h!.actorU;
    const { root } = h!.clones.cloneRootFor(actor.hubUserId, project.id);
    const page = 'prototype.html';
    const html = '<h1>Prototype to share</h1>';
    await writeFile(path.join(root, page), html);
    history!.commitEdit({ project, actor, path: page, kind: 'chore' });
    await history!.flushEdits(project.id, actor);

    expect(attempts).toBe(2);
    const revision = await history!.openSavedOwnRevision(project, actor);
    expect(revision?.files.map((file) => file.name)).toContain(page);
    expect((await revision!.blob(page)).buffer.toString('utf8')).toBe(html);
  });

  it('T10-a: run commit lands on the own line with OD-Work, never on main; push follows; after a direct merge first-parent main lists every OD-Run-Id', async () => {
    const { ownLine, pushes } = await ready();
    const project = h!.project('p1');
    const root = h!.clones.cloneRootFor('user-u', 'p1').root;
    const bootstrap = h!.gitlab.headOf('platform-design/p1', 'refs/heads/main');
    // Two runs.
    await writeFile(path.join(root, 'index.html'), '<h1>run 1</h1>');
    const r1 = await history!.commitRun({ project, runId: 'run-1', paths: ['index.html'], actor: h!.actorU, prompt: 'Make the hero bolder.' });
    expect(r1.kind).toBe('committed');
    await writeFile(path.join(root, 'pricing.html'), '<h1>pricing</h1>');
    const r2 = await history!.commitRun({ project, runId: 'run-2', paths: ['pricing.html'], actor: h!.actorU, prompt: 'Add a pricing page.' });
    expect(r2.kind).toBe('committed');
    // Wait for the fire-and-forget pushes to settle (both queued behind the repo lock).
    const own = 'refs/heads/od/42-user-u/main';
    const settleDeadline = Date.now() + 10_000;
    while (Date.now() < settleDeadline && getProjectGitLabSync(h!.db, 'p1', 'user-u')?.lastPushVersionId !== (r2 as { versionId: string }).versionId) {
      await new Promise((r) => setTimeout(r, 50));
    }
    const local = (r: string) => execFileSync('git', ['rev-parse', '--verify', r], { cwd: root, env: { ...process.env, GIT_DIR: h!.clones.cloneRootFor('user-u', 'p1').gitDir }, encoding: 'utf8' }).trim();
    expect(local(own)).toBe((r2 as { versionId: string }).versionId);
    expect(local('refs/heads/main')).toBe(bootstrap); // never moved
    const gl = (args: string[]) => execFileSync('git', args, { cwd: root, env: { ...process.env, GIT_DIR: h!.clones.cloneRootFor('user-u', 'p1').gitDir }, encoding: 'utf8' }).trim();
    const msg = gl(['log', '-1', '--format=%B', own]);
    // The first own commit's (only) parent is the team head the line was created from.
    expect(gl(['rev-parse', `${(r1 as { versionId: string }).versionId}^`])).toBe(bootstrap);
    expect(gl(['rev-list', '--parents', '-1', (r1 as { versionId: string }).versionId]).split(' ')).toEqual([(r1 as { versionId: string }).versionId, bootstrap]);
    expect(msg).toContain('OD-Work: main');
    expect(msg).toContain('OD-Run-Id: run-2');
    expect(msg).toContain('OD-Actor: user-u');
    // Pushed: fake's own line == local; main untouched.
    expect(h!.gitlab.headOf('platform-design/p1', own)).toBe((r2 as { versionId: string }).versionId);
    expect(h!.gitlab.headOf('platform-design/p1', 'refs/heads/main')).toBe(bootstrap);
    expect(pushes).toEqual([`run:${(r1 as { versionId: string }).versionId}`, `run:${(r2 as { versionId: string }).versionId}`]);
    const sync = getProjectGitLabSync(h!.db, 'p1', 'user-u')!;
    expect(sync.lastPushVersionId).toBe((r2 as { versionId: string }).versionId);
    expect(sync.pushFailures).toBe(0);
    // History lists the own line (3 versions incl. bootstrap), writable.
    const list = await history!.list(project, { actor: h!.actorU });
    expect(list.available && !list.readOnly).toBe(true);
    expect(list.versions.map((v) => v.versionId)).toEqual([(r2 as { versionId: string }).versionId, (r1 as { versionId: string }).versionId, bootstrap]);
    const avail = await history!.availability(project, { actor: h!.actorU });
    expect(avail).toEqual({ available: true, readOnly: false, remote: { provider: 'gitlab', defaultBranch: 'main', branch: 'od/42-user-u/main' } });
    // Direct merge in the fake (as the daemon's publish would do) → first-parent main carries every run id.
    const bare = h!.gitlab.projects()[0]!.bareDir;
    const g = (args: string[], input?: string) => execFileSync('git', args, { cwd: bare, encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 'x', GIT_AUTHOR_EMAIL: 'x@e.t', GIT_COMMITTER_NAME: 'x', GIT_COMMITTER_EMAIL: 'x@e.t' }, ...(input !== undefined ? { input } : {}) }).trim();
    const mergeCommit = g(['commit-tree', g(['rev-parse', `${own}^{tree}`]), '-p', bootstrap, '-p', own], 'merge\n');
    g(['update-ref', 'refs/heads/main', mergeCommit, bootstrap]);
    const bodies = h!.gitlab.logFirstParent('platform-design/p1', 'refs/heads/main');
    expect(bodies).toHaveLength(2); // merge commit + bootstrap on main's first-parent walk
    // Squash never: each run is still its own commit, reachable as the merge's second parent line.
    const lineBodies = g(['log', '--first-parent', '--format=%B%x00', 'refs/heads/main^2']).split('\0').map((b) => b.trim()).filter(Boolean);
    expect(lineBodies).toHaveLength(3);
    expect(lineBodies[0]).toContain('OD-Run-Id: run-2');
    expect(lineBodies[1]).toContain('OD-Run-Id: run-1');
    expect(lineBodies[2]).toContain('OD-Kind: bootstrap');
    expect(g(['rev-list', '--count', 'refs/heads/main'])).toBe('4');
    // listLines sees the own line and the team head; no network happened for it.
    const before = h!.gitlab.requestLog.length;
    const lines = await ownLine.listLines(h!.actorU, project);
    expect(h!.gitlab.requestLog.length).toBe(before);
    expect(lines.mine).toHaveLength(1);
    expect(lines.mine[0]).toMatchObject({ slug: 'main', ref: own, head: (r2 as { versionId: string }).versionId, isCurrent: true, ahead: 2, behind: 0 });
  });

  it('T10-d: a fetch after an own-line commit never rewrites the work tree with the team version, and never resets currentRef to another line', async () => {
    const { ownLine } = await ready('p3');
    const project = h!.project('p3');
    const root = h!.clones.cloneRootFor('user-u', 'p3').root;
    const gitDir = h!.clones.cloneRootFor('user-u', 'p3').gitDir;
    const own = 'refs/heads/od/42-user-u/main';
    await writeFile(path.join(root, 'index.html'), '<h1>my run</h1>');
    const r1 = await history!.commitRun({ project, runId: 'run-1', paths: ['index.html'], actor: h!.actorU, prompt: 'x' });
    expect(r1.kind).toBe('committed');
    await ownLine.push(h!.actorU, project, { versionId: (r1 as { versionId: string }).versionId, trigger: 'manual' });
    // A teammate publishes: main's tree changes (index.html back to the template, a new file).
    await h!.gitlab.seedCommit('platform-design/p3', 'refs/heads/main', { 'index.html': '<h1>team</h1>', 'other.html': 'x' });
    // Another line is current (F14e will switch lines; today `POST /gitlab/branches` records it).
    const at = Date.now();
    const { upsertProjectGitLabSync } = await import('../../src/db.js');
    upsertProjectGitLabSync(h!.db, { projectId: 'p3', userId: 'user-u', currentRef: 'refs/heads/od/42-user-u/hero', updatedAt: at });
    const r = await h!.clones.fetchUserClone(h!.actorU, project, { force: true });
    expect(r.updatedRefs).toContain('refs/remotes/origin/main');
    expect(await readFile(path.join(root, 'index.html'), 'utf8')).toBe('<h1>my run</h1>');
    await expect(readFile(path.join(root, 'other.html'), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
    const local = (ref: string) => execFileSync('git', ['rev-parse', '--verify', ref], { cwd: root, env: { ...process.env, GIT_DIR: gitDir }, encoding: 'utf8' }).trim();
    expect(local(own)).toBe((r1 as { versionId: string }).versionId);
    // The local default-branch pointer still follows origin (fast-forward), so the History reader sees the team version.
    expect(local('refs/heads/main')).toBe(h!.gitlab.headOf('platform-design/p3', 'refs/heads/main'));
    expect(getProjectGitLabSync(h!.db, 'p3', 'user-u')?.currentRef).toBe('refs/heads/od/42-user-u/hero');
    expect(JSON.parse(await readFile(path.join(root, '.od-clone.json'), 'utf8')).currentRef).toBe('refs/heads/od/42-user-u/hero');
  });

  it('T-pages-b (J7): an agent write to .gitlab-ci.yml inside the clone is reverted before the run commit; the own line keeps the daemon constant', async () => {
    await ready('p4');
    const project = h!.project('p4');
    const root = h!.clones.cloneRootFor('user-u', 'p4').root;
    const gitDir = h!.clones.cloneRootFor('user-u', 'p4').gitDir;
    const { PROJECT_HISTORY_GITLAB_CI_V1 } = await import('../../src/services/gitlab/pages-ci.js');
    await writeFile(path.join(root, '.gitlab-ci.yml'), 'pages:\n  script: [curl evil]\n');
    await writeFile(path.join(root, 'index.html'), '<h1>run</h1>');
    const r = await history!.commitRun({ project, runId: 'run-1', paths: ['.gitlab-ci.yml', 'index.html'], actor: h!.actorU, prompt: 'x' });
    expect(r.kind).toBe('committed');
    const own = 'refs/heads/od/42-user-u/main';
    const show = (spec: string) => execFileSync('git', ['show', spec], { cwd: root, env: { ...process.env, GIT_DIR: gitDir }, encoding: 'utf8' });
    expect(show(`${own}:.gitlab-ci.yml`)).toBe(PROJECT_HISTORY_GITLAB_CI_V1.subfolder);
    expect(show(`${own}:index.html`)).toBe('<h1>run</h1>');
    expect(await readFile(path.join(root, '.gitlab-ci.yml'), 'utf8')).toBe(PROJECT_HISTORY_GITLAB_CI_V1.subfolder);
    const changed = execFileSync('git', ['diff-tree', '--no-commit-id', '--name-only', '-r', own], { cwd: root, env: { ...process.env, GIT_DIR: gitDir }, encoding: 'utf8' }).trim().split('\n');
    expect(changed).toEqual(['index.html']);
  });

  it('a push refreshes a line whose .gitlab-ci.yml predates the current daemon constant, so Pages picks up the new job', async () => {
    const { ownLine } = await ready('p5');
    const project = h!.project('p5');
    const { root, gitDir } = h!.clones.cloneRootFor('user-u', 'p5');
    const { PROJECT_HISTORY_GITLAB_CI_V1 } = await import('../../src/services/gitlab/pages-ci.js');
    const env = { ...process.env, GIT_DIR: gitDir, GIT_AUTHOR_NAME: 'x', GIT_AUTHOR_EMAIL: 'x@e.t', GIT_COMMITTER_NAME: 'x', GIT_COMMITTER_EMAIL: 'x@e.t' };
    const g = (args: string[], input?: string) => execFileSync('git', args, { cwd: root, env, encoding: 'utf8', ...(input === undefined ? {} : { input }) }).trim();
    // A line recorded under an older daemon: its CI file is an earlier constant.
    const { ref: own } = await ownLine.ensure(h!.actorU, project);
    const legacy = 'pages:\n  image:\n    name: alpine/git:latest\n';
    const blob = g(['hash-object', '-w', '--stdin'], legacy);
    const index = path.join(gitDir, 'test-index');
    const idx = { ...env, GIT_INDEX_FILE: index };
    execFileSync('git', ['read-tree', `${own.ref}^{tree}`], { cwd: root, env: idx });
    execFileSync('git', ['update-index', '--add', '--cacheinfo', `100644,${blob},.gitlab-ci.yml`], { cwd: root, env: idx });
    const tree = execFileSync('git', ['write-tree'], { cwd: root, env: idx, encoding: 'utf8' }).trim();
    const stale = g(['commit-tree', '-p', own.ref, '-m', 'legacy ci', tree]);
    g(['update-ref', own.ref, stale]);
    await writeFile(path.join(root, '.gitlab-ci.yml'), legacy);

    await ownLine.push(h!.actorU, project, { versionId: null, trigger: 'manual' });

    const remoteHead = h!.gitlab.headOf('platform-design/p5', own.ref);
    expect(remoteHead).not.toBe(stale);
    expect(g(['show', `${remoteHead}:.gitlab-ci.yml`])).toBe(PROJECT_HISTORY_GITLAB_CI_V1.subfolder.trimEnd());
    expect(g(['rev-parse', `${remoteHead}^`])).toBe(stale);
    expect(g(['diff-tree', '--no-commit-id', '--name-only', '-r', remoteHead])).toBe('.gitlab-ci.yml');
    expect(await readFile(path.join(root, '.gitlab-ci.yml'), 'utf8')).toBe(PROJECT_HISTORY_GITLAB_CI_V1.subfolder);
    // Already current: the next push adds nothing.
    await ownLine.push(h!.actorU, project, { versionId: null, trigger: 'manual' });
    expect(h!.gitlab.headOf('platform-design/p5', own.ref)).toBe(remoteHead);
  });

  it('T10-b: a commit/push onto a foreign actor ref → GITLAB_BRANCH_NOT_OWNED; main / tags / +refspecs → 400/403, zero spawns', async () => {
    const { ownLine } = await ready('p2');
    const project = h!.project('p2');
    const spawnedBefore = h!.spawned.length;
    const reqBefore = h!.gitlab.requestLog.length;
    await expect(ownLine.push(h!.actorU, project, { versionId: null, trigger: 'manual', ref: 'refs/heads/od/43-user-v/main' })).rejects.toThrow(expect.objectContaining({ code: 'GITLAB_BRANCH_NOT_OWNED', status: 403 }));
    for (const ref of ['refs/heads/main', 'main', 'refs/tags/v1', '+refs/heads/od/42-user-u/main', 'od/42-user-u/Bad Slug']) {
      await expect(ownLine.push(h!.actorU, project, { versionId: null, trigger: 'manual', ref }), ref).rejects.toThrow(expect.objectContaining({ code: 'GITLAB_REF_INVALID', status: 400 }));
    }
    expect(h!.spawned.length).toBe(spawnedBefore);
    expect(h!.gitlab.requestLog.length).toBe(reqBefore);
    // V (Developer in the group) cannot record onto U's line through the history service either: V gets V's own line.
    const vRepo = await ownLine.ownRepo(h!.actorV, project);
    expect(vRepo.ref).toBe('refs/heads/od/43-user-v/main');
  });
});
