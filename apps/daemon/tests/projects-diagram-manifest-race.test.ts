import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { listFiles } from '../src/projects.js';

const reads = vi.hoisted(() => ({ code: null as 'ENOENT' | 'EACCES' | null, attempts: 0 }));
vi.mock('node:fs/promises', async original => {
  const actual = await original<typeof import('node:fs/promises')>();
  return { ...actual, open: async (...args: Parameters<typeof actual.open>) => {
    if (String(args[0]).endsWith('/current.html') && reads.code) {
      reads.attempts += 1;
      throw Object.assign(new Error('Fixture read race'), { code: reads.code });
    }
    return actual.open(...args);
  } };
});

let root: string | undefined;
afterEach(async () => { if (root) await rm(root, { recursive: true, force: true }); root = undefined; reads.code = null; reads.attempts = 0; });

it.each(['ENOENT', 'EACCES'] as const)('bounded semantic head read handles %s without hiding unrelated errors', async code => {
  root = await mkdtemp(path.join(process.env.OD_DATA_DIR!, 'diagram-read-race-'));
  await mkdir(path.join(root, 'project'));
  await writeFile(path.join(root, 'project/current.html'), '<title>Current prototype</title>');
  reads.code = code;
  if (code === 'ENOENT') expect(await listFiles(root, 'project')).toEqual([expect.objectContaining({ name: 'current.html', artifactKind: 'html' })]);
  else await expect(listFiles(root, 'project')).rejects.toMatchObject({ code: 'EACCES' });
  expect(reads.attempts).toBe(1);
});
