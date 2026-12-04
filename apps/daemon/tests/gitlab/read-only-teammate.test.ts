// F14e T-ro-a/b/c — read-only viewing of a teammate line (K1): reads of B's
// line come only from A's clone (`users/A/clones/p.git` is the only git dir
// touched; `users/B/` sees zero events); every ref-bearing write with B's ref →
// 403 GITLAB_BRANCH_NOT_OWNED / 400 with zero pushes; ref-less writes from A
// while a client claims to view B's line land on A's own line; a restore of a
// B version lands on A's line with `OD-Restore-Of` and B's line is untouched.

import { execFileSync } from 'node:child_process';
import { watch, type FSWatcher } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import express from 'express';
import { afterEach, describe, expect, it } from 'vitest';
import type { ProjectHistoryResponse } from '@open-design/contracts';

import { registerProjectGitLabPublishRoutes } from '../../src/routes/project/gitlab-publish.js';
import { writeProjectFile } from '../../src/projects.js';
import { gitAvailable } from './helpers.js';
import { NS, U_LINE, V_LINE, workHarness, type WorkHarness } from './work-helpers.js';

describe.skipIf(!gitAvailable())('read-only teammate viewing (T-ro)', () => {
  let w: WorkHarness | null = null;
  let watcher: FSWatcher | null = null;
  afterEach(async () => { watcher?.close(); watcher = null; if (w) await w.close(); w = null; });

  it('T-ro-a: history?ref=<B> for A is read-only from A\'s clone; raw serves B\'s bytes; B\'s user tree is never touched', async () => {
    w = await workHarness();
    await w.run(w.h.actorU, 'index.html', '<h1>a1</h1>', 'run-a1');
    const b1 = await w.run(w.h.actorV, 'pricing.html', '<h1>b1 secret layout</h1>', 'run-b1');
    await w.h.clones.fetchUserClone(w.h.actorU, w.project(), { force: true });
    const bDir = path.join(w.h.dataDir, 'users', 'user-v');
    const bEvents: string[] = [];
    watcher = watch(bDir, { recursive: true }, (_e, f) => { bEvents.push(String(f)); });
    const spawnedBefore = w.h.spawned.length;
    const list = await w.get(`/api/projects/p1/history?ref=${encodeURIComponent(V_LINE)}`, w.h.actorU);
    expect(list.status).toBe(200);
    const body = list.body as ProjectHistoryResponse;
    expect(body.available && body.readOnly).toBe(true);
    expect(body.versions[0]!.versionId).toBe(b1);
    expect(body.available && body.remote?.branch).toBe(U_LINE);
    const raw = await fetch(`${w.url}/api/projects/p1/history/${b1}/raw/pricing.html`);
    expect(raw.status).toBe(200);
    expect(await raw.text()).toContain('b1 secret layout');
    // Every git spawn since then ran against A's git dir.
    const aGitDir = w.h.clones.cloneRootFor('user-u', 'p1').gitDir;
    const since = w.h.spawned.slice(spawnedBefore);
    expect(since.length).toBeGreaterThan(0);
    for (const s of since) {
      const dir = s.env.GIT_DIR ?? s.argv[s.argv.indexOf('--git-dir') + 1] ?? '';
      expect(dir, s.argv.join(' ')).toBe(aGitDir);
    }
    await new Promise((r) => setTimeout(r, 50));
    expect(bEvents).toEqual([]);
    // A's own work tree still shows A's file (a read never materializes B's bytes).
    expect(await readFile(path.join(w.h.clones.cloneRootFor('user-u', 'p1').root, 'pricing.html'), 'utf8')).toBe('<h1>pricing tpl</h1>');
  });

  it('T-ro-e: history/<B head>/files lists every page on B\'s line for A (B\'s pages, not A\'s), hiding daemon-owned dotfiles', async () => {
    w = await workHarness();
    await w.run(w.h.actorU, 'mine-only.html', '<h1>a</h1>', 'run-a1');
    const b1 = await w.run(w.h.actorV, 'create.html', '<h1>b create</h1>', 'run-b1');
    await w.h.clones.fetchUserClone(w.h.actorU, w.project(), { force: true });
    const res = await w.get(`/api/projects/p1/history/${b1}/files`, w.h.actorU);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const body = res.body as import('@open-design/contracts').ProjectVersionFilesResponse;
    expect(body.version.versionId).toBe(b1);
    const names = body.files.map((f) => f.name).sort();
    expect(names).toEqual(['create.html', 'index.html', 'pricing.html']);
    const create = body.files.find((f) => f.name === 'create.html')!;
    expect(create).toMatchObject({ path: 'create.html', type: 'file', kind: 'html', mime: expect.stringMatching(/^text\/html/u) });
    expect(create.size).toBe('<h1>b create</h1>'.length);
    expect(create.mtime).toBe(body.version.createdAt);
    expect(names.some((n) => n.startsWith('.') || n.endsWith('.artifact.json'))).toBe(false);
    const bad = await w.get('/api/projects/p1/history/not-a-version/files', w.h.actorU);
    expect(bad.status).toBe(400);
  });

  it('T-ro-d: files/<page>/history?ref=<B> lists the page\'s versions on B\'s line (read-only, from A\'s clone), not A\'s own line', async () => {
    w = await workHarness();
    const a1 = await w.run(w.h.actorU, 'pricing.html', '<h1>a1</h1>', 'run-a1');
    const b1 = await w.run(w.h.actorV, 'pricing.html', '<h1>b1</h1>', 'run-b1');
    await w.h.clones.fetchUserClone(w.h.actorU, w.project(), { force: true });
    const own = await w.get('/api/projects/p1/files/pricing.html/history', w.h.actorU);
    expect(own.status, JSON.stringify(own.body)).toBe(200);
    expect((own.body as { versions: Array<{ versionId: string }> }).versions[0]!.versionId).toBe(a1);
    const theirs = await w.get(`/api/projects/p1/files/pricing.html/history?ref=${encodeURIComponent(V_LINE)}`, w.h.actorU);
    expect(theirs.status, JSON.stringify(theirs.body)).toBe(200);
    const ids = (theirs.body as { versions: Array<{ versionId: string }> }).versions.map((v) => v.versionId);
    expect(ids[0]).toBe(b1);
    expect(ids).not.toContain(a1);
    const bad = await w.get('/api/projects/p1/files/pricing.html/history?ref=..%2Fx', w.h.actorU);
    expect(bad.status).toBe(400);
  });

  it('T-ro-b: §5.2 — every ref-bearing write with B\'s ref → 403/400 and zero pushes; ref-less writes from A land on A\'s line; B\'s remote ref unchanged', async () => {
    w = await workHarness();
    const a1 = await w.run(w.h.actorU, 'index.html', '<h1>a1</h1>', 'run-a1');
    const b1 = await w.run(w.h.actorV, 'pricing.html', '<h1>b1</h1>', 'run-b1');
    await w.h.clones.fetchUserClone(w.h.actorU, w.project(), { force: true });
    // Mount the F14d publish routes beside the work routes on a second app (same services).
    const app = express();
    app.use(express.json());
    let calls: string[] = [];
    registerProjectGitLabPublishRoutes(app, {
      multiUser: true,
      getProject: (id) => { try { return w!.h.project(id); } catch { return null; } },
      sendApiError: (res, status, code, message, extra) => { res.status(status).json({ error: { code, message, ...(extra ?? {}) } }); },
      authorizeProjectRequest: async () => true, enforceWriteFiles: async () => true,
      runActorForRequest: () => w!.h.actorU, controlKeyForRequest: () => 'odc', requireGitLabScope: null,
      isCloneBusy: (u, p) => w!.h.clones.isBusy(u, p), git: w.h.git, scaffold: w.h.scaffold, ownLine: w.ownLine,
      publish: { preflight: async () => { calls.push('preflight'); throw new Error('not reached'); }, publish: async () => { calls.push('publish'); throw new Error('not reached'); } } as never,
      canRetryScaffold: async () => false,
    });
    const server = await new Promise<import('node:http').Server>((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
    const pubUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    try {
      const pushesBefore = w.h.gitlab.pushLog.length;
      const bRemoteBefore = w.local(w.h.actorU, `refs/remotes/origin/${V_LINE}`);
      const bLineBefore = w.h.gitlab.headOf(NS, `refs/heads/${V_LINE}`);
      const viewing = { 'x-od-viewing-ref': V_LINE };
      const post = (url: string, body: unknown) => fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', ...viewing }, body: JSON.stringify(body) });
      // Ref-bearing writes naming B's line.
      const push = await post(`${pubUrl}/api/projects/p1/gitlab/push`, { ref: V_LINE });
      expect(push.status).toBe(403);
      expect(((await push.json()) as any).error.code).toBe('GITLAB_BRANCH_NOT_OWNED');
      const pushFull = await post(`${pubUrl}/api/projects/p1/gitlab/push`, { ref: `refs/heads/${V_LINE}` });
      expect(pushFull.status).toBe(403);
      const branch = await post(`${pubUrl}/api/projects/p1/gitlab/branches`, { slug: 'od/43-user-v/x' });
      expect(branch.status).toBe(400);
      const copySame = await w.post('/api/projects/p1/work/copy-page', { fromRef: U_LINE, paths: ['index.html'] }, w.h.actorU, viewing);
      expect(copySame.status).toBe(400);
      expect(copySame.body.error.code).toBe('GITLAB_REF_INVALID');
      const copyBad = await w.post('/api/projects/p1/work/copy-page', { fromRef: '../x', paths: ['index.html'] }, w.h.actorU, viewing);
      expect(copyBad.status).toBe(400);
      expect(w.h.gitlab.pushLog.length).toBe(pushesBefore);
      expect(calls).toEqual([]);
      // Ref-less writes while "viewing" B: they land on A's line by construction.
      await writeProjectFile(path.join(w.h.dataDir, 'projects'), 'p1', 'new.html', '<h1>new</h1>', { actor: w.h.actorU }, w.project().metadata);
      const r = await w.history.commitNow({ project: w.project(), path: 'new.html', actor: w.h.actorU, kind: 'chore' });
      expect(r.kind).toBe('committed');
      const aHead = w.local(w.h.actorU, `refs/heads/${U_LINE}`);
      expect(aHead).toBe((r as { versionId: string }).versionId);
      expect(w.local(w.h.actorU, `${aHead}^`)).toBe(a1);
      // B's line: local remote-tracking ref and the fake's ref unchanged.
      expect(w.local(w.h.actorU, `refs/remotes/origin/${V_LINE}`)).toBe(bRemoteBefore);
      expect(w.h.gitlab.headOf(NS, `refs/heads/${V_LINE}`)).toBe(bLineBefore);
      expect(bLineBefore).toBe(b1);
    } finally {
      await new Promise<void>((resolve) => { server.closeAllConnections?.(); server.close(() => resolve()); });
    }
  });

  it('T-ro-c: restore of a B version by A → a version on A\'s line with OD-Restore-Of; B\'s line unchanged; HISTORY_REPO_READ_ONLY stays for imported repos', async () => {
    w = await workHarness();
    const a1 = await w.run(w.h.actorU, 'index.html', '<h1>a1</h1>', 'run-a1');
    const b1 = await w.run(w.h.actorV, 'pricing.html', '<h1>b1</h1>', 'run-b1');
    await w.h.clones.fetchUserClone(w.h.actorU, w.project(), { force: true });
    const bBefore = w.h.gitlab.headOf(NS, `refs/heads/${V_LINE}`);
    const res = await w.post(`/api/projects/p1/history/${b1}/restore`, { path: 'pricing.html' }, w.h.actorU);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.version.restoredFrom).toEqual({ versionId: b1, path: 'pricing.html' });
    expect(res.body.previousVersionId).toBe(a1);
    const aHead = w.local(w.h.actorU, `refs/heads/${U_LINE}`);
    expect(aHead).toBe(res.body.version.versionId);
    const root = w.h.clones.cloneRootFor('user-u', 'p1').root;
    const msg = execFileSync('git', ['log', '-1', '--format=%B', aHead], { cwd: root, env: { ...process.env, GIT_DIR: w.h.clones.cloneRootFor('user-u', 'p1').gitDir }, encoding: 'utf8' });
    expect(msg).toContain(`OD-Restore-Of: ${b1}`);
    expect(msg).toContain('OD-Work: main');
    expect(await readFile(path.join(root, 'pricing.html'), 'utf8')).toBe('<h1>b1</h1>');
    expect(w.h.gitlab.headOf(NS, `refs/heads/${V_LINE}`)).toBe(bBefore);
    expect(w.local(w.h.actorU, 'refs/heads/main')).toBe(w.h.gitlab.headOf(NS, 'refs/heads/main'));
    // The push after restore lands A's line on GitLab too (settle).
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline && w.h.gitlab.headOf(NS, `refs/heads/${U_LINE}`) !== aHead) await new Promise((r) => setTimeout(r, 50));
    expect(w.h.gitlab.headOf(NS, `refs/heads/${U_LINE}`)).toBe(aHead);
    // Imported read-only repos keep the F13e refusal.
    const { insertProject } = await import('../../src/db.js');
    const outside = path.join(w.h.dataDir, 'outside');
    execFileSync('git', ['init', '-q', outside]);
    insertProject(w.h.db, { id: 'imp', name: 'I', metadata: { kind: 'prototype', baseDir: outside }, createdAt: 1, updatedAt: 1 });
    const denied = await w.post(`/api/projects/imp/history/${'a'.repeat(40)}/restore`, {}, w.h.actorU);
    expect(denied.status).toBe(403);
    expect(denied.body.error.code).toBe('HISTORY_REPO_READ_ONLY');
  });
});
