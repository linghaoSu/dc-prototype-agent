// F14i T-conn-a/b/c/d — connecting a managed project with F13e versions to a
// GitLab group through the scaffold machine: history lands verbatim under one
// daemon-owned `OD-Kind: connect` commit, exactly one ticketed push to `main`,
// retry adopts / refuses correctly, and `metadata.gitlab` + `history.mode`
// flip only at READY.

import { execFileSync } from 'node:child_process';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { getProjectGitLabScaffold } from '../../src/db.js';
import { resolveProjectDir } from '../../src/projects.js';
import { CONNECT_PENDING_KEY, connectBootstrap, inTreeRepo, preflightConnect, type ConnectSource } from '../../src/services/gitlab/connect.js';
import { bootstrapRefspec } from '../../src/services/gitlab/refs.js';
import { parseCommitMessage } from '../../src/services/project-history/message.js';
import { readHead } from '../../src/services/project-history/repo.js';
import { gitAvailable, scaffoldHarness, type ScaffoldHarness, T } from './helpers.js';

const SHA = /^[0-9a-f]{40}$/u;

/** Three F13e run versions on the in-tree repo; returns the head and the run ids. */
async function seedVersions(h: ScaffoldHarness, id: string): Promise<{ head: string; runIds: string[] }> {
  const root = path.join(h.projectsDir, id);
  await mkdir(root, { recursive: true });
  const project = { id, metadata: h.project(id).metadata };
  const runIds: string[] = [];
  for (let i = 1; i <= 3; i += 1) {
    await writeFile(path.join(root, 'index.html'), `<h1>v${i}</h1>`);
    if (i === 2) await writeFile(path.join(root, 'about.html'), '<p>about</p>');
    const runId = `run-${id}-${i}`;
    const r = await h.history.commitRun({ project, runId, paths: i === 2 ? ['index.html', 'about.html'] : ['index.html'], actor: h.actorU, prompt: `step ${i}` });
    expect(r.kind, JSON.stringify(r)).toBe('committed');
    runIds.push(runId);
  }
  const head = await readHead(h.git, inTreeRepo(root));
  expect(head).toMatch(SHA);
  return { head: head!, runIds };
}

function bareGit(bare: string, args: string[]): string {
  return execFileSync('git', args, { cwd: bare, encoding: 'utf8' }).trim();
}

/** `log --first-parent` parsed message by message. `%x00` separates records; each record after the first carries git's own leading newline. */
function firstParentMessages(bare: string): ReturnType<typeof parseCommitMessage>[] {
  return bareGit(bare, ['log', '--first-parent', '--format=%B%x00', 'refs/heads/main'])
    .split('\u0000')
    .map((m) => m.replace(/^\n+/u, ''))
    .filter((m) => m.trim().length > 0)
    .map((m) => parseCommitMessage(m));
}

const source = (priorHead: string): ConnectSource => ({ kind: 'existing', priorHead });

describe.skipIf(!gitAvailable())('connect an existing managed project (F14i)', () => {
  let h: ScaffoldHarness | null = null;
  afterEach(async () => {
    if (h) { await h.gitlab.close(); await rm(h.dataDir, { recursive: true, force: true }); }
    h = null;
  });

  const rest = (x: ScaffoldHarness) => x.gitlab.requestLog.filter((r) => r.path.startsWith('/api/v4/')).map((r) => `${r.method} ${r.path.slice('/api/v4/'.length).split('?')[0]}`);

  it('T-conn-a: history lands verbatim — one connect commit whose first parent is the prior head; every OD-Run-Id survives; no fresh "start version history"', async () => {
    h = await scaffoldHarness();
    h.insertManagedProject('c1');
    const { head: priorHead, runIds } = await seedVersions(h, 'c1');
    const priorTree = bareGit(path.join(h.projectsDir, 'c1'), ['rev-parse', `${priorHead}^{tree}`]);
    await h.connect(h.actorU, 'c1', { namespace: { groupId: 100 }, slug: 'checkout-redesign', source: source(priorHead) });
    await h.scaffold.settle('c1');
    const row = getProjectGitLabScaffold(h.db, 'c1')!;
    expect(row.state, JSON.stringify({ row, logs: h.logs })).toBe('ready');
    const bare = h.gitlab.projects().find((p) => p.pathWithNamespace === 'platform-design/checkout-redesign')!.bareDir;
    const remoteHead = h.gitlab.headOf('platform-design/checkout-redesign', 'refs/heads/main');
    expect(remoteHead).toBe(row.bootstrapSha);
    expect(remoteHead).not.toBe(priorHead);
    const msg = parseCommitMessage(bareGit(bare, ['log', '-1', '--format=%B', 'refs/heads/main']));
    expect(msg.kind).toBe('connect');
    expect(msg.connectFrom).toBe(priorHead);
    expect(msg.title).toBe('connect to team version');
    expect(bareGit(bare, ['rev-parse', 'refs/heads/main^1'])).toBe(priorHead);
    expect(bareGit(bare, ['rev-parse', 'refs/heads/main^1^{tree}'])).toBe(priorTree);
    const firstParent = firstParentMessages(bare);
    const seenRuns = firstParent.map((m) => m.runId).filter(Boolean);
    expect(seenRuns.sort()).toEqual([...runIds].sort());
    // Exactly one bootstrap (the F13e one, before any connect); nothing titled "start version history" after the connect.
    const titles = firstParent.map((m) => m.title);
    expect(titles[0]).toBe('connect to team version');
    expect(titles.filter((t) => t === 'start version history')).toHaveLength(1);
    expect(titles.indexOf('start version history')).toBe(titles.length - 1);
    // Daemon-owned files ride the connect commit and nothing else does.
    const changed = bareGit(bare, ['diff-tree', '--no-commit-id', '--name-only', '-r', 'refs/heads/main']).split('\n').filter(Boolean).sort();
    expect(changed.every((f) => ['.gitattributes', '.gitignore', '.gitlab-ci.yml'].includes(f))).toBe(true);
    expect(changed).toContain('.gitlab-ci.yml');
    expect(bareGit(bare, ['show', 'refs/heads/main:.gitlab-ci.yml'])).toContain('tags: [docker]');
    expect(bareGit(bare, ['show', 'refs/heads/main:index.html'])).toBe('<h1>v3</h1>');
    // `history-changed { kind:'import' }` announced the connect version.
    expect(h.events.some((e) => e.type === 'history-changed' && e.versionId === remoteHead && e.kind === 'import')).toBe(true);
  });

  it('T-conn-b: exactly one push to main, before both protections; a second bootstrap push from the in-tree repo after READY → GITLAB_BOOTSTRAP_CLOSED with zero spawns; REST order', async () => {
    h = await scaffoldHarness();
    h.insertManagedProject('c2');
    const { head } = await seedVersions(h, 'c2');
    await h.connect(h.actorU, 'c2', { namespace: { groupId: 100 }, slug: 'c2', source: source(head) });
    await h.scaffold.settle('c2');
    expect(getProjectGitLabScaffold(h.db, 'c2')?.state, h.logs.join(' | ')).toBe('ready');
    const mainPushes = h.gitlab.pushLog.filter((p) => p.refspecs.includes('refs/heads/main'));
    expect(mainPushes).toHaveLength(1);
    expect(mainPushes[0]!.result).toBe('ok');
    const log = h.gitlab.requestLog;
    const receives = log.map((r, i) => ({ r, i })).filter(({ r }) => r.path.endsWith('/git-receive-pack'));
    const protects = log.map((r, i) => ({ r, i })).filter(({ r }) => r.method === 'POST' && r.path.endsWith('/protected_branches'));
    expect(protects).toHaveLength(2);
    expect(receives[0]!.i).toBeLessThan(protects[0]!.i);
    // Own-line push after protection.
    expect(receives.at(-1)!.i).toBeGreaterThan(protects[1]!.i);
    const ownPushes = h.gitlab.pushLog.filter((p) => p.refspecs.includes('refs/heads/od/42-user-u/main'));
    expect(ownPushes).toHaveLength(1);
    expect(h.gitlab.headOf('platform-design/c2', 'refs/heads/od/42-user-u/main')).toBe(h.gitlab.headOf('platform-design/c2', 'refs/heads/main'));
    const calls = rest(h);
    expect(calls.slice(0, 3)).toEqual(['GET groups/100/members/all/42', 'GET groups/100', 'POST projects']);
    expect(calls.at(-1)).toMatch(/pages$/u);
    // Leases: api (verify+create), push (main), api (protect), clone+push (own line), api (pages). No `clone` before the push: the in-tree repo pushes.
    expect(h.purposes).toEqual(['api', 'push', 'api', 'clone', 'push', 'api']);
    // After READY: the ticket cannot be minted, and a forged one never spawns git.
    const spawnedBefore = h.spawned.length;
    expect(() => h!.store.claimBootstrapTicket('c2')).toThrow(expect.objectContaining({ code: 'GITLAB_BOOTSTRAP_CLOSED' }));
    const forged = Object.freeze({ projectId: 'c2', claimedAt: Date.now() }) as never;
    const repo = inTreeRepo(path.join(h.projectsDir, 'c2'));
    await expect(h.remote.pushBootstrap(h.actorU, repo, 'platform-design/c2', bootstrapRefspec('main'), forged, 'c2')).rejects.toThrow(expect.objectContaining({ code: 'GITLAB_PUSH_REJECTED' }));
    expect(h.spawned.length).toBe(spawnedBefore);
    expect(h.gitlab.pushLog.filter((p) => p.refspecs.includes('refs/heads/main'))).toHaveLength(1);
  });

  it('T-conn-c: failure at protect → retry: no second connect commit, bootstrap adopted, no duplicate create; a version between preflight and bootstrap → failed{bootstrap, HISTORY_REF_MOVED}, project untouched; next retry connects the new head', async () => {
    h = await scaffoldHarness();
    // (1) fail at protect, retry.
    h.insertManagedProject('c3');
    const { head } = await seedVersions(h, 'c3');
    h.beforeStep.current = (s, attempt) => { if (s === 'protect' && attempt === 1) throw Object.assign(new Error('boom'), { code: 'GITLAB_UNAVAILABLE' }); };
    await h.connect(h.actorU, 'c3', { namespace: { groupId: 100 }, slug: 'c3', source: source(head) });
    await h.scaffold.settle('c3');
    expect(getProjectGitLabScaffold(h.db, 'c3')).toMatchObject({ state: 'failed', step: 'protect' });
    const pushed = h.gitlab.headOf('platform-design/c3', 'refs/heads/main');
    expect(pushed).toMatch(SHA);
    const localHead = await readHead(h.git, inTreeRepo(path.join(h.projectsDir, 'c3')));
    expect(localHead).toBe(pushed);
    // While failed: no metadata.gitlab, history stays managed (M4).
    expect(h.project('c3').metadata.gitlab).toBeUndefined();
    expect((h.project('c3').metadata as { history?: { mode?: string } }).history?.mode).toBe('managed');
    h.beforeStep.current = null;
    await h.scaffold.retry(h.actorU, 'c3');
    await h.scaffold.settle('c3');
    expect(getProjectGitLabScaffold(h.db, 'c3'), h.logs.join(' | ')).toMatchObject({ state: 'ready', bootstrapSha: pushed });
    expect(h.gitlab.headOf('platform-design/c3', 'refs/heads/main')).toBe(pushed);
    expect(h.gitlab.pushLog.filter((p) => p.project === 'platform-design/c3' && p.refspecs.includes('refs/heads/main'))).toHaveLength(1);
    expect(rest(h).filter((c) => c === 'POST projects')).toHaveLength(1);
    // Exactly one connect commit on the line.
    const bare = h.gitlab.projects().find((p) => p.pathWithNamespace === 'platform-design/c3')!.bareDir;
    const kinds = firstParentMessages(bare).map((m) => m.kind).filter((k) => k === 'connect');
    expect(kinds).toHaveLength(1);

    // (2) A run lands between preflight and bootstrap → HISTORY_REF_MOVED; the project is untouched.
    h.insertManagedProject('c4');
    const seeded = await seedVersions(h, 'c4');
    const stale = seeded.head;
    h.beforeStep.current = async (s, attempt) => {
      if (s === 'bootstrap' && attempt === 1) {
        await writeFile(path.join(h!.projectsDir, 'c4', 'index.html'), '<h1>v4</h1>');
        const r = await h!.history.commitRun({ project: { id: 'c4', metadata: h!.project('c4').metadata }, runId: 'run-c4-late', paths: ['index.html'], actor: h!.actorU });
        expect(r.kind).toBe('committed');
      }
    };
    await h.connect(h.actorU, 'c4', { namespace: { groupId: 100 }, slug: 'c4', source: source(stale) });
    await h.scaffold.settle('c4');
    expect(getProjectGitLabScaffold(h.db, 'c4')).toMatchObject({ state: 'failed', step: 'bootstrap', lastErrorCode: 'HISTORY_REF_MOVED' });
    expect(h.gitlab.pushLog.filter((p) => p.project === 'platform-design/c4')).toHaveLength(0);
    const newHead = await readHead(h.git, inTreeRepo(path.join(h.projectsDir, 'c4')));
    expect(newHead).not.toBe(stale);
    expect(parseCommitMessage(bareGit(path.join(h.projectsDir, 'c4'), ['log', '-1', '--format=%B', 'HEAD'])).runId).toBe('run-c4-late');
    expect(h.project('c4').metadata.gitlab).toBeUndefined();
    // Retry re-preflights (the route does) and passes the new head; the machine resumes at bootstrap.
    h.beforeStep.current = null;
    await h.scaffold.retry(h.actorU, 'c4', { source: source(newHead!) });
    await h.scaffold.settle('c4');
    expect(getProjectGitLabScaffold(h.db, 'c4')?.state, h.logs.join(' | ')).toBe('ready');
    const bare4 = h.gitlab.projects().find((p) => p.pathWithNamespace === 'platform-design/c4')!.bareDir;
    expect(bareGit(bare4, ['rev-parse', 'refs/heads/main^1'])).toBe(newHead);
    expect(parseCommitMessage(bareGit(bare4, ['log', '-1', '--format=%B', 'refs/heads/main'])).connectFrom).toBe(newHead);
  });

  it('keeps converging when GitLab reinstalls its default protection more than once', async () => {
    h = await scaffoldHarness();
    h.insertManagedProject('repeat-race');
    const { head } = await seedVersions(h, 'repeat-race');
    const readProtected = h.api.protectedBranch.bind(h.api);
    const protect = h.api.protectBranch.bind(h.api);
    let collisions = 0;
    h.api.protectedBranch = async (...args) => {
      if (args[2] === 'main' && collisions > 0 && collisions < 3) {
        return { name: 'main', push_access_levels: [{ access_level: 40 }], merge_access_levels: [{ access_level: 40 }], allow_force_push: false };
      }
      return readProtected(...args);
    };
    h.api.protectBranch = async (...args) => {
      if (args[2].name === 'main' && collisions < 2) {
        collisions += 1;
        return 'exists';
      }
      collisions = 3;
      return protect(...args);
    };

    await h.connect(h.actorU, 'repeat-race', { namespace: 'personal', slug: 'repeat-race', source: source(head) });
    await h.scaffold.settle('repeat-race');

    expect(getProjectGitLabScaffold(h.db, 'repeat-race'), h.logs.join(' | ')).toMatchObject({ state: 'ready' });
  });

  it('finishes a personal connection when GitLab installs a conflicting default protection during the first push', async () => {
    h = await scaffoldHarness();
    h.insertManagedProject('personal-race');
    const { head } = await seedVersions(h, 'personal-race');
    const readProtected = h.api.protectedBranch.bind(h.api);
    const protect = h.api.protectBranch.bind(h.api);
    const unprotect = h.api.unprotectBranch.bind(h.api);
    let raced = false;
    let cleared = false;
    h.api.protectedBranch = async (...args) => {
      if (args[2] === 'main' && raced && !cleared) {
        return { name: 'main', push_access_levels: [{ access_level: 40 }], merge_access_levels: [{ access_level: 40 }], allow_force_push: false };
      }
      return readProtected(...args);
    };
    h.api.protectBranch = async (...args) => {
      if (args[2].name === 'main' && !raced) {
        raced = true;
        return 'exists';
      }
      return protect(...args);
    };
    h.api.unprotectBranch = async (...args) => {
      if (args[2] === 'main' && raced && !cleared) {
        cleared = true;
        return;
      }
      return unprotect(...args);
    };

    await h.connect(h.actorU, 'personal-race', { namespace: 'personal', slug: 'personal-race', source: source(head) });
    await h.scaffold.settle('personal-race');

    expect(getProjectGitLabScaffold(h.db, 'personal-race'), h.logs.join(' | ')).toMatchObject({ state: 'ready' });
    expect(cleared).toBe(true);
    expect(h.gitlab.pushLog.filter((p) => p.project === 'user-u/personal-race' && p.refspecs.includes('refs/heads/main'))).toHaveLength(1);
    const remote = h.gitlab.projects().find((p) => p.pathWithNamespace === 'user-u/personal-race')!;
    await expect(h.api.protectedBranch(T, remote.id, 'main')).resolves.toEqual({
      name: 'main', push_access_levels: [{ access_level: 0 }], merge_access_levels: [{ access_level: 30 }], allow_force_push: false,
    });
    await expect(h.api.protectedBranch(T, remote.id, 'od/*')).resolves.toEqual({
      name: 'od/*', push_access_levels: [{ access_level: 30 }], merge_access_levels: [{ access_level: 30 }], allow_force_push: false,
    });
    const clone = h.clones.cloneRootFor('user-u', 'personal-race');
    expect(await readFile(path.join(clone.root, 'index.html'), 'utf8')).toBe('<h1>v3</h1>');
  });

  it('T-conn-d: pending / failed{create_repo} → no metadata.gitlab, history managed, edits land on the in-tree main, resolveProjectDir is PROJECTS_DIR/<id>; READY → metadata.gitlab, history gitlab + connectedFrom, clone dir', async () => {
    h = await scaffoldHarness();
    h.insertManagedProject('c5');
    const { head } = await seedVersions(h, 'c5');
    const root = path.join(h.projectsDir, 'c5');
    h.beforeStep.current = (s) => { if (s === 'create_repo') throw Object.assign(new Error('down'), { code: 'GITLAB_UNAVAILABLE' }); };
    await h.connect(h.actorU, 'c5', { namespace: { groupId: 100 }, slug: 'c5', source: source(head) });
    await h.scaffold.settle('c5');
    expect(getProjectGitLabScaffold(h.db, 'c5')).toMatchObject({ state: 'failed', step: 'create_repo' });
    let meta = h.project('c5').metadata as Record<string, unknown>;
    expect(meta.gitlab).toBeUndefined();
    expect((meta.history as { mode: string }).mode).toBe('managed');
    expect(meta[CONNECT_PENDING_KEY]).toBeDefined();
    expect(resolveProjectDir(h.projectsDir, 'c5', meta, { actor: h.actorU })).toBe(root);
    // A manual edit while failed still records a version on the in-tree main.
    await writeFile(path.join(root, 'index.html'), '<h1>edited while failed</h1>');
    const edit = await h.history.commitNow({ project: { id: 'c5', metadata: meta }, path: 'index.html', actor: h.actorU });
    expect(edit.kind).toBe('committed');
    const movedHead = await readHead(h.git, inTreeRepo(root));
    expect(movedHead).not.toBe(head);
    // Retry after the edit: the recorded priorHead moved → the machine refuses at bootstrap (R2), still no metadata.gitlab.
    h.beforeStep.current = null;
    await h.scaffold.retry(h.actorU, 'c5');
    await h.scaffold.settle('c5');
    expect(getProjectGitLabScaffold(h.db, 'c5')).toMatchObject({ state: 'failed', step: 'bootstrap', lastErrorCode: 'HISTORY_REF_MOVED' });
    expect(h.project('c5').metadata.gitlab).toBeUndefined();
    // Re-preflight with the new head and finish.
    await h.scaffold.retry(h.actorU, 'c5', { source: source(movedHead!) });
    await h.scaffold.settle('c5');
    expect(getProjectGitLabScaffold(h.db, 'c5')?.state, h.logs.join(' | ')).toBe('ready');
    meta = h.project('c5').metadata as Record<string, unknown>;
    const gitlab = meta.gitlab as { pathWithNamespace: string; projectId: number; scaffold: { state: string }; pagesMode: string };
    expect(gitlab.pathWithNamespace).toBe('platform-design/c5');
    expect(gitlab.projectId).toBeGreaterThan(0);
    expect(gitlab.scaffold).toMatchObject({ state: 'ready' });
    expect(gitlab.pagesMode).toBe('subfolder');
    expect(meta[CONNECT_PENDING_KEY]).toBeUndefined();
    expect(meta.history).toMatchObject({ mode: 'gitlab', connectedFrom: movedHead });
    expect(h.readies).toEqual([expect.objectContaining({ projectId: 'c5', hubUserId: 'user-u' })]);
    // The requester's clone exists and holds the team version's bytes; the in-tree repo stays on disk, inert.
    const clone = h.clones.cloneRootFor('user-u', 'c5');
    expect(await readFile(path.join(clone.root, 'index.html'), 'utf8')).toBe('<h1>edited while failed</h1>');
    expect(await readHead(h.git, inTreeRepo(root))).toBe(movedHead === h.gitlab.headOf('platform-design/c5', 'refs/heads/main') ? movedHead : h.gitlab.headOf('platform-design/c5', 'refs/heads/main'));
  });

  it('preflightConnect: not-enabled managed repo gets a first version; the managed move permission gates a personal project', async () => {
    const calls: string[] = [];
    const base = {
      project: { id: 'x', metadata: { name: 'X', history: { mode: 'managed' } } },
      classify: async () => ({ kind: 'not-enabled' as const, repoRoot: '/r' }),
      ensureHistory: async () => { calls.push('ensure'); return 'a'.repeat(40); },
      readHead: async () => { calls.push('head'); return null; },
      sharedOwnerMemberId: async () => null,
      managedMoveAllowed: () => true,
      isNotOwnerCopy: () => false,
      scaffoldBusy: () => false,
    };
    const ok = await preflightConnect(base);
    expect(ok).toEqual({ source: { kind: 'existing', priorHead: 'a'.repeat(40) } });
    expect(calls).toEqual(['ensure']);
    await expect(preflightConnect({ ...base, managedMoveAllowed: () => false })).rejects.toMatchObject({ code: 'GITLAB_CONNECT_FORBIDDEN', status: 403 });
    await expect(preflightConnect({ ...base, scaffoldBusy: () => true })).rejects.toMatchObject({ code: 'SCAFFOLD_IN_PROGRESS', status: 409 });
    await expect(preflightConnect({ ...base, sharedOwnerMemberId: async () => 'm1' })).rejects.toMatchObject({
      code: 'GITLAB_CONNECT_HISTORY_INVALID',
      status: 409,
      details: { reason: 'prelaunch-shared-project' },
    });
  });

  it('connectBootstrap with an identical daemon-owned tree is no-changes: the prior head is pushed as-is', async () => {
    h = await scaffoldHarness();
    h.insertManagedProject('c6');
    const { head } = await seedVersions(h, 'c6');
    // Pre-write the exact files the connect would add, as a version, so the connect commit has nothing to change.
    const root = path.join(h.projectsDir, 'c6');
    const { ciFileFor } = await import('../../src/services/gitlab/pages-ci.js');
    const { writeHistoryDotfiles } = await import('../../src/services/project-history/repo.js');
    await writeHistoryDotfiles(root, { force: true });
    await writeFile(path.join(root, '.gitlab-ci.yml'), ciFileFor('unknown'));
    const chore = await h.history.commitNow({ project: { id: 'c6', metadata: h.project('c6').metadata }, path: '.gitlab-ci.yml', extraPaths: ['.gitattributes', '.gitignore'], kind: 'chore', actor: h.actorU });
    expect(chore.kind).toBe('committed');
    const prior = (await readHead(h.git, inTreeRepo(root)))!;
    expect(prior).not.toBe(head);
    await h.connect(h.actorU, 'c6', { namespace: 'personal', slug: 'c6', source: source(prior) });
    await h.scaffold.settle('c6');
    expect(getProjectGitLabScaffold(h.db, 'c6'), h.logs.join(' | ')).toMatchObject({ state: 'ready', bootstrapSha: prior });
    expect(h.gitlab.headOf('user-u/c6', 'refs/heads/main')).toBe(prior);
    void connectBootstrap;
  });
});
