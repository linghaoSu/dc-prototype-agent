// F14c T2-a / T2-d / T2-h (store + log half) — the leased token exists only in
// `fn` and in the git child's env (`OD_GIT_CREDENTIAL`) for remote verbs; never
// in argv, on-disk clone files, call records, error messages, daemon log lines,
// a credential helper, or `project_gitlab_sync.last_error_code`. Drives a
// hostile 401 (body echoes the Authorization header) through
// fetchUserClone → git-remote → lease and inspects every emitted surface.

import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { API_ERROR_CODES } from '@open-design/contracts';

import { closeDatabase, getProjectGitLabSync, upsertProjectGitLabSync } from '../../src/db.js';
import { OD_CLONE_STATE_FILE, cloneRootFor } from '../../src/services/gitlab/clone.js';
import { GIT_ENV_ALLOWLIST, GitCommandError, REMOTE_SUBCOMMANDS } from '../../src/services/project-history/git.js';
import { T, actorFor, gitAvailable, harness, scaffoldHarness, type Harness, type ScaffoldHarness } from './helpers.js';
import { getProjectGitLabScaffold } from '../../src/db.js';
import { inTreeRepo } from '../../src/services/gitlab/connect.js';
import { readHead } from '../../src/services/project-history/repo.js';

async function walk(dir: string, out: string[] = []): Promise<string[]> {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const p = path.join(dir, entry.name);
    if (entry.isDirectory()) await walk(p, out);
    else if (entry.isFile()) out.push(p);
  }
  return out;
}

describe.skipIf(!gitAvailable())('F14c token never leaks (T2-a, T2-d, T2-h)', () => {
  let h: Harness | null = null;
  afterEach(async () => { if (h) { await h.gitlab.close(); closeDatabase(); await rm(h.dataDir, { recursive: true, force: true }); } h = null; });

  it('argv, records, clone files, git-home and config are token-free; env carries it only on remote verbs', async () => {
    h = await harness();
    const U = actorFor('user-u', 42);
    const tail = T.slice(-8);
    await h.clones.ensureUserClone(U, h.project);
    await h.clones.fetchUserClone(U, h.project, { force: true });
    const calls = h.spawned.filter((r) => r.argv[0] !== '--version');
    expect(calls.length).toBeGreaterThan(5);
    let remoteCalls = 0;
    for (const call of calls) {
      for (const arg of call.argv) {
        expect(arg.includes(T), arg).toBe(false);
        expect(arg.includes(tail), arg).toBe(false);
      }
      let i = 0;
      while (call.argv[i] === '-c') i += 2;
      const sub = call.argv[i]!;
      if (call.env.OD_GIT_CREDENTIAL !== undefined) {
        expect(REMOTE_SUBCOMMANDS.has(sub as never), `credential on ${sub}`).toBe(true);
        expect(call.env.OD_GIT_CREDENTIAL).toBe(T);
        expect(call.env.GIT_ASKPASS).toMatch(/askpass-credential/u);
        remoteCalls += 1;
      } else if (sub === 'fetch' || sub === 'ls-remote' || sub === 'push') {
        throw new Error(`${sub} without credential`);
      }
      for (const key of Object.keys(call.env)) expect(GIT_ENV_ALLOWLIST.has(key), key).toBe(true);
    }
    expect(remoteCalls).toBeGreaterThanOrEqual(2);
    const dump = JSON.stringify(h.git.calls);
    expect(dump).not.toContain(T);
    expect(dump).not.toContain(tail);
    const { root, gitDir } = cloneRootFor(h.dataDir, 'user-u', 'p1');
    expect(await readFile(path.join(root, OD_CLONE_STATE_FILE), 'utf8')).not.toContain(T);
    for (const file of [...(await walk(root)), ...(await walk(gitDir)), ...(await walk(path.join(h.dataDir, 'git-home')))]) {
      const body = await readFile(file).catch(() => Buffer.alloc(0));
      expect(body.includes(T), file).toBe(false);
    }
  });

  it('T2-h: a user credential.helper=store never fires; no .git-credentials anywhere; HOME is git-home', async () => {
    h = await harness();
    const evilHome = await mkdtemp(path.join(os.tmpdir(), 'od-evil-home-'));
    await writeFile(path.join(evilHome, '.gitconfig'), '[credential]\n\thelper = store\n');
    const savedHome = process.env.HOME;
    process.env.HOME = evilHome;
    try {
      await h.clones.ensureUserClone(actorFor('user-u', 42), h.project);
    } finally {
      process.env.HOME = savedHome;
    }
    await expect(stat(path.join(evilHome, '.git-credentials'))).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(stat(path.join(h.dataDir, 'git-home', '.git-credentials'))).rejects.toMatchObject({ code: 'ENOENT' });
    for (const call of h.spawned) {
      if (call.argv[0] === '--version') continue;
      expect(call.env.HOME).toBe(path.join(h.dataDir, 'git-home'));
      if (call.argv.includes('fetch')) expect(call.argv).toContain('credential.helper=');
    }
    await rm(evilHome, { recursive: true, force: true });
  });

  it('T2-d: a hostile 401 echoing the Authorization header yields token-free errors, log lines and a code-only sync row', async () => {
    h = await harness();
    const U = actorFor('user-u', 42);
    await h.clones.ensureUserClone(U, h.project);
    const logStart = h.logs.length;
    // Gen 1 refused with the hostile echo → re-lease; gen 2 refused → GITLAB_SESSION_REVOKED.
    h.gitlab.hostileStderrNext();
    h.gitlab.failNext('auth', 4);
    let thrown: unknown;
    const warned: string[] = [];
    const origWarn = console.warn;
    console.warn = (...a: unknown[]) => { warned.push(a.map(String).join(' ')); };
    try {
      await h.clones.fetchUserClone(U, h.project, { force: true });
    } catch (err) {
      thrown = err;
    } finally {
      console.warn = origWarn;
    }
    expect(thrown).toBeDefined();
    expect((thrown as { code?: string }).code).toBe('GITLAB_SESSION_REVOKED');
    const text = JSON.stringify(thrown, Object.getOwnPropertyNames(thrown as object)) + String((thrown as Error).message) + String((thrown as Error).stack ?? '');
    expect(text).not.toContain(T);
    expect(text).not.toContain(T.slice(-8));
    expect((thrown as { cause?: unknown }).cause).toBeUndefined();
    for (const line of [...h.logs.slice(logStart), ...warned]) {
      expect(line).not.toContain(T);
      expect(line).not.toContain(T.slice(-8));
    }
    expect(h.revoked).toEqual(['user-u']);
    const row = getProjectGitLabSync(h.db, 'p1', 'user-u');
    expect(row?.lastErrorCode).toBe('GITLAB_SESSION_REVOKED');
    expect((API_ERROR_CODES as readonly string[]).includes(row!.lastErrorCode!)).toBe(true);
    expect(() => upsertProjectGitLabSync(h!.db, { projectId: 'p1', userId: 'user-u', lastErrorCode: `fatal: Authentication failed for ${T}`, updatedAt: 2 })).toThrow();
  });

  it('GitCommandError from a remote verb has scrubbed stderr, a token-free message and no cause', async () => {
    h = await harness();
    let err: unknown;
    try {
      await h.git.run('ls-remote', ['--heads', '--', `${h.gitlab.url}/nope/missing.git`], { cwd: h.dataDir, credential: { token: T } });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(GitCommandError);
    expect((err as GitCommandError).cause).toBeUndefined();
    expect((err as GitCommandError).message).not.toContain(T);
    expect((err as GitCommandError).stderr).not.toContain(T.slice(-8));
  });
});

describe.skipIf(!gitAvailable())('F14i T-leak — connect managed project', () => {
  let h: ScaffoldHarness | null = null;
  afterEach(async () => { if (h) { await h.gitlab.close(); await rm(h.dataDir, { recursive: true, force: true }); } h = null; });

  it('no argv, env-file, in-tree .git/config, log line, SSE frame or scaffold row carries the leased token; the in-tree repo gains no remote', async () => {
    h = await scaffoldHarness();
    h.insertManagedProject('leak1');
    const root = path.join(h.projectsDir, 'leak1');
    await mkdir(root, { recursive: true });
    await writeFile(path.join(root, 'index.html'), '<h1>v1</h1>');
    const committed = await h.history.commitRun({ project: { id: 'leak1', metadata: h.project('leak1').metadata }, runId: 'run-leak-1', paths: ['index.html'], actor: h.actorU });
    expect(committed.kind).toBe('committed');
    const head = await readHead(h.git, inTreeRepo(root));
    await h.connect(h.actorU, 'leak1', { namespace: { groupId: 100 }, slug: 'leak1', source: { kind: 'existing', priorHead: head! } });
    await h.scaffold.settle('leak1');
    expect(getProjectGitLabScaffold(h.db, 'leak1')?.state, h.logs.join(' | ')).toBe('ready');
    const tail = T.slice(-8);
    for (const call of h.spawned) {
      for (const arg of call.argv) expect(arg.includes(T) || arg.includes(tail), arg).toBe(false);
      for (const [key, value] of Object.entries(call.env)) {
        if (key === 'OD_GIT_CREDENTIAL') continue;
        expect(String(value).includes(T) || String(value).includes(tail), key).toBe(false);
      }
    }
    for (const line of h.logs) { expect(line).not.toContain(T); expect(line).not.toContain(tail); }
    for (const event of h.events) { const text = JSON.stringify(event); expect(text).not.toContain(T); expect(text).not.toContain(tail); }
    // D2: the in-tree repo pushes through the seam's per-invocation credential; it never gains an `origin` URL with a token.
    const config = await readFile(path.join(root, '.git', 'config'), 'utf8');
    expect(config).not.toContain(T);
    expect(config).not.toContain(tail);
    expect(/\[remote "origin"\]/u.test(config)).toBe(false);
    // Nothing token-shaped anywhere under the data dir.
    for (const file of await walk(h.dataDir)) {
      if (file.includes('/.git/objects/')) continue;
      const bytes = await readFile(file).catch(() => null);
      if (!bytes) continue;
      expect(bytes.includes(T), file).toBe(false);
    }
    const row = getProjectGitLabScaffold(h.db, 'leak1')!;
    expect(JSON.stringify(row)).not.toContain(tail);
  });
});
