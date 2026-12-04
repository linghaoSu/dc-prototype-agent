import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  removeRetiredDeployCredentials,
  retiredDeployCredentialsDir,
} from '../../src/migration/retired-deploy-credentials.js';

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'od-retired-deploy-'));
  dirs.push(dir);
  return dir;
}

describe('removeRetiredDeployCredentials', () => {
  it('resolves the directory exactly as the removed deploy feature did', () => {
    expect(retiredDeployCredentialsDir({ OD_USER_STATE_DIR: '/state' }, () => '/home/u')).toBe('/state');
    expect(retiredDeployCredentialsDir({}, () => '/home/u')).toBe(path.join('/home/u', '.open-design'));
  });

  it('deletes both token files, keeps everything else, and logs one line', async () => {
    const dir = await tempDir();
    await writeFile(path.join(dir, 'vercel.json'), '{"token":"v"}');
    await writeFile(path.join(dir, 'cloudflare-pages.json'), '{"token":"c"}');
    await writeFile(path.join(dir, 'other.json'), '{}');
    const log = vi.fn();

    const removed = await removeRetiredDeployCredentials({ env: { OD_USER_STATE_DIR: dir }, log });

    expect(removed.map((file) => path.basename(file)).sort()).toEqual(['cloudflare-pages.json', 'vercel.json']);
    expect(await readdir(dir)).toEqual(['other.json']);
    expect(log).toHaveBeenCalledTimes(1);
    expect(log.mock.calls[0]![0]).not.toMatch(/"token"/u);
  });

  it('is silent and harmless when there is nothing to remove, or the path is not a file', async () => {
    const dir = await tempDir();
    await mkdir(path.join(dir, 'vercel.json'));
    const log = vi.fn();
    await expect(removeRetiredDeployCredentials({ env: { OD_USER_STATE_DIR: dir }, log })).resolves.toEqual([]);
    await expect(removeRetiredDeployCredentials({ env: { OD_USER_STATE_DIR: path.join(dir, 'missing') }, log })).resolves.toEqual([]);
    expect(log).not.toHaveBeenCalled();
    expect(await readdir(dir)).toEqual(['vercel.json']);
  });

  it('never throws, even when resolving the home directory fails', async () => {
    await expect(removeRetiredDeployCredentials({ env: {}, homedir: () => { throw new Error('no home'); } })).resolves.toEqual([]);
  });
});
