// #27 G2 §3.2 — run-start pre-resolution: the references in the user's own
// message are resolved AS the run's actor before the agent starts, and become
// three-state facts (readable / unreadable / ambiguous) for the prompt. The
// gate (on, multi-user, GitLab identity, a CLI agent that can run `od`) decides
// whether the capability is rendered at all.

import { describe, expect, it } from 'vitest';

import { sealRunActor, type RunActor } from '../../../src/auth/principal.js';
import { AgentGitLabReadError, createAgentGitLabRead, type AgentGitLabRead, type AgentReadContext } from '../../../src/services/gitlab/agent-read/index.js';
import { agentGitLabReadPromptContext } from '../../../src/services/gitlab/agent-read/prompt-context.js';

const GITLAB = 'https://gitlab.example.test';
const SHA = '1a2b3c4d5e6f'.padEnd(40, '0');

function actor(gitlab = true): RunActor {
  return sealRunActor({ hubUserId: 'alice', hubUrl: 'https://hub.example.test', username: 'alice', origin: 'principal', runtimeKey: 'odr_alice', ...(gitlab ? { gitlab: { id: 101, username: 'alice' } } : {}) });
}

type FakeService = Pick<AgentGitLabRead, 'status' | 'resolve'> & { calls: Array<{ ctx: AgentReadContext; reference: string }> };

/** `status` mirrors the seam's gate: off → unavailable; multi-user needs an actor. */
function service(mode: 'on' | 'off' = 'on', multiUser = true): FakeService {
  const calls: Array<{ ctx: AgentReadContext; reference: string }> = [];
  const repo = (id: number, path: string) => ({ repositoryId: id, pathWithNamespace: path, webUrl: `${GITLAB}/${path}`, defaultBranch: 'main', visibility: 'private' as const, archived: false, isOwnProject: false });
  return {
    calls,
    status: (a: RunActor | null) => ({ available: mode === 'on' && (!multiUser || a !== null), code: null, multiUser, host: 'gitlab.example.test' }),
    async resolve(ctx: AgentReadContext, reference: string) {
      calls.push({ ctx, reference });
      if (reference.includes('secret')) throw new AgentGitLabReadError('GITLAB_REPO_UNAVAILABLE', 404, 'no');
      if (reference.includes('infery') && reference.startsWith('…')) throw new AgentGitLabReadError('GITLAB_REF_AMBIGUOUS', 409, 'amb', { candidates: [repo(1, 'a/infery'), repo(2, 'b/infery')] });
      if (reference.includes('elsewhere')) throw new AgentGitLabReadError('GITLAB_HOST_NOT_CONFIGURED', 400, 'host');
      if (reference.includes('down')) throw new AgentGitLabReadError('GITLAB_UNAVAILABLE', 503, 'down', { retryable: true });
      return { repository: { ...repo(4217, 'fe-engineering/infery-ui'), isOwnProject: ctx.ownRepositoryId === 4217 }, ref: 'main', sha: SHA, target: { kind: 'repository' }, resolvedBy: 'url' };
    },
  } as FakeService;
}

const base = { gitlabUrl: GITLAB, multiUser: true, runId: 'run-1', projectId: 'od-p', ownRepository: null, executionProfile: 'filesystem' as const };

describe('agentGitLabReadPromptContext (§3.2 / §3.3 gate)', () => {
  it('resolves the user\'s references as the run actor into readable / unreadable / ambiguous facts', async () => {
    const svc = service();
    const ctx = await agentGitLabReadPromptContext({
      ...base,
      service: svc,
      actor: actor(),
      userText: '参考 https://gitlab.example.test/fe-engineering/infery-ui 和 …-engineering/infery-ui，还有 https://gitlab.example.test/x/secret-app 与 https://gitlab.example.test/x/down',
    });
    expect(ctx).toEqual({
      available: true,
      gitlabHost: 'gitlab.example.test',
      ownRepository: null,
      referencedRepositories: [
        { reference: 'https://gitlab.example.test/fe-engineering/infery-ui', state: 'readable', repository: 'fe-engineering/infery-ui', ref: 'main', sha: SHA, isOwnProject: false },
        { reference: '…-engineering/infery-ui', state: 'ambiguous', candidates: ['a/infery', 'b/infery'] },
        { reference: 'https://gitlab.example.test/x/secret-app', state: 'unreadable' },
      ],
    });
    expect(svc.calls.map((c) => c.ctx)).toEqual(Array(4).fill({ actor: expect.objectContaining({ hubUserId: 'alice' }), runId: 'run-1', projectId: 'od-p', ownRepositoryId: null, preResolution: true }));
  });

  it('names the project\'s own repository', async () => {
    const ctx = await agentGitLabReadPromptContext({ ...base, service: service(), actor: actor(), userText: 'https://gitlab.example.test/fe-engineering/infery-ui', ownRepository: { id: 4217, pathWithNamespace: 'fe-engineering/infery-ui' } });
    expect(ctx?.ownRepository).toBe('fe-engineering/infery-ui');
    expect(ctx?.referencedRepositories[0]).toMatchObject({ isOwnProject: true });
  });

  it('renders nothing when off, single-user unconfigured, without a GitLab identity or instance, or for an agent that cannot run od', async () => {
    const text = 'https://gitlab.example.test/a/b';
    for (const [label, input] of [
      ['off', { service: service('off'), actor: actor() }],
      ['single-user, not configured', { service: service('off', false), actor: null, multiUser: false }],
      ['no gitlab identity', { service: service(), actor: actor(false) }],
      ['no actor', { service: service(), actor: null }],
      ['no instance', { service: service(), actor: actor(), gitlabUrl: null }],
      ['text artifact agent', { service: service(), actor: actor(), executionProfile: 'text_artifact' as const }],
    ] as const) {
      const svc = input.service;
      expect(await agentGitLabReadPromptContext({ ...base, userText: text, ...input }), label).toBeNull();
      expect(svc.calls, label).toEqual([]);
    }
  });

  it('a foreign-instance answer is no fact (never "your account cannot read it")', async () => {
    const ctx = await agentGitLabReadPromptContext({ ...base, service: service(), actor: actor(), userText: 'https://gitlab.example.test/x/elsewhere' });
    expect(ctx?.referencedRepositories).toEqual([]);
  });

  it('starts no new lease once the budget has passed', async () => {
    const svc = service();
    const inner = svc.resolve;
    svc.resolve = async (ctx, reference) => { await new Promise((r) => setTimeout(r, 80)); return inner(ctx, reference); };
    await agentGitLabReadPromptContext({ ...base, service: svc, actor: actor(), userText: 'https://gitlab.example.test/a/b https://gitlab.example.test/c/d https://gitlab.example.test/e/f', timeoutMs: 50 });
    await new Promise((r) => setTimeout(r, 300));
    expect(svc.calls.map((c) => c.reference)).toEqual(['https://gitlab.example.test/a/b']);
  });

  it('G3 single-user: a configured local source renders the capability and resolves without a hub actor', async () => {
    const real = createAgentGitLabRead({
      mode: 'on',
      multiUser: false,
      lease: { withGitLabToken: async () => { throw new Error('no lease in this test'); } } as never,
      local: { configured: () => ({ url: GITLAB, source: 'glab' }) } as never,
      api: {} as never,
      gitlabUrl: () => GITLAB,
    });
    const ctx = await agentGitLabReadPromptContext({ ...base, multiUser: false, service: real, actor: null, runId: 'run-1', userText: 'build it' });
    expect(ctx).toEqual({ available: true, gitlabHost: 'gitlab.example.test', ownRepository: null, referencedRepositories: [] });
    const svc = service('on', false);
    const facts = await agentGitLabReadPromptContext({ ...base, multiUser: false, service: svc, actor: null, userText: 'https://gitlab.example.test/fe-engineering/infery-ui' });
    expect(facts?.referencedRepositories).toEqual([expect.objectContaining({ state: 'readable', repository: 'fe-engineering/infery-ui' })]);
    const unconfigured = createAgentGitLabRead({ mode: 'on', multiUser: false, lease: {} as never, local: { configured: () => null } as never, api: {} as never, gitlabUrl: () => null });
    expect(await agentGitLabReadPromptContext({ ...base, multiUser: false, service: unconfigured, actor: null, gitlabUrl: null, userText: 'x' })).toBeNull();
  });

  it('a GitLab that hangs never holds the run start past the budget', async () => {
    const svc = service();
    svc.resolve = () => new Promise(() => {});
    const started = Date.now();
    const ctx = await agentGitLabReadPromptContext({ ...base, service: svc, actor: actor(), userText: 'https://gitlab.example.test/a/b', timeoutMs: 50 });
    expect(Date.now() - started).toBeLessThan(1000);
    expect(ctx).toEqual({ available: true, gitlabHost: 'gitlab.example.test', ownRepository: null, referencedRepositories: [] });
  });
});
