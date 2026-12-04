// #71 — a preview scope outlives the daemon process. Before, scopes lived only
// in memory, so every restart (every deploy) turned an open preview's scoped
// URLs into 404s and the web had to detect the loss and rebuild (#68). This
// drives a real single-user daemon: mint a scope over HTTP, stop the daemon,
// start a new one on the same data dir, and load through the same scope.

import type { Server } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';

type StartedServer = { url: string; server: Server; shutdown?: () => Promise<void> | void };
type ServerModule = { startServer: (options: { port: number; returnServer: boolean }) => Promise<StartedServer> };

let started: StartedServer | null = null;
let dataDir: string | null = null;
let serverModule: ServerModule | null = null;
const originalDataDir = process.env.OD_DATA_DIR;

afterEach(async () => {
  await stopServer();
  if (dataDir) await rm(dataDir, { recursive: true, force: true });
  dataDir = null;
  if (originalDataDir === undefined) delete process.env.OD_DATA_DIR;
  else process.env.OD_DATA_DIR = originalDataDir;
  serverModule = null;
  vi.resetModules();
}, 30_000);

it('[P0] a scope minted before a restart still serves its document and subresources after it, and still renews', async () => {
  dataDir = await mkdtemp(join(tmpdir(), 'od-preview-scope-restart-'));
  started = await startIsolatedServer(dataDir);

  const projectId = `preview-restart-${Date.now()}`;
  expect((await post(`/api/projects`, { id: projectId, name: 'Preview restart', skipDiscoveryBrief: true })).status).toBe(200);
  expect((await post(`/api/projects/${projectId}/files`, {
    name: 'index.html',
    content: '<!doctype html><link rel="stylesheet" href="style.css"><h1>still here</h1>',
  })).status).toBe(200);
  expect((await post(`/api/projects/${projectId}/files`, { name: 'style.css', content: 'h1 { color: rebeccapurple; }' })).status).toBe(200);

  const minted = await fetch(`${started.url}/api/projects/${projectId}/preview-url?file=index.html`);
  expect(minted.status).toBe(200);
  const { url, expiresAt } = await minted.json() as { url: string; expiresAt: number };
  const root = /^(\/api\/projects\/[^/]+\/preview\/[^/]+\/)/u.exec(url)![1]!;
  const scope = root.split('/').at(-2)!;

  const before = { document: await fetch(`${started.url}${url}`), style: await fetch(`${started.url}${root}style.css`) };
  expect(before.document.status).toBe(200);
  expect(before.style.status).toBe(200);
  const styleBefore = await before.style.text();

  await stopServer();
  started = await startIsolatedServer(dataDir);

  const style = await fetch(`${started.url}${root}style.css`);
  expect(style.status).toBe(200);
  expect(await style.text()).toBe(styleBefore);
  const document = await fetch(`${started.url}${url}`);
  expect(document.status).toBe(200);
  expect(await document.text()).toContain('still here');

  const renewed = await fetch(`${started.url}/api/projects/${projectId}/preview/${scope}/renew`, {
    method: 'POST',
    headers: { 'x-od-preview-scope-renewal': '1' },
  });
  expect(renewed.status).toBe(200);
  expect((await renewed.json() as { expiresAt: number }).expiresAt).toBeGreaterThanOrEqual(expiresAt);

  // A scope that never existed is still refused: the restored table is not an allowlist of guesses.
  expect((await fetch(`${started.url}${root.replace(scope, '00000000-0000-4000-8000-000000000000')}style.css`)).status).toBe(404);
}, 90_000);

async function post(path: string, body: unknown): Promise<Response> {
  return await fetch(`${started!.url}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

async function startIsolatedServer(root: string): Promise<StartedServer> {
  process.env.OD_DATA_DIR = root;
  if (!serverModule) {
    vi.resetModules();
    serverModule = await import('../src/server.js') as unknown as ServerModule;
  }
  return await serverModule.startServer({ port: 0, returnServer: true });
}

async function stopServer(): Promise<void> {
  const current = started;
  started = null;
  if (!current) return;
  await withTimeout(Promise.resolve(current.shutdown?.()), 8_000);
  current.server.closeAllConnections?.();
  current.server.closeIdleConnections?.();
  await withTimeout(new Promise<void>((resolve) => current.server.close(() => resolve())), 8_000);
}

async function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T | undefined> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([promise, new Promise<undefined>((resolve) => { timer = setTimeout(() => resolve(undefined), ms); })]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
