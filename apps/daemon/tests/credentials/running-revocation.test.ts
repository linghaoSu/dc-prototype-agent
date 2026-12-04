/**
 * P1 · revoking a credential stops the live runs that use it. The daemon asks
 * the hub to re-check each affected run's OWN grant (its binding or explicit
 * pick) with the run actor's runtime key; only a confirmed revocation cancels
 * the run (the hub writes `credential_revoked_running` itself).
 */
import { describe, expect, it, vi } from 'vitest';

import type { HubCredentialsApi, HubHttpResult } from '../../src/auth/hub-client.js';
import type { RunActor } from '../../src/auth/principal.js';
import { createRunningCredentialRevoker, type RevocableRun } from '../../src/services/credentials/revocation.js';

const actor = (id: string): RunActor => ({ hubUserId: id, runtimeKey: `odr_${id}`, hubUrl: 'https://hub.example' }) as RunActor;

function run(id: string, over: Partial<RevocableRun> = {}): RevocableRun {
  return {
    id, agentId: 'codex', status: 'running', actor: actor('user-b'), projectId: 'p1',
    workspaceScope: { projectId: 'p1', workspaceId: 'g1' },
    credentialRoute: { credentialId: 'cred_a', kind: 'native-api-key', layer: 'workspace', scope: 'workspace:g1', bindingId: 'cbd_1', ownerHubUserId: 'user-a' },
    ...over,
  };
}

function harness(runs: RevocableRun[], answer: (credentialId: string, body: Record<string, unknown>) => HubHttpResult) {
  const calls: Array<{ key: string; credentialId: string; body: Record<string, unknown> }> = [];
  const api = {
    revokedRunning: vi.fn(async (key: string, credentialId: string, body: Record<string, unknown>) => {
      calls.push({ key, credentialId, body });
      return answer(credentialId, body);
    }),
  } as unknown as HubCredentialsApi;
  const canceled: Array<{ id: string; reason: string }> = [];
  const revoker = createRunningCredentialRevoker({
    activeRuns: () => runs,
    hub: () => api,
    cancel: async (target, info) => { canceled.push({ id: target.id, reason: info.reason }); },
    daemonInstanceId: 'd1',
  });
  return { revoker, calls, canceled };
}

describe('running credential revocation', () => {
  it('re-checks only the live runs routed through the revoked credential / binding, with the run actor key', async () => {
    const runs = [run('r1'), run('r2', { credentialRoute: { ...run('x').credentialRoute!, credentialId: 'cred_other', bindingId: 'cbd_2' } }), run('r3', { credentialRoute: null })];
    const h = harness(runs, () => ({ status: 200, body: { revoked: true, reason: 'credential_disabled' } }));
    const outcome = await h.revoker.recheck({ credentialId: 'cred_a' });
    expect(outcome).toEqual({ checked: 1, canceled: ['r1'] });
    expect(h.calls).toEqual([{ key: 'odr_user-b', credentialId: 'cred_a', body: {
      route: { projectId: 'p1', workspaceId: 'g1', runner: 'codex', explicitCredentialId: null },
      bindingId: 'cbd_1', runId: 'r1', purpose: { kind: 'run', daemonInstanceId: 'd1', runId: 'r1', agentId: 'codex' },
    } }]);
    expect(h.canceled).toEqual([{ id: 'r1', reason: 'credential_disabled' }]);
    expect((await h.revoker.recheck({ bindingId: 'cbd_2' })).canceled).toEqual(['r2']);
  });

  it('keeps a run whose grant still holds, and fails open when the hub cannot answer', async () => {
    const runs = [run('r1'), run('r2')];
    const h = harness(runs, (_id, body) => (body.runId === 'r1' ? { status: 200, body: { revoked: false } } : { status: 0, error: 'timeout' }));
    expect(await h.revoker.recheck()).toEqual({ checked: 2, canceled: [] });
    expect(h.canceled).toEqual([]);
  });

  it('an explicit pick is re-checked as an explicit route; runs without an actor are skipped', async () => {
    const explicit = run('r1', { credentialRoute: { ...run('x').credentialRoute!, layer: 'explicit', scope: null, bindingId: null } });
    const h = harness([explicit, run('r2', { actor: null })], () => ({ status: 200, body: { revoked: false } }));
    await h.revoker.recheck();
    expect(h.calls).toHaveLength(1);
    expect(h.calls[0]!.body).toMatchObject({ bindingId: null, route: { explicitCredentialId: 'cred_a' } });
  });
});

describe('revocation through the real run service', () => {
  it('a confirmed revocation cancels the run with cancelOrigin credential_revoked; other runs keep going', async () => {
    const { createChatRunService } = await import('../../src/runtimes/runs.js');
    const runs = createChatRunService({
      createSseResponse: () => ({ send: vi.fn(() => true), end: vi.fn(), cleanup: vi.fn() }),
      createSseErrorPayload: (code: string, message: string) => ({ error: { code, message } }),
      shutdownGraceMs: 10,
      ttlMs: 60_000,
    });
    const routed = runs.create({ projectId: 'p1', conversationId: 'c1', agentId: 'codex' });
    Object.assign(routed, { actor: actor('user-b'), credentialRoute: run('x').credentialRoute, workspaceScope: { projectId: 'p1', workspaceId: 'g1' } });
    const personal = runs.create({ projectId: 'p1', conversationId: 'c2', agentId: 'codex' });
    const revoker = createRunningCredentialRevoker({
      activeRuns: () => runs.list({ status: 'active' }) as RevocableRun[],
      hub: () => ({ revokedRunning: async () => ({ status: 200, body: { revoked: true, reason: 'binding_removed' } }) }) as unknown as HubCredentialsApi,
      cancel: async (target) => { await runs.cancel(target, 'credential_revoked'); },
      daemonInstanceId: 'd1',
    });
    expect((await revoker.recheck({ bindingId: 'cbd_1' })).canceled).toEqual([routed.id]);
    expect(routed.status).toBe('canceled');
    expect(runs.statusBody(routed).cancelOrigin).toBe('credential_revoked');
    expect(personal.status).not.toBe('canceled');
  });
});
