import express from 'express';
import Database from 'better-sqlite3';
import { createServer, type Server } from 'node:http';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { UsageResponse } from '@open-design/contracts';
import { createUserPrincipal, type Principal } from '../../src/auth/principal.js';
import { createRunUsageLedger } from '../../src/services/usage-ledger.js';
import { registerUsageRoutes } from '../../src/routes/usage.js';
import { runUsageCli } from '../../src/cli/usage.js';

const at = Date.UTC(2026, 9, 4);
const databases: Database.Database[] = [], servers: Server[] = [];
afterEach(async () => { for (const server of servers.splice(0)) await new Promise<void>(resolve => server.close(() => resolve())); for (const db of databases.splice(0)) db.close(); });
const user = (id: string): Principal => createUserPrincipal({ kind: 'user', hubUserId: id, user: { id, email: id + '@example.test' }, source: { via: 'bearer' }, hubUrl: 'https://hub.example.test', controlKey: 'private-control', runtimeKey: null });
async function fixture(multiUser = true) {
  const db = new Database(':memory:'); databases.push(db); const ledger = createRunUsageLedger(db);
  for (const [actor, cost] of [['alice', 1], ['bob', 2]] as const) {
    const run = { id: 'run-' + actor, actorUserId: actor, projectId: 'project-a', workspaceScope: { workspaceId: 'team-a' }, agentId: 'claude', model: 'm1', createdAt: at, terminalAt: at + 10 };
    ledger.observe(run, { id: 1, timestamp: at, event: 'agent', data: { type: 'usage', usageScope: 'run', usage: { input_tokens: 10, output_tokens: 3, total_tokens: 13 }, costUsd: cost } }); ledger.settle(run);
  }
  let principal: Principal | undefined = user('alice'), authorized = true;
  const app = express(); app.use(express.json()); app.use((req, _res, next) => { if (principal) req.principal = principal; else delete req.principal; next(); });
  const projectGate = vi.fn(async () => true);
  const teamGate = vi.fn(async (_req: express.Request, res: express.Response) => { if (!authorized) { res.status(403).json({ error: { code: 'WORKSPACE_ACCESS_DENIED' } }); return null; } return { workspaceId: 'team-a' }; });
  registerUsageRoutes(app, { ledger, multiUser, now: () => at,
    getProject: id => id === 'project-a' ? { id, metadata: { gitlab: { provider: 'gitlab', projectId: 42, pathWithNamespace: 'team/project-a' } } } : null,
    authorizeProjectRequest: projectGate, authorizeTeamProject: teamGate,
    sendApiError: (res, status, code, message) => res.status(status).json({ error: { code, message } }),
  });
  const server = createServer(app); servers.push(server); await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const request = (path = '', init?: RequestInit) => fetch(origin + '/api/usage' + path, init);
  return { request, origin, ledger, projectGate, teamGate, setPrincipal: (p: Principal | undefined) => { principal = p; }, revoke: () => { authorized = false; } };
}
describe('usage account API and CLI share one authority', () => {
  it('defaults to the authenticated user and refuses broad service-token or anonymous reads', async () => {
    const f = await fixture(); const response = await f.request(); const body = await response.json() as UsageResponse;
    expect(response.headers.get('cache-control')).toBe('no-store'); expect(body.attempts.map(a => a.actorUserId)).toEqual(['alice']); expect(body.totals.cost.value).toBe(1);
    f.setPrincipal(user('bob')); expect((await (await f.request()).json() as UsageResponse).totals.cost.value).toBe(2);
    f.setPrincipal({ kind: 'service', via: 'api-token' }); expect((await f.request()).status).toBe(403);
    f.setPrincipal(undefined); expect((await f.request()).status).toBe(403);
    expect(f.teamGate).not.toHaveBeenCalled();
  });
  it('checks current project authority on every team read and refuses immediately after revocation', async () => {
    const f = await fixture();
    const old = { id: 'old-team-run', actorUserId: 'other-member', projectId: 'project-a', workspaceScope: { workspaceId: 'old-team' }, createdAt: at, terminalAt: at + 1 };
    f.ledger.observe(old, { timestamp: at, event: 'agent', data: { type: 'usage', usageScope: 'run', costUsd: 999 } }); f.ledger.settle(old);
    const first = await f.request('?scope=project&projectId=project-a');
    expect(first.status).toBe(200); const body = await first.json() as UsageResponse;
    expect(body.totals.cost.value).toBe(3); expect(body.budget).toBeNull(); expect(body.prices).toEqual([]);
    f.revoke(); expect((await f.request('?scope=project&projectId=project-a')).status).toBe(403);
    expect(f.projectGate).toHaveBeenCalledTimes(2); expect(f.teamGate).toHaveBeenCalledTimes(2);
    expect((await f.request('?scope=project&projectId=missing')).status).toBe(404);
  });
  it('writes an advisory personal budget and scoped prices, refusing malformed or caller-supplied actor input', async () => {
    const f = await fixture(); const put = (path: string, body: unknown) => f.request(path, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    expect((await put('/budget', { monthlyLimitUsd: -1 })).status).toBe(400);
    expect((await put('/budget', { monthlyLimitUsd: 1, actorUserId: 'bob' })).status).toBe(400);
    const budget = await (await put('/budget', { monthlyLimitUsd: 0.5 })).json(); expect(budget).toMatchObject({ enforcement: 'advisory', status: 'exceeded' });
    expect(f.ledger.budget('bob', at).monthlyLimitUsd).toBeNull();
    expect((await put('/prices', { agentId: 'claude', model: 'm1', sourceLabel: 'Operator agreement', inputUsdPerMillion: 2, outputUsdPerMillion: 8, cacheReadUsdPerMillion: null, cacheWriteUsdPerMillion: null })).status).toBe(200);
    expect(f.ledger.prices('alice')).toHaveLength(1); expect(f.ledger.prices('bob')).toEqual([]);
    for (const id of ['large-a', 'large-b']) {
      const run = { id, actorUserId: 'alice', createdAt: at, terminalAt: at + 1 };
      f.ledger.observe(run, { timestamp: at, event: 'agent', data: { type: 'usage', usageScope: 'run', costUsd: 1e308 } }); f.ledger.settle(run);
    }
    const overflow = await (await put('/budget', { monthlyLimitUsd: 100 })).json();
    expect(overflow).toMatchObject({ knownSpendUsd: null, status: 'unknown', enforcement: 'advisory' });
    const usage = await (await f.request()).json() as UsageResponse;
    expect(usage.attempts.find(a => a.runId === 'large-a')?.cost).toMatchObject({ value: 1e308, availability: 'known' });
    expect(usage.totals.cost).toMatchObject({ value: null, availability: 'unknown' });
    let stdout = ''; const deps = { baseUrl: async () => f.origin, readFile: async () => '', stdout: (s: string) => { stdout += s; } };
    expect(await runUsageCli(['budget', '200', '--json'], deps)).toBe(0);
    expect(JSON.parse(stdout)).toMatchObject({ knownSpendUsd: null, status: 'unknown' });
    stdout = ''; expect(await runUsageCli([], deps)).toBe(0); expect(stdout).toContain('Known spend USD: unknown');
  });
  it('runs actual CLI requests against the same API and preserves typed errors and unknown output', async () => {
    const f = await fixture(); let stdout = '', stderr = '';
    const deps = { baseUrl: async () => f.origin, readFile: async () => '', stdout: (s: string) => { stdout += s; }, stderr: (s: string) => { stderr += s; } };
    expect(await runUsageCli(['--json'], deps)).toBe(0);
    expect(JSON.parse(stdout).totals.cost.value).toBe(1);
    stdout = ''; expect(await runUsageCli(['budget', '5', '--json'], deps)).toBe(0); expect(JSON.parse(stdout).enforcement).toBe('advisory');
    f.revoke(); expect(await runUsageCli(['--project', 'project-a', '--json'], deps)).toBe(1); expect(stderr).toContain('WORKSPACE_ACCESS_DENIED');
    f.setPrincipal(user('new-user')); stdout = ''; expect(await runUsageCli([], deps)).toBe(0); expect(stdout).toContain('Advisory monthly budget');
    const unresolved = { id: 'run-unknown', actorUserId: 'new-user', createdAt: at, terminalAt: at + 1 };
    f.ledger.settle(unresolved); stdout = ''; expect(await runUsageCli([], deps)).toBe(0); expect(stdout).toContain('Reported cost USD: unknown');
  });
  it('supports isolated local implicit usage but never treats it as multi-user team authority', async () => {
    const f = await fixture(false); f.setPrincipal(undefined);
    expect((await f.request()).status).toBe(200);
    expect(await runUsageCli(['--workspace', 'team-a'], { baseUrl: async () => f.origin, readFile: async () => '', stderr: () => {} })).toBe(2);
  });
});
