import express from 'express';
import Database from 'better-sqlite3';
import { createServer, type Server } from 'node:http';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { UsageRunsResponse, UsageSummaryResponse } from '@open-design/contracts';
import { createUserPrincipal, type Principal } from '../../src/auth/principal.js';
import { createRunUsageLedger, type UsageRun } from '../../src/services/usage-ledger.js';
import { registerUsageRoutes } from '../../src/routes/usage.js';
import { runUsageCli } from '../../src/cli/usage.js';

const day = 86_400_000;
const at = Date.UTC(2026, 9, 4);
const databases: Database.Database[] = [], servers: Server[] = [];
afterEach(async () => { for (const server of servers.splice(0)) await new Promise<void>(resolve => server.close(() => resolve())); for (const db of databases.splice(0)) db.close(); });
const user = (id: string): Principal => createUserPrincipal({ kind: 'user', hubUserId: id, user: { id, email: id + '@example.test' }, source: { via: 'bearer' }, hubUrl: 'https://hub.example.test', controlKey: 'private-control', runtimeKey: null });

async function fixture(multiUser = true, adminContact: string | null = null) {
  const db = new Database(':memory:'); databases.push(db); const ledger = createRunUsageLedger(db);
  const record = (r: Partial<UsageRun> & { id: string }, input: number) => {
    const run: UsageRun = { createdAt: at, terminalAt: at + 50, status: 'succeeded', agentId: 'claude', ...r };
    ledger.observe(run, { timestamp: run.createdAt, event: 'agent', data: { type: 'usage', usageScope: 'run', usage: { input_tokens: input, output_tokens: 1 } } });
    ledger.settle(run);
  };
  record({ id: 'alice-team', actorUserId: 'alice', projectId: 'project-a', workspaceScope: { workspaceId: 'team-a' }, credentialRoute: { credentialId: 'cred-team', kind: 'copilot' } }, 100);
  record({ id: 'alice-solo', actorUserId: 'alice', projectId: 'solo', createdAt: at + day, terminalAt: at + day + 5, credentialRoute: null }, 10);
  record({ id: 'bob-team', actorUserId: 'bob', projectId: 'project-a', workspaceScope: { workspaceId: 'team-a' }, credentialRoute: { credentialId: 'cred-team', kind: 'copilot' } }, 1000);
  record({ id: 'carol-other', actorUserId: 'carol', projectId: 'project-b', workspaceScope: { workspaceId: 'team-b' } }, 5);
  let principal: Principal | undefined = user('alice');
  let teamMember = true;
  const app = express(); app.use(express.json()); app.use((req, _res, next) => { if (principal) req.principal = principal; else delete req.principal; next(); });
  const teamGate = vi.fn(async (_req: express.Request, res: express.Response) => { if (!teamMember) { res.status(403).json({ error: { code: 'WORKSPACE_ACCESS_DENIED' } }); return null; } return { workspaceId: 'team-a' }; });
  const workspaceGate = vi.fn(async (_req: express.Request, res: express.Response, workspaceId: string) => {
    if (workspaceId === 'team-a' && teamMember) return true;
    res.status(403).json({ error: { code: 'WORKSPACE_ACCESS_DENIED' } }); return false;
  });
  registerUsageRoutes(app, { ledger, multiUser, now: () => at + 3 * day,
    getProject: id => id === 'project-a' ? { id, metadata: { gitlab: { provider: 'gitlab', projectId: 42, pathWithNamespace: 'team/project-a' } } } : id === 'solo' ? { id, metadata: {} } : null,
    authorizeProjectRequest: async () => true, authorizeTeamProject: teamGate, authorizeWorkspace: workspaceGate,
    isAdminUser: id => id === 'root',
    adminContact,
    sendApiError: (res, status, code, message) => res.status(status).json({ error: { code, message } }),
  });
  const server = createServer(app); servers.push(server); await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const get = async <T>(path: string) => { const response = await fetch(origin + path); return { status: response.status, body: await response.json() as T }; };
  return { origin, get, workspaceGate, setPrincipal: (p: Principal | undefined) => { principal = p; }, leaveTeam: () => { teamMember = false; } };
}

describe('usage attribution API', () => {
  it('defaults to the caller\'s own runs grouped by credential, with personal for own keys', async () => {
    const f = await fixture();
    const { status, body } = await f.get<UsageSummaryResponse>('/api/usage/summary?group=credential&from=7d');
    expect(status).toBe(200);
    expect(body.scope).toBe('mine'); expect(body.canReadAll).toBe(false);
    expect(body.groups.map(g => [g.key, g.totals.inputTokens])).toEqual([['cred-team', 100], ['personal', 10]]);
    expect(body.series.map(p => p.inputTokens)).toEqual([0, 0, 0, 0, 100, 10, 0]);
  });
  it('refuses other users\' and daemon-wide data to non-members and non-admins', async () => {
    const f = await fixture();
    expect((await f.get('/api/usage/summary?scope=all')).status).toBe(403);
    expect((await f.get('/api/usage/summary?workspaceId=team-b')).status).toBe(403);
    expect((await f.get('/api/usage/runs?userId=bob')).status).toBe(403);
    f.setPrincipal({ kind: 'service', via: 'api-token' });
    expect((await f.get('/api/usage/summary')).status).toBe(403);
  });
  it('widens to every member inside a project or workspace only with current membership', async () => {
    const f = await fixture();
    const project = await f.get<UsageSummaryResponse>('/api/usage/summary?group=user&projectId=project-a&from=7d');
    expect(project.body.scope).toBe('project');
    expect(project.body.groups.map(g => g.key)).toEqual(['bob', 'alice']);
    const workspace = await f.get<UsageRunsResponse>('/api/usage/runs?workspaceId=team-a&from=7d');
    expect(workspace.body.items.map(i => i.runId).sort()).toEqual(['alice-team', 'bob-team']);
    const solo = await f.get<UsageSummaryResponse>('/api/usage/summary?projectId=solo&from=7d');
    expect(solo.body.scope).toBe('mine');
    f.leaveTeam();
    expect((await f.get('/api/usage/summary?projectId=project-a')).status).toBe(403);
    expect((await f.get('/api/usage/runs?workspaceId=team-a')).status).toBe(403);
  });
  it('gives OD_ADMIN_USERS every run and validates the window', async () => {
    const f = await fixture(); f.setPrincipal(user('root'));
    const all = await f.get<UsageSummaryResponse>('/api/usage/summary?scope=all&group=workspace&from=7d');
    expect(all.body.scope).toBe('all'); expect(all.body.canReadAll).toBe(true);
    expect(all.body.totals.runs).toBe(4);
    expect(all.body.groups.map(g => g.key)).toEqual(['team-a', null, 'team-b']);
    expect((await f.get('/api/usage/summary?from=1d&to=2d')).status).toBe(400);
    expect((await f.get('/api/usage/summary?bucket=hour&from=400d')).status).toBe(400);
    expect((await f.get('/api/usage/summary?group=planet')).status).toBe(400);
    expect((await f.get('/api/usage/runs?cursor=nope')).status).toBe(400);
  });
  it('treats the single-user machine owner as owner of every run', async () => {
    const f = await fixture(false); f.setPrincipal(undefined);
    const { body } = await f.get<UsageSummaryResponse>('/api/usage/summary?from=7d');
    expect(body.totals.runs).toBe(4);
  });
  it('drives the same endpoints from the CLI', async () => {
    const f = await fixture(); let stdout = '', stderr = '';
    const deps = { baseUrl: async () => f.origin, readFile: async () => '', stdout: (s: string) => { stdout += s; }, stderr: (s: string) => { stderr += s; } };
    expect(await runUsageCli(['summary', '--group', 'credential', '--from', '7d', '--json'], deps)).toBe(0);
    expect((JSON.parse(stdout) as UsageSummaryResponse).groups[0]?.key).toBe('cred-team');
    stdout = ''; expect(await runUsageCli(['runs', '--project', 'project-a', '--from', '7d', '--limit', '1', '--json'], deps)).toBe(0);
    const page = JSON.parse(stdout) as UsageRunsResponse;
    expect(page.items).toHaveLength(1); expect(page.nextCursor).not.toBeNull();
    stdout = ''; expect(await runUsageCli(['summary', '--from', '7d'], deps)).toBe(0); expect(stdout).toContain('cred-team');
    expect(await runUsageCli(['summary', '--credential', 'x'], deps)).toBe(2);
    expect(await runUsageCli(['summary', '--all'], deps)).toBe(1); expect(stderr).toContain('FORBIDDEN');
    expect(await runUsageCli(['--all'], deps)).toBe(2);
  });
});

describe('workspace daily token budget', () => {
  it('lets members read it, only administrators set it, and reports exceeded from today\'s tokens', async () => {
    const f = await fixture(); let stdout = '', stderr = '';
    const deps = { baseUrl: async () => f.origin, readFile: async () => '', stdout: (s: string) => { stdout += s; }, stderr: (s: string) => { stderr += s; } };
    const put = (limit: number | null) => fetch(f.origin + '/api/usage/workspaces/team-a/budget', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ dailyTokenLimit: limit }) });
    expect((await put(10)).status).toBe(403);
    expect(await runUsageCli(['workspace-budget', 'team-a', '10'], deps)).toBe(1); expect(stderr).toContain('FORBIDDEN');
    const read = await f.get<{ status: string; canEdit: boolean }>('/api/usage/workspaces/team-a/budget');
    expect(read.body).toMatchObject({ status: 'not_configured', canEdit: false });
    expect((await f.get('/api/usage/workspaces/team-b/budget')).status).toBe(403);
    f.setPrincipal(user('root'));
    expect((await put(-1)).status).toBe(400);
    expect((await put(1.5)).status).toBe(400);
    expect(await runUsageCli(['workspace-budget', 'team-a', '10', '--json'], deps)).toBe(0);
    // `now` is three days after the fixture's runs, so today's usage is 0.
    expect(JSON.parse(stdout)).toMatchObject({ workspaceId: 'team-a', dailyTokenLimit: 10, usedTokens: 0, status: 'within', canEdit: true });
    stdout = ''; expect(await runUsageCli(['workspace-budget', 'team-a', 'off'], deps)).toBe(0); expect(stdout).toContain('daily budget off');
    expect(await runUsageCli(['workspace-budget'], deps)).toBe(2);
  });
  it('names the administrator contact (OD_ADMIN_CONTACT) so a member knows whom to ask', async () => {
    const f = await fixture(true, '#design-loom-help');
    expect((await f.get('/api/usage/workspaces/team-a/budget')).body).toMatchObject({ canEdit: false, adminContact: '#design-loom-help' });
    const none = await fixture();
    expect((await none.get('/api/usage/workspaces/team-a/budget')).body).toMatchObject({ adminContact: null });
  });
});
