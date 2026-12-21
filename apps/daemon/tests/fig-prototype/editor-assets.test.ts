import { once } from 'node:events';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express from 'express';
import { expect, it } from 'vitest';
import { registerOpenPencilAssets } from '../../src/server/openpencil-static.js';

const origin = 'https://loom.test';
const prefix = '/api/fig-editor/';
const endpoint = origin + prefix;

function createBundle() {
  const dir = mkdtempSync(join(tmpdir(), 'editor-assets-'));
  mkdirSync(join(dir, 'assets'));
  mkdirSync(join(dir, 'oauth'));
  for (const name of [
    'index.html',
    'oauth/index.html',
    'sw.js',
    'demo.fig',
    'assets/canvas.wasm',
    'assets/app.js',
    'assets/app.js.map',
    'NotoSansSC.ttf',
    'Apache-2.0.txt',
  ]) {
    writeFileSync(join(dir, name), name);
  }
  return dir;
}

it('refuses a misconfigured mounted editor before it can handle a document', () => {
  const dir = createBundle();
  try {
    const mount = (root: string, url: string | null) =>
      registerOpenPencilAssets(express(), origin, root, url);
    expect(() => mount('.', endpoint)).toThrow(/absolute/);
    expect(() => mount(join(dir, 'assets'), endpoint)).toThrow(/absolute/);
    expect(() => mount(dir, null)).toThrow(/OD_OPENPENCIL_URL/);
    expect(() => mount(dir, origin + '/')).toThrow(/OD_OPENPENCIL_URL/);
    expect(() => mount(dir, endpoint + '?embedder=other')).toThrow(/OD_OPENPENCIL_URL/);
    expect(() => mount(dir, 'https://other.test' + prefix)).toThrow(/origin/);
    expect(() => mount('', 'https://separate-editor.test/')).not.toThrow();
  } finally {
    rmSync(dir, { force: true, recursive: true });
  }
});

it('serves the authenticated editor frame, its licensed fonts and WASM only under its own path', async () => {
  const dir = createBundle();
  const app = express();
  app.use('/api', (req, res, next) => {
    if (!req.get('authorization')) {
      res.sendStatus(401);
      return;
    }
    next();
  });
  registerOpenPencilAssets(app, origin, dir, endpoint);
  const server = app.listen(0, '127.0.0.1');
  try {
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw Error('Missing test address');
    const base = 'http://127.0.0.1:' + address.port + prefix;
    const get = (name: string, headers: Record<string, string> = {}) =>
      fetch(base + name, { headers: { authorization: 'test', ...headers } });
    const frame = '?embedder=' + encodeURIComponent(origin);
    expect((await fetch(base + frame)).status).toBe(401);
    const document = await get(frame, { 'sec-fetch-dest': 'iframe', 'sec-fetch-site': 'same-origin' });
    expect(await document.text()).toBe('index.html');
    expect(document.headers.get('cache-control')).toContain('no-store');
    const csp = document.headers.get('content-security-policy');
    expect(csp).toContain("frame-ancestors 'self'");
    expect(csp).toContain("script-src 'wasm-unsafe-eval' " + endpoint);
    expect(csp).toContain('connect-src blob: data: ' + endpoint);
    expect(document.headers.get('cross-origin-resource-policy')).toBe('same-origin');
    for (const [name, type] of [
      ['assets/canvas.wasm', 'application/wasm'],
      ['NotoSansSC.ttf', 'font/ttf'],
      ['Apache-2.0.txt', 'text/plain'],
    ] as const) {
      const res = await get(name);
      expect(await res.text()).toBe(name);
      expect(res.headers.get('content-type')).toContain(type);
      expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    }
    for (const name of [
      '',
      'index.html',
      'oauth/index.html',
      'demo.fig',
      'sw.js',
      'assets/app.js.map',
      'assets/missing.js',
      '?embedder=https://other.test',
      frame + '&open=other',
      frame + '&embedder=' + origin,
    ]) {
      expect((await get(name)).status, name).toBe(404);
    }
    expect((await get('assets/app.js', { 'service-worker': 'script' })).status).toBe(404);
    expect((await get(frame, { 'sec-fetch-site': 'cross-site' })).status).toBe(404);
    expect((await get(frame, { 'sec-fetch-dest': 'document' })).status).toBe(404);
    expect((await fetch(base + frame, { headers: { authorization: 'test' }, method: 'POST' })).status).toBe(
      404,
    );
  } finally {
    server.close();
    server.closeAllConnections();
    rmSync(dir, { force: true, recursive: true });
  }
});
