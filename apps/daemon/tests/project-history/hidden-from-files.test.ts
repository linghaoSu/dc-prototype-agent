// D9 — `.git` and the daemon-owned history dotfiles are invisible to every
// project walker: file listing, raw reads, uploads, and the archive stream.

import type http from 'node:http';
import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { buildProjectArchive, isReservedProjectFilePath, validateProjectPath } from '../../src/projects.js';
import { startServer } from '../../src/server.js';

describe('project history hidden from files (D9)', () => {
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
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  function projectsRoot(): string {
    return path.join(process.env.OD_DATA_DIR!, 'projects');
  }

  async function createProject(): Promise<string> {
    const id = `hist-hidden-${randomUUID()}`;
    const response = await fetch(`${baseUrl}/api/projects`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id, name: 'Hidden history project' }),
    });
    expect(response.status).toBe(200);
    cleanup.push(id);
    return id;
  }

  it('reserves .git as a project path segment', () => {
    expect(isReservedProjectFilePath('.git/config')).toBe(true);
    expect(isReservedProjectFilePath('sub/.git/HEAD')).toBe(true);
    expect(() => validateProjectPath('.git/HEAD')).toThrow(/reserved/u);
    expect(isReservedProjectFilePath('.gitignore')).toBe(false);
  });

  it('GET /files lists neither .git nor the history dotfiles; /raw/.git/HEAD is 404; POST .git/* is 400', async () => {
    const id = await createProject();
    const dir = path.join(projectsRoot(), id);
    await mkdir(path.join(dir, '.git'), { recursive: true });
    await writeFile(path.join(dir, '.git', 'HEAD'), 'ref: refs/heads/main\n');
    await writeFile(path.join(dir, '.gitattributes'), '* text\n');
    await writeFile(path.join(dir, '.gitignore'), '.tmp/\n');
    await writeFile(path.join(dir, 'index.html'), '<h1>hi</h1>');

    const list = await fetch(`${baseUrl}/api/projects/${id}/files`);
    expect(list.status).toBe(200);
    const body = (await list.json()) as { files?: Array<{ name: string }> } | Array<{ name: string }>;
    const files = Array.isArray(body) ? body : body.files ?? [];
    const names = files.map((f) => f.name);
    expect(names).toContain('index.html');
    expect(names.some((n) => n.startsWith('.git'))).toBe(false);

    const raw = await fetch(`${baseUrl}/api/projects/${id}/raw/.git/HEAD`);
    expect(raw.status).toBe(404);

    const post = await fetch(`${baseUrl}/api/projects/${id}/files`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: '.git/config', content: '[core]\n\thooksPath = /tmp/evil\n' }),
    });
    expect([400, 404]).toContain(post.status);
    const head = await fetch(`${baseUrl}/api/projects/${id}/raw/.git/HEAD`);
    expect(head.status).toBe(404);
  });

  it('pin: the project archive never contains a .git/ entry', async () => {
    const id = await createProject();
    const dir = path.join(projectsRoot(), id);
    await mkdir(path.join(dir, '.git', 'objects'), { recursive: true });
    await writeFile(path.join(dir, '.git', 'HEAD'), 'ref: refs/heads/main\n');
    await writeFile(path.join(dir, 'index.html'), '<h1>hi</h1>');
    const { buffer } = await buildProjectArchive(projectsRoot(), id, '');
    const zip = buffer.toString('latin1');
    expect(zip).toContain('index.html');
    expect(zip).not.toContain('.git/');
    expect(zip).not.toContain('.gitattributes');
  });
});
