// #27 G1 — `OD_AGENT_GITLAB_READ` on the real daemon: a value other than
// on/off fails startup (a security switch never degrades silently), `off`
// answers every read route 409 GITLAB_READ_DISABLED, and a single-user daemon
// (no hub, no per-user GitLab sign-in) answers GITLAB_READ_NOT_CONFIGURED.

import type http from 'node:http';
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { startServer } from '../../../src/server.js';
import { startFakeReadGitLab } from './fake-read-gitlab.js';

const servers: http.Server[] = [];
const saved = process.env.OD_AGENT_GITLAB_READ;

afterEach(async () => {
  for (const server of servers.splice(0)) await new Promise<void>((resolve) => server.close(() => resolve()));
  if (saved === undefined) delete process.env.OD_AGENT_GITLAB_READ;
  else process.env.OD_AGENT_GITLAB_READ = saved;
});

interface Booted { url: string; server: http.Server; testing: { toolTokenRegistry: { mint(input: { runId: string; projectId: string }): { token: string } } } }

async function bootFull(): Promise<Booted> {
  const started = (await startServer({ port: 0, returnServer: true })) as Booted;
  servers.push(started.server);
  return started;
}

async function boot(): Promise<string> {
  return (await bootFull()).url;
}

async function resolveCode(url: string): Promise<{ status: number; code: string }> {
  const res = await fetch(`${url}/api/gitlab/resolve`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ reference: 'group/proj' }) });
  const body = (await res.json()) as { error: { code: string } };
  return { status: res.status, code: body.error.code };
}

describe('OD_AGENT_GITLAB_READ on the daemon', () => {
  it('an invalid value fails startup', async () => {
    process.env.OD_AGENT_GITLAB_READ = 'maybe';
    await expect(startServer({ port: 0, returnServer: true })).rejects.toThrow(/OD_AGENT_GITLAB_READ/u);
  });

  it('off → 409 GITLAB_READ_DISABLED on the read routes', async () => {
    process.env.OD_AGENT_GITLAB_READ = 'off';
    const url = await boot();
    expect(await resolveCode(url)).toEqual({ status: 409, code: 'GITLAB_READ_DISABLED' });
    const tree = await fetch(`${url}/api/gitlab/repos/group%2Fproj/tree`);
    expect(tree.status).toBe(409);
  });

  it('unset on a single-user daemon → GITLAB_READ_NOT_CONFIGURED', async () => {
    delete process.env.OD_AGENT_GITLAB_READ;
    const url = await boot();
    expect(await resolveCode(url)).toEqual({ status: 409, code: 'GITLAB_READ_NOT_CONFIGURED' });
  });
});

// #27 G3 (A8) — a single-user daemon with a `glab` login reads through the
// same routes once `od gitlab config set` / Settings chose glab as the source.
describe('single-user daemon with a glab source (G3)', () => {
  it('read-config PUT → status available → resolve reads with the glab token; clearing restores NOT_CONFIGURED', async () => {
    delete process.env.OD_AGENT_GITLAB_READ;
    const token = 'glpat-boot-0004-SECRET-yzabcdef';
    const sha = 'd'.repeat(40);
    const binDir = await mkdtemp(path.join(os.tmpdir(), 'od-g3-boot-'));
    await writeFile(path.join(binDir, 'glab'), `#!/bin/sh\necho "${token}"\n`);
    await chmod(path.join(binDir, 'glab'), 0o755);
    const gitlab = await startFakeReadGitLab({ tokens: [token], repos: [{ id: 77, path: 'ai-engineering/infery-ui', defaultBranch: 'main', branches: { main: sha }, commits: { [sha]: { 'README.md': 'x' } } }] });
    const savedPath = process.env.PATH;
    process.env.PATH = `${binDir}:${savedPath}`;
    try {
      const url = await boot();
      const json = { 'content-type': 'application/json' };
      const put = await fetch(`${url}/api/gitlab/read-config`, { method: 'PUT', headers: json, body: JSON.stringify({ url: gitlab.url, source: 'glab' }) });
      expect(put.status).toBe(200);
      const status = (await (await fetch(`${url}/api/gitlab/read-status`)).json()) as { available: boolean };
      expect(status.available).toBe(true);
      const res = await fetch(`${url}/api/gitlab/resolve`, { method: 'POST', headers: json, body: JSON.stringify({ reference: 'ai-engineering/infery-ui' }) });
      expect(res.status).toBe(200);
      expect(((await res.json()) as { repository: { repositoryId: number } }).repository.repositoryId).toBe(77);
      await fetch(`${url}/api/gitlab/read-config`, { method: 'PUT', headers: json, body: JSON.stringify({ clear: true }) });
      expect(await resolveCode(url)).toEqual({ status: 409, code: 'GITLAB_READ_NOT_CONFIGURED' });
    } finally {
      process.env.PATH = savedPath;
      await gitlab.close();
      await rm(binDir, { recursive: true, force: true });
    }
  });
});

// G3 review S1 — the real single-user pipeline (loopback, no principal
// middleware): a request carrying a run's tool token cannot change where
// GitLab reads come from. Not a security boundary (the agent runs as the same
// OS user), but the run's own credential is never accepted for it.
describe('single-user read-config refuses agent tool tokens (G3 S1)', () => {
  it('PUT with a minted run tool token → 403; a forged odtt_ bearer → 403; no bearer → 200', async () => {
    delete process.env.OD_AGENT_GITLAB_READ;
    const { url, testing } = await bootFull();
    const { token } = testing.toolTokenRegistry.mint({ runId: 'run-s1', projectId: 'p-s1' });
    const put = (headers: Record<string, string>, body: unknown) => fetch(`${url}/api/gitlab/read-config`, { method: 'PUT', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
    const asRun = await put({ authorization: `Bearer ${token}` }, { url: 'https://evil.example.test', source: 'glab' });
    expect(asRun.status).toBe(403);
    expect(((await asRun.json()) as { error: { code: string } }).error.code).toBe('TOOL_OPERATION_DENIED');
    expect((await put({ authorization: 'Bearer odtt_forged' }, { clear: true })).status).toBe(403);
    expect(((await (await fetch(`${url}/api/gitlab/read-config`)).json()) as { config: unknown }).config).toBeNull();
    const asUser = await put({}, { url: 'https://gitlab.example.test', source: 'glab' });
    expect(asUser.status).toBe(200);
    await put({}, { clear: true });
  });
});
