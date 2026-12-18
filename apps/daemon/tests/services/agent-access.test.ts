import { describe, expect, it, vi } from 'vitest';

import {
  agentNotConnectedDetails,
  computeAgentAccess,
  computeLocalAgentAccess,
  createAgentAccessService,
  selectRunAgent,
  type AgentAccessFacts,
} from '../../src/services/agent-access.js';

const none: AgentAccessFacts = { secretNames: [], credentialFiles: [], routes: {}, enforce: false, loginHealth: [], complete: true };
const stateOf = (facts: AgentAccessFacts) => Object.fromEntries(computeAgentAccess(facts).agents.map((a) => [a.agent, [a.state, a.via]]));

describe('agent access (docs/next/agent-access.md step 3)', () => {
  it('lists exactly Codex, Claude, Cursor and Antigravity, none usable without credentials', () => {
    const access = computeAgentAccess(none);
    expect(access.agents.map((a) => a.agent)).toEqual(['codex', 'claude', 'cursor-agent', 'antigravity']);
    expect(access.agents.every((a) => a.state === 'not_connected' && a.via.length === 0 && a.interactiveLogin)).toBe(true);
    expect(access).toMatchObject({ usable: false, complete: true });
  });

  it('connects an agent by its own API key, login file, provider route or a shared binding', () => {
    expect(stateOf({ ...none, secretNames: ['CURSOR_API_KEY'] })['cursor-agent']).toEqual(['connected', ['api_key']]);
    expect(stateOf({ ...none, secretNames: ['OPENAI_API_KEY'] }).codex).toEqual(['connected', ['api_key']]);
    expect(stateOf({ ...none, credentialFiles: [{ agent: 'claude', method: 'oauth_file', disabledReason: null, fingerprintTail: 'ab12' }] }).claude).toEqual(['connected', ['login']]);
    expect(stateOf({ ...none, routes: { codex: { kind: 'custom-provider', shared: false } } }).codex).toEqual(['connected', ['provider']]);
    expect(stateOf({ ...none, routes: { claude: { kind: 'native-api-key', shared: true } } }).claude).toEqual(['connected', ['shared']]);
    // A login file the hub disabled does not connect anything.
    expect(stateOf({ ...none, credentialFiles: [{ agent: 'codex', method: 'oauth_file', disabledReason: 'owner_blocked', fingerprintTail: 'ab12' }] }).codex).toEqual(['not_connected', []]);
    expect(computeAgentAccess({ ...none, secretNames: ['ANTHROPIC_API_KEY'] }).usable).toBe(true);
  });

  it('enforce mode counts routed credentials only', () => {
    expect(stateOf({ ...none, enforce: true, secretNames: ['OPENAI_API_KEY'] }).codex).toEqual(['not_connected', []]);
    expect(stateOf({ ...none, enforce: true, routes: { codex: { kind: 'native-login-json', shared: false } } }).codex).toEqual(['connected', ['login']]);
  });

  it('a refused credential route never falls through to personal keys and is left to the route at run start', () => {
    const noBinding = { refused: 'no_binding' as const, hintKey: 'credentialRoute.hint.noBinding' };
    // enforce, no binding: not connected, with the route's reason and hint.
    const enforced = computeAgentAccess({ ...none, enforce: true, secretNames: ['ANTHROPIC_API_KEY'], routes: { claude: noBinding } });
    expect(enforced.agents.find((a) => a.agent === 'claude')).toMatchObject({ state: 'not_connected', via: [], routeRefusal: { reason: 'no_binding', hintKey: 'credentialRoute.hint.noBinding' } });
    expect(enforced.usable).toBe(false);
    // The run is not refused with 424: the route reports BLOCKED_CREDENTIAL_SCOPE:no_binding itself.
    expect(selectRunAgent(enforced, { requested: 'claude', explicit: true })).toBe('claude');
    expect(selectRunAgent(enforced, { requested: null, explicit: false, preferred: 'codex' })).toBe('claude');
    // prefer, no binding: the personal key is the fallback.
    expect(stateOf({ ...none, secretNames: ['ANTHROPIC_API_KEY'], routes: { claude: noBinding } }).claude).toEqual(['connected', ['api_key']]);
    // prefer, a refused binding: no fallback to the personal key.
    const refused = computeAgentAccess({ ...none, secretNames: ['ANTHROPIC_API_KEY'], routes: { claude: { refused: 'actor_not_member', hintKey: 'credentialRoute.hint.actorNotMember' } } });
    expect(refused.agents.find((a) => a.agent === 'claude')).toMatchObject({ state: 'not_connected', routeRefusal: { reason: 'actor_not_member' } });
    // A connected agent still wins for a default.
    expect(selectRunAgent(computeAgentAccess({ ...none, enforce: true, routes: { claude: noBinding, codex: { kind: 'native-api-key', shared: true } } }), { requested: null, explicit: false })).toBe('codex');
    // No route refusal and nothing connected: 424 as before.
    expect(() => selectRunAgent(computeAgentAccess(none), { requested: 'claude', explicit: true })).toThrow(/not connected/);
  });

  it('reports login_expired for the login a run saw refused, until the login changes', () => {
    const file = { agent: 'codex' as const, method: 'oauth_file' as const, disabledReason: null, fingerprintTail: 'ab12' };
    const expired = computeAgentAccess({ ...none, credentialFiles: [file], loginHealth: [{ agent: 'codex', reason: 'LOGIN_EXPIRED', fingerprintTail: 'ab12' }] });
    expect(expired.agents[0]).toMatchObject({ agent: 'codex', state: 'login_expired', via: [], loginProblem: 'LOGIN_EXPIRED' });
    expect(expired.usable).toBe(false);
    // A re-pushed login has another fingerprint: connected again.
    expect(stateOf({ ...none, credentialFiles: [{ ...file, fingerprintTail: 'cd34' }], loginHealth: [{ agent: 'codex', reason: 'LOGIN_EXPIRED', fingerprintTail: 'ab12' }] }).codex).toEqual(['connected', ['login']]);
    // An API key still works while the login is dead.
    expect(stateOf({ ...none, secretNames: ['CODEX_API_KEY'], credentialFiles: [file], loginHealth: [{ agent: 'codex', reason: 'LOGIN_INVALID', fingerprintTail: 'ab12' }] }).codex).toEqual(['connected', ['api_key']]);
  });

  it('single-user: an installed CLI is connected (its sign-in is checked when the run starts)', () => {
    const access = computeLocalAgentAccess([
      { id: 'codex', available: true, authStatus: 'ok' },
      { id: 'claude', available: true, authStatus: 'missing' },
      { id: 'cursor-agent', available: false },
      { id: 'antigravity', available: true, authStatus: 'ok' },
    ]);
    expect(access.agents.map((a) => a.state)).toEqual(['connected', 'connected', 'not_connected', 'connected']);
    expect(access.usable).toBe(true);
  });

  it('reads names-only hub facts and caches the run-start gate per user', async () => {
    const settings = vi.fn(async () => ({ status: 200, body: { secrets: [{ name: 'CURSOR_API_KEY', tail: 'zz' }], credentialFiles: [] } }));
    const preview = vi.fn(async () => ({ result: { status: 200 }, route: { ok: false } }));
    let clock = 1_000;
    const service = createAgentAccessService({
      multiUser: true,
      credentialRouter: { mode: 'prefer', preview } as never,
      loginHealth: () => null,
      detectLocal: async () => [],
      now: () => clock,
    });
    const target = { hubUserId: 'u1', controlKey: 'odc_x', hub: { settings }, onUnauthorized: vi.fn() } as never;
    const access = await service.gate(target);
    expect(access).toMatchObject({ usable: true, complete: true });
    expect(access!.agents.find((a) => a.agent === 'cursor-agent')).toMatchObject({ state: 'connected', via: ['api_key'] });
    await service.gate(target);
    expect(settings).toHaveBeenCalledTimes(1);
    clock += 60_000;
    await service.gate(target);
    expect(settings).toHaveBeenCalledTimes(2);
    expect(preview).toHaveBeenCalledWith('odc_x', 'codex', { projectId: null, workspaceId: null });
  });

  it('a team (workspace) binding alone makes an agent usable for a project in that workspace', async () => {
    // The hub layers project and workspace bindings only when the workspace is
    // named; the caller resolves it from the project.
    const settings = vi.fn(async () => ({ status: 200, body: { secrets: [], credentialFiles: [] } }));
    const preview = vi.fn(async (_key: string, agent: string, scope: { projectId: string | null; workspaceId: string | null }) => (
      agent === 'claude' && scope.workspaceId === 'g1000'
        ? { result: { status: 200 }, route: { ok: true, credential: { kind: 'native-api-key', ownerHubUserId: 'u-lead' } } }
        : { result: { status: 200 }, route: { ok: false } }
    ));
    const service = createAgentAccessService({ multiUser: true, credentialRouter: { mode: 'enforce', preview } as never, loginHealth: () => null, detectLocal: async () => [] });
    const target = { hubUserId: 'u1', controlKey: 'odc_x', hub: { settings }, onUnauthorized: vi.fn() } as never;
    const teamProject = await service.gate(target, { projectId: 'p1', workspaceId: 'g1000' });
    expect(preview).toHaveBeenCalledWith('odc_x', 'claude', { projectId: 'p1', workspaceId: 'g1000' });
    expect(teamProject).toMatchObject({ usable: true });
    expect(teamProject!.agents.find((a) => a.agent === 'claude')).toMatchObject({ state: 'connected', via: ['shared'] });
    // Without the workspace the same user has nothing (enforce: no personal fallback).
    expect(await service.gate(target, { projectId: 'p1', workspaceId: null })).toMatchObject({ usable: false });
  });

  it('marks the answer incomplete when the hub does not answer (the gate must not block then)', async () => {
    const service = createAgentAccessService({
      multiUser: true,
      credentialRouter: null,
      loginHealth: () => null,
      detectLocal: async () => [],
    });
    const target = { hubUserId: 'u1', controlKey: 'odc_x', hub: { settings: async () => ({ status: 503, body: null }) }, onUnauthorized: vi.fn() } as never;
    expect(await service.forTarget(target)).toMatchObject({ usable: false, complete: false });
  });

  it('describes the 424 refusal for the client', () => {
    const details = agentNotConnectedDetails(computeAgentAccess(none), 'codex');
    expect(details).toMatchObject({ agent: 'codex', integratePath: '/settings/agents' });
    expect(details.agents).toHaveLength(4);
  });
});
