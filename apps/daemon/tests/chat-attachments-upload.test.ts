// Chat attachments land in the project's attachments/ folder (created on
// demand) through the same multipart upload route the composer uses; a clash
// keeps the original name with -1, -2, … and a root-level upload from before
// this change (image.png at the project root) still resolves where it is.
import type http from 'node:http';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CHAT_ATTACHMENTS_DIR } from '@open-design/contracts';

import { startServer } from '../src/server.js';

describe('chat attachments upload into attachments/', () => {
  let server: http.Server;
  let baseUrl: string;
  const projectsToClean: string[] = [];

  beforeAll(async () => {
    const started = (await startServer({ port: 0, returnServer: true })) as { url: string; server: http.Server };
    baseUrl = started.url;
    server = started.server;
  });

  afterAll(async () => {
    for (const id of projectsToClean.splice(0)) {
      await fetch(`${baseUrl}/api/projects/${id}`, { method: 'DELETE' }).catch(() => {});
    }
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  async function createProject(): Promise<string> {
    const id = `attachments-${randomUUID()}`;
    const response = await fetch(`${baseUrl}/api/projects`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id, name: 'Attachments project' }),
    });
    expect(response.status).toBe(200);
    projectsToClean.push(id);
    return id;
  }

  async function upload(projectId: string, name: string, body: string) {
    const form = new FormData();
    form.append('dir', CHAT_ATTACHMENTS_DIR);
    form.append('files', new Blob([body], { type: 'image/png' }), name);
    const response = await fetch(`${baseUrl}/api/projects/${projectId}/upload`, { method: 'POST', body: form });
    expect(response.status, await response.clone().text()).toBe(200);
    return (await response.json() as { files: Array<{ name: string; path: string; originalName?: string }> }).files[0]!;
  }

  it('stores attachments under attachments/ with collision-safe names, and they read back', async () => {
    const projectId = await createProject();
    const first = await upload(projectId, 'pasted-20261116-101500.png', 'one');
    const second = await upload(projectId, 'pasted-20261116-101500.png', 'two');
    const named = await upload(projectId, 'wireframe sketch.png', 'three');
    expect(first.path).toBe('attachments/pasted-20261116-101500.png');
    expect(second.path).toBe('attachments/pasted-20261116-101500-1.png');
    expect(named.path).toMatch(/^attachments\/wireframe.*sketch\.png$/);

    const raw = await fetch(`${baseUrl}/api/projects/${projectId}/raw/attachments/pasted-20261116-101500-1.png`);
    expect(raw.status).toBe(200);
    expect(await raw.text()).toBe('two');

    const listed = await fetch(`${baseUrl}/api/projects/${projectId}/files`);
    const files = (await listed.json() as { files: Array<{ path?: string; name: string }> }).files;
    expect(files.map((file) => file.path ?? file.name)).toEqual(expect.arrayContaining([
      'attachments/pasted-20261116-101500.png',
      'attachments/pasted-20261116-101500-1.png',
    ]));
  });

  it('leaves a legacy root-level upload where it is, still resolving', async () => {
    const projectId = await createProject();
    const legacy = new FormData();
    legacy.append('files', new Blob(['legacy'], { type: 'image/png' }), 'image.png');
    const response = await fetch(`${baseUrl}/api/projects/${projectId}/upload`, { method: 'POST', body: legacy });
    expect(response.status).toBe(200);
    expect((await response.json() as { files: Array<{ path: string }> }).files[0]!.path).toBe('image.png');
    await upload(projectId, 'image.png', 'new');

    const root = await fetch(`${baseUrl}/api/projects/${projectId}/raw/image.png`);
    expect(root.status).toBe(200);
    expect(await root.text()).toBe('legacy');
    const moved = await fetch(`${baseUrl}/api/projects/${projectId}/raw/attachments/image.png`);
    expect(await moved.text()).toBe('new');
  });
});
