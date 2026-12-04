// F14e T-presence-a — the heartbeat body's `ref`/`mode` travel to the hub
// verbatim (Hub compatibility args `--ref`/`--mode`), the daemon tracker keeps them on
// the member, `GET /presence` echoes both, and a heartbeat that only changes
// `ref` is a new roster state. Grammar/mode normalization is the hub's job
// (tools/od-hub presence-ref.test.ts); the daemon never rejects a value.
import http from 'node:http';
import express from 'express';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CollabPresenceMember } from '@open-design/contracts';

import { CollabPresenceTracker } from '../../src/collab/presence-tracker.js';
import { createCollabRuntime } from '../../src/collab/runtime.js';
import { createNativeHubCollabClient } from '../../src/collab/native-hub-collab-client.js';
import {
  createCollabPresenceCloudClient,
  registerCollabPresenceRoutes,
  type CollabPresenceCloudTransport,
} from '../../src/routes/collab-presence.js';

let server: http.Server | null = null;
afterEach(async () => {
  if (server) { const s = server; server = null; await new Promise<void>((r) => s.close(() => r())); }
});

async function start(cloud?: CollabPresenceCloudTransport) {
  const app = express();
  app.use(express.json());
  registerCollabPresenceRoutes(app, {
    collab: createCollabRuntime(),
    ...(cloud ? { cloud: createCollabPresenceCloudClient(cloud, () => 'w1')! } : {}),
  });
  server = http.createServer(app);
  await new Promise<void>((r) => server!.listen(0, r));
  const { port } = server.address() as { port: number };
  return async (route: string, body?: unknown) => {
    const res = await fetch(`http://127.0.0.1:${port}${route}`, body === undefined ? {} : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    return { status: res.status, body: (await res.json()) as { present: CollabPresenceMember[] } };
  };
}

describe('presence ref/mode (T-presence-a)', () => {
  it('local tracker: heartbeat stores ref/mode on the member; GET echoes both; a ref-only change replaces the entry', async () => {
    const call = await start();
    const first = await call('/api/projects/p1/presence/heartbeat', { memberId: 'm1', name: 'Mei', ref: 'od/42-mei/main', mode: 'editing' });
    expect(first.status).toBe(200);
    expect(first.body.present).toEqual([{ memberId: 'm1', name: 'Mei', ref: 'od/42-mei/main', mode: 'editing' }]);
    const listed = await call('/api/projects/p1/presence');
    expect(listed.body.present[0]).toMatchObject({ ref: 'od/42-mei/main', mode: 'editing' });
    const moved = await call('/api/projects/p1/presence/heartbeat', { memberId: 'm1', name: 'Mei', ref: 'main', mode: 'viewing' });
    expect(moved.body.present).toEqual([{ memberId: 'm1', name: 'Mei', ref: 'main', mode: 'viewing' }]);
    // Absent fields stay absent (single-user clients are byte-identical).
    const bare = await call('/api/projects/p1/presence/heartbeat', { memberId: 'm2' });
    const m2 = bare.body.present.find((m) => m.memberId === 'm2')!;
    expect('ref' in m2).toBe(false);
    expect('mode' in m2).toBe(false);
    // `ref: null` is forwarded as null (unknown line), not dropped.
    const unknown = await call('/api/projects/p1/presence/heartbeat', { memberId: 'm3', ref: null });
    expect(unknown.body.present.find((m) => m.memberId === 'm3')).toEqual({ memberId: 'm3', ref: null });
  });

  it('cloud transport receives ref/mode verbatim and the roster relays what the hub returned', async () => {
    const seen: Array<Record<string, unknown>> = [];
    const cloud: CollabPresenceCloudTransport = {
      heartbeatPresence: async (_p, input) => { seen.push({ ...input }); return [{ memberId: input.member.memberId, ref: input.ref ?? null, ...(input.mode ? { mode: input.mode } : {}) }]; },
      listPresence: async () => [{ memberId: 'm1', ref: 'main', mode: 'running' }],
      leavePresence: async () => [],
    };
    const call = await start(cloud);
    const hb = await call('/api/projects/p1/presence/heartbeat', { memberId: 'm1', ref: 'od/42-mei/main', mode: 'editing' });
    expect(hb.status).toBe(200);
    expect(seen[0]).toMatchObject({ ref: 'od/42-mei/main', mode: 'editing' });
    expect(hb.body.present[0]).toMatchObject({ ref: 'od/42-mei/main', mode: 'editing' });
    // Garbage is forwarded, not filtered: the hub decides (null / dropped).
    await call('/api/projects/p1/presence/heartbeat', { memberId: 'm1', ref: '../x', mode: 'dancing' });
    expect(seen[1]).toMatchObject({ ref: '../x', mode: 'dancing' });
    // GET answers from the published heartbeat roster (fresh cache) and keeps the fields.
    const listed = await call('/api/projects/p1/presence');
    expect(listed.body.present[0]).toMatchObject({ memberId: 'm1', ref: '../x', mode: 'dancing' });
  });

  it('Hub compatibility grammar carries --ref and --mode only when set', async () => {
    const run = vi.fn<(args: string[], workspaceId?: string) => Promise<string>>(async () => JSON.stringify({ viewers: [{ memberId: 'm1', displayName: 'Mei', ref: 'od/42-mei/main', mode: 'editing', heartbeatAt: 'x' }] }));
    const client = createNativeHubCollabClient({ run });
    const out = await client.heartbeatPresence('p1', { member: { memberId: 'm1' }, ref: 'od/42-mei/main', mode: 'editing' }, 'w1');
    const argv = run.mock.calls[0]![0] as string[];
    expect(argv.slice(argv.indexOf('--ref'), argv.indexOf('--ref') + 4)).toEqual(['--ref', 'od/42-mei/main', '--mode', 'editing']);
    expect(out[0]).toMatchObject({ memberId: 'm1', name: 'Mei', ref: 'od/42-mei/main', mode: 'editing' });
    await client.heartbeatPresence('p1', { member: { memberId: 'm1' } }, 'w1');
    const bare = run.mock.calls[1]![0] as string[];
    expect(bare).not.toContain('--ref');
    expect(bare).not.toContain('--mode');
    // `ref: null` → `--ref ""` so the hub records "unknown line" rather than keeping a stale one.
    await client.heartbeatPresence('p1', { member: { memberId: 'm1' }, ref: null }, 'w1');
    const nulled = run.mock.calls[2]![0] as string[];
    expect(nulled.slice(nulled.indexOf('--ref'), nulled.indexOf('--ref') + 2)).toEqual(['--ref', '']);
  });

  it('the in-process tracker exposes ref/mode on present()', () => {
    const tracker = new CollabPresenceTracker({ now: () => 1 });
    tracker.heartbeat('p1', { memberId: 'm1', ref: 'main', mode: 'viewing' });
    expect(tracker.present('p1')).toEqual([{ memberId: 'm1', ref: 'main', mode: 'viewing' }]);
  });
});
