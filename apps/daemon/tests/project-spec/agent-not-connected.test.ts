// docs/next/agent-access.md step 3, on a real multi-user daemon (native GitLab
// hub fixture): a signed-in user with no connected agent who asks for a run —
// a chat turn, `POST /api/runs`, the daemon-started requirement-spec run, or an
// automation's "Run now" —
// gets 424 AGENT_NOT_CONNECTED (details: the integrate path and the agent
// list) before any spec lock or run exists, and `GET /api/agents/access` says
// nothing is usable. Connecting Claude with an own key makes it usable at once
// (no cache window) and the same request is accepted; inside that run, `od
// agent access` (the run's tool token) answers for the run's actor.
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { access } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { PROJECT_SPEC_LOCK_PATH, type WorkspaceDirectoryItem } from '@open-design/contracts';

import { closeDatabase, openDatabase } from '../../src/db.js';
import { startServer, type StartServerResult } from '../../src/server.js';
import { startNativeGitLabRepository } from '../helpers/native-gitlab-repository.js';
import { reserveTestPort } from '../helpers/test-port.js';

let previous: Map<string, string | undefined>, fixture: Awaited<ReturnType<typeof startNativeGitLabRepository>>, started: StartServerResult | undefined;
let scratch: string, origin: string, cookie: string, team: WorkspaceDirectoryItem;
const database = () => openDatabase(process.env.OD_DATA_DIR!, { dataDir: process.env.OD_DATA_DIR! });
const api = (url: string, options: RequestInit = {}) => fetch(origin + url, {
  ...options,
  headers: { origin, cookie, 'content-type': 'application/json', 'x-od-workspace-id': team.workspaceId, 'x-od-workspace-member-id': team.workspaceMemberId, ...options.headers },
});
const post = (url: string, body: unknown) => api(url, { method: 'POST', body: JSON.stringify(body) });
type Refusal = { error: { code: string; details: { agent: string | null; integratePath: string; agents: Array<{ agent: string; state: string }> } } };

async function pair(userId: number) {
  const begin = await fetch(origin + '/api/auth/device', { method: 'POST', headers: { origin, 'content-type': 'application/json' }, body: '{}' });
  expect(begin.status, await begin.clone().text()).toBe(200);
  const login = await begin.json() as { loginId: string; userCode: string };
  fixture.native.gitlab.approve(login.userCode, userId);
  const done = await fetch(origin + '/api/auth/device/token', { method: 'POST', headers: { origin, 'content-type': 'application/json' }, body: JSON.stringify({ loginId: login.loginId }) });
  expect(done.status, await done.clone().text()).toBe(200);
  const session = 'od_session=' + (await done.json() as { session: { cookieValue: string } }).session.cookieValue;
  const directory = await fetch(origin + '/api/workspace/directory', { headers: { origin, cookie: session } });
  expect(directory.status, await directory.clone().text()).toBe(200);
  return { cookie: session, items: (await directory.json() as { items: WorkspaceDirectoryItem[] }).items };
}

const keys = ['OD_MULTI_USER', 'OD_HUB_URL', 'OD_PUBLIC_ORIGIN', 'OD_ALLOWED_ORIGINS', 'OD_SESSION_ENC_KEY', 'OD_MULTI_USER_ALLOW_SHARED_PROCESS', 'OD_PRINCIPAL_CACHE_MS', 'OD_GITLAB_ALLOW_INSECURE_TEST', 'OD_API_TOKEN', 'OD_DISABLE_API_AUTH'] as const;

beforeEach(async () => {
  previous = new Map(keys.map(key => [key, process.env[key]])); for (const key of keys) delete process.env[key];
  scratch = mkdtempSync(path.join(tmpdir(), 'loom-agent-gate-'));
  fixture = await startNativeGitLabRepository(path.join(scratch, 'gitlab'));
  origin = 'http://127.0.0.1:' + await reserveTestPort();
  Object.assign(process.env, { OD_MULTI_USER: '1', OD_HUB_URL: fixture.native.hubUrl, OD_PUBLIC_ORIGIN: origin, OD_ALLOWED_ORIGINS: origin, OD_SESSION_ENC_KEY: 'cd'.repeat(32), OD_MULTI_USER_ALLOW_SHARED_PROCESS: '1', OD_PRINCIPAL_CACHE_MS: '0', OD_GITLAB_ALLOW_INSECURE_TEST: '1' });
  started = await startServer({ port: Number(new URL(origin).port), host: '127.0.0.1', returnServer: true, staticDir: scratch }) as StartServerResult;
  const user = await pair(101);
  cookie = user.cookie;
  team = user.items.find(item => item.workspaceId === 'g1000')!;
  expect(team).toBeTruthy();
}, 60_000);
afterEach(async () => {
  if (started) { const current = started; started = undefined; await Promise.resolve(current.shutdown()); await new Promise<void>(resolve => current.server.close(() => resolve())); closeDatabase(); }
  await fixture?.close(); rmSync(scratch, { recursive: true, force: true });
  for (const [key, value] of previous) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
}, 60_000);

describe('a user with no connected agent', () => {
  it('is told so, refused at every run start before anything is reserved, and accepted once Claude is connected', async () => {
    const before = await api('/api/agents/access');
    expect(before.status, await before.clone().text()).toBe(200);
    const accessBefore = await before.json() as { usable: boolean; complete: boolean; agents: Array<{ agent: string; state: string }> };
    expect(accessBefore).toMatchObject({ usable: false, complete: true });
    expect(accessBefore.agents.map((a) => [a.agent, a.state])).toEqual([['codex', 'not_connected'], ['claude', 'not_connected'], ['cursor-agent', 'not_connected'], ['antigravity', 'not_connected']]);

    const id = 'agent-gate-' + randomUUID();
    const created = await post('/api/projects', { id, name: 'Gate project', metadata: { kind: 'prototype' }, gitlab: { namespace: { groupId: 1000 }, slug: id } });
    expect(created.status, await created.clone().text()).toBe(202);
    await expect.poll(() => database().prepare('SELECT state FROM project_gitlab_scaffold WHERE project_id = ?').get(id), { timeout: 20_000, interval: 25 }).toMatchObject({ state: 'ready' });

    for (const [url, body, agent] of [
      ['/api/runs', { projectId: id, message: 'hi' }, null],
      ['/api/chat', { projectId: id, agentId: 'codex', message: 'hi' }, 'codex'],
      [`/api/projects/${id}/spec/update`, { mode: 'full', baseFingerprint: null }, null],
      [`/api/projects/${id}/spec/update`, { mode: 'full', baseFingerprint: null, agentId: 'cursor-agent' }, 'cursor-agent'],
    ] as const) {
      const refused = await post(url, body);
      expect(refused.status, `${url} ${await refused.clone().text()}`).toBe(424);
      const error = (await refused.json() as Refusal).error;
      expect(error.code).toBe('AGENT_NOT_CONNECTED');
      expect(error.details).toMatchObject({ agent, integratePath: '/settings/agents' });
      expect(error.details.agents).toHaveLength(3);
    }
    // "Run now" on an automation is a run the user asked for: same refusal,
    // and no routine run is recorded.
    const routine = await post('/api/routines', { name: 'Gate routine', prompt: 'Write a page.', schedule: { kind: 'daily', time: '23:59', timezone: 'UTC' }, target: { mode: 'reuse', projectId: id }, enabled: false });
    expect(routine.status, await routine.clone().text()).toBe(201);
    const routineId = (await routine.json() as { routine: { id: string } }).routine.id;
    const runNow = await post(`/api/routines/${routineId}/run`, {});
    expect(runNow.status, await runNow.clone().text()).toBe(424);
    expect((await runNow.json() as Refusal).error.code).toBe('AGENT_NOT_CONNECTED');
    expect((await (await api(`/api/routines/${routineId}/runs`)).json() as { runs: unknown[] }).runs).toEqual([]);
    await expect(access(path.join(process.env.OD_DATA_DIR!, 'projects', id, PROJECT_SPEC_LOCK_PATH))).rejects.toMatchObject({ code: 'ENOENT' });
    const runs = await (await api(`/api/runs?projectId=${id}`)).json() as { runs: unknown[] };
    expect(runs.runs).toEqual([]);

    const key = await api('/api/user/secrets/ANTHROPIC_API_KEY', { method: 'PUT', body: JSON.stringify({ value: 'sk-ant-test-101' }) });
    expect(key.status, await key.clone().text()).toBe(200);
    const after = await api('/api/agents/access');
    const accessAfter = await after.json() as { usable: boolean; agents: Array<{ agent: string; state: string; via: string[] }> };
    expect(accessAfter.usable).toBe(true);
    expect(accessAfter.agents.find((a) => a.agent === 'claude')).toMatchObject({ state: 'connected', via: ['api_key'] });
    const accepted = await post('/api/runs', { projectId: id, message: 'hi' });
    expect(accepted.status, await accepted.clone().text()).toBe(202);

    // `od agent access` inside that run: its real tool token reaches the route
    // (it is on the tool allow-list), reads as the run's actor, and is held to
    // the run's own project.
    const { runId } = await accepted.json() as { runId: string };
    const grant = started!.testing.toolTokenRegistry.mint({ runId, projectId: id });
    const asRun = (query = '') => fetch(origin + '/api/agents/access' + query, { headers: { authorization: 'Bearer ' + grant.token } });
    const inRun = await asRun();
    expect(inRun.status, await inRun.clone().text()).toBe(200);
    expect((await inRun.json() as { usable: boolean }).usable).toBe(true);
    expect((await asRun('?projectId=' + id)).status).toBe(200);
    expect((await asRun('?projectId=someone-elses-project')).status).toBe(403);
  }, 120_000);
});
