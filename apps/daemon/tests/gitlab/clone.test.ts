// T-clone-a/b, T-sql, T2-a — F14c §4.2: `ensureUserClone` = init + remote add +
// full fetch (no --depth/--filter) + materialize through the nofollow writer,
// no `checkout`/`read-tree -u` in `calls[]`; reserved segments skipped;
// deletions limited to the prior `materializedTree`; pre-network quota → 413
// with zero HTTP; post-fetch quota → clone removed; GitLab 403/404 → 403 and
// dirs absent; `invalid` never deleted; SQL upsert/read/delete; and the token
// never reaches argv, `.od-clone.json`, the git config, or `calls[]`.

import { execFileSync } from 'node:child_process';
import { lstat, mkdir, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import {
  assertGitLabSyncErrorCode,
  closeDatabase,
  deleteProject,
  getProjectGitLabSync,
  sumUserCloneBytes,
  upsertProjectGitLabSync,
} from '../../src/db.js';
import { cloneRootFor, isUserCloneCwd, type GitLabProjectRecord } from '../../src/services/gitlab/clone.js';
import { classifyRemoteStderr } from '../../src/services/gitlab/git-remote.js';
import { GIT_ENV_ALLOWLIST, REMOTE_SUBCOMMANDS } from '../../src/services/project-history/git.js';
import { gitDirState } from '../../src/services/project-history/repo.js';
import { T, TV, actorFor, gitAvailable, harness, type Harness } from './helpers.js';

describe.skipIf(!gitAvailable())('ensureUserClone / fetchUserClone (T-clone, T2-a)', () => {
  let h: Harness | null = null;
  afterEach(async () => { if (h) { await h.gitlab.close(); closeDatabase(); await rm(h.dataDir, { recursive: true, force: true }); } h = null; });

  it('rejects clone and fetch before any GitLab work when a relocation intent is active', async () => {
    let relocating = true;
    h = await harness({
      assertProjectAvailable(projectId) {
        expect(projectId).toBe('p1');
        if (relocating) throw Object.assign(new Error('finish the repository transfer first'), {
          code: 'GITLAB_TRANSFER_IN_PROGRESS',
          status: 409,
        });
      },
    });
    const U = actorFor('user-u', 42);

    await expect(h.clones.ensureUserClone(U, h.project)).rejects.toMatchObject({
      code: 'GITLAB_TRANSFER_IN_PROGRESS',
      status: 409,
    });
    expect(h.gitlab.requestLog).toEqual([]);
    expect(h.reveals).toBe(0);

    relocating = false;
    await h.clones.ensureUserClone(U, h.project);
    const requests = h.gitlab.requestLog.length;
    relocating = true;
    await expect(h.clones.fetchUserClone(U, h.project, { force: true })).rejects.toMatchObject({
      code: 'GITLAB_TRANSFER_IN_PROGRESS',
      status: 409,
    });
    expect(h.gitlab.requestLog).toHaveLength(requests);
  });

  it('T-clone-a: init + remote add + full fetch + materialize; plumbing only; reserved skipped; state + sql written', async () => {
    h = await harness({ seed: { 'index.html': '<h1>hi</h1>', 'assets/app.css': 'body{}', '.git-like/x': 'no', '.file-versions/v1': 'reserved', 'sub/.git/HEAD': 'planted' } });
    const U = actorFor('user-u', 42);
    const clone = await h.clones.ensureUserClone(U, h.project);
    const { root, gitDir } = cloneRootFor(h.dataDir, 'user-u', 'p1');
    expect(clone.repo.root).toBe(root);
    expect(clone.repo.gitDir).toBe(gitDir);
    expect(clone.repo.layout).toBe('external');
    // I4: no .git entry in the work tree; git dir 0700 sibling.
    await expect(lstat(path.join(root, '.git'))).rejects.toMatchObject({ code: 'ENOENT' });
    if (process.platform !== 'win32') expect((await stat(gitDir)).mode & 0o777).toBe(0o700);
    // Materialized through nofollow writes; reserved / .git segments skipped.
    expect(await readFile(path.join(root, 'index.html'), 'utf8')).toBe('<h1>hi</h1>');
    expect(await readFile(path.join(root, 'assets', 'app.css'), 'utf8')).toBe('body{}');
    expect(await readFile(path.join(root, '.git-like', 'x'), 'utf8')).toBe('no');
    await expect(lstat(path.join(root, '.file-versions'))).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(lstat(path.join(root, 'sub', '.git'))).rejects.toMatchObject({ code: 'ENOENT' });
    // .od-clone.json state
    const state = JSON.parse(await readFile(path.join(root, '.od-clone.json'), 'utf8'));
    expect(state.v).toBe(1);
    expect(state.currentRef).toBe('refs/heads/od/42-user-u/main');
    expect(state.defaultBranch).toBe('main');
    expect(state.materializedTree).toBe(h.gitlab.headOf('g/p', 'refs/heads/main'));
    expect(state).not.toHaveProperty('materializedSha');
    // sql
    const row = getProjectGitLabSync(h.db, 'p1', 'user-u');
    expect(row?.lastFetchAt).toBeGreaterThan(0);
    expect(row?.cloneBytes).toBeGreaterThan(0);
    expect(sumUserCloneBytes(h.db, 'user-u')).toBe(row!.cloneBytes);
    // argv shape
    const verbs = h.git.calls.map((c) => { let i = 0; while (c.argv[i] === '-c') i += 2; return c.argv[i]!; });
    expect(verbs).toContain('init');
    expect(verbs).toContain('remote');
    expect(verbs).toContain('fetch');
    expect(verbs).toContain('ls-tree');
    expect(verbs).toContain('cat-file');
    expect(verbs).not.toContain('checkout');
    for (const c of h.git.calls) {
      expect(c.argv).not.toContain('--depth');
      expect(c.argv.some((a) => a.startsWith('--filter'))).toBe(false);
      if (c.argv.includes('read-tree')) expect(c.argv).not.toContain('-u');
    }
    const fetch = h.git.calls.find((c) => c.argv.includes('fetch'))!;
    expect(fetch.argv.slice(-3)).toEqual(['--', `${h.gitlab.url}/g/p.git`, '+refs/heads/*:refs/remotes/origin/*']);
    expect(fetch.argv).toContain('--no-tags');
    // local default branch follows by CAS
    const refs = execFileSync('git', ['--git-dir', gitDir, 'for-each-ref', '--format=%(refname) %(objectname)'], { encoding: 'utf8' });
    expect(refs).toContain(`refs/heads/main ${state.materializedTree}`);
    expect(refs).toContain(`refs/remotes/origin/main ${state.materializedTree}`);
    // Idempotent: a second ensure does no network.
    const requests = h.gitlab.requestLog.length;
    const reveals = h.reveals;
    await h.clones.ensureUserClone(U, h.project);
    expect(h.gitlab.requestLog.length).toBe(requests);
    expect(h.reveals).toBe(reveals);
    expect(isUserCloneCwd(root, h.dataDir)).toBe(true);
    expect(isUserCloneCwd(gitDir, h.dataDir)).toBe(false);
    expect(isUserCloneCwd(path.join(h.dataDir, 'projects', 'p1'), h.dataDir)).toBe(false);
  });

  it('T2-a: the token never reaches argv, calls[], the git config, or .od-clone.json; env allowlisted; credential only on remote verbs', async () => {
    h = await harness();
    const U = actorFor('user-u', 42);
    await h.clones.ensureUserClone(U, h.project);
    await h.clones.fetchUserClone(U, h.project, { force: true });
    const { root, gitDir } = cloneRootFor(h.dataDir, 'user-u', 'p1');
    for (const s of h.spawned) {
      let i = 0; while (s.argv[i] === '-c') i += 2;
      const verb = s.argv[i]!;
      for (const a of s.argv) {
        expect(a.includes(T)).toBe(false);
        expect(a.includes(T.slice(-8))).toBe(false);
        expect(a.startsWith('http.extraHeader=') && a.length > 'http.extraHeader='.length).toBe(false);
        expect(/Authorization/iu.test(a)).toBe(false);
      }
      const hasCred = s.env.OD_GIT_CREDENTIAL === T;
      expect(hasCred, `${verb} credential`).toBe(REMOTE_SUBCOMMANDS.has(verb as never) && verb !== 'remote');
      for (const k of Object.keys(s.env)) {
        expect(GIT_ENV_ALLOWLIST.has(k), k).toBe(true);
        expect(/^GIT_TRACE|^GIT_CURL_VERBOSE/u.test(k)).toBe(false);
      }
    }
    expect(JSON.stringify(h.git.calls)).not.toContain(T);
    expect(h.git.calls.some((c) => c.hadCredential)).toBe(true);
    expect(await readFile(path.join(root, '.od-clone.json'), 'utf8')).not.toContain(T);
    const config = await readFile(path.join(gitDir, 'config'), 'utf8');
    expect(config).not.toContain(T);
    expect(config).toContain(`url = ${h.gitlab.url}/g/p.git`);
    // Every authenticated request carried the token in Basic auth only (server side sees 4 chars).
    expect(h.gitlab.requestLog.filter((r) => r.token4 !== null).every((r) => r.token4 === T.slice(0, 4))).toBe(true);
  });

  it('calls the after-fetch hook after the first clone and every completed fetch; a hook failure never fails the fetch', async () => {
    const seen: string[] = [];
    let fail = false;
    h = await harness({
      async onFetched(_actor: unknown, project: GitLabProjectRecord) {
        seen.push(project.id);
        if (fail) throw new Error('catalogue refresh failed');
      },
    });
    const U = actorFor('user-u', 42);
    await h.clones.ensureUserClone(U, h.project);
    expect(seen).toEqual(['p1']);
    await h.clones.fetchUserClone(U, h.project, { force: true });
    expect(seen).toEqual(['p1', 'p1']);
    expect((await h.clones.fetchUserClone(U, h.project)).throttled).toBe(true);
    expect(seen).toEqual(['p1', 'p1']);
    const work = path.join(h.dataDir, 'pusher');
    await mkdir(work);
    const envGit = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', HOME: h.dataDir, GIT_AUTHOR_NAME: 'x', GIT_AUTHOR_EMAIL: 'x@x', GIT_COMMITTER_NAME: 'x', GIT_COMMITTER_EMAIL: 'x@x' };
    const g = (args: string[]) => execFileSync('git', args, { cwd: work, encoding: 'utf8', env: envGit });
    g(['clone', '-q', path.join(h.dataDir, 'gitlab', 'g', 'p.git'), '.']);
    await writeFile(path.join(work, 'index.html'), '<h1>moved</h1>');
    g(['commit', '-qam', 'moved']);
    g(['push', '-q', 'origin', 'HEAD:main']);
    fail = true;
    const r = await h.clones.fetchUserClone(U, h.project, { force: true });
    expect(r.updatedRefs).toContain('refs/remotes/origin/main');
    expect(seen).toEqual(['p1', 'p1', 'p1']);
  });

  it('T-clone-a: fetch materializes updates and deletions limited to the previous tree; agent files untouched; throttle honoured', async () => {
    h = await harness();
    const U = actorFor('user-u', 42);
    await h.clones.ensureUserClone(U, h.project);
    const { root } = cloneRootFor(h.dataDir, 'user-u', 'p1');
    await writeFile(path.join(root, 'agent-made.html'), 'local');
    // Remote moves: index.html changes, assets/app.css removed, new.txt added.
    const work = path.join(h.dataDir, 'pusher');
    await mkdir(work);
    const envGit = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', HOME: h.dataDir, GIT_AUTHOR_NAME: 'x', GIT_AUTHOR_EMAIL: 'x@x', GIT_COMMITTER_NAME: 'x', GIT_COMMITTER_EMAIL: 'x@x' };
    const g = (args: string[]) => execFileSync('git', args, { cwd: work, encoding: 'utf8', env: envGit });
    const bareDir = path.join(h.dataDir, 'gitlab', 'g', 'p.git');
    g(['clone', '-q', bareDir, '.']);
    await writeFile(path.join(work, 'index.html'), '<h1>v2</h1>');
    await writeFile(path.join(work, 'new.txt'), 'new');
    g(['rm', '-q', 'assets/app.css']);
    g(['add', '-A']);
    g(['commit', '-q', '-m', 'v2']);
    g(['push', '-q', 'origin', 'HEAD:main']);
    const throttled = await h.clones.fetchUserClone(U, h.project);
    expect(throttled.throttled).toBe(true);
    const r = await h.clones.fetchUserClone(U, h.project, { force: true });
    expect(r.throttled).toBe(false);
    expect(r.head).toBe(h.gitlab.headOf('g/p', 'refs/heads/main'));
    expect(r.updatedRefs).toContain('refs/remotes/origin/main');
    expect(await readFile(path.join(root, 'index.html'), 'utf8')).toBe('<h1>v2</h1>');
    expect(await readFile(path.join(root, 'new.txt'), 'utf8')).toBe('new');
    await expect(lstat(path.join(root, 'assets', 'app.css'))).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await readFile(path.join(root, 'agent-made.html'), 'utf8')).toBe('local');
    expect(r.materializedFiles).toBeGreaterThan(0);
  });

  it('M2: a subject-crafted .od-clone.json cannot drive the daemon to unlink outside the work tree; state is sha-based and re-validated', async () => {
    h = await harness();
    const U = actorFor('user-u', 42);
    await h.clones.ensureUserClone(U, h.project);
    const { root, gitDir } = cloneRootFor(h.dataDir, 'user-u', 'p1');
    const sentinel = path.join(h.dataDir, 'sentinel.txt');
    await writeFile(sentinel, 'keep me');
    // The state file lives in the rw work tree; the agent rewrites it.
    const crafted = JSON.parse(await readFile(path.join(root, '.od-clone.json'), 'utf8'));
    expect(typeof crafted.materializedTree === 'string' || crafted.materializedTree === null).toBe(true);
    crafted.materializedSha = null;
    crafted.materializedTree = ['../../../sentinel.txt', '../p1.git/config', 'index.html'];
    await writeFile(path.join(root, '.od-clone.json'), JSON.stringify(crafted));
    // Remote moves so the deletion branch is exercised.
    const work = path.join(h.dataDir, 'pusher');
    await mkdir(work);
    const envGit = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', HOME: h.dataDir, GIT_AUTHOR_NAME: 'x', GIT_AUTHOR_EMAIL: 'x@x', GIT_COMMITTER_NAME: 'x', GIT_COMMITTER_EMAIL: 'x@x' };
    const g = (args: string[]) => execFileSync('git', args, { cwd: work, encoding: 'utf8', env: envGit });
    g(['clone', '-q', path.join(h.dataDir, 'gitlab', 'g', 'p.git'), '.']);
    g(['rm', '-q', 'index.html']);
    g(['commit', '-q', '-m', 'drop index']);
    g(['push', '-q', 'origin', 'HEAD:main']);
    await h.clones.fetchUserClone(U, h.project, { force: true });
    expect(await readFile(sentinel, 'utf8')).toBe('keep me');
    expect((await stat(path.join(gitDir, 'config'))).isFile()).toBe(true);
    // A crafted (non-sha) previous tree is ignored: index.html stays because the daemon cannot trust the list.
    expect(await readFile(path.join(root, 'index.html'), 'utf8')).toBe('<h1>hi</h1>');
    const state = JSON.parse(await readFile(path.join(root, '.od-clone.json'), 'utf8'));
    expect(state.materializedTree).toMatch(/^[0-9a-f]{40}$/u);
    expect(state.materializedTree).toBe(h.gitlab.headOf('g/p', 'refs/heads/main'));
    // With a genuine sha state, deletions from the previous git tree are applied.
    await writeFile(path.join(work, 'later.txt'), 'later');
    g(['add', '-A']);
    g(['commit', '-q', '-m', 'add later']);
    g(['push', '-q', 'origin', 'HEAD:main']);
    await h.clones.fetchUserClone(U, h.project, { force: true });
    expect(await readFile(path.join(root, 'later.txt'), 'utf8')).toBe('later');
    g(['rm', '-q', 'later.txt']);
    g(['commit', '-q', '-m', 'drop later']);
    g(['push', '-q', 'origin', 'HEAD:main']);
    await h.clones.fetchUserClone(U, h.project, { force: true });
    await expect(lstat(path.join(root, 'later.txt'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('M4: fetch works on git < 2.41 (no `fetch --porcelain`); updatedRefs are computed from refs before/after', async () => {
    h = await harness({ oldGit: true });
    const U = actorFor('user-u', 42);
    const clone = await h.clones.ensureUserClone(U, h.project);
    expect(clone.created).toBe(true);
    const { root } = cloneRootFor(h.dataDir, 'user-u', 'p1');
    expect(await readFile(path.join(root, 'index.html'), 'utf8')).toBe('<h1>hi</h1>');
    for (const c of h.git.calls.filter((c) => c.argv.includes('fetch'))) expect(c.argv).not.toContain('--porcelain');
    // No remote change → no updated refs; a pushed commit → exactly the tracking ref.
    const same = await h.clones.fetchUserClone(U, h.project, { force: true });
    expect(same.updatedRefs).toEqual([]);
    const work = path.join(h.dataDir, 'pusher');
    await mkdir(work);
    const envGit = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', HOME: h.dataDir, GIT_AUTHOR_NAME: 'x', GIT_AUTHOR_EMAIL: 'x@x', GIT_COMMITTER_NAME: 'x', GIT_COMMITTER_EMAIL: 'x@x' };
    const g = (args: string[]) => execFileSync('git', args, { cwd: work, encoding: 'utf8', env: envGit });
    g(['clone', '-q', path.join(h.dataDir, 'gitlab', 'g', 'p.git'), '.']);
    await writeFile(path.join(work, 'index.html'), '<h1>v2</h1>');
    g(['add', '-A']);
    g(['commit', '-q', '-m', 'v2']);
    g(['push', '-q', 'origin', 'HEAD:main']);
    g(['push', '-q', 'origin', 'HEAD:refs/heads/feature']);
    const r = await h.clones.fetchUserClone(U, h.project, { force: true });
    expect(r.updatedRefs.sort()).toEqual(['refs/remotes/origin/feature', 'refs/remotes/origin/main']);
    expect(await readFile(path.join(root, 'index.html'), 'utf8')).toBe('<h1>v2</h1>');
  });

  it('T-clone-b: pre-network quota → 413 with zero HTTP and zero reveals; post-fetch quota → clone removed; GitLab 403/404 → 403 and dirs absent', async () => {
    h = await harness();
    const U = actorFor('user-u', 42);
    const V = actorFor('user-v', 43);
    // Pre-network: a cached row already over quota.
    upsertProjectGitLabSync(h.db, { projectId: 'p1', userId: 'user-u', cloneBytes: 10, updatedAt: 1 });
    h.setMaxBytes(5);
    await expect(h.clones.ensureUserClone(U, h.project)).rejects.toMatchObject({ code: 'GITLAB_CLONE_QUOTA', status: 413 });
    expect(h.gitlab.requestLog.length).toBe(0);
    expect(h.reveals).toBe(0);
    const u = cloneRootFor(h.dataDir, 'user-u', 'p1');
    await expect(lstat(u.gitDir)).rejects.toMatchObject({ code: 'ENOENT' });
    // Post-fetch: V has no cached row; the pack lands then exceeds the quota → removed.
    h.setMaxBytes(1);
    await expect(h.clones.ensureUserClone(V, h.project)).rejects.toMatchObject({ code: 'GITLAB_CLONE_QUOTA' });
    const v = cloneRootFor(h.dataDir, 'user-v', 'p1');
    await expect(lstat(v.gitDir)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(lstat(v.root)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(h.gitlab.requestLog.length).toBeGreaterThan(0);
    // Non-member (404 from GitLab) → 403, no local trace.
    h.setMaxBytes(4 * 1024 * 1024 * 1024);
    h.gitlab.accessLevel(TV, 'g/p', 0);
    await expect(h.clones.ensureUserClone(V, h.project)).rejects.toMatchObject({ code: 'GITLAB_FORBIDDEN', status: 403 });
    await expect(lstat(v.gitDir)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(lstat(v.root)).rejects.toMatchObject({ code: 'ENOENT' });
    // Made a member → own clone.
    h.gitlab.accessLevel(TV, 'g/p', 30);
    await h.clones.ensureUserClone(V, h.project);
    expect((await stat(v.gitDir)).isDirectory()).toBe(true);
    expect(h.revoked).toEqual([]);
    // A 401 from GitLab on fetch: one re-lease then SESSION_REVOKED.
    h.gitlab.failNext('auth', 4);
    await expect(h.clones.fetchUserClone(V, h.project, { force: true })).rejects.toMatchObject({ code: 'GITLAB_SESSION_REVOKED' });
    expect(h.revoked).toEqual(['user-v']);
    expect(getProjectGitLabSync(h.db, 'p1', 'user-v')?.lastErrorCode).toBe('GITLAB_SESSION_REVOKED');
  });

  it('M6: a real HTTP 403 from GitLab is GITLAB_FORBIDDEN (not unavailable); fresh clone leaves no dirs and no sync row', async () => {
    // Fixture-driven: what git actually prints for 401/403/404/5xx.
    const url = 'https://gitlab.example.test/g/p.git';
    expect(classifyRemoteStderr(`fatal: unable to access '${url}/': The requested URL returned error: 403`)).toBe('forbidden');
    expect(classifyRemoteStderr(`fatal: unable to access '${url}/': The requested URL returned error: 404`)).toBe('forbidden');
    expect(classifyRemoteStderr(`remote: HTTP Basic: Access denied. The provided password or token is incorrect\nfatal: Authentication failed for '${url}/'`)).toBe('rejected');
    expect(classifyRemoteStderr(`fatal: unable to access '${url}/': The requested URL returned error: 401`)).toBe('rejected');
    expect(classifyRemoteStderr(`fatal: could not read Username for 'https://gitlab.example.test': terminal prompts disabled`)).toBe('rejected');
    expect(classifyRemoteStderr(`fatal: unable to access '${url}/': The requested URL returned error: 503`)).toBe('unavailable');
    expect(classifyRemoteStderr(`fatal: unable to access '${url}/': Could not resolve host: gitlab.example.test`)).toBe('unavailable');
    expect(classifyRemoteStderr(`fatal: repository '${url}/' not found`)).toBe('forbidden');
    // End to end: the fake answers the credentialed request with a 403 on a fresh clone.
    h = await harness();
    const U = actorFor('user-u', 42);
    h.gitlab.failNext('forbidden', 4);
    await expect(h.clones.ensureUserClone(U, h.project)).rejects.toMatchObject({ code: 'GITLAB_FORBIDDEN', status: 403 });
    const u = cloneRootFor(h.dataDir, 'user-u', 'p1');
    await expect(lstat(u.gitDir)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(lstat(u.root)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(getProjectGitLabSync(h.db, 'p1', 'user-u')).toBeNull();
    expect(h.revoked).toEqual([]);
  });

  it('T-clone-b: an invalid clone (planted .git) is never deleted; status reports invalid', async () => {
    h = await harness();
    const U = actorFor('user-u', 42);
    await h.clones.ensureUserClone(U, h.project);
    const { root, gitDir } = cloneRootFor(h.dataDir, 'user-u', 'p1');
    await writeFile(path.join(root, 'precious.html'), 'uncommitted work');
    await symlink(path.join(h.dataDir, 'users', 'user-v', 'clones', 'p1.git'), path.join(root, '.git'));
    const before = h.git.calls.length;
    await expect(h.clones.ensureUserClone(U, h.project)).rejects.toMatchObject({ code: 'HISTORY_REPO_INVALID' });
    expect(h.git.calls.length).toBe(before);
    expect(await readFile(path.join(root, 'precious.html'), 'utf8')).toBe('uncommitted work');
    expect((await stat(gitDir)).isDirectory()).toBe(true);
    const status = await h.clones.cloneStatus(U, h.project, true);
    expect(status.clone.state).toBe('invalid');
    expect(JSON.stringify(status)).not.toContain(h.dataDir);
    const none = await h.clones.cloneStatus(null, h.project, false);
    expect(none.clone.state).toBe('absent');
  });

  it('T-sql: upsert/read, error-code boundary, delete cascades rows and removes users/*/clones/<id>{,.git}', async () => {
    h = await harness();
    const U = actorFor('user-u', 42);
    const V = actorFor('user-v', 43);
    await h.clones.ensureUserClone(U, h.project);
    await h.clones.ensureUserClone(V, h.project);
    expect(() => upsertProjectGitLabSync(h!.db, { projectId: 'p1', userId: 'user-u', lastErrorCode: 'fatal: token glpat-x rejected', updatedAt: 2 })).toThrow();
    expect(() => assertGitLabSyncErrorCode('GITLAB_FORBIDDEN')).not.toThrow();
    expect(() => upsertProjectGitLabSync(h!.db, { projectId: 'p1', userId: 'user-u', lastPushVersionId: 'nothex', updatedAt: 2 })).toThrow();
    const row = upsertProjectGitLabSync(h.db, { projectId: 'p1', userId: 'user-u', pushFailures: 2, lastErrorCode: 'GITLAB_PUSH_REJECTED', updatedAt: 3 });
    expect(row.pushFailures).toBe(2);
    expect(row.lastErrorCode).toBe('GITLAB_PUSH_REJECTED');
    expect(row.lastFetchAt).toBeGreaterThan(0); // merged, not reset
    const status = await h.clones.cloneStatus(U, h.project, true);
    expect(status.clone.pushFailures).toBe(2);
    expect(status.clone.state).toBe('ready');
    expect(status.defaultBranchHead).toBe(h.gitlab.headOf('g/p', 'refs/heads/main'));
    expect(status.ownBranch).toBe('refs/heads/od/42-user-u/main');
    const removed = await h.clones.removeAllClones('p1');
    expect(removed.removedUsers.sort()).toEqual(['user-u', 'user-v']);
    for (const id of ['user-u', 'user-v']) {
      const c = cloneRootFor(h.dataDir, id, 'p1');
      await expect(lstat(c.root)).rejects.toMatchObject({ code: 'ENOENT' });
      await expect(lstat(c.gitDir)).rejects.toMatchObject({ code: 'ENOENT' });
      expect(getProjectGitLabSync(h.db, 'p1', id)).toBeNull();
    }
    expect((await readdir(path.join(h.dataDir, 'users', 'user-u', 'clones'))).length).toBe(0);
    // deleteProject also drops rows.
    upsertProjectGitLabSync(h.db, { projectId: 'p1', userId: 'user-u', updatedAt: 4 });
    deleteProject(h.db, 'p1');
    expect(getProjectGitLabSync(h.db, 'p1', 'user-u')).toBeNull();
    expect(await gitDirState({ root: cloneRootFor(h.dataDir, 'user-u', 'p1').root, gitDir: cloneRootFor(h.dataDir, 'user-u', 'p1').gitDir, layout: 'external' })).toBe('absent');
  });
});
