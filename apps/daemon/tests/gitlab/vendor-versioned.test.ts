// #70 — `vendor/` is versioned in a GitLab team project. The project-history
// `.gitignore` V1 listed `vendor/`, so an agent's `vendor/dce/*` (the libraries
// its pages load) never reached the own line, the team version or GitLab Pages:
// the author's preview read the files from their own clone while every teammate
// got 404s. The live case (`infery-test`): the own line held `shared/*` and
// `assets/design-system/*` but none of `vendor/dce/*`.
//
// Here the team version still carries `.gitignore` V1 (a repo created before
// #70), and V's run writes `vendor/dce/x.css`: the run's version records it,
// migrates the `.gitignore` to V2 and records the vendor files the old rule
// had hidden; a second version adds nothing more; the team version has them
// after V publishes.

import { execFileSync } from 'node:child_process';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { getProjectGitLabScaffold } from '../../src/db.js';
import { __resetGitLabCloneResolverForTests, installGitLabCloneResolver } from '../../src/projects.js';
import { cloneRootFor } from '../../src/services/gitlab/clone.js';
import { createOwnLineService } from '../../src/services/gitlab/own-line.js';
import { createPublishService } from '../../src/services/gitlab/publish.js';
import { createProjectHistoryService } from '../../src/services/project-history/index.js';
import { PROJECT_HISTORY_GITIGNORE_V1, PROJECT_HISTORY_GITIGNORE_V2 } from '../../src/services/project-history/repo.js';
import { gitAvailable, scaffoldHarness, type ScaffoldHarness } from './helpers.js';

const git = (gitDir: string, args: string[], input?: string): string =>
  execFileSync('git', [`--git-dir=${gitDir}`, ...args], { encoding: 'utf8', ...(input !== undefined ? { input } : {}) }).trim();

/** Rewrites `ref` in the fake's bare repo to a child of it whose `.gitignore` is V1 (plumbing only: no hooks). */
function commitV1Gitignore(bareDir: string, ref: string): string {
  const parent = git(bareDir, ['rev-parse', ref]);
  const blob = git(bareDir, ['hash-object', '-w', '--stdin'], PROJECT_HISTORY_GITIGNORE_V1);
  const entries = git(bareDir, ['ls-tree', parent]).split('\n').filter((line) => !line.endsWith('\t.gitignore'));
  entries.push(`100644 blob ${blob}\t.gitignore`);
  const tree = git(bareDir, ['mktree'], `${entries.join('\n')}\n`);
  const env = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };
  const commit = execFileSync('git', [`--git-dir=${bareDir}`, 'commit-tree', tree, '-p', parent, '-m', 'chore: history before #70'], { encoding: 'utf8', env }).trim();
  git(bareDir, ['update-ref', ref, commit]);
  return commit;
}

describe.skipIf(!gitAvailable())('#70 vendor/ in a GitLab team project', () => {
  let h: ScaffoldHarness | null = null;
  afterEach(async () => {
    __resetGitLabCloneResolverForTests();
    if (h) { await h.gitlab.close(); await rm(h.dataDir, { recursive: true, force: true }); }
    h = null;
  });

  it('a run writing vendor/ on a V1 line records it, migrates the .gitignore once, and the team version gets it', async () => {
    h = await scaffoldHarness();
    h.insertGitLabProject('p1', { namespaceKind: 'group', groupId: 100, workspaceId: 'ws-100' });
    await h.scaffold.start(h.actorU, 'p1', { namespace: { groupId: 100 }, slug: 'p1', templateFiles: [{ name: 'index.html', content: '<h1>tpl</h1>' }] });
    await h.scaffold.settle('p1');
    expect(getProjectGitLabScaffold(h.db, 'p1')?.state, h.logs.join(' | ')).toBe('ready');
    const bare = h.gitlab.projects()[0]!.bareDir;
    // A team version from before #70.
    commitV1Gitignore(bare, 'refs/heads/main');

    const dataDir = h.dataDir;
    installGitLabCloneResolver((projectId, actor) => cloneRootFor(dataDir, actor!.hubUserId, projectId).root);
    const hh = h;
    const ownLine = createOwnLineService({ db: h.db, git: h.git, remote: h.remote, clones: h.clones, emit: (_id, p) => hh.events.push(p as never), log: (m) => hh.logs.push(m) });
    const history = await createProjectHistoryService({
      projectsDir: path.join(h.dataDir, 'projects'), dataDir: h.dataDir, multiUser: true, hasActiveRun: () => false, coalesceMs: 0, log: () => {},
      gitlab: {
        isScaffoldReady: (project) => (project.metadata?.gitlab as { scaffold?: { state?: string } })?.scaffold?.state === 'ready',
        ownRepo: (actor, project) => ownLine.ownRepo(actor, hh.project(project.id)),
      },
    });
    const project = () => hh.project('p1');

    // V's first clone materializes the V1 team version.
    await h.clones.ensureUserClone(h.actorV, project());
    const root = h.clones.cloneRootFor('user-v', 'p1').root;
    expect(await readFile(path.join(root, '.gitignore'), 'utf8')).toBe(PROJECT_HISTORY_GITIGNORE_V1);
    // The run: a page plus the libraries it loads, and one vendor file it did not touch this turn.
    await mkdir(path.join(root, 'vendor', 'dce', 'preview'), { recursive: true });
    await writeFile(path.join(root, 'index.html'), '<link rel="stylesheet" href="vendor/dce/x.css"><h1>run</h1>');
    await writeFile(path.join(root, 'vendor', 'dce', 'x.css'), 'h1{color:red}');
    await writeFile(path.join(root, 'vendor', 'dce', 'preview', 'app-shell.css'), 'body{margin:0}');
    const first = await history.commitRun({ project: project(), runId: 'run-1', paths: ['index.html', 'vendor/dce/x.css'], actor: h.actorV, prompt: 'build' });
    expect(first.kind, JSON.stringify(first)).toBe('committed');
    const v1 = (first as { versionId: string }).versionId;
    const { gitDir } = h.clones.cloneRootFor('user-v', 'p1');
    const tree1 = git(gitDir, ['ls-tree', '-r', '--name-only', v1]).split('\n');
    expect(tree1).toEqual(expect.arrayContaining(['index.html', 'vendor/dce/x.css', 'vendor/dce/preview/app-shell.css', '.gitignore']));
    expect(git(gitDir, ['show', `${v1}:.gitignore`])).toBe(PROJECT_HISTORY_GITIGNORE_V2.trim());
    expect(await readFile(path.join(root, '.gitignore'), 'utf8')).toBe(PROJECT_HISTORY_GITIGNORE_V2);

    // Idempotent: the next version records only what it touched.
    await writeFile(path.join(root, 'index.html'), '<h1>run 2</h1>');
    const second = await history.commitRun({ project: project(), runId: 'run-2', paths: ['index.html'], actor: h.actorV, prompt: 'again' });
    expect(second.kind).toBe('committed');
    const changed = git(gitDir, ['diff-tree', '--no-commit-id', '-r', '--name-only', (second as { versionId: string }).versionId]).split('\n');
    expect(changed).toEqual(['index.html']);

    // Shared: V's line on GitLab, then the team version once V publishes.
    await ownLine.push(h.actorV, project(), { versionId: (second as { versionId: string }).versionId, trigger: 'run' });
    const publish = createPublishService({
      db: h.db, git: h.git, api: h.api, remote: h.remote, lease: h.lease, clones: h.clones, ownLine,
      limits: { maxFileBytes: 1024 * 1024 }, hasActiveRun: () => false,
      gitlabUrl: () => hh.gitlab.url,
      mergePolicyFor: async () => ({ mergePolicy: 'direct_merge', requiredApprovals: 0 }),
      emit: (_id, p) => hh.events.push(p as never),
      log: (m) => hh.logs.push(m),
      sleep: async () => {},
    });
    const res = await publish.publish(h.actorV, project(), { controlKey: 'odc_test' }, { expectedOwnHead: (second as { versionId: string }).versionId });
    expect(res.kind).toBe('merged');
    const team = git(bare, ['ls-tree', '-r', '--name-only', 'refs/heads/main']).split('\n');
    expect(team).toEqual(expect.arrayContaining(['vendor/dce/x.css', 'vendor/dce/preview/app-shell.css']));
  }, 60_000);
});
