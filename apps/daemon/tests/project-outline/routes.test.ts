// Project outline over HTTP on a real (single-user) daemon: purpose grouping
// from the live listing, curation written into the hidden, versioned
// `.od-outline/` store (never listed, never writable through the file API),
// and malformed ops refused.

import type http from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ProjectOutlineResponse } from '@open-design/contracts';

import { startServer } from '../../src/server.js';

describe('project outline routes', () => {
  let server: http.Server;
  let baseUrl: string;

  beforeAll(async () => {
    const started = (await startServer({ port: 0, returnServer: true })) as { url: string; server: http.Server };
    baseUrl = started.url;
    server = started.server;
  });
  afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

  const json = async (resp: Response) => ({ status: resp.status, body: await resp.json().catch(() => null) as any });
  const post = (route: string, body: unknown) => fetch(`${baseUrl}${route}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }).then(json);

  it('groups by purpose, curates, and keeps the store out of the file API', async () => {
    const id = `outline-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    expect((await post('/api/projects', { id, name: id })).status).toBe(200);
    for (const [name, content] of [
      ['docs/requirements.md', '# R\n\n## 目标\n'],
      ['login.html', '<!doctype html><title>登录</title>'],
      ['list.html', '<!doctype html><title>列表</title>'],
      ['list.variants/empty.html', '<!doctype html><title>空</title>'],
      ['notes.md', '# notes'],
    ] as const) expect((await post(`/api/projects/${id}/files`, { name, content })).status).toBe(200);

    const first = (await json(await fetch(`${baseUrl}/api/projects/${id}/outline`))).body as ProjectOutlineResponse;
    const section = (o: ProjectOutlineResponse, s: string) => o.sections.find((x) => x.id === s)!.items;
    expect(section(first, 'requirements')).toEqual(['docs/requirements.md']);
    expect(section(first, 'pages')).toEqual(['list.html', 'login.html']);
    expect(first.items.find((i) => i.path === 'list.html')!.children).toEqual(['list.variants/empty.html']);
    expect(section(first, 'documents')).toEqual(['notes.md']);

    const curated = await post(`/api/projects/${id}/outline`, { ops: [
      { op: 'reorder', section: 'pages', paths: ['login.html', 'list.html'] },
      { op: 'archive', path: 'notes.md', value: true },
    ] });
    expect(curated.status, JSON.stringify(curated.body)).toBe(200);
    expect(section(curated.body, 'pages')).toEqual(['login.html', 'list.html']);
    expect(section(curated.body, 'archive')).toEqual(['notes.md']);

    // The store is hidden from the listing and the file API cannot write into it.
    const files = (await json(await fetch(`${baseUrl}/api/projects/${id}/files`))).body as { files: Array<{ name: string }> };
    expect(files.files.some((f) => f.name.includes('od-outline'))).toBe(false);
    const forged = await post(`/api/projects/${id}/files`, { name: '.od-outline/log/0000000000001-forged1.json', content: '{}' });
    expect(forged.status === 400 || !String(forged.body?.file?.name ?? '').startsWith('.od-outline')).toBe(true);

    const bad = await post(`/api/projects/${id}/outline`, { ops: [{ op: 'pin', path: 'missing.html', value: true }] });
    expect(bad.status).toBe(400);
    expect(bad.body.error.code).toBe('OUTLINE_PATH_UNKNOWN');
    const malformed = await post(`/api/projects/${id}/outline`, { ops: [{ op: 'explode' }] });
    expect(malformed.status).toBe(400);
    expect(malformed.body.error.code).toBe('OUTLINE_BAD_OP');
  });
});
