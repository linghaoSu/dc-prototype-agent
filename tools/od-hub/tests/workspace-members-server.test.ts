import { afterEach, describe, expect, it, vi } from 'vitest';

import { createHttpGitLabClient, GitLabHttpError, type GitLabClient } from '../src/server/gitlab.js';
import { WorkspaceMemberService } from '../src/server/workspace-member-service.js';
import { ALICE, loginViaHttp, startGitLabHub, type GitLabHubFixture } from './helpers/gitlab-hub.js';

describe('GitLab-native workspace members', () => {
  let fixture: GitLabHubFixture | null = null;

  afterEach(async () => {
    await fixture?.close();
    fixture = null;
  });

  async function start() {
    fixture = await startGitLabHub();
    fixture.gitlab.addUser({ id: 303, username: 'charlie', name: 'Charlie Example', email: 'charlie@example.test' });
    const login = await loginViaHttp(fixture, ALICE.id);
    return { fixture, login };
  }

  it('adds an existing GitLab username directly to the exact Group', async () => {
    const { fixture: fx, login } = await start();
    const response = await fetch(`${fx.hubUrl}/api/v1/workspaces/g1000/members`, {
      method: 'POST',
      headers: { authorization: `Bearer ${login.controlKey}`, 'content-type': 'application/json' },
      body: JSON.stringify({ target: { kind: 'username', username: '@charlie' }, accessRole: 'reporter' }),
    });

    expect(response.status).toBe(201);
    expect(await response.json()).toEqual({
      outcome: 'added',
      member: {
        gitlabUserId: 303,
        gitlabUsername: 'charlie',
        displayName: 'Charlie Example',
        accessRole: 'reporter',
        accessLevel: 20,
      },
    });
    expect(fx.gitlab.groups.get(1000)?.members[303]).toBe(20);
    const write = fx.gitlab.requests.find((request) => request.method === 'POST' && request.path === '/api/v4/groups/1000/members');
    expect(write?.auth).toMatch(/^Bearer /);

    const roster = await fetch(`${fx.hubUrl}/api/v1/collab/members`, {
      headers: {
        authorization: `Bearer ${login.controlKey}`,
        'x-design-loom-workspace-id': 'g1000',
      },
    });
    expect(roster.status).toBe(200);
    expect(await roster.json()).toMatchObject({
      members: expect.arrayContaining([
        expect.objectContaining({ displayName: 'Charlie Example', role: 'member' }),
      ]),
    });
    expect(await fx.store.getMembership('303', 'g1000')).toMatchObject({
      gitlabAccessLevel: 20,
      displayName: 'Charlie Example',
    });
  });

  it('attempts a direct subgroup membership even when no direct row exists', async () => {
    const requests: Array<{ method: string; path: string }> = [];
    const gitlab = createHttpGitLabClient({
      baseUrl: 'https://gitlab.example.test',
      clientId: 'test',
      fetch: vi.fn(async (input, init) => {
        const url = new URL(String(input));
        requests.push({ method: init?.method ?? 'GET', path: url.pathname });
        if (init?.method === 'GET' && url.pathname === '/api/v4/groups/1001/members/303') {
          return new Response(JSON.stringify({ message: '404 Not found' }), { status: 404 });
        }
        if (init?.method === 'POST' && url.pathname === '/api/v4/groups/1001/members') {
          return new Response(JSON.stringify({
            id: 303,
            username: 'charlie',
            name: 'Charlie Example',
            access_level: 30,
            state: 'active',
          }), { status: 201, headers: { 'content-type': 'application/json' } });
        }
        throw new Error(`unexpected request ${init?.method ?? 'GET'} ${url.pathname}`);
      }),
    });

    await expect(gitlab.grantGroupMember('operator-oauth', 1001, 303, 30)).resolves.toMatchObject({
      outcome: 'added',
      member: { id: 303, access_level: 30 },
    });
    expect(requests).toEqual([
      { method: 'GET', path: '/api/v4/groups/1001/members/303' },
      { method: 'POST', path: '/api/v4/groups/1001/members' },
    ]);
  });

  it('does not treat inherited membership as a successful direct invite after a conflict', async () => {
    const requests: Array<{ method: string; path: string }> = [];
    let directReads = 0;
    const gitlab = createHttpGitLabClient({
      baseUrl: 'https://gitlab.example.test',
      clientId: 'test',
      fetch: vi.fn(async (input, init) => {
        const url = new URL(String(input));
        const method = init?.method ?? 'GET';
        requests.push({ method, path: url.pathname });
        if (method === 'GET' && url.pathname === '/api/v4/groups/1001/members/303') {
          directReads += 1;
          return new Response(JSON.stringify({ message: '404 Not found' }), { status: 404 });
        }
        if (method === 'POST' && url.pathname === '/api/v4/groups/1001/members') {
          return new Response(JSON.stringify({ message: 'Member already exists' }), { status: 409 });
        }
        throw new Error(`unexpected request ${method} ${url.pathname}`);
      }),
    });

    await expect(gitlab.grantGroupMember('operator-oauth', 1001, 303, 30)).rejects.toMatchObject({
      status: 409,
    });
    expect(directReads).toBe(2);
    expect(requests).toEqual([
      { method: 'GET', path: '/api/v4/groups/1001/members/303' },
      { method: 'POST', path: '/api/v4/groups/1001/members' },
      { method: 'GET', path: '/api/v4/groups/1001/members/303' },
    ]);
    expect(requests.some((request) => request.path.includes('/members/all/'))).toBe(false);
  });

  it('sets an existing direct member to the exact requested role, including a reduction', async () => {
    const { fixture: fx, login } = await start();
    fx.gitlab.groups.get(1000)!.members[303] = 20;

    const grant = async (accessRole: string) => fetch(`${fx.hubUrl}/api/v1/workspaces/g1000/members`, {
      method: 'POST',
      headers: { authorization: `Bearer ${login.controlKey}`, 'content-type': 'application/json' },
      body: JSON.stringify({ target: { kind: 'username', username: 'charlie' }, accessRole }),
    });

    const raised = await grant('developer');
    expect(raised.status).toBe(200);
    expect(await raised.json()).toMatchObject({ outcome: 'updated', member: { accessRole: 'developer', accessLevel: 30 } });
    const lowered = await grant('reporter');
    expect(lowered.status).toBe(200);
    expect(await lowered.json()).toMatchObject({ outcome: 'updated', member: { accessRole: 'reporter', accessLevel: 20 } });
    expect(fx.gitlab.groups.get(1000)?.members[303]).toBe(20);
  });

  it('updates an existing Owner to the requested direct role', async () => {
    const { fixture: fx, login } = await start();
    fx.gitlab.groups.get(1000)!.members[303] = 50;

    const response = await fetch(`${fx.hubUrl}/api/v1/workspaces/g1000/members`, {
      method: 'POST',
      headers: { authorization: `Bearer ${login.controlKey}`, 'content-type': 'application/json' },
      body: JSON.stringify({ target: { kind: 'username', username: 'charlie' }, accessRole: 'reporter' }),
    });

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      outcome: 'updated',
      member: { accessRole: 'reporter', accessLevel: 20 },
    });
    expect(fx.gitlab.groups.get(1000)?.members[303]).toBe(20);
  });

  it('matches GitLab: only a Group Owner may manage members', async () => {
    const { fixture: fx, login } = await start();
    const response = await fetch(`${fx.hubUrl}/api/v1/workspaces/g2000/members`, {
      method: 'POST',
      headers: { authorization: `Bearer ${login.controlKey}`, 'content-type': 'application/json' },
      body: JSON.stringify({ target: { kind: 'username', username: 'charlie' }, accessRole: 'developer' }),
    });
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: 'workspace_forbidden' });
    expect(fx.gitlab.groups.get(2000)?.members[303]).toBeUndefined();
  });

  it('authorizes from the exact GitLab access level, not the coarse compatibility role', async () => {
    const { fixture: fx, login } = await start();
    expect((await fetch(`${fx.hubUrl}/api/v1/workspaces`, {
      headers: { authorization: `Bearer ${login.controlKey}` },
    })).status).toBe(200);
    const [workspace, actor, membership] = await Promise.all([
      fx.store.getWorkspace('g1000'),
      fx.store.getUser(String(ALICE.id)),
      fx.store.getMembership(String(ALICE.id), 'g1000'),
    ]);
    const service = new WorkspaceMemberService({
      gitlab: {} as GitLabClient,
      store: fx.store,
    });

    await expect(service.grant({
      accessToken: 'unused',
      workspace: workspace!,
      actor: actor!,
      actorMembership: { ...membership!, role: 'owner', gitlabAccessLevel: 40 },
      username: 'charlie',
      accessRole: 'developer',
    })).rejects.toMatchObject({ code: 'workspace_forbidden', status: 403 });
    expect(fx.gitlab.groups.get(1000)?.members[303]).toBeUndefined();
  });

  it('rejects email-style targets and unknown GitLab users without changing membership', async () => {
    const { fixture: fx, login } = await start();
    for (const [username, status, error] of [
      ['charlie@example.test', 400, 'invalid_member_target'],
      ['-charlie', 400, 'invalid_member_target'],
      ['missing-user', 404, 'gitlab_user_not_found'],
    ] as const) {
      const response = await fetch(`${fx.hubUrl}/api/v1/workspaces/g1000/members`, {
        method: 'POST',
        headers: { authorization: `Bearer ${login.controlKey}`, 'content-type': 'application/json' },
        body: JSON.stringify({ target: { kind: 'username', username }, accessRole: 'developer' }),
      });
      expect(response.status).toBe(status);
      expect(await response.json()).toEqual({ error });
    }
  });

  it('distinguishes a missing username from a missing Group during the member grant', async () => {
    const { fixture: fx, login } = await start();
    expect((await fetch(`${fx.hubUrl}/api/v1/workspaces`, {
      headers: { authorization: `Bearer ${login.controlKey}` },
    })).status).toBe(200);
    const [workspace, actor, membership] = await Promise.all([
      fx.store.getWorkspace('g1000'),
      fx.store.getUser(String(ALICE.id)),
      fx.store.getMembership(String(ALICE.id), 'g1000'),
    ]);
    const input = {
      accessToken: 'operator-oauth',
      workspace: workspace!,
      actor: actor!,
      actorMembership: membership!,
      username: 'charlie',
      accessRole: 'developer',
    } as const;

    const lookup404 = new WorkspaceMemberService({
      gitlab: {
        findUserByUsername: async () => {
          throw new GitLabHttpError(404, '/users?username=charlie');
        },
      } as unknown as GitLabClient,
      store: fx.store,
    });
    await expect(lookup404.grant(input)).rejects.toMatchObject({
      code: 'gitlab_user_not_found',
      status: 404,
    });

    const grant404 = new WorkspaceMemberService({
      gitlab: {
        findUserByUsername: async () => ({ id: 303, username: 'charlie', name: 'Charlie Example', state: 'active' }),
        grantGroupMember: async () => {
          throw new GitLabHttpError(404, '/groups/1000/members');
        },
      } as unknown as GitLabClient,
      store: fx.store,
    });
    await expect(grant404.grant(input)).rejects.toMatchObject({
      code: 'gitlab_group_not_found',
      status: 404,
    });
  });

  it('classifies a revoked GitLab OAuth session separately from Hub authentication', async () => {
    const { fixture: fx, login } = await start();
    expect((await fetch(`${fx.hubUrl}/api/v1/workspaces`, {
      headers: { authorization: `Bearer ${login.controlKey}` },
    })).status).toBe(200);
    const [workspace, actor, membership] = await Promise.all([
      fx.store.getWorkspace('g1000'),
      fx.store.getUser(String(ALICE.id)),
      fx.store.getMembership(String(ALICE.id), 'g1000'),
    ]);
    const service = new WorkspaceMemberService({
      gitlab: {
        findUserByUsername: async () => {
          throw new GitLabHttpError(401, '/users?username=charlie');
        },
      } as unknown as GitLabClient,
      store: fx.store,
    });

    await expect(service.grant({
      accessToken: 'revoked-oauth',
      workspace: workspace!,
      actor: actor!,
      actorMembership: membership!,
      username: 'charlie',
      accessRole: 'developer',
    })).rejects.toMatchObject({ code: 'gitlab_session_revoked', status: 401 });
    expect(fx.gitlab.groups.get(1000)?.members[303]).toBeUndefined();
  });

  it('maps a GitLab transport failure to a retryable service error', async () => {
    const { fixture: fx, login } = await start();
    expect((await fetch(`${fx.hubUrl}/api/v1/workspaces`, {
      headers: { authorization: `Bearer ${login.controlKey}` },
    })).status).toBe(200);
    const [workspace, actor, membership] = await Promise.all([
      fx.store.getWorkspace('g1000'),
      fx.store.getUser(String(ALICE.id)),
      fx.store.getMembership(String(ALICE.id), 'g1000'),
    ]);
    const service = new WorkspaceMemberService({
      gitlab: {
        findUserByUsername: async () => {
          throw new TypeError('network unavailable');
        },
      } as unknown as GitLabClient,
      store: fx.store,
    });

    await expect(service.grant({
      accessToken: 'operator-oauth',
      workspace: workspace!,
      actor: actor!,
      actorMembership: membership!,
      username: 'charlie',
      accessRole: 'developer',
    })).rejects.toMatchObject({ code: 'gitlab_unavailable', status: 503 });
  });

  it('returns a stable client error when GitLab rejects the exact role update', async () => {
    const { fixture: fx, login } = await start();
    expect((await fetch(`${fx.hubUrl}/api/v1/workspaces`, {
      headers: { authorization: `Bearer ${login.controlKey}` },
    })).status).toBe(200);
    const [workspace, actor, membership] = await Promise.all([
      fx.store.getWorkspace('g1000'),
      fx.store.getUser(String(ALICE.id)),
      fx.store.getMembership(String(ALICE.id), 'g1000'),
    ]);
    const service = new WorkspaceMemberService({
      gitlab: {
        findUserByUsername: async () => ({ id: 303, username: 'charlie', name: 'Charlie Example', state: 'active' }),
        grantGroupMember: async () => {
          throw new GitLabHttpError(400, '/groups/1000/members/303');
        },
      } as unknown as GitLabClient,
      store: fx.store,
    });

    await expect(service.grant({
      accessToken: 'operator-oauth',
      workspace: workspace!,
      actor: actor!,
      actorMembership: membership!,
      username: 'charlie',
      accessRole: 'reporter',
    })).rejects.toMatchObject({
      code: 'gitlab_member_update_rejected',
      status: 400,
    });
  });
});
