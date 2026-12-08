import http from 'node:http';
import express from 'express';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { HubClient, HubHttpResult } from '../../src/auth/hub-client.js';
import type { HubTargetOutcome } from '../../src/auth/hub-target.js';
import { registerFeishuSpacesRoutes } from '../../src/routes/feishu-spaces.js';

const CONTROL = 'odc_' + 'a'.repeat(40);
const servers: http.Server[] = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => new Promise<void>((resolve) => s.close(() => resolve()))));
});

async function startHarness(respond: (req: { method: string; path: string; body?: Record<string, unknown> }) => HubHttpResult) {
  const hubCalls: Array<{ method: string; path: string; body?: Record<string, unknown> }> = [];
  const hub = { hubUrl: 'https://hub.test' } as unknown as HubClient;
  (hub as { feishu?: HubClient['feishu'] }).feishu = async (_key, req) => {
    hubCalls.push({ method: req.method, path: req.path, ...(req.body ? { body: req.body } : {}) });
    return respond({ method: req.method, path: req.path, ...(req.body ? { body: req.body } : {}) });
  };
  const hubTargetFor = (): HubTargetOutcome => ({
    ok: true,
    principal: { via: 'cookie', sessionId: 'sess-1' },
    target: { hub, controlKey: CONTROL, hubUserId: 'u1', onUnauthorized: vi.fn(), onSelfRevoked: vi.fn() },
  });

  const app = express();
  registerFeishuSpacesRoutes(app, {
    multiUser: true,
    hubTargetFor,
    clearSessionCookie: vi.fn(),
  });
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  servers.push(server);
  const { port } = server.address() as { port: number };
  return { baseUrl: `http://127.0.0.1:${port}`, hubCalls };
}

describe('feishu spaces routes', () => {
  it('accepts opaque Feishu pageToken cursors containing +, /, =, ., : and rejects whitespace', async () => {
    const { baseUrl, hubCalls } = await startHarness((req) => {
      if (req.path === '/docs/spaces') return { status: 200, body: { items: [], pageToken: null } };
      return { status: 200, body: { items: [], pageToken: null } };
    });

    const cursor = 'eyJvZmZzZXQiOjEwLCJ0b2tlbiI6ImFiYytkZWYvMTIzLjQ1Njo3ODkifQ==';
    const spacesRes = await fetch(`${baseUrl}/api/user/feishu/spaces?pageToken=${encodeURIComponent(cursor)}`);
    expect(spacesRes.status).toBe(200);
    expect(hubCalls[0]).toEqual({ method: 'POST', path: '/docs/spaces', body: { pageToken: cursor } });

    const nodesRes = await fetch(`${baseUrl}/api/user/feishu/spaces/space_1/nodes?pageToken=${encodeURIComponent(cursor)}`);
    expect(nodesRes.status).toBe(200);
    expect(hubCalls[1]).toEqual({ method: 'POST', path: '/docs/nodes', body: { spaceId: 'space_1', pageToken: cursor } });

    const badRes = await fetch(`${baseUrl}/api/user/feishu/spaces/space_1/nodes?pageToken=${encodeURIComponent('bad token')}`);
    expect(badRes.status).toBe(400);
    expect(await badRes.json()).toMatchObject({ error: { code: 'VALIDATION_FAILED', message: 'invalid pageToken' } });
  });
});
