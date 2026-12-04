// T-classify — F14c §7: a GitLab-backed project classifies as `gitlab` /
// `gitlab-unmaterialized` (per requester), `availability` carries
// `remote:{provider:'gitlab'}` read-only, `commitRun` answers
// `skipped:'gitlab-pending'` (the run stays succeeded), and the collab runtime picks the GitLab adapter per project.

import { execFileSync } from 'node:child_process';
import { mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { __resetGitLabCloneResolverForTests, installGitLabCloneResolver } from '../../src/projects.js';
import { selectPerProjectAdapter } from '../../src/collab/runtime.js';
import { createGitLabResourcePublishAdapter, versionNumberForSha } from '../../src/collab/gitlab-resource-publish-adapter.js';
import type { ResourcePublishAdapter } from '../../src/collab/publish-scheduler.js';
import { cloneRootFor } from '../../src/services/gitlab/clone.js';
import { ensureRepoInitialized } from '../../src/services/project-history/repo.js';
import { createFixture, fakeActor, gitAvailable, type Fixture } from './helpers.js';

const gitlab = { provider: 'gitlab', projectId: 7, pathWithNamespace: 'g/p', webUrl: 'https://gitlab.example.test/g/p', defaultBranch: 'main' };

describe.skipIf(!gitAvailable())('classify() for GitLab-backed projects (T-classify)', () => {
  let fx: Fixture | null = null;
  afterEach(async () => { __resetGitLabCloneResolverForTests(); await fx?.cleanup(); fx = null; });

  it('no actor → not-enabled/empty; unmaterialized → available read-only with remote; materialized → lists remote default branch; commitRun → skipped gitlab-pending', async () => {
    fx = await createFixture({ multiUser: true });
    const dataDir = fx.dataDir;
    installGitLabCloneResolver((projectId, actor) => cloneRootFor(dataDir, actor!.hubUserId, projectId).root);
    const project = { id: 'gl1', metadata: { kind: 'prototype', gitlab, history: { mode: 'gitlab' } } };
    const U = fakeActor({ hubUserId: 'user-u', name: 'U' });
    const V = fakeActor({ hubUserId: 'user-v', name: 'V' });

    // No actor: reads say not-enabled (no clone to look at); writes skip with actor-required.
    expect(await fx.service.availability(project)).toEqual({ available: false, reason: 'not-enabled' });
    expect((await fx.service.list(project)).versions).toEqual([]);
    expect(await fx.service.commitRun({ project, runId: 'r0', paths: ['index.html'] })).toEqual({ kind: 'skipped', reason: 'actor-required' });

    // U has no clone yet: gitlab-unmaterialized → available, read-only, remote facts, empty list.
    const availU = await fx.service.availability(project, { actor: U });
    expect(availU).toEqual({ available: true, readOnly: true, remote: { provider: 'gitlab', defaultBranch: 'main', branch: null } });
    const emptyList = await fx.service.list(project, { actor: U });
    expect(emptyList.versions).toEqual([]);
    expect(emptyList.available && emptyList.readOnly).toBe(true);
    // Own-line commits are F14d: the run's commit is skipped and the run stays succeeded.
    expect(await fx.service.commitRun({ project, runId: 'r1', paths: ['index.html'], actor: U })).toEqual({ kind: 'skipped', reason: 'gitlab-pending' });
    expect(await fx.service.commitNow({ project, path: 'index.html', actor: U })).toEqual({ kind: 'skipped', reason: 'gitlab-pending' });
    await expect(fx.service.restore(project, 'a'.repeat(40), { actor: U })).rejects.toMatchObject({ code: 'HISTORY_REPO_READ_ONLY' });

    // Materialize U's clone by hand (external git dir) with one commit on refs/remotes/origin/main.
    const { root, gitDir } = cloneRootFor(dataDir, 'user-u', 'gl1');
    await mkdir(root, { recursive: true });
    await ensureRepoInitialized(fx.service.git!, { root, gitDir, layout: 'external', defaultBranch: 'main' });
    await writeFile(path.join(root, 'index.html'), '<h1>x</h1>');
    const env = { ...process.env, GIT_DIR: gitDir, GIT_WORK_TREE: root, GIT_CONFIG_NOSYSTEM: '1', HOME: dataDir, GIT_AUTHOR_NAME: 'a', GIT_AUTHOR_EMAIL: 'a@x', GIT_COMMITTER_NAME: 'a', GIT_COMMITTER_EMAIL: 'a@x' };
    const g = (args: string[]) => execFileSync('git', args, { cwd: root, env, encoding: 'utf8' }).trim();
    g(['add', 'index.html']);
    g(['commit', '-q', '-m', 'feat: remote seed']);
    const sha = g(['rev-parse', 'HEAD']);
    g(['update-ref', 'refs/remotes/origin/main', sha]);
    const listU = await fx.service.list(project, { actor: U });
    expect(listU.available && listU.readOnly).toBe(true);
    expect(listU.versions.map((v) => v.versionId)).toEqual([sha]);
    expect((await fx.service.detail(project, sha, { actor: U })).version.versionId).toBe(sha);
    expect((await fx.service.blob(project, sha, 'index.html', { actor: U })).buffer.toString()).toBe('<h1>x</h1>');
    // V still has no clone: per-user classification.
    expect((await fx.service.list(project, { actor: V })).versions).toEqual([]);
    // A planted .git in U's work tree → invalid → repo-invalid.
    await symlink(gitDir, path.join(root, '.git'));
    expect(await fx.service.availability(project, { actor: U })).toEqual({ available: false, reason: 'repo-invalid' });
    await rm(path.join(root, '.git'));
    // M12: history derives BOTH clone paths from the layout owner (services/gitlab/layout.ts), never
    // `${root}.git`; a resolver hook that disagrees with the layout classifies as repo-invalid.
    installGitLabCloneResolver((projectId, actor) => path.join(dataDir, 'elsewhere', actor!.hubUserId, projectId));
    await mkdir(path.join(dataDir, 'elsewhere', 'user-u', 'gl1'), { recursive: true });
    expect(await fx.service.availability(project, { actor: U })).toEqual({ available: false, reason: 'repo-invalid' });
    installGitLabCloneResolver((projectId, actor) => cloneRootFor(dataDir, actor!.hubUserId, projectId).root);
    expect((await fx.service.list(project, { actor: U })).versions.map((v) => v.versionId)).toEqual([sha]);
    // Non-GitLab managed projects are byte-identical: no actor needed.
    await fx.write('m1', 'index.html', '<h1>m</h1>');
    expect((await fx.service.commitRun({ project: { id: 'm1' }, runId: 'r2', paths: ['index.html'] })).kind).toBe('committed');
  });
});

describe('adapter selection (T-classify)', () => {
  it('selectPerProjectAdapter routes GitLab projects to the GitLab adapter and everything else to CAS', async () => {
    const calls: string[] = [];
    const mk = (name: string): ResourcePublishAdapter => ({
      publish: async (i) => { calls.push(`${name}:publish:${i.projectId}`); return null; },
      syncLatest: async (i) => { calls.push(`${name}:sync:${i.projectId}`); return null; },
      pull: async (i) => { calls.push(`${name}:pull:${i.projectId}`); return null; },
      unpublish: async (i) => { calls.push(`${name}:unpublish:${i.projectId}`); },
    });
    const a = selectPerProjectAdapter(mk('cas'), mk('gitlab'), (id) => id.startsWith('gl'));
    await a.publish({ projectId: 'gl1', reason: 'x' });
    await a.publish({ projectId: 'm1', reason: 'x' });
    await a.syncLatest!({ projectId: 'gl1' });
    await a.pull!({ projectId: 'm1' });
    await a.unpublish!({ projectId: 'gl1' });
    expect(calls).toEqual(['gitlab:publish:gl1', 'cas:publish:m1', 'gitlab:sync:gl1', 'cas:pull:m1', 'gitlab:unpublish:gl1']);
    // Without a GitLab adapter the CAS adapter is returned as-is.
    const cas = mk('cas');
    expect(selectPerProjectAdapter(cas, undefined, undefined)).toBe(cas);
  });

  it('GitLab adapter: publish → null + team_sync_skipped f14d; pull without actor → GITLAB_ACTOR_REQUIRED; unpublish no-op', async () => {
    const logs: string[] = [];
    const adapter = createGitLabResourcePublishAdapter({
      remote: {} as never,
      clones: { cloneRootFor: (u: string, p: string) => ({ root: `/x/${u}/${p}`, gitDir: `/x/${u}/${p}.git` }) } as never,
      getProject: (id) => (id === 'gl1' ? { id, metadata: { gitlab } } as never : null),
      actorFor: () => null,
      log: (m) => logs.push(m),
    });
    expect(await adapter.publish({ projectId: 'gl1', reason: 'file-change' })).toBeNull();
    expect(logs.some((l) => l.includes('team_sync_skipped') && l.includes('f14d'))).toBe(true);
    await expect(adapter.pull!({ projectId: 'gl1' })).rejects.toMatchObject({ code: 'GITLAB_ACTOR_REQUIRED', status: 403 });
    await expect(adapter.syncLatest!({ projectId: 'gl1' })).rejects.toMatchObject({ code: 'GITLAB_ACTOR_REQUIRED' });
    expect(await adapter.pull!({ projectId: 'nope' })).toBeNull();
    await expect(adapter.unpublish!({ projectId: 'gl1' })).resolves.toBeUndefined();
    expect(versionNumberForSha('0000000000ff' + 'a'.repeat(28))).toBe(255);
  });
});
