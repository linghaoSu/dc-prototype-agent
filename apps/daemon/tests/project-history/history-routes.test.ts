// D10 — HTTP round trips for the history routes: list/detail/file/compare/
// restore, immutable blob headers, the version-scoped raw route serving
// referenced assets, a file literally named `history`, imported repo /
// non-repo policy, the 200-path commit budget, and the gc sweeper.

import type http from 'node:http';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

import express from 'express';

import { openDatabase, updateProject } from '../../src/db.js';
import { registerProjectHistoryRoutes } from '../../src/routes/project/history.js';
import { needsGc, sweepRepositories } from '../../src/services/project-history/maintenance.js';
import { startServer } from '../../src/server.js';
import { createFixture, gitAvailable, spyExecFile, type Fixture } from './helpers.js';

type Version = { versionId: string; kind: string; title: string; isCurrent: boolean; files: { pages: string[] } };

describe.skipIf(!gitAvailable())('project history routes (D10)', () => {
  let server: http.Server;
  let baseUrl: string;
  const cleanup: string[] = [];

  beforeAll(async () => {
    const started = (await startServer({ port: 0, returnServer: true })) as { url: string; server: http.Server };
    baseUrl = started.url;
    server = started.server;
  });

  afterAll(async () => {
    for (const id of cleanup.splice(0)) await fetch(`${baseUrl}/api/projects/${id}`, { method: 'DELETE' }).catch(() => {});
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  const projectsRoot = () => path.join(process.env.OD_DATA_DIR!, 'projects');
  const json = async <T,>(res: Response): Promise<T> => (await res.json()) as T;

  async function createProject(): Promise<string> {
    const id = `hist-routes-${randomUUID()}`;
    const response = await fetch(`${baseUrl}/api/projects`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id, name: 'History routes project' }) });
    expect(response.status).toBe(200);
    cleanup.push(id);
    return id;
  }

  async function waitForVersions(id: string, expected: number): Promise<void> {
    const startedAt = Date.now();
    for (;;) {
      const history = await json<{ versions: Version[] }>(await fetch(`${baseUrl}/api/projects/${id}/history`));
      if (history.versions.length >= expected) return;
      if (Date.now() - startedAt > 8_000) throw new Error(`expected ${expected} versions, saw ${history.versions.length}`);
      await new Promise((r) => setTimeout(r, 50));
    }
  }

  /** Records a version through the upload `chore` hook (debounced) and waits for it. */
  async function recordVersion(id: string, name: string, content: string): Promise<Version> {
    const before = await json<{ versions: Version[] }>(await fetch(`${baseUrl}/api/projects/${id}/history`));
    const seen = new Set(before.versions.map((v) => v.versionId));
    const w = await fetch(`${baseUrl}/api/projects/${id}/files`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name, content }) });
    expect(w.status).toBe(200);
    const startedAt = Date.now();
    for (;;) {
      const history = await json<{ versions: Version[] }>(await fetch(`${baseUrl}/api/projects/${id}/history`));
      const fresh = history.versions.find((v) => !seen.has(v.versionId) && v.kind !== 'import');
      if (fresh) return fresh;
      if (Date.now() - startedAt > 8_000) throw new Error(`no new version recorded for ${name}`);
      await new Promise((r) => setTimeout(r, 60));
    }
  }

  it('list/detail/file/compare/restore round trip with immutable blobs', async () => {
    const id = await createProject();
    const v1 = await recordVersion(id, 'index.html', '<!doctype html><link rel="stylesheet" href="style.css"><h1>v1</h1>');
    await recordVersion(id, 'style.css', 'h1{color:red}');
    const v3 = await recordVersion(id, 'index.html', '<!doctype html><link rel="stylesheet" href="style.css"><h1>v3</h1>');

    const list = await fetch(`${baseUrl}/api/projects/${id}/history?limit=2`);
    expect(list.status).toBe(200);
    expect(list.headers.get('cache-control')).toBe('no-store');
    const page1 = await json<{ available: boolean; versions: Version[]; nextCursor: string | null; current: string; storage?: { sizeBytes: number } }>(list);
    expect(page1.available).toBe(true);
    expect(page1.versions).toHaveLength(2);
    expect(page1.versions[0]!.versionId).toBe(v3.versionId);
    expect(page1.versions[0]!.isCurrent).toBe(true);
    expect(page1.nextCursor).toBeTruthy();
    expect(page1.current).toBe(v3.versionId);
    expect(page1.storage?.sizeBytes).toBeGreaterThan(0);
    const page2 = await json<{ versions: Version[] }>(await fetch(`${baseUrl}/api/projects/${id}/history?limit=2&cursor=${page1.nextCursor}`));
    expect(page2.versions.some((v) => v.versionId === v1.versionId)).toBe(true);
    for (const v of [...page1.versions, ...page2.versions]) expect(v.title).not.toMatch(/^[0-9a-f]{7,40}$/u);

    const detail = await json<{ version: Version; prompt: string | null; files: Array<{ path: string; status: string }> }>(await fetch(`${baseUrl}/api/projects/${id}/history/${v3.versionId}`));
    expect(detail.version.versionId).toBe(v3.versionId);
    expect(detail.files.map((f) => f.path)).toContain('index.html');

    const blob = await fetch(`${baseUrl}/api/projects/${id}/history/${v1.versionId}/file?path=index.html`);
    expect(blob.status).toBe(200);
    expect(blob.headers.get('cache-control')).toContain('immutable');
    expect(blob.headers.get('x-content-type-options')).toBe('nosniff');
    expect(blob.headers.get('etag')).toBeTruthy();
    expect(await blob.text()).toContain('<h1>v1</h1>');
    const notModified = await fetch(`${baseUrl}/api/projects/${id}/history/${v1.versionId}/file?path=index.html`, { headers: { 'if-none-match': blob.headers.get('etag')! } });
    expect(notModified.status).toBe(304);

    const compare = await json<{ from: { versionId?: string }; to: { working?: boolean }; files: Array<{ path: string; status: string }> }>(await fetch(`${baseUrl}/api/projects/${id}/history/compare?from=${v1.versionId}&to=working`));
    expect(compare.to).toEqual({ working: true });
    expect(compare.files.find((f) => f.path === 'index.html')?.status).toBe('modified');
    expect(compare.files.find((f) => f.path === 'style.css')?.status).toBe('added');

    const restore = await fetch(`${baseUrl}/api/projects/${id}/history/${v1.versionId}/restore`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ path: 'index.html' }) });
    expect(restore.status).toBe(200);
    const restored = await json<{ version: Version; previousVersionId: string; restoredFiles: string[] }>(restore);
    expect(restored.version.kind).toBe('revert');
    expect(restored.previousVersionId).toBe(v3.versionId);
    expect(restored.restoredFiles).toEqual(['index.html']);
    expect(await (await fetch(`${baseUrl}/api/projects/${id}/raw/index.html`)).text()).toContain('<h1>v1</h1>');
    const stale = await fetch(`${baseUrl}/api/projects/${id}/history/${v3.versionId}/restore`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ expectedCurrentVersionId: v1.versionId }) });
    expect(stale.status).toBe(409);
    expect((await json<{ error: { code: string } }>(stale)).error.code).toBe('HISTORY_CONFLICT');
    const bad = await fetch(`${baseUrl}/api/projects/${id}/history/HEAD`);
    expect(bad.status).toBe(400);
    expect((await json<{ error: { code: string } }>(bad)).error.code).toBe('HISTORY_INVALID_VERSION_ID');
    const missing = await fetch(`${baseUrl}/api/projects/${id}/history/${'0'.repeat(40)}`);
    expect(missing.status).toBe(404);
  });

  it('a scoped preview base serves a version\'s files under .od-history for sandboxed compare frames', async () => {
    const id = await createProject();
    await recordVersion(id, 'style.css', 'h1{color:red}');
    const v = await recordVersion(id, 'index.html', '<!doctype html><link rel="stylesheet" href="style.css"><h1>hi</h1>');
    await recordVersion(id, 'style.css', 'h1{color:blue}');
    const minted = await json<{ url: string }>(await fetch(`${baseUrl}/api/projects/${id}/preview-url?file=index.html&historyVersion=${v.versionId}`));
    const root = minted.url.replace(/[^/]*$/u, '');
    const css = await fetch(`${baseUrl}${root}.od-history/${v.versionId}/style.css`);
    expect(css.status).toBe(200);
    expect(css.headers.get('content-type')).toMatch(/text\/css/u);
    expect(css.headers.get('content-security-policy')).toContain("connect-src 'none'");
    expect(await css.text()).toBe('h1{color:red}');
    expect(await (await fetch(`${baseUrl}${root}style.css`)).text()).toBe('h1{color:blue}');
    expect((await fetch(`${baseUrl}${root}.od-history/${v.versionId}/missing.css`)).status).toBe(404);
    expect([400, 404]).toContain((await fetch(`${baseUrl}${root}.od-history/${v.versionId}/.git/config`)).status);
  });

  it('a history scope mints for a page that exists only in the shown version (a teammate\'s page, a page deleted since)', async () => {
    const id = await createProject();
    await recordVersion(id, 'gone/style.css', 'h1{color:red}');
    const v = await recordVersion(id, 'gone/page.html', '<!doctype html><link rel="stylesheet" href="style.css"><h1>gone</h1>');
    for (const name of ['gone/page.html', 'gone/style.css']) {
      const del = await fetch(`${baseUrl}/api/projects/${id}/files/${encodeURIComponent(name)}`, { method: 'DELETE' });
      expect(del.status).toBe(200);
    }
    // Without a history version the page must exist now.
    expect((await fetch(`${baseUrl}/api/projects/${id}/preview-url?file=gone/page.html`)).status).toBe(404);
    const res = await fetch(`${baseUrl}/api/projects/${id}/preview-url?file=gone/page.html&historyVersion=${v.versionId}`);
    expect(res.status).toBe(200);
    const minted = await json<{ url: string }>(res);
    expect(minted.url).toMatch(/\/preview\/[^/]+\/gone\/page\.html$/u);
    const root = minted.url.replace(/gone\/page\.html$/u, '');
    const css = await fetch(`${baseUrl}${root}.od-history/${v.versionId}/gone/style.css`);
    expect(css.status).toBe(200);
    expect(await css.text()).toBe('h1{color:red}');
    expect((await fetch(`${baseUrl}/api/projects/${id}/preview-url?file=..%2Fx.html&historyVersion=${v.versionId}`)).status).toBe(400);
  });

  it('a preview scope reads .od-history only for the versions it was minted for (B1)', async () => {
    const id = await createProject();
    const older = await recordVersion(id, 'style.css', 'h1{color:red}');
    const v = await recordVersion(id, 'index.html', '<!doctype html><link rel="stylesheet" href="style.css"><h1>hi</h1>');
    await recordVersion(id, 'style.css', 'h1{color:blue}');
    // An artifact-preview scope reads the previewed project files, never history.
    const artifact = await json<{ url: string }>(await fetch(`${baseUrl}/api/projects/${id}/preview-url?file=index.html`));
    const artifactRoot = artifact.url.replace(/[^/]*$/u, '');
    expect(await (await fetch(`${baseUrl}${artifactRoot}style.css`)).text()).toBe('h1{color:blue}');
    const leaked = await fetch(`${baseUrl}${artifactRoot}.od-history/${v.versionId}/style.css`);
    expect(leaked.status).toBe(403);
    expect(await leaked.text()).not.toContain('color:red');
    // A compare scope reads exactly the versions named at mint.
    const compare = await json<{ url: string }>(await fetch(`${baseUrl}/api/projects/${id}/preview-url?file=index.html&historyVersion=${v.versionId}`));
    const compareRoot = compare.url.replace(/[^/]*$/u, '');
    expect((await fetch(`${baseUrl}${compareRoot}.od-history/${v.versionId}/style.css`)).status).toBe(200);
    expect((await fetch(`${baseUrl}${compareRoot}.od-history/${older.versionId}/style.css`)).status).toBe(403);
    // Malformed version ids are refused at mint.
    expect((await fetch(`${baseUrl}/api/projects/${id}/preview-url?file=index.html&historyVersion=..%2F..`)).status).toBe(400);
  });

  it('version-scoped raw route serves the CSS the HTML referenced at that version', async () => {
    const id = await createProject();
    await recordVersion(id, 'style.css', 'h1{color:red}');
    const v = await recordVersion(id, 'index.html', '<!doctype html><link rel="stylesheet" href="style.css"><h1>hi</h1>');
    // Change the CSS on disk afterwards; the version still serves red.
    await recordVersion(id, 'style.css', 'h1{color:blue}');
    const html = await fetch(`${baseUrl}/api/projects/${id}/history/${v.versionId}/raw/index.html?odPreviewBridge=focus`);
    expect(html.status).toBe(200);
    expect(html.headers.get('content-type')).toMatch(/text\/html/u);
    const text = await html.text();
    expect(text).toContain('<h1>hi</h1>');
    // Same preview hardening as the scoped preview route: the sandbox CSP
    // keeps historical HTML from running same-origin against the daemon API.
    const csp = html.headers.get('content-security-policy') ?? '';
    expect(csp).toMatch(/^sandbox allow-scripts allow-forms;/u);
    expect(csp).toContain("connect-src 'none'");
    expect(csp).toContain("form-action 'none'");
    expect(html.headers.get('x-content-type-options')).toBe('nosniff');
    const plain = await fetch(`${baseUrl}/api/projects/${id}/history/${v.versionId}/raw/index.html`);
    expect(plain.headers.get('content-security-policy')).toBe(csp);
    expect(plain.headers.get('cache-control')).toContain('immutable');
    const css = await fetch(`${baseUrl}/api/projects/${id}/history/${v.versionId}/raw/style.css`);
    expect(css.status).toBe(200);
    expect(await css.text()).toBe('h1{color:red}');
    expect(await (await fetch(`${baseUrl}/api/projects/${id}/raw/style.css`)).text()).toBe('h1{color:blue}');
    const head = await fetch(`${baseUrl}/api/projects/${id}/history/${v.versionId}/raw/style.css`, { method: 'HEAD' });
    expect(head.status).toBe(200);
    const escape = await fetch(`${baseUrl}/api/projects/${id}/history/${v.versionId}/raw/..%2F..%2Fetc%2Fpasswd`);
    expect([400, 404]).toContain(escape.status);
    const reserved = await fetch(`${baseUrl}/api/projects/${id}/history/${v.versionId}/raw/.git/config`);
    expect(reserved.status).toBe(404);
  });

  it('a file literally named `history` still resolves through the generic files reader; page history is rename-aware', async () => {
    const id = await createProject();
    const w = await fetch(`${baseUrl}/api/projects/${id}/files`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'history', content: 'plain' }) });
    expect(w.status).toBe(200);
    const read = await fetch(`${baseUrl}/api/projects/${id}/files/history`);
    expect(read.status).toBe(200);
    await recordVersion(id, 'a.html', '<p>a</p>');
    await recordVersion(id, 'a.html', '<p>a2</p>');
    const beforeRename = (await json<{ versions: Version[] }>(await fetch(`${baseUrl}/api/projects/${id}/history`))).versions.length;
    const r = await fetch(`${baseUrl}/api/projects/${id}/files/rename`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ from: 'a.html', to: 'b.html' }) });
    expect(r.status).toBe(200);
    // Renames batch through the same debounce as other request writes.
    await waitForVersions(id, beforeRename + 1);
    const history = await json<{ path: string; versions: Array<{ change: string; pathAtVersion: string; kind: string }> }>(await fetch(`${baseUrl}/api/projects/${id}/files/b.html/history`));
    expect(history.path).toBe('b.html');
    expect(history.versions.length).toBeGreaterThanOrEqual(3);
    expect(history.versions[0]!.change).toBe('renamed');
    expect(history.versions.some((v) => v.pathAtVersion === 'a.html')).toBe(true);
  });

  it('imported git folder → readOnly:true and restore 403; imported non-repo → not-enabled until PUT settings; managed → 409', async () => {
    const dataDir = process.env.OD_DATA_DIR!;
    const db = openDatabase(projectsRoot(), { dataDir });
    // Imported repo
    const repoDir = await mkdtemp(path.join(os.tmpdir(), 'od-hist-imported-repo-'));
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: repoDir });
    await writeFile(path.join(repoDir, 'index.html'), '<h1>theirs</h1>');
    execFileSync('git', ['-c', 'user.name=u', '-c', 'user.email=u@x', 'add', 'index.html'], { cwd: repoDir });
    execFileSync('git', ['-c', 'user.name=u', '-c', 'user.email=u@x', 'commit', '-q', '-m', 'theirs'], { cwd: repoDir });
    const importedRepo = await createProject();
    updateProject(db, importedRepo, { metadata: { baseDir: repoDir } });
    const ro = await json<{ available: boolean; readOnly?: boolean; versions: Version[] }>(await fetch(`${baseUrl}/api/projects/${importedRepo}/history`));
    expect(ro.available).toBe(true);
    expect(ro.readOnly).toBe(true);
    expect(ro.versions.length).toBe(1);
    expect(ro.versions[0]!.kind).toBe('import');
    const denied = await fetch(`${baseUrl}/api/projects/${importedRepo}/history/${ro.versions[0]!.versionId}/restore`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    expect(denied.status).toBe(403);
    expect((await json<{ error: { code: string } }>(denied)).error.code).toBe('HISTORY_REPO_READ_ONLY');
    // Imported non-repo
    const plainDir = await mkdtemp(path.join(os.tmpdir(), 'od-hist-imported-plain-'));
    await writeFile(path.join(plainDir, 'index.html'), '<h1>plain</h1>');
    const importedPlain = await createProject();
    updateProject(db, importedPlain, { metadata: { baseDir: plainDir } });
    const off = await json<{ available: boolean; reason?: string }>(await fetch(`${baseUrl}/api/projects/${importedPlain}/history`));
    expect(off).toMatchObject({ available: false, reason: 'not-enabled' });
    const enable = await fetch(`${baseUrl}/api/projects/${importedPlain}/history/settings`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ enabled: true }) });
    expect(enable.status).toBe(200);
    expect((await json<{ history: { mode: string } | null }>(enable)).history?.mode).toBe('managed');
    const on = await json<{ available: boolean }>(await fetch(`${baseUrl}/api/projects/${importedPlain}/history`));
    expect(on.available).toBe(true);
    // Managed project → 409
    const managed = await createProject();
    const conflict = await fetch(`${baseUrl}/api/projects/${managed}/history/settings`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ enabled: true }) });
    expect(conflict.status).toBe(409);
  });

  it('unknown project → 404 before any history work', async () => {
    const res = await fetch(`${baseUrl}/api/projects/does-not-exist/history`);
    expect(res.status).toBe(404);
  });
});

describe.skipIf(!gitAvailable())('project history authorization order (D10)', () => {
  let fx: Fixture | null = null;
  afterEach(async () => { await fx?.cleanup(); fx = null; });

  it('an unauthorized request is refused with 403 before any git process is spawned', async () => {
    fx = await createFixture();
    await fx.write('p1', 'index.html', '<h1>hi</h1>');
    const v = await fx.service.commitRun({ project: { id: 'p1' }, runId: 'r', prompt: 'x', paths: ['index.html'] });
    const versionId = v.kind === 'committed' ? v.versionId : '';
    const app = express();
    app.use(express.json());
    const sendApiError = (res: express.Response, status: number, code: string, message: string) => { res.status(status).json({ error: { code, message } }); };
    let allowed = false;
    const deny = async (_req: express.Request, res: express.Response) => { if (allowed) return true; sendApiError(res, 403, 'FORBIDDEN', 'not a member'); return false; };
    registerProjectHistoryRoutes(app, {
      projectHistory: fx.service,
      getProject: (_db, id) => (id === 'p1' ? { id: 'p1', metadata: null } : null),
      db: null,
      sendApiError,
      authorizeProjectRequest: deny,
      enforceWriteFiles: deny,
      runActorForRequest: () => null,
      projectsDir: fx.projectsDir,
      applyUrlPreviewBridgesToHtml: (html) => html,
      setPreviewHeaders: () => {},
    });
    const server = app.listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => server.once('listening', resolve));
    try {
      const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
      const spawnsBefore = fx.service.calls.length;
      const requests: Array<[string, string, RequestInit?]> = [
        ['GET', '/api/projects/p1/history'],
        ['GET', `/api/projects/p1/history/${versionId}`],
        ['GET', `/api/projects/p1/history/compare?from=${versionId}&to=working`],
        ['GET', '/api/projects/p1/files/index.html/history'],
        ['GET', `/api/projects/p1/history/${versionId}/file?path=index.html`],
        ['GET', `/api/projects/p1/history/${versionId}/raw/index.html`],
        ['PUT', '/api/projects/p1/history/settings', { headers: { 'content-type': 'application/json' }, body: '{"enabled":true}' }],
        ['POST', `/api/projects/p1/history/${versionId}/restore`, { headers: { 'content-type': 'application/json' }, body: '{}' }],
      ];
      for (const [method, route, init] of requests) {
        const res = await fetch(`${base}${route}`, { method, ...(init ?? {}) });
        expect(res.status, `${method} ${route}`).toBe(403);
        expect((await res.json() as { error: { code: string } }).error.code).toBe('FORBIDDEN');
      }
      expect(fx.service.calls.length).toBe(spawnsBefore);
      // The same routes work once authorized (the denial was the only gate).
      allowed = true;
      expect((await fetch(`${base}/api/projects/p1/history`)).status).toBe(200);
      expect(fx.service.calls.length).toBeGreaterThan(spawnsBefore);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe.skipIf(!gitAvailable())('project history budget and maintenance (D10)', () => {
  let fx: Fixture | null = null;
  afterEach(async () => { await fx?.cleanup(); fx = null; });

  it('commits 200 paths well inside the budget', async () => {
    fx = await createFixture();
    const project = { id: 'p1' };
    const paths: string[] = [];
    for (let i = 0; i < 200; i += 1) {
      const p = `pages/page-${i}.html`;
      paths.push(p);
      await fx.write('p1', p, `<h1>${i}</h1>`);
    }
    const startedAt = Date.now();
    const result = await fx.service.commitRun({ project, runId: 'run_big', prompt: 'many pages', paths });
    const elapsed = Date.now() - startedAt;
    expect(result.kind).toBe('committed');
    expect(elapsed).toBeLessThan(5_000);
    // bootstrap (dotfiles only) + the run itself; one update-index feed for all 200 paths
    const commitTrees = fx.service.calls.filter((c) => c.argv.includes('commit-tree')).length;
    expect(commitTrees).toBe(2);
    expect(fx.service.calls.filter((c) => c.argv.includes('update-index')).length).toBe(2);
  });

  it('gc sweeper passes gc.auto=0, skips live-run repos, and only collects when thresholds are met', async () => {
    let active = new Set<string>();
    const spy = spyExecFile();
    fx = await createFixture({ execFileImpl: spy, hasActiveRun: (id) => active.has(id) });
    await fx.write('p1', 'index.html', '<h1>a</h1>');
    await fx.write('p2', 'index.html', '<h1>b</h1>');
    await fx.service.commitRun({ project: { id: 'p1' }, runId: 'r', prompt: 'x', paths: ['index.html'] });
    await fx.service.commitRun({ project: { id: 'p2' }, runId: 'r', prompt: 'x', paths: ['index.html'] });
    // Below thresholds → nothing collected.
    expect(needsGc({ looseCount: 3, looseBytes: 10, packBytes: 0, sizeBytes: 10 })).toBe(false);
    expect(needsGc({ looseCount: 500, looseBytes: 0, packBytes: 0, sizeBytes: 0 })).toBe(true);
    await fx.service.sweep();
    expect(spy.records.some((r) => r.args.includes('gc'))).toBe(false);
    // Force thresholds by planting loose objects in p1 and p2; mark p2 active.
    for (const id of ['p1', 'p2']) {
      const dir = path.join(fx.projectsDir, id);
      const listing = path.join(dir, '.od-gc-fixtures');
      await mkdir(listing, { recursive: true });
      const files: string[] = [];
      for (let i = 0; i < 510; i += 1) {
        const f = path.join(listing, `${i}.txt`);
        await writeFile(f, `blob ${id} ${i}`);
        files.push(f);
      }
      execFileSync('git', ['hash-object', '-w', '--', ...files], { cwd: dir });
    }
    active = new Set(['p2']);
    const result = await sweepRepositories({
      git: fx.service.git!,
      projectsDir: fx.projectsDir,
      hasActiveRun: (id) => active.has(id),
      lockKeyFor: async (root) => root,
    });
    expect(result.collected).toEqual(['p1']);
    expect(result.skippedActive).toEqual(['p2']);
    const gcCalls = spy.records.filter((r) => r.args.includes('gc'));
    expect(gcCalls).toHaveLength(1);
    expect(gcCalls[0]!.args).toContain('gc.auto=0');
    expect(gcCalls[0]!.args).toContain('--no-detach');
    // p1 was packed; p2 kept its loose objects.
    const loose = (id: string) => Number(/count: (\d+)/u.exec(execFileSync('git', ['count-objects', '-v'], { cwd: path.join(fx!.projectsDir, id), encoding: 'utf8' }))?.[1] ?? '0');
    expect(loose('p1')).toBeLessThan(510);
    expect(loose('p2')).toBeGreaterThanOrEqual(510);
    await mkdir(path.join(fx.projectsDir, 'not-a-repo'), { recursive: true });
  });
});
