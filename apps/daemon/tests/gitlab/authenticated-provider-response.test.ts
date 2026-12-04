import { describe, expect, it, vi } from 'vitest';

import { sealRunActor } from '../../src/auth/principal.js';
import { createGitLabApi } from '../../src/services/gitlab/gitlab-api.js';
import { createTokenLeaseService, type GitLabLease } from '../../src/services/gitlab/token-lease.js';

const PROVIDER = 'https://gitlab.example.test';
const TOKEN = 'glpat-authenticated-response-boundary-secret';

function hangingResponse(prefix: string, onCancel: () => void): Response {
  const bytes = new TextEncoder().encode(prefix);
  return new Response(new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(bytes);
    },
    cancel() {
      onCancel();
    },
  }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

function chunkedResponse(
  chunks: Uint8Array[],
  onCancel: () => void,
  init: ResponseInit = { status: 200 },
): Response {
  return new Response(new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
    },
    cancel() {
      onCancel();
    },
  }), init);
}

describe('authenticated GitLab provider response bounds', () => {
  it('keeps the deadline active until the authenticated response body finishes and cancels a hanging body', async () => {
    let cancelled = false;
    const fetchImpl = vi.fn(async () => hangingResponse('{"id":42', () => { cancelled = true; }));
    const api = createGitLabApi({ gitlabUrl: () => PROVIDER, fetchImpl, timeoutMs: 20 });

    let failure: unknown;
    try {
      await api.project(TOKEN, 42);
    } catch (error) {
      failure = error;
    }
    expect(failure).toMatchObject({ code: 'GITLAB_UNAVAILABLE', status: 503 });
    expect(String((failure as Error).message)).not.toContain(TOKEN);
    expect(cancelled).toBe(true);
  });

  it('stops streaming ordinary authenticated JSON above 8 MiB and releases the leased token', async () => {
    let cancelled = false;
    const fetchImpl = vi.fn(async () => chunkedResponse([
      new Uint8Array(4 * 1024 * 1024),
      new Uint8Array(4 * 1024 * 1024),
      new Uint8Array(1),
    ], () => { cancelled = true; }));
    const api = createGitLabApi({ gitlabUrl: () => PROVIDER, fetchImpl });
    const actor = sealRunActor({
      hubUserId: 'user-1',
      hubUrl: 'https://hub.example.test',
      username: 'user-1',
      origin: 'principal',
      runtimeKey: 'odr_user-1',
      gitlab: { id: 42, username: 'user-1' },
    });
    const reveals: string[] = [];
    const leases = createTokenLeaseService({
      hub: {
        async reveal(runtimeKey) {
          reveals.push(runtimeKey);
          return {
            status: 200,
            body: {
              values: { GITLAB_ACCESS_TOKEN: TOKEN },
              unavailable: [],
              reasons: {},
              expiresAt: { GITLAB_ACCESS_TOKEN: new Date(Date.now() + 3_600_000).toISOString() },
            },
          };
        },
      },
      multiUser: true,
      daemonInstanceId: 'daemon-1',
      timeoutMs: 1_000,
      onSessionRevoked: () => {},
    });
    let held: GitLabLease | null = null;

    await expect(leases.withGitLabToken(actor, { operation: 'api' }, async (lease, retry) => {
      held = lease;
      return api.project(lease.token, 42, retry);
    })).rejects.toMatchObject({ code: 'GITLAB_UNAVAILABLE', status: 503 });

    expect(cancelled).toBe(true);
    expect(reveals).toEqual(['odr_user-1']);
    expect(held).toMatchObject({ token: '', expiresAt: 0 });
  });

  it('preserves one-time 401 re-leasing while the bounded reader scrubs and releases both tokens', async () => {
    const replacement = `${TOKEN}-replacement`;
    const authorizations: string[] = [];
    const fetchImpl = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const authorization = new Headers(init?.headers).get('authorization') ?? '';
      authorizations.push(authorization);
      return authorization === `Bearer ${TOKEN}`
        ? Response.json({ message: `credential ${TOKEN} was rejected` }, { status: 401 })
        : Response.json({ id: 42, path_with_namespace: 'group/project' });
    });
    const api = createGitLabApi({ gitlabUrl: () => PROVIDER, fetchImpl });
    const actor = sealRunActor({
      hubUserId: 'user-1',
      hubUrl: 'https://hub.example.test',
      username: 'user-1',
      origin: 'principal',
      runtimeKey: 'odr_user-1',
      gitlab: { id: 42, username: 'user-1' },
    });
    const revealed = [TOKEN, replacement];
    const held: GitLabLease[] = [];
    const leases = createTokenLeaseService({
      hub: {
        async reveal() {
          const token = revealed.shift();
          if (!token) throw new Error('unexpected extra reveal');
          return {
            status: 200,
            body: {
              values: { GITLAB_ACCESS_TOKEN: token },
              unavailable: [],
              reasons: {},
              expiresAt: { GITLAB_ACCESS_TOKEN: new Date(Date.now() + 3_600_000).toISOString() },
            },
          };
        },
      },
      multiUser: true,
      daemonInstanceId: 'daemon-1',
      timeoutMs: 1_000,
      onSessionRevoked: () => {},
      log: () => {},
    });

    const project = await leases.withGitLabToken(actor, { operation: 'api' }, async (lease, retry) => {
      held.push(lease);
      return api.project(lease.token, 42, retry);
    });

    expect(project).toMatchObject({ id: 42, path_with_namespace: 'group/project' });
    expect(authorizations).toEqual([`Bearer ${TOKEN}`, `Bearer ${replacement}`]);
    expect(held).toHaveLength(2);
    expect(held).toEqual([
      expect.objectContaining({ token: '', expiresAt: 0 }),
      expect.objectContaining({ token: '', expiresAt: 0 }),
    ]);
  });

  it('allows a repository blob envelope above the ordinary JSON cap', async () => {
    const content = 'A'.repeat(8 * 1024 * 1024);
    const body = new TextEncoder().encode(JSON.stringify({ size: 6 * 1024 * 1024, encoding: 'base64', content }));
    const fetchImpl = vi.fn(async () => new Response(body, {
      status: 200,
      headers: { 'content-type': 'application/json', 'content-length': String(body.byteLength) },
    }));
    const api = createGitLabApi({ gitlabUrl: () => PROVIDER, fetchImpl });

    const blob = await api.repositoryBlob(TOKEN, 42, 'a'.repeat(40));
    expect(blob.content).toHaveLength(content.length);
  });

  it('fails a declared repository blob above 40 MiB before buffering and cancels its body', async () => {
    let cancelled = false;
    const fetchImpl = vi.fn(async () => chunkedResponse([
      new TextEncoder().encode('{"size":1,"encoding":"base64","content":"YQ=="}'),
    ], () => { cancelled = true; }, {
      status: 200,
      headers: { 'content-length': String(40 * 1024 * 1024 + 1) },
    }));
    const api = createGitLabApi({ gitlabUrl: () => PROVIDER, fetchImpl });

    await expect(api.repositoryBlob(TOKEN, 42, 'b'.repeat(40))).rejects.toMatchObject({
      code: 'GITLAB_UNAVAILABLE',
      status: 503,
      httpStatus: 200,
    });
    expect(cancelled).toBe(true);
  });

  it('uses the smaller error-response cap even for the repository blob endpoint', async () => {
    let cancelled = false;
    const fetchImpl = vi.fn(async () => chunkedResponse([
      new Uint8Array(256 * 1024),
      new Uint8Array(1),
    ], () => { cancelled = true; }, { status: 500 }));
    const api = createGitLabApi({ gitlabUrl: () => PROVIDER, fetchImpl });

    await expect(api.repositoryBlob(TOKEN, 42, 'c'.repeat(40))).rejects.toMatchObject({
      code: 'GITLAB_UNAVAILABLE',
      status: 503,
      httpStatus: 500,
    });
    expect(cancelled).toBe(true);
  });
});
