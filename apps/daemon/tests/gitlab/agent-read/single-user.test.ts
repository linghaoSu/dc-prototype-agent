// #27 G3 — the single-user degrade path end to end through HTTP (spec §4,
// §8.2 G3 red list): an unconfigured daemon answers GITLAB_READ_NOT_CONFIGURED
// and its status says "not available" (the prompt gate); `PUT read-config`
// stores only the source choice (the app-config file never holds a token);
// with a stub `glab` on PATH the same read routes work without any actor; a
// multi-user daemon refuses the local config with 409.

import express, { type Express } from 'express';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import type { GitLabReadConfigResponse, GitLabReadStatusResponse, GitLabRepoResolution } from '@open-design/contracts';

import { readAppConfig, writeAppConfig } from '../../../src/app-config.js';
import { registerGitLabReadConfigRoutes } from '../../../src/gitlab-read-config-routes.js';
import { registerGitLabReadRoutes } from '../../../src/gitlab-read-routes.js';
import { sendApiError } from '../../../src/http/api-errors.js';
import { createAgentGitLabRead } from '../../../src/services/gitlab/agent-read/index.js';
import { createLocalGitLabReadCredentialSource } from '../../../src/services/gitlab/agent-read/local-credential.js';
import { createGitLabReadApi } from '../../../src/services/gitlab/gitlab-api.js';
import { ToolTokenRegistry } from '../../../src/tool-tokens.js';
import { startFakeReadGitLab, type FakeReadGitLab } from './fake-read-gitlab.js';

const TOKEN = 'glpat-local-0003-SECRET-qrstuvwx';
const SHA = 'a'.repeat(40);

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

async function setup(opts: { multiUser?: boolean } = {}) {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'od-g3-data-'));
  const binDir = await mkdtemp(path.join(os.tmpdir(), 'od-g3-bin-'));
  cleanups.push(async () => { await rm(dataDir, { recursive: true, force: true }); await rm(binDir, { recursive: true, force: true }); });
  await writeFile(path.join(binDir, 'glab'), `#!/bin/sh\necho x >> "${binDir}/calls"\necho "${TOKEN}"\n`);
  await chmod(path.join(binDir, 'glab'), 0o755);
  const gitlab: FakeReadGitLab = await startFakeReadGitLab({
    tokens: [TOKEN],
    repos: [{ id: 4217, path: 'ai-engineering/infery-ui', defaultBranch: 'main', branches: { main: SHA }, commits: { [SHA]: { 'src/App.tsx': 'export const App = () => null;\n' } } }],
  });
  cleanups.push(() => gitlab.close());
  const multiUser = opts.multiUser ?? false;
  const configured = () => (multiUser ? null : current);
  let current = (await readAppConfig(dataDir)).gitlabRead ?? null;
  const local = createLocalGitLabReadCredentialSource({ config: configured, env: () => ({ PATH: `${binDir}:${process.env.PATH}`, HOME: binDir }) });
  const service = createAgentGitLabRead({
    mode: 'on',
    multiUser,
    lease: local,
    local,
    api: createGitLabReadApi({ gitlabUrl: () => gitlab.url }),
    gitlabUrl: () => configured()?.url ?? null,
    log: () => {},
  });
  const registry = new ToolTokenRegistry();
  const app: Express = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    const bearer = /^Bearer (.+)$/u.exec(req.get('authorization') ?? '')?.[1];
    if (bearer) {
      const v = registry.validate(bearer);
      if (v.ok) req.toolGrant = v.grant;
    }
    next();
  });
  const send = (res: express.Response, status: number, code: string, message: string, init?: Record<string, unknown>) => sendApiError(res, status, code as never, message, init as never);
  registerGitLabReadRoutes(app, { service, sendApiError: send, ownRepositoryIdForProject: () => null, agentReads: null });
  registerGitLabReadConfigRoutes(app, {
    service,
    multiUser,
    sendApiError: send,
    readConfig: async () => (await readAppConfig(dataDir)).gitlabRead ?? null,
    writeConfig: async (value) => {
      const next = await writeAppConfig(dataDir, { gitlabRead: value });
      current = next.gitlabRead ?? null;
    },
    isToolToken: (token) => registry.validate(token).ok,
  });
  const server: Server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', () => resolve()));
  cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const call = async <T>(method: string, route: string, body?: unknown, headers: Record<string, string> = {}) => {
    const res = await fetch(`${url}${route}`, { method, headers: { 'content-type': 'application/json', ...headers }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    return { status: res.status, body: (await res.json()) as T };
  };
  return { dataDir, binDir, call, registry, glabCalls: async () => (await readFile(path.join(binDir, 'calls'), 'utf8').catch(() => '')).split('\n').filter(Boolean).length };
}

describe('#27 G3 single-user GitLab reads', () => {
  it('unconfigured: read routes answer 409 GITLAB_READ_NOT_CONFIGURED and status is not available (prompt gate)', async () => {
    const s = await setup();
    const r = await s.call<{ error: { code: string } }>('POST', '/api/gitlab/resolve', { reference: 'ai-engineering/infery-ui' });
    expect(r.status).toBe(409);
    expect(r.body.error.code).toBe('GITLAB_READ_NOT_CONFIGURED');
    const status = await s.call<GitLabReadStatusResponse>('GET', '/api/gitlab/read-status');
    expect(status.body).toEqual({ available: false, code: 'GITLAB_READ_NOT_CONFIGURED', multiUser: false, host: null });
    expect((await s.call<GitLabReadConfigResponse>('GET', '/api/gitlab/read-config')).body).toEqual({ config: null });
    expect(await s.glabCalls()).toBe(0);
  });

  it('configured with glab: reads work without an actor, glab runs per call, app-config holds no token', async () => {
    const s = await setup();
    const put = await s.call<GitLabReadConfigResponse>('PUT', '/api/gitlab/read-config', { url: 'https://GitLab.example.test/', source: 'glab' });
    expect(put).toEqual({ status: 200, body: { config: { url: 'https://gitlab.example.test', source: 'glab' } } });
    expect((await s.call<GitLabReadStatusResponse>('GET', '/api/gitlab/read-status')).body).toEqual({ available: true, code: null, multiUser: false, host: 'gitlab.example.test' });

    const r = await s.call<GitLabRepoResolution>('POST', '/api/gitlab/resolve', { reference: 'https://gitlab.example.test/ai-engineering/infery-ui' });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ repository: { repositoryId: 4217, pathWithNamespace: 'ai-engineering/infery-ui' }, sha: SHA });
    await s.call('GET', '/api/gitlab/repos/ai-engineering%2Finfery-ui/tree');
    expect(await s.glabCalls()).toBe(2);

    const raw = await readFile(path.join(s.dataDir, 'app-config.json'), 'utf8');
    expect(raw).toContain('"gitlabRead"');
    expect(raw).not.toContain('SECRET');
    expect(raw).not.toContain('glpat');
  });

  it('refuses a token field and a bad URL; clear removes the source (tool tokens: boot-switch.test.ts, real pipeline)', async () => {
    const s = await setup();
    expect((await s.call<{ error: { code: string } }>('PUT', '/api/gitlab/read-config', { url: 'https://gitlab.example.test', source: 'glab', token: 'glpat-x' })).status).toBe(400);
    expect((await s.call('PUT', '/api/gitlab/read-config', { url: 'http://gitlab.example.test', source: 'glab' })).status).toBe(400);
    await s.call('PUT', '/api/gitlab/read-config', { url: 'https://gitlab.example.test', source: 'git-credential' });
    expect((await s.call<GitLabReadConfigResponse>('PUT', '/api/gitlab/read-config', { clear: true })).body).toEqual({ config: null });
    expect((await readAppConfig(s.dataDir)).gitlabRead ?? null).toBeNull();
  });

  it('POST read-config/check probes the chosen tool against GitLab (S5): ok with a login, the reason without one', async () => {
    const s = await setup();
    const unset = await s.call<{ ok: boolean; code: string | null }>('POST', '/api/gitlab/read-config/check', {});
    expect(unset.body).toMatchObject({ ok: false, code: 'GITLAB_READ_NOT_CONFIGURED' });
    await s.call('PUT', '/api/gitlab/read-config', { url: 'https://gitlab.example.test', source: 'glab' });
    const ok = await s.call<{ ok: boolean; host: string | null; code: string | null }>('POST', '/api/gitlab/read-config/check', {});
    expect(ok).toEqual({ status: 200, body: { ok: true, host: 'gitlab.example.test', code: null, message: null } });
    expect(await s.glabCalls()).toBe(1);
    await writeFile(path.join(s.binDir, 'glab'), '#!/bin/sh\nexit 0\n');
    const missing = await s.call<{ ok: boolean; code: string | null; message: string | null }>('POST', '/api/gitlab/read-config/check', {});
    expect(missing.body).toMatchObject({ ok: false, code: 'GITLAB_READ_NOT_CONFIGURED', host: 'gitlab.example.test' });
    expect(missing.body.message).toContain('glab');
  });

  it('a multi-user daemon refuses the local config with 409 GITLAB_READ_CONFIG_LOCAL_ONLY', async () => {
    const s = await setup({ multiUser: true });
    for (const [method, route, body] of [['GET', '', undefined], ['PUT', '', { url: 'https://gitlab.example.test', source: 'glab' }], ['POST', '/check', {}]] as const) {
      const r = await s.call<{ error: { code: string } }>(method, `/api/gitlab/read-config${route}`, body);
      expect(r.status).toBe(409);
      expect(r.body.error.code).toBe('GITLAB_READ_CONFIG_LOCAL_ONLY');
    }
  });
});
