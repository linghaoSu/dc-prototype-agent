// D6 — manual edits coalesce (debounce, never amend): two saves within the
// window are ONE version carrying the latest label with no ref rewrite; saves
// apart are two versions; projects have independent timers; a tool-token
// principal records nothing.

import type http from 'node:http';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

import { startServer } from '../../src/server.js';
import { createFixture, gitAvailable, type Fixture } from './helpers.js';

describe.skipIf(!gitAvailable())('project history manual-edit coalescing (D6, service)', () => {
  let fx: Fixture | null = null;
  afterEach(async () => { await fx?.cleanup(); fx = null; });

  it('two saves inside the window → one version, latest label, no ref rewrite', async () => {
    fx = await createFixture({ coalesceMs: 150 });
    const project = { id: 'p1' };
    await fx.write('p1', 'index.html', '<h1>v1</h1>');
    await fx.service.commitRun({ project, runId: 'run_1', prompt: 'x', paths: ['index.html'] });
    const before = Number(fx.git('p1', ['rev-list', '--count', 'main']));
    await fx.write('p1', 'index.html', '<h1>v2</h1>');
    fx.service.commitEdit({ project, path: 'index.html', label: 'first' });
    await new Promise((r) => setTimeout(r, 40));
    await fx.write('p1', 'index.html', '<h1>v3</h1>');
    fx.service.commitEdit({ project, path: 'index.html', label: 'second' });
    // Past the window the batch fires; wait for the commit itself (spawn
    // latency varies), then confirm nothing else lands.
    const startedAt = Date.now();
    while (Number(fx.git('p1', ['rev-list', '--count', 'main'])) < before + 1 && Date.now() - startedAt < 4_000) await new Promise((r) => setTimeout(r, 25));
    await new Promise((r) => setTimeout(r, 250));
    expect(Number(fx.git('p1', ['rev-list', '--count', 'main']))).toBe(before + 1);
    expect(fx.git('p1', ['log', '-1', '--format=%s', 'main'])).toBe('edit(index): second');
    expect(fx.git('p1', ['log', '-1', '--format=%B', 'main'])).toContain('OD-Kind: edit');
    // reflog of main: one update for the edit, none rewriting it
    const reflog = fx.git('p1', ['reflog', 'show', '--format=%gs', 'main']).split('\n');
    expect(reflog.filter((l) => /amend|reset|rewrite/iu.test(l))).toEqual([]);
    expect(fx.git('p1', ['show', 'main:index.html'])).toBe('<h1>v3</h1>');
  });

  it('a named batch (the project outline) never folds into the same person\'s page edits', async () => {
    fx = await createFixture({ coalesceMs: 100 });
    const project = { id: 'p1' };
    await fx.write('p1', 'index.html', '<h1>a</h1>');
    await fx.service.commitRun({ project, runId: 'r', prompt: 'x', paths: ['index.html'] });
    const before = Number(fx.git('p1', ['rev-list', '--count', 'main']));
    await fx.write('p1', 'index.html', '<h1>b</h1>');
    fx.service.commitEdit({ project, path: 'index.html', label: 'page edit' });
    await fx.write('p1', '.od-outline/log/0000000000001-abcdef.json', '{"v":1,"writes":[]}\n');
    fx.service.commitEdit({ project, path: '.od-outline/log/0000000000001-abcdef.json', label: 'Update project outline', batch: 'outline' });
    await new Promise((r) => setTimeout(r, 400));
    await fx.service.flushEdits();
    expect(Number(fx.git('p1', ['rev-list', '--count', 'main']))).toBe(before + 2);
    const subjects = fx.git('p1', ['log', '-2', '--format=%s', 'main']).split('\n');
    expect(subjects.filter((x) => x.endsWith(': page edit'))).toHaveLength(1);
    expect(subjects.filter((x) => x.endsWith(': Update project outline'))).toHaveLength(1);
  });

  it('saves apart → two versions; different projects → independent timers', async () => {
    fx = await createFixture({ coalesceMs: 100 });
    const settle = () => new Promise((r) => setTimeout(r, 700));
    const p1 = { id: 'p1' };
    const p2 = { id: 'p2' };
    await fx.write('p1', 'index.html', '<h1>a</h1>');
    await fx.write('p2', 'index.html', '<h1>b</h1>');
    await fx.service.commitRun({ project: p1, runId: 'r', prompt: 'x', paths: ['index.html'] });
    await fx.service.commitRun({ project: p2, runId: 'r', prompt: 'x', paths: ['index.html'] });
    const c1 = Number(fx.git('p1', ['rev-list', '--count', 'main']));
    const c2 = Number(fx.git('p2', ['rev-list', '--count', 'main']));
    await fx.write('p1', 'index.html', '<h1>a2</h1>');
    fx.service.commitEdit({ project: p1, path: 'index.html', label: 'one' });
    await fx.write('p2', 'index.html', '<h1>b2</h1>');
    fx.service.commitEdit({ project: p2, path: 'index.html', label: 'two' });
    await settle();
    await fx.service.flushEdits();
    await fx.write('p1', 'index.html', '<h1>a3</h1>');
    fx.service.commitEdit({ project: p1, path: 'index.html', label: 'three' });
    await settle();
    await fx.service.flushEdits();
    expect(Number(fx.git('p1', ['rev-list', '--count', 'main']))).toBe(c1 + 2);
    expect(Number(fx.git('p2', ['rev-list', '--count', 'main']))).toBe(c2 + 1);
  });
});

describe.skipIf(!gitAvailable())('project history manual-edit coalescing (D6, HTTP)', () => {
  let server: http.Server;
  let baseUrl: string;
  const cleanup: string[] = [];
  const savedEnv = { ...process.env };

  beforeAll(async () => {
    process.env.OD_HISTORY_EDIT_COALESCE_MS = '200';
    const started = (await startServer({ port: 0, returnServer: true })) as { url: string; server: http.Server };
    baseUrl = started.url;
    server = started.server;
  });

  afterAll(async () => {
    for (const id of cleanup.splice(0)) await fetch(`${baseUrl}/api/projects/${id}`, { method: 'DELETE' }).catch(() => {});
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    for (const key of Object.keys(process.env)) if (!(key in savedEnv)) delete process.env[key];
    Object.assign(process.env, savedEnv);
  });

  function git(id: string, args: string[]): string {
    return execFileSync('git', args, { cwd: path.join(process.env.OD_DATA_DIR!, 'projects', id), encoding: 'utf8', env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1' } }).trim();
  }

  async function createProject(): Promise<string> {
    const id = `hist-edit-${randomUUID()}`;
    const response = await fetch(`${baseUrl}/api/projects`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id, name: 'edit project' }) });
    expect(response.status).toBe(200);
    cleanup.push(id);
    return id;
  }

  async function save(id: string, name: string, content: string, extra: Record<string, unknown> = {}): Promise<Response> {
    return fetch(`${baseUrl}/api/projects/${id}/files`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name, content, ...extra }),
    });
  }

  async function waitForCount(id: string, expected: number, timeoutMs = 4_000): Promise<void> {
    const startedAt = Date.now();
    for (;;) {
      let count = 0;
      try { count = Number(git(id, ['rev-list', '--count', 'main'])); } catch { /* not yet */ }
      if (count >= expected) return;
      if (Date.now() - startedAt > timeoutMs) throw new Error(`expected ${expected} versions, saw ${count}`);
      await new Promise((r) => setTimeout(r, 50));
    }
  }

  it('browser manual saves → one edit version after the window; the response carries no version id', async () => {
    const id = await createProject();
    const first = await save(id, 'index.html', '<h1>one</h1>', { versionSource: 'manual', versionLabel: 'One' });
    expect(first.status).toBe(200);
    const firstBody = await first.json() as Record<string, unknown>;
    expect(firstBody.versionId).toBeUndefined();
    const second = await save(id, 'index.html', '<h1>two</h1>', { versionSource: 'manual', versionLabel: 'Two' });
    expect(second.status).toBe(200);
    // bootstrap (index.html excluded) + one edit
    await waitForCount(id, 2);
    await new Promise((r) => setTimeout(r, 300));
    expect(Number(git(id, ['rev-list', '--count', 'main']))).toBe(2);
    expect(git(id, ['log', '-1', '--format=%s', 'main'])).toBe('edit(index): Two');
    const history = await (await fetch(`${baseUrl}/api/projects/${id}/history`)).json() as { versions: Array<{ kind: string; title: string }> };
    expect(history.versions.filter((v) => v.kind === 'edit')).toHaveLength(1);
    expect(history.versions[0]).toMatchObject({ kind: 'edit', title: 'Two' });
  });

  it('a burst of non-HTML saves → one `chore: add N files`; create-page with versionPrompt → `chore: create`', async () => {
    const id = await createProject();
    // Sketch autosave + a kit save + DESIGN.md within one window.
    expect((await save(id, 'sketch.excalidraw', '{"elements":[]}')).status).toBe(200);
    expect((await save(id, 'sketch.excalidraw', '{"elements":[1]}')).status).toBe(200);
    expect((await save(id, 'DESIGN.md', '# brand')).status).toBe(200);
    expect((await save(id, 'assets/tokens.css', ':root{}')).status).toBe(200);
    // bootstrap + one batched chore
    await waitForCount(id, 2);
    await new Promise((r) => setTimeout(r, 400));
    expect(Number(git(id, ['rev-list', '--count', 'main']))).toBe(2);
    expect(git(id, ['log', '-1', '--format=%s', 'main'])).toBe('chore: add 3 files');
    expect(git(id, ['diff-tree', '-r', '--name-only', '--no-commit-id', 'main']).split('\n').sort()).toEqual(['DESIGN.md', 'assets/tokens.css', 'sketch.excalidraw']);
    expect(git(id, ['show', 'main:sketch.excalidraw'])).toBe('{"elements":[1]}');
    // A preset page carries versionPrompt (+ versionSource:'manual') → `chore: create`.
    expect((await save(id, 'about.html', '<h1>about</h1>', { versionSource: 'manual', versionPrompt: 'Blank page' })).status).toBe(200);
    await waitForCount(id, 3);
    await new Promise((r) => setTimeout(r, 300));
    expect(git(id, ['log', '-1', '--format=%s', 'main'])).toBe('chore: create about.html');
    const history = await (await fetch(`${baseUrl}/api/projects/${id}/history`)).json() as { versions: Array<{ kind: string }> };
    expect(history.versions.filter((v) => v.kind === 'edit')).toHaveLength(0);
  });

  // Tool-token writes (H3) are exercised end to end in e2e/tests/history/run-creates-version.test.ts:
  // the fake agent writes through POST /files with the run's OD_TOOL_TOKEN and the
  // history gains exactly one `run` entry and no `edit` entry.
});
