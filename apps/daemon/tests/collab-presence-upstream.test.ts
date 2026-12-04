// Native Hub presence failures retain the upstream status without leaking
// transport internals. A project the authority persistently rejects (404/403)
// is an authorization failure, not an infrastructure outage.

import { afterEach, describe, expect, it, vi } from 'vitest';
import express from 'express';
import http from 'node:http';
import {
  buildWorkspacePermissions,
  type WorkspaceCollabContext,
} from '@open-design/contracts';
import { createCollabRuntime } from '../src/collab/runtime.js';
import type {
  CollabPresenceCloudClient,
  RegisterCollabPresenceRoutesDeps,
} from '../src/routes/collab-presence.js';
import { registerCollabPresenceRoutes } from '../src/routes/collab-presence.js';

let server: http.Server | null = null;

afterEach(async () => {
  if (server) {
    const toClose = server;
    server = null;
    await new Promise<void>((resolve) => toClose.close(() => resolve()));
  }
});

function teamContext(
  workspaceId = 'w1',
  workspaceMemberId = 'm1',
): WorkspaceCollabContext {
  return {
    workspaceId,
    workspaceName: `Workspace ${workspaceId}`,
    workspaceType: 'team',
    teamId: workspaceId,
    workspaceMemberId,
    role: 'member',
    gitlabAccessLevel: 30,
    memberStatus: 'active',
    lifecycleState: 'active',
    permissions: buildWorkspacePermissions({
      role: 'member',
      gitlabAccessLevel: 30 as const,
      lifecycleState: 'active',
    }),
  };
}

async function startPresenceServer(
  cloud: CollabPresenceCloudClient,
  options: {
    verifyWorkspaceRequest?: RegisterCollabPresenceRoutesDeps['verifyWorkspaceRequest'];
    presenceUpstreamCooldownMs?: number;
    presenceUpstreamNow?: () => number;
  } = {},
) {
  const app = express();
  app.use(express.json());
  registerCollabPresenceRoutes(app, {
    collab: createCollabRuntime(),
    cloud,
    cloudAuthorizesProjectPresence: () => true,
    ...(options.verifyWorkspaceRequest
      ? { verifyWorkspaceRequest: options.verifyWorkspaceRequest }
      : {}),
    ...(options.presenceUpstreamCooldownMs !== undefined
      ? { presenceUpstreamCooldownMs: options.presenceUpstreamCooldownMs }
      : {}),
    ...(options.presenceUpstreamNow
      ? { presenceUpstreamNow: options.presenceUpstreamNow }
      : {}),
  } as RegisterCollabPresenceRoutesDeps);
  server = http.createServer(app);
  await new Promise<void>((resolve) => server!.listen(0, resolve));
  const address = server.address();
  if (!address || typeof address === 'string') {
    throw new Error('server did not bind to a TCP port');
  }
  const base = `http://127.0.0.1:${address.port}`;
  return {
    async heartbeat(projectId = 'p1') {
      const response = await fetch(
        `${base}/api/projects/${projectId}/presence/heartbeat`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ memberId: 'm1' }),
        },
      );
      return {
        status: response.status,
        body: (await response.json()) as Record<string, unknown>,
      };
    },
  };
}

/** The exact failure shape a native Hub non-2xx request produces. */
function nativeHubFailure(upstreamStatus: number, code: string): Error {
  return new Error(
    'Native Hub presence heartbeat failed for p1'
      + `\nError: API request failed with status ${upstreamStatus}: ${code}`,
  );
}

describe('collab presence upstream error relay', () => {
  it('relays a persistent upstream 404 as 404 without leaking the spawned command line', async () => {
    const heartbeatPresence = vi
      .fn()
      .mockRejectedValue(nativeHubFailure(404, 'record not found'));
    const api = await startPresenceServer(
      {
        heartbeatPresence,
        listPresence: vi.fn(async () => []),
        leavePresence: vi.fn(async () => []),
      },
      {
        verifyWorkspaceRequest: async () => ({ ok: true, context: teamContext() }),
      },
    );

    const { status, body } = await api.heartbeat();

    expect(status).toBe(404);
    const serialized = JSON.stringify(body);
    expect(serialized).not.toContain('Command failed');
    expect(serialized).not.toContain('--client-id');
    expect(serialized).not.toContain('/opt/homebrew');
  });

  it('relays an upstream 403 rejection as 403 so the web client sees revoked authority', async () => {
    const heartbeatPresence = vi
      .fn()
      .mockRejectedValue(nativeHubFailure(403, 'presence denied'));
    const api = await startPresenceServer(
      {
        heartbeatPresence,
        listPresence: vi.fn(async () => []),
        leavePresence: vi.fn(async () => []),
      },
      {
        verifyWorkspaceRequest: async () => ({ ok: true, context: teamContext() }),
      },
    );

    const { status } = await api.heartbeat();

    expect(status).toBe(403);
  });

  it('keeps genuine infrastructure failures on 502', async () => {
    const heartbeatPresence = vi
      .fn()
      .mockRejectedValue(new Error('native Hub unavailable'));
    const api = await startPresenceServer(
      {
        heartbeatPresence,
        listPresence: vi.fn(async () => []),
        leavePresence: vi.fn(async () => []),
      },
      {
        verifyWorkspaceRequest: async () => ({ ok: true, context: teamContext() }),
      },
    );

    const { status, body } = await api.heartbeat();

    expect(status).toBe(502);
    expect(body.error).toBe('collab_presence_unavailable');
  });

  it('stops spawning the upstream transport for a project that keeps failing', async () => {
    let now = 1_000_000;
    const heartbeatPresence = vi
      .fn()
      .mockRejectedValue(nativeHubFailure(503, 'relay overloaded'));
    const api = await startPresenceServer(
      {
        heartbeatPresence,
        listPresence: vi.fn(async () => []),
        leavePresence: vi.fn(async () => []),
      },
      {
        verifyWorkspaceRequest: async () => ({ ok: true, context: teamContext() }),
        presenceUpstreamCooldownMs: 20_000,
        presenceUpstreamNow: () => now,
      },
    );

    // Two consecutive failures arm the negative cache…
    await api.heartbeat();
    await api.heartbeat();
    expect(heartbeatPresence).toHaveBeenCalledTimes(2);

    // …so within the cooldown window the daemon answers from the cached
    // classification without spawning another CLI process.
    const blocked = await api.heartbeat();
    expect(heartbeatPresence).toHaveBeenCalledTimes(2);
    expect(blocked.status).toBeGreaterThanOrEqual(500);

    // After the cooldown the upstream is probed again.
    now += 21_000;
    await api.heartbeat();
    expect(heartbeatPresence).toHaveBeenCalledTimes(3);
  });
});
