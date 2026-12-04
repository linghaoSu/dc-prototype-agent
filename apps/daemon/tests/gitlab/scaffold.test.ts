// F14d T-boot-a/b, T-scaffold-a/b/c/d, T-scaffold-state, T-lease-count — the
// scaffold state machine against the fake GitLab (REST + smart-HTTP + hooks).

import { execFileSync } from 'node:child_process';

import { lstat, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { getProjectGitLabScaffold, getProjectGitLabSync } from '../../src/db.js';
import { bootstrapRefspec } from '../../src/services/gitlab/refs.js';
import { BOOTSTRAP_TICKET_TTL_MS } from '../../src/services/project-history/git.js';
import { gitAvailable, scaffoldHarness, type ScaffoldHarness } from './helpers.js';
import { describeSubprocess, runSubprocess } from '../helpers/subprocess.js';

const SHA = /^[0-9a-f]{40}$/u;

describe.skipIf(!gitAvailable())('scaffold state machine', () => {
  let h: ScaffoldHarness | null = null;
  afterEach(async () => {
    if (h) { await h.gitlab.close(); await rm(h.dataDir, { recursive: true, force: true }); }
    h = null;
  });

  const rest = (x: ScaffoldHarness) => x.gitlab.requestLog.filter((r) => r.path.startsWith('/api/v4/')).map((r) => `${r.method} ${r.path.slice('/api/v4/'.length).split('?')[0]}`);

  it('T-scaffold-a: happy path in a group — one push to main before protection, own line after, ordered leases, templates + CI in bootstrap, ready + subfolder', async () => {
    h = await scaffoldHarness();
    h.insertGitLabProject('p1', { namespaceKind: 'group', groupId: 100, workspaceId: 'ws-100' });
    await h.scaffold.start(h.actorU, 'p1', { namespace: { groupId: 100 }, slug: 'checkout-redesign', templateFiles: [{ name: 'index.html', content: '<h1>tpl</h1>' }, { name: 'assets/app.css', content: 'body{}' }] });
    await h.scaffold.settle('p1');
    const row = getProjectGitLabScaffold(h.db, 'p1')!;
    expect(row.state, JSON.stringify({ row, logs: h.logs })).toBe('ready');
    const meta = h.project('p1').metadata.gitlab;
    expect(meta.pathWithNamespace).toBe('platform-design/checkout-redesign');
    expect(meta.projectId).toBeGreaterThan(0);
    expect(meta.webUrl).toContain('/platform-design/checkout-redesign');
    expect(meta.pagesMode).toBe('subfolder');
    expect(meta.scaffold).toMatchObject({ state: 'ready', step: 'probe_pages', code: null, attempt: 1 });
    // Exactly one push targeting main, and it precedes both protected_branches POSTs.
    const mainPushes = h.gitlab.pushLog.filter((p) => p.refspecs.includes('refs/heads/main'));
    expect(mainPushes).toHaveLength(1);
    expect(mainPushes[0]!.result).toBe('ok');
    const ownPushes = h.gitlab.pushLog.filter((p) => p.refspecs.includes('refs/heads/od/42-user-u/main'));
    expect(ownPushes).toHaveLength(1);
    const log = h.gitlab.requestLog;
    const firstReceive = log.findIndex((r) => r.path.endsWith('/git-receive-pack'));
    const protects = log.map((r, i) => ({ r, i })).filter(({ r }) => r.method === 'POST' && r.path.endsWith('/protected_branches'));
    expect(protects).toHaveLength(2);
    expect(firstReceive).toBeGreaterThan(-1);
    expect(protects.every(({ i }) => i > firstReceive)).toBe(true);
    const lastReceive = log.map((r, i) => ({ r, i })).filter(({ r }) => r.path.endsWith('/git-receive-pack')).at(-1)!.i;
    expect(lastReceive).toBeGreaterThan(protects[1]!.i);
    // REST order: members → group → create → … → protect×2 → … → metadata/project/pages.
    const calls = rest(h);
    expect(calls.slice(0, 3)).toEqual(['GET groups/100/members/all/42', 'GET groups/100', 'POST projects']);
    expect(calls.filter((c) => c.startsWith('POST projects/') && c.endsWith('protected_branches'))).toHaveLength(2);
    expect(calls.at(-3)).toBe('GET metadata');
    expect(calls.at(-1)).toMatch(/pages$/u);
    // Create body flags.
    const create = h.gitlab.requestLog.find((r) => r.method === 'POST' && r.path === '/api/v4/projects')!;
    expect(create.body).toMatchObject({ path: 'checkout-redesign', namespace_id: 100, default_branch: 'main', initialize_with_readme: false, squash_option: 'never', merge_method: 'merge', remove_source_branch_after_merge: false, only_allow_merge_if_pipeline_succeeds: false });
    // Bootstrap commit content: templates + the three daemon-owned files.
    const bare = h.gitlab.projects()[0]!.bareDir;
    const files = execFileSync('git', ['ls-tree', '-r', '--name-only', 'refs/heads/main'], { cwd: bare, encoding: 'utf8' }).trim().split('\n').sort();
    expect(files).toEqual(['.gitattributes', '.gitignore', '.gitlab-ci.yml', 'assets/app.css', 'index.html']);
    const ci = execFileSync('git', ['show', 'refs/heads/main:.gitlab-ci.yml'], { cwd: bare, encoding: 'utf8' });
    expect(ci).toContain('tags: [docker]');
    expect(ci).toContain('resource_group: pages');
    const msg = execFileSync('git', ['log', '-1', '--format=%B', 'refs/heads/main'], { cwd: bare, encoding: 'utf8' });
    expect(msg).toContain('OD-Kind: bootstrap');
    // Own line points at the bootstrap.
    expect(h.gitlab.headOf('platform-design/checkout-redesign', 'refs/heads/od/42-user-u/main')).toBe(h.gitlab.headOf('platform-design/checkout-redesign', 'refs/heads/main'));
    expect(row.bootstrapSha).toBe(h.gitlab.headOf('platform-design/checkout-redesign', 'refs/heads/main'));
    // Sync row + clone state file name the own line.
    expect(getProjectGitLabSync(h.db, 'p1', 'user-u')?.currentRef).toBe('refs/heads/od/42-user-u/main');
    const cloneRoot = h.clones.cloneRootFor('user-u', 'p1').root;
    expect(JSON.parse(await readFile(path.join(cloneRoot, '.od-clone.json'), 'utf8')).currentRef).toBe('refs/heads/od/42-user-u/main');
    // T-lease-count: [api, clone, push, api, push, api].
    expect(h.purposes).toEqual(['api', 'clone', 'push', 'api', 'push', 'api']);
    // SSE: pending steps then ready, plus sync + history events.
    const states = h.events.filter((e) => e.type === 'scaffold-changed').map((e) => `${e.state}:${e.step}`);
    expect(states.at(-1)).toBe('ready:probe_pages');
    expect(states).toContain('pending:bootstrap');
    expect(h.events.some((e) => e.type === 'history-changed')).toBe(true);
    expect(h.events.some((e) => e.type === 'gitlab-sync-changed')).toBe(true);
  });

  it('inherits a public Group visibility exactly and persists the provider result', async () => {
    h = await scaffoldHarness({ groupVisibility: 'public' });
    h.insertGitLabProject('public-group-project', { namespaceKind: 'group', groupId: 100, workspaceId: 'ws-100' });
    await h.scaffold.start(h.actorU, 'public-group-project', {
      namespace: { groupId: 100 },
      slug: 'public-design',
      templateFiles: [{ name: 'index.html', content: '<main>public</main>' }],
    });
    await h.scaffold.settle('public-group-project');

    expect(getProjectGitLabScaffold(h.db, 'public-group-project')?.state, h.logs.join(' | ')).toBe('ready');
    const create = h.gitlab.requestLog.find((request) => request.method === 'POST' && request.path === '/api/v4/projects');
    expect(create?.body).toMatchObject({ namespace_id: 100, visibility: 'public' });
    expect(h.project('public-group-project').metadata.gitlab.visibility).toBe('public');
  });

  it('T-scaffold-a (personal): no group calls, namespace_id absent, ready', async () => {
    h = await scaffoldHarness();
    h.insertGitLabProject('p2', { namespaceKind: 'personal' });
    await h.scaffold.start(h.actorU, 'p2', { namespace: 'personal', slug: 'mine', templateFiles: [] });
    await h.scaffold.settle('p2');
    expect(getProjectGitLabScaffold(h.db, 'p2')?.state, h.logs.join(' | ')).toBe('ready');
    expect(rest(h)[0]).toBe('POST projects');
    const create = h.gitlab.requestLog.find((r) => r.method === 'POST' && r.path === '/api/v4/projects')!;
    expect((create.body as Record<string, unknown>).namespace_id).toBeUndefined();
    expect(h.project('p2').metadata.gitlab.pathWithNamespace).toBe('user-u/mine');
    expect(h.purposes).toEqual(['api', 'clone', 'push', 'api', 'push', 'api']);
  });

  it('T-boot-a: claimBootstrapTicket only at step bootstrap; refused at protect/own_line/ready/failed; a stale ticket is refused by the gate', async () => {
    h = await scaffoldHarness();
    h.insertGitLabProject('p3', { namespaceKind: 'personal' });
    const s = h.store;
    s.begin('p3', 1);
    expect(() => s.claimBootstrapTicket('p3')).toThrow(expect.objectContaining({ code: 'GITLAB_BOOTSTRAP_CLOSED', status: 409 }));
    s.setStep('p3', 'bootstrap', 2);
    const ticket = s.claimBootstrapTicket('p3');
    expect(ticket.projectId).toBe('p3');
    expect(typeof ticket.claimedAt).toBe('number');
    // Re-claim while still at bootstrap is allowed (the step is the gate, a retry needs a fresh one).
    expect(s.claimBootstrapTicket('p3').projectId).toBe('p3');
    for (const step of ['protect', 'own_line', 'probe_pages'] as const) {
      s.setStep('p3', step, 3);
      expect(() => s.claimBootstrapTicket('p3')).toThrow(expect.objectContaining({ code: 'GITLAB_BOOTSTRAP_CLOSED' }));
    }
    s.ready('p3', 4);
    expect(() => s.claimBootstrapTicket('p3')).toThrow(expect.objectContaining({ code: 'GITLAB_BOOTSTRAP_CLOSED' }));
    s.fail('p3', 'protect', 'GITLAB_UNAVAILABLE', 5);
    expect(() => s.claimBootstrapTicket('p3')).toThrow(expect.objectContaining({ code: 'GITLAB_BOOTSTRAP_CLOSED' }));
    // The gate refuses a ticket older than the TTL before spawn.
    const spawnedBefore = h.spawned.length;
    const stale = Object.freeze({ projectId: 'p3', claimedAt: Date.now() - BOOTSTRAP_TICKET_TTL_MS - 1 }) as never;
    await expect(h.git.run('push', ['--porcelain', '--', `${h.gitlab.url}/x/y.git`, bootstrapRefspec('main')], { cwd: h.dataDir, pushRefspec: bootstrapRefspec('main'), pushKind: 'bootstrap', bootstrapTicket: stale })).rejects.toThrow(/expired/u);
    expect(h.spawned.length).toBe(spawnedBefore);
  });

  it('T-boot-b: after READY a forged bootstrap push spawns nothing; a raw git push to main with the user token is refused by the protection hook', async () => {
    h = await scaffoldHarness();
    h.insertGitLabProject('p4', { namespaceKind: 'group', groupId: 100 });
    await h.scaffold.start(h.actorU, 'p4', { namespace: { groupId: 100 }, slug: 'p4', templateFiles: [] });
    await h.scaffold.settle('p4');
    expect(getProjectGitLabScaffold(h.db, 'p4')?.state).toBe('ready');
    const project = h.project('p4');
    const clone = await h.clones.ensureUserClone(h.actorU, project);
    const spawnedBefore = h.spawned.length;
    // No ticket can be minted any more → nothing reaches git.
    expect(() => h!.store.claimBootstrapTicket('p4')).toThrow(expect.objectContaining({ code: 'GITLAB_BOOTSTRAP_CLOSED' }));
    const forged = Object.freeze({ projectId: 'p4', claimedAt: Date.now() }) as never;
    // Even with a forged ticket object and a NEW local main commit, GitLab's protection (push_access_level 0) is the last layer.
    const bootSha = getProjectGitLabScaffold(h.db, 'p4')!.bootstrapSha!;
    const treeOf = (await h.git.run('rev-parse', ['--verify', '--end-of-options', `${bootSha}^{tree}`], { cwd: clone.repo.root, gitDir: clone.repo.gitDir })).stdout.toString().trim();
    const forgedCommit = (await h.git.run('commit-tree', ['-p', bootSha, '-F', '-', '--end-of-options', treeOf], { cwd: clone.repo.root, gitDir: clone.repo.gitDir, stdin: 'forged\n', env: { GIT_AUTHOR_NAME: 'x', GIT_AUTHOR_EMAIL: 'x@e.t', GIT_COMMITTER_NAME: 'x', GIT_COMMITTER_EMAIL: 'x@e.t' } })).stdout.toString().trim();
    await h.git.run('update-ref', ['--end-of-options', 'refs/heads/main', forgedCommit, bootSha], { cwd: clone.repo.root, gitDir: clone.repo.gitDir });
    await expect(h.remote.pushBootstrap(h.actorU, clone.repo, project.metadata.gitlab.pathWithNamespace, bootstrapRefspec('main'), forged, 'p4')).rejects.toThrow(expect.objectContaining({ code: 'GITLAB_PUSH_REJECTED' }));
    const attempts = h.gitlab.pushLog.filter((p) => p.refspecs.includes('refs/heads/main'));
    expect(attempts.filter((p) => p.result === 'ok')).toHaveLength(1);
    expect(h.gitlab.headOf('platform-design/p4', 'refs/heads/main')).toBe(bootSha);
    expect(h.spawned.length).toBeGreaterThan(spawnedBefore);
    await h.git.run('update-ref', ['--end-of-options', 'refs/heads/main', bootSha, forgedCommit], { cwd: clone.repo.root, gitDir: clone.repo.gitDir });
    // A direct git push with the user's token (outside the daemon) of a NEW commit to main is refused by the hook too.
    const url = `${h.gitlab.url}/platform-design/p4.git`;
    const basic = Buffer.from('oauth2:glpat-fake-user-u-0001-SECRET-abcdefgh').toString('base64');
    const env = { PATH: process.env.PATH ?? '', HOME: h.dataDir, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_DIR: clone.repo.gitDir, GIT_WORK_TREE: clone.repo.root, GIT_TERMINAL_PROMPT: '0', GIT_AUTHOR_NAME: 'x', GIT_AUTHOR_EMAIL: 'x@e.t', GIT_COMMITTER_NAME: 'x', GIT_COMMITTER_EMAIL: 'x@e.t' };
    // The fake GitLab runs in this process, so the raw git must be spawned asynchronously (a sync spawn would deadlock the CGI).
    // Labelled, so the Basic auth header in argv never reaches a failure message.
    const g = async (args: string[]) => {
      const outcome = await runSubprocess('git', ['-c', 'credential.helper=', '-c', 'protocol.http.allow=always', '-c', `http.extraHeader=Authorization: Basic ${basic}`, ...args], { localBudgetMs: 20_000, cwd: clone.repo.root, env, label: `git ${args[0]}` });
      if (outcome.code !== 0) throw Object.assign(new Error(describeSubprocess(outcome)), { stdout: outcome.stdout, stderr: outcome.stderr });
      return outcome.stdout.trim();
    };
    const boot = getProjectGitLabScaffold(h.db, 'p4')!.bootstrapSha!;
    const fresh = forgedCommit;
    let stderr = '';
    let stdout = '';
    try {
      stdout = await g(['push', '--porcelain', url, `${fresh}:refs/heads/main`]);
    } catch (err) {
      stderr = String((err as { stderr?: string }).stderr ?? '');
      stdout = String((err as { stdout?: string }).stdout ?? '');
    }
    expect(`${stdout}\n${stderr}`).toMatch(/pre-receive hook declined|protected branches/u);
    expect(h.gitlab.headOf('platform-design/p4', 'refs/heads/main')).toBe(boot);
    // …while the same raw push to the own line IS accepted (od/* push level 30 ≤ Maintainer 40).
    await g(['push', url, `${fresh}:refs/heads/od/42-user-u/main`]);
    expect(h.gitlab.headOf('platform-design/p4', 'refs/heads/od/42-user-u/main')).toBe(fresh);
  });

  it('T-scaffold-b: a fault at each step → failed{step}, row kept, no duplicate create/bootstrap/protect on retry, no od/* ref when failing at or before protect', async () => {
    for (const step of ['verify_access', 'create_repo', 'bootstrap', 'protect', 'own_line'] as const) {
      h = await scaffoldHarness();
      const id = `pf-${step}`;
      h.insertGitLabProject(id, { namespaceKind: 'group', groupId: 100 });
      h.beforeStep.current = (s) => { if (s === step) throw Object.assign(new Error(`injected at ${step}`), { code: 'GITLAB_UNAVAILABLE' }); };
      await h.scaffold.start(h.actorU, id, { namespace: { groupId: 100 }, slug: id, templateFiles: [{ name: 'index.html', content: 'x' }] });
      await h.scaffold.settle(id);
      const row = getProjectGitLabScaffold(h.db, id)!;
      expect(row.state, step).toBe('failed');
      expect(row.step, step).toBe(step);
      expect(row.lastErrorCode).toBe('GITLAB_UNAVAILABLE');
      expect(h.project(id).metadata.gitlab.scaffold).toMatchObject({ state: 'failed', step, code: 'GITLAB_UNAVAILABLE' });
      const projectsAfterFail = h.gitlab.projectCount();
      expect(projectsAfterFail).toBe(step === 'verify_access' || step === 'create_repo' ? 0 : 1);
      if (step !== 'own_line') {
        expect(h.gitlab.pushLog.some((p) => p.refspecs.some((r) => r.startsWith('refs/heads/od/'))), step).toBe(false);
      }
      const createsBefore = rest(h).filter((c) => c === 'POST projects').length;
      const mainPushesBefore = h.gitlab.pushLog.filter((p) => p.refspecs.includes('refs/heads/main')).length;
      const protectsBefore = rest(h).filter((c) => c.endsWith('protected_branches')).length;
      const purposesBefore = h.purposes.length;
      const events = h.events.filter((e) => e.type === 'scaffold-changed');
      expect(events.at(-1)).toMatchObject({ state: 'failed', step, code: 'GITLAB_UNAVAILABLE' });
      // Retry resumes at `step`.
      h.beforeStep.current = null;
      await h.scaffold.retry(h.actorU, id);
      await h.scaffold.settle(id);
      const after = getProjectGitLabScaffold(h.db, id)!;
      expect(after.state, `${step} retry: ${h.logs.join(' | ')}`).toBe('ready');
      expect(after.attempt).toBe(2);
      expect(rest(h).filter((c) => c === 'POST projects').length).toBe(1);
      expect(h.gitlab.pushLog.filter((p) => p.refspecs.includes('refs/heads/main') && p.result === 'ok').length).toBe(1);
      expect(rest(h).filter((c) => c.startsWith('POST projects/') && c.endsWith('protected_branches')).length).toBe(2);
      expect(h.gitlab.projectCount()).toBe(1);
      void createsBefore; void mainPushesBefore; void protectsBefore;
      // T-lease-count (retry): only the resumed steps' leases.
      const resumed = h.purposes.slice(purposesBefore);
      const expected: Record<string, string[]> = {
        verify_access: ['api', 'clone', 'push', 'api', 'push', 'api'],
        create_repo: ['api', 'clone', 'push', 'api', 'push', 'api'],
        bootstrap: ['clone', 'fetch', 'push', 'api', 'push', 'api'], // resume: ls-remote before deciding adopt/refuse/push
        protect: ['api', 'push', 'api'],
        own_line: ['fetch', 'push', 'api'],
      };
      expect(resumed, step).toEqual(expected[step]);
      await h.gitlab.close();
      await rm(h.dataDir, { recursive: true, force: true });
      h = null;
    }
  });

  it('T-scaffold-b (after push): a fault after the bootstrap push → retry adopts the pushed main (trailer OD-Kind: bootstrap), no second push to main; after the own-line push → retry skips the push; a stranger main between create and bootstrap → GITLAB_PROJECT_EXISTS, nothing pushed', async () => {
    // (1) Bootstrap push landed, then the machine died before advancing the row.
    h = await scaffoldHarness();
    h.insertGitLabProject('pb1', { namespaceKind: 'group', groupId: 100 });
    h.afterPush.current = (s, attempt) => { if (s === 'bootstrap' && attempt === 1) throw Object.assign(new Error('died after push'), { code: 'GITLAB_UNAVAILABLE' }); };
    await h.scaffold.start(h.actorU, 'pb1', { namespace: { groupId: 100 }, slug: 'pb1', templateFiles: [{ name: 'index.html', content: 'x' }] });
    await h.scaffold.settle('pb1');
    expect(getProjectGitLabScaffold(h.db, 'pb1')).toMatchObject({ state: 'failed', step: 'bootstrap' });
    const pushed = h.gitlab.headOf('platform-design/pb1', 'refs/heads/main');
    expect(pushed).toMatch(SHA);
    h.afterPush.current = null;
    await h.scaffold.retry(h.actorU, 'pb1');
    await h.scaffold.settle('pb1');
    expect(getProjectGitLabScaffold(h.db, 'pb1'), h.logs.join(' | ')).toMatchObject({ state: 'ready', bootstrapSha: pushed });
    expect(h.gitlab.pushLog.filter((p) => p.refspecs.includes('refs/heads/main'))).toHaveLength(1);
    expect(h.gitlab.headOf('platform-design/pb1', 'refs/heads/main')).toBe(pushed);
    // (2) Own-line push landed, then died.
    h.insertGitLabProject('pb2', { namespaceKind: 'group', groupId: 100 });
    h.afterPush.current = (s, attempt) => { if (s === 'own_line' && attempt === 1) throw Object.assign(new Error('died after own push'), { code: 'GITLAB_UNAVAILABLE' }); };
    await h.scaffold.start(h.actorU, 'pb2', { namespace: { groupId: 100 }, slug: 'pb2', templateFiles: [] });
    await h.scaffold.settle('pb2');
    expect(getProjectGitLabScaffold(h.db, 'pb2')).toMatchObject({ state: 'failed', step: 'own_line' });
    const ownPushesBefore = h.gitlab.pushLog.filter((p) => p.project === 'platform-design/pb2' && p.refspecs.includes('refs/heads/od/42-user-u/main')).length;
    expect(ownPushesBefore).toBe(1);
    h.afterPush.current = null;
    await h.scaffold.retry(h.actorU, 'pb2');
    await h.scaffold.settle('pb2');
    expect(getProjectGitLabScaffold(h.db, 'pb2')?.state, h.logs.join(' | ')).toBe('ready');
    expect(h.gitlab.pushLog.filter((p) => p.project === 'platform-design/pb2' && p.refspecs.includes('refs/heads/od/42-user-u/main'))).toHaveLength(1);
    expect(getProjectGitLabSync(h.db, 'pb2', 'user-u')?.lastPushVersionId).toBe(h.gitlab.headOf('platform-design/pb2', 'refs/heads/main'));
    // (3) A stranger pushed main between create and bootstrap → refused, our bootstrap never pushed.
    h.insertGitLabProject('pb3', { namespaceKind: 'group', groupId: 100 });
    h.beforeStep.current = (s, attempt) => { if (s === 'bootstrap' && attempt === 1) throw Object.assign(new Error('crash'), { code: 'GITLAB_UNAVAILABLE' }); };
    await h.scaffold.start(h.actorU, 'pb3', { namespace: { groupId: 100 }, slug: 'pb3', templateFiles: [] });
    await h.scaffold.settle('pb3');
    expect(getProjectGitLabScaffold(h.db, 'pb3')).toMatchObject({ state: 'failed', step: 'bootstrap' });
    const stranger = await h.gitlab.seedCommit('platform-design/pb3', 'main', { 'README.md': 'stranger' });
    h.beforeStep.current = null;
    await h.scaffold.retry(h.actorU, 'pb3');
    await h.scaffold.settle('pb3');
    expect(getProjectGitLabScaffold(h.db, 'pb3')).toMatchObject({ state: 'failed', step: 'bootstrap', lastErrorCode: 'GITLAB_PROJECT_EXISTS' });
    expect(h.gitlab.pushLog.filter((p) => p.project === 'platform-design/pb3')).toHaveLength(0);
    expect(h.gitlab.headOf('platform-design/pb3', 'refs/heads/main')).toBe(stranger);
  });

  it('T-scaffold-b (restart): a template project that failed at create_repo, retried by a fresh service instance (daemon restart), still bootstraps the template files', async () => {
    h = await scaffoldHarness();
    h.insertGitLabProject('pt', { namespaceKind: 'personal' });
    h.beforeStep.current = (s) => { if (s === 'create_repo') throw Object.assign(new Error('down'), { code: 'GITLAB_UNAVAILABLE' }); };
    await h.scaffold.start(h.actorU, 'pt', { namespace: 'personal', slug: 'tpl-slug', templateFiles: [{ name: 'index.html', content: '<h1>tpl</h1>' }, { name: 'assets/app.css', content: 'body{}' }] });
    await h.scaffold.settle('pt');
    expect(getProjectGitLabScaffold(h.db, 'pt')).toMatchObject({ state: 'failed', step: 'create_repo' });
    h.beforeStep.current = null;
    const restarted = h.restartScaffold();
    await restarted.retry(h.actorU, 'pt');
    await restarted.settle('pt');
    expect(getProjectGitLabScaffold(h.db, 'pt')?.state, h.logs.join(' | ')).toBe('ready');
    expect(h.project('pt').metadata.gitlab.pathWithNamespace).toBe('user-u/tpl-slug');
    const bare = h.gitlab.projects().find((p) => p.pathWithNamespace === 'user-u/tpl-slug')!.bareDir;
    const files = execFileSync('git', ['ls-tree', '-r', '--name-only', 'refs/heads/main'], { cwd: bare, encoding: 'utf8' }).trim().split('\n').sort();
    expect(files).toEqual(['.gitattributes', '.gitignore', '.gitlab-ci.yml', 'assets/app.css', 'index.html']);
  });

  it('T-scaffold-b (non-API code): a fault carrying a Node fs code (ENOENT) → failed{step, SCAFFOLD_FAILED}, the row is not stranded pending, retry works', async () => {
    h = await scaffoldHarness();
    h.insertGitLabProject('pe', { namespaceKind: 'group', groupId: 100 });
    h.beforeStep.current = (s) => { if (s === 'bootstrap') throw Object.assign(new Error('ENOENT: no such file'), { code: 'ENOENT' }); };
    await h.scaffold.start(h.actorU, 'pe', { namespace: { groupId: 100 }, slug: 'pe', templateFiles: [] });
    await h.scaffold.settle('pe');
    const row = getProjectGitLabScaffold(h.db, 'pe')!;
    expect(row.state, h.logs.join(' | ')).toBe('failed');
    expect(row.step).toBe('bootstrap');
    expect(row.lastErrorCode).toBe('SCAFFOLD_FAILED');
    expect(h.project('pe').metadata.gitlab.scaffold).toMatchObject({ state: 'failed', step: 'bootstrap', code: 'SCAFFOLD_FAILED' });
    expect(h.logs.some((l) => l.includes('machine crashed'))).toBe(false);
    h.beforeStep.current = null;
    await h.scaffold.retry(h.actorU, 'pe');
    await h.scaffold.settle('pe');
    expect(getProjectGitLabScaffold(h.db, 'pe')?.state).toBe('ready');
  });

  it('T-scaffold-c: create timed out after GitLab created the repo → retry adopts (creator ∧ empty); a stranger non-empty repo → GITLAB_PROJECT_EXISTS, nothing pushed', async () => {
    h = await scaffoldHarness();
    // (1) Adopt: simulate a crash right after POST /projects by failing at bootstrap on attempt 1 and wiping the persisted id.
    h.insertGitLabProject('pa', { namespaceKind: 'group', groupId: 100 });
    h.beforeStep.current = (s, attempt) => { if (s === 'bootstrap' && attempt === 1) throw Object.assign(new Error('crash'), { code: 'GITLAB_UNAVAILABLE' }); };
    await h.scaffold.start(h.actorU, 'pa', { namespace: { groupId: 100 }, slug: 'pa', templateFiles: [] });
    await h.scaffold.settle('pa');
    expect(h.gitlab.projectCount()).toBe(1);
    // Forget the id the way an interrupted tick would leave it, then retry from create_repo.
    h.store.fail('pa', 'create_repo', 'GITLAB_UNAVAILABLE', Date.now());
    h.db.prepare(`UPDATE project_gitlab_scaffold SET gitlab_project_id = NULL, path_with_namespace = NULL WHERE project_id = ?`).run('pa');
    h.beforeStep.current = null;
    await h.scaffold.retry(h.actorU, 'pa');
    await h.scaffold.settle('pa');
    expect(getProjectGitLabScaffold(h.db, 'pa')?.state, h.logs.join(' | ')).toBe('ready');
    expect(rest(h).filter((c) => c === 'POST projects')).toHaveLength(1);
    expect(h.gitlab.projectCount()).toBe(1);
    // (2) Stranger at the path (group): V created a non-empty repo there.
    await h.gitlab.createProject({ pathWithNamespace: 'platform-design/taken', seed: { 'README.md': 'v' }, groupId: 100, creatorId: 43 });
    h.insertGitLabProject('pb', { namespaceKind: 'group', groupId: 100 });
    const pushesBefore = h.gitlab.pushLog.length;
    await h.scaffold.start(h.actorU, 'pb', { namespace: { groupId: 100 }, slug: 'taken', templateFiles: [] });
    await h.scaffold.settle('pb');
    const rowB = getProjectGitLabScaffold(h.db, 'pb')!;
    expect(rowB.state).toBe('failed');
    expect(rowB.lastErrorCode).toBe('GITLAB_PROJECT_EXISTS');
    expect(rowB.step).toBe('create_repo');
    expect(h.gitlab.pushLog.length).toBe(pushesBefore);
    // (3) Stranger at the path (personal namespace): a repo V's token can't see → GitLab says taken.
    await h.gitlab.createProject({ pathWithNamespace: 'user-u/dup', seed: { 'a.txt': 'x' }, creatorId: 43 });
    h.insertGitLabProject('pc', { namespaceKind: 'personal' });
    await h.scaffold.start(h.actorU, 'pc', { namespace: 'personal', slug: 'dup', templateFiles: [] });
    await h.scaffold.settle('pc');
    expect(getProjectGitLabScaffold(h.db, 'pc')?.lastErrorCode).toBe('GITLAB_PROJECT_EXISTS');
    expect(h.gitlab.pushLog.length).toBe(pushesBefore);
  });

  it('T-scaffold-d: removing a project after a remote failure removes clones and rows but never DELETEs the GitLab project', async () => {
    h = await scaffoldHarness();
    h.insertGitLabProject('pd', { namespaceKind: 'group', groupId: 100 });
    h.beforeStep.current = (s) => { if (s === 'protect') throw Object.assign(new Error('boom'), { code: 'GITLAB_UNAVAILABLE' }); };
    await h.scaffold.start(h.actorU, 'pd', { namespace: { groupId: 100 }, slug: 'pd', templateFiles: [] });
    await h.scaffold.settle('pd');
    expect(getProjectGitLabScaffold(h.db, 'pd')?.state).toBe('failed');
    const cloneRoot = h.clones.cloneRootFor('user-u', 'pd');
    expect((await lstat(cloneRoot.gitDir)).isDirectory()).toBe(true);
    await h.clones.removeAllClones('pd');
    h.store.remove('pd');
    await expect(lstat(cloneRoot.gitDir)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(getProjectGitLabScaffold(h.db, 'pd')).toBeNull();
    expect(h.gitlab.requestLog.some((r) => r.method === 'DELETE' && /\/api\/v4\/projects\/\d+$/u.test(r.path))).toBe(false);
    expect(h.gitlab.projectCount()).toBe(1);
  });

  it('T-scaffold-state: boot flips EVERY pending row to failed{DAEMON_RESTARTED}; the sweep flips an orphan only past the stale window and never a running machine; retry of an orphaned pending row proceeds; a second retry while running → SCAFFOLD_IN_PROGRESS; store.retry refuses ready', async () => {
    h = await scaffoldHarness();
    h.insertGitLabProject('ps', { namespaceKind: 'personal' });
    h.store.begin('ps', Date.now() - 11 * 60_000);
    h.store.setStep('ps', 'bootstrap', Date.now() - 11 * 60_000);
    // A recent pending row is an orphan too at boot (no machine can be running yet).
    h.insertGitLabProject('pr', { namespaceKind: 'personal' });
    h.store.begin('pr', Date.now());
    expect(h.scaffold.reconcileOnBoot().sort()).toEqual(['pr', 'ps']);
    expect(getProjectGitLabScaffold(h.db, 'ps')).toMatchObject({ state: 'failed', step: 'bootstrap', lastErrorCode: 'DAEMON_RESTARTED' });
    expect(getProjectGitLabScaffold(h.db, 'pr')).toMatchObject({ state: 'failed', step: 'verify_access', lastErrorCode: 'DAEMON_RESTARTED' });
    expect(h.project('ps').metadata.gitlab.scaffold).toMatchObject({ state: 'failed', code: 'DAEMON_RESTARTED' });
    // Sweep: a fresh orphan is left alone until the stale window passes; then flipped.
    h.insertGitLabProject('po', { namespaceKind: 'personal' });
    h.store.begin('po', Date.now());
    expect(h.scaffold.sweep()).toEqual([]);
    h.store.setStep('po', 'protect', Date.now() - 31_000);
    expect(h.scaffold.sweep()).toEqual(['po']);
    expect(getProjectGitLabScaffold(h.db, 'po')).toMatchObject({ state: 'failed', step: 'protect', lastErrorCode: 'DAEMON_RESTARTED' });
    // Retry of an orphaned `pending` row (restart inside the sweep window): flipped and resumed instead of 409.
    h.insertGitLabProject('pw', { namespaceKind: 'personal' });
    h.beforeStep.current = (s) => { if (s === 'verify_access') throw Object.assign(new Error('x'), { code: 'GITLAB_UNAVAILABLE' }); };
    await h.scaffold.start(h.actorU, 'pw', { namespace: 'personal', slug: 'pw', templateFiles: [] });
    await h.scaffold.settle('pw');
    h.store.setStep('pw', 'verify_access', Date.now()); // back to pending, no machine
    h.beforeStep.current = null;
    await h.scaffold.retry(h.actorU, 'pw');
    await h.scaffold.settle('pw');
    expect(getProjectGitLabScaffold(h.db, 'pw')?.state, h.logs.join(' | ')).toBe('ready');
    // Running machine: retry → 409.
    h.insertGitLabProject('pq', { namespaceKind: 'personal' });
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    h.beforeStep.current = async (s) => { if (s === 'protect') await gate; };
    await h.scaffold.start(h.actorU, 'pq', { namespace: 'personal', slug: 'pq', templateFiles: [] });
    await new Promise((r) => setTimeout(r, 50));
    expect(h.scaffold.isRunning('pq')).toBe(true);
    await expect(h.scaffold.retry(h.actorU, 'pq')).rejects.toThrow(expect.objectContaining({ code: 'SCAFFOLD_IN_PROGRESS', status: 409 }));
    // The sweep never touches a running machine, however old its last update looks.
    h.db.prepare(`UPDATE project_gitlab_scaffold SET updated_at = ? WHERE project_id = ?`).run(Date.now() - 10 * 60_000, 'pq');
    expect(h.scaffold.sweep()).toEqual([]);
    expect(getProjectGitLabScaffold(h.db, 'pq')?.state).toBe('pending');
    release();
    await h.scaffold.settle('pq');
    expect(getProjectGitLabScaffold(h.db, 'pq')?.state).toBe('ready');
    await expect(h.scaffold.retry(h.actorU, 'pq')).rejects.toThrow(expect.objectContaining({ code: 'SCAFFOLD_IN_PROGRESS' }));
  });
});
