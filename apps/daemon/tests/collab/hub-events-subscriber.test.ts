import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  parseHubWorkspaceDirectoryEvent,
  parseHubWorkspaceEvent,
  startHubEventsSubscriber,
  type HubEventsSubscriber,
} from '../../src/collab/hub-events-subscriber.js';

function sseResponse(frames: string[], opts: { holdOpen?: boolean } = {}) {
  const encoder = new TextEncoder();
  let started = false;
  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (!started) {
        started = true;
        for (const frame of frames) controller.enqueue(encoder.encode(frame));
        if (!opts.holdOpen) controller.close();
        return;
      }
      if (!opts.holdOpen) controller.close();
      // holdOpen: never enqueue again — simulates a silent zombie stream.
      await new Promise(() => undefined);
    },
  });
  return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

function abortableSseResponse(
  frames: string[],
  signal: AbortSignal | null | undefined,
  onAbort: () => void,
) {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const frame of frames) controller.enqueue(encoder.encode(frame));
      const abort = () => {
        onAbort();
        controller.close();
      };
      if (signal?.aborted) abort();
      else signal?.addEventListener('abort', abort, { once: true });
    },
  });
  return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

const READY = 'event: ready\ndata: {"workspaceId":"w1"}\n\n';
const HEARTBEAT = 'event: heartbeat\ndata: {}\n\n';
const COMMENT_EVENT =
  'event: workspace-event\ndata: {"type":"comment-changed","workspaceId":"w1","projectId":"p1","seq":7}\n\n';

let subscriber: HubEventsSubscriber | null = null;

afterEach(() => {
  subscriber?.stop();
  subscriber = null;
  vi.useRealTimers();
});

describe('parseHubWorkspaceEvent', () => {
  it('parses a valid thin event and drops unknown types', () => {
    expect(parseHubWorkspaceEvent('{"type":"comment-changed","projectId":"p","seq":3}')).toEqual({
      type: 'comment-changed',
      projectId: 'p',
      seq: 3,
    });
    expect(parseHubWorkspaceEvent('{"type":"mystery"}')).toBeNull();
    expect(parseHubWorkspaceEvent('not json')).toBeNull();
  });

  // workspace-team continuous-sync priority 3: the resource-hub's
  // 'team-resources-changed' push (native Hub emits on a 'published' ref
  // move or a resource soft-delete) needs resourceKind + resourceStatus to
  // route to the right per-kind reconciler and to tell "just shared" from
  // "just retracted" apart.
  it('parses team-resources-changed with resourceKind and resourceStatus', () => {
    expect(
      parseHubWorkspaceEvent(
        '{"type":"team-resources-changed","workspaceId":"w1","resourceId":"my-skill","resourceKind":"skill","resourceStatus":"shared","version":2}',
      ),
    ).toEqual({
      type: 'team-resources-changed',
      workspaceId: 'w1',
      resourceId: 'my-skill',
      resourceKind: 'skill',
      resourceStatus: 'shared',
      version: 2,
    });
    expect(
      parseHubWorkspaceEvent(
        '{"type":"team-resources-changed","workspaceId":"w1","resourceId":"my-skill","resourceKind":"skill","resourceStatus":"retracted"}',
      ),
    ).toMatchObject({ resourceStatus: 'retracted' });
  });

  it('drops an unrecognized resourceStatus rather than passing it through', () => {
    const event = parseHubWorkspaceEvent(
      '{"type":"team-resources-changed","workspaceId":"w1","resourceId":"r1","resourceStatus":"mystery"}',
    );
    expect(event).toEqual({
      type: 'team-resources-changed',
      workspaceId: 'w1',
      resourceId: 'r1',
    });
    expect(event).not.toHaveProperty('resourceStatus');
  });

  it('parses additive workspace member changes without confusing the subject with the caller', () => {
    expect(
      parseHubWorkspaceEvent(
        '{"type":"workspace-members-changed","workspaceId":"w1","memberId":"m1","memberChange":"removed"}',
      ),
    ).toEqual({
      type: 'workspace-members-changed',
      workspaceId: 'w1',
      memberId: 'm1',
      memberChange: 'removed',
    });
  });

  it('parses account directory invalidations without requiring the carrier workspace', () => {
    expect(
      parseHubWorkspaceDirectoryEvent(
        '{"type":"workspace-directory-changed","workspaceId":"workspace-new","change":"created","at":"2026-08-14T00:00:00.000Z"}',
      ),
    ).toEqual({
      type: 'workspace-directory-changed',
      workspaceId: 'workspace-new',
      change: 'created',
      at: '2026-08-14T00:00:00.000Z',
    });
    expect(
      parseHubWorkspaceDirectoryEvent(
        '{"type":"workspace-directory-changed","workspaceId":"workspace-new","change":"mystery"}',
      ),
    ).toBeNull();
  });

  it('parses the F14b workspace-settings-changed variant carried on the directory event (accepted, no directory change)', () => {
    expect(
      parseHubWorkspaceDirectoryEvent(
        '{"type":"workspace-settings-changed","workspaceId":"g1","revision":3,"at":"2026-09-08T00:00:00.000Z"}',
      ),
    ).toEqual({
      type: 'workspace-settings-changed',
      workspaceId: 'g1',
      revision: 3,
      at: '2026-09-08T00:00:00.000Z',
    });
    // Missing / non-integer revision, or no workspace, is still invalid.
    expect(parseHubWorkspaceDirectoryEvent('{"type":"workspace-settings-changed","workspaceId":"g1"}')).toBeNull();
    expect(parseHubWorkspaceDirectoryEvent('{"type":"workspace-settings-changed","workspaceId":"g1","revision":"3"}')).toBeNull();
    expect(parseHubWorkspaceDirectoryEvent('{"type":"workspace-settings-changed","revision":1}')).toBeNull();
  });
});

describe('startHubEventsSubscriber', () => {
  it('jitters transport reconnects so simultaneous daemons do not retry in lockstep', async () => {
    vi.useFakeTimers();
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockRejectedValue(new TypeError('fetch failed'));
    subscriber = startHubEventsSubscriber({
      resolveEndpoint: async () => ({ url: 'https://hub/events', headers: {} }),
      onEvent: () => undefined,
      fetchImpl,
      backoffMinMs: 1_000,
      backoffMaxMs: 8_000,
      random: () => 0.5,
    });

    await vi.advanceTimersByTimeAsync(0);
    expect(fetchImpl).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1_249);
    expect(fetchImpl).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1);
    expect(fetchImpl).toHaveBeenCalledTimes(2);

    // The un-jittered cursor still doubles to 2s; the deterministic draw turns
    // the next retry into 2.5s and proves the fleet phase is randomized.
    await vi.advanceTimersByTimeAsync(2_499);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(fetchImpl).toHaveBeenCalledTimes(3);
  });

  it('reports one healthy source gap per listener epoch from status and heartbeat frames', async () => {
    const gaps: unknown[] = [];
    let resolveGaps!: () => void;
    const twoGaps = new Promise<void>((resolve) => {
      resolveGaps = resolve;
    });
    const recordGap = (gap: unknown) => {
      gaps.push(gap);
      if (gaps.length === 2) resolveGaps();
    };

    subscriber = startHubEventsSubscriber({
      resolveEndpoint: async () => ({
        url: 'https://hub/events',
        headers: {},
        workspaceId: 'w1',
      }),
      onEvent: () => undefined,
      onSourceGap: recordGap,
      fetchImpl: async () => sseResponse([
        'event: source-status\ndata: {"listenerEpoch":"listener-before-ready","listenerHealth":"healthy","sourceGap":true}\n\n',
        'event: ready\ndata: {"workspaceId":"w1","capabilities":[],"listenerEpoch":"listener-a","listenerHealth":"starting","sourceGap":true}\n\n',
        'event: source-status\ndata: {"listenerEpoch":"listener-a","listenerHealth":"mystery","sourceGap":true}\n\n',
        'event: heartbeat\ndata: {"listenerEpoch":"listener-a","listenerHealth":"healthy","sourceGap":true}\n\n',
        'event: source-status\ndata: {"listenerEpoch":"listener-a","listenerHealth":"healthy","sourceGap":true}\n\n',
        'event: source-status\ndata: {"listenerEpoch":"listener-b","listenerHealth":"healthy","sourceGap":true}\n\n',
      ], { holdOpen: true }),
    });

    await twoGaps;
    expect(gaps).toEqual([
      { workspaceId: 'w1', listenerEpoch: 'listener-a' },
      { workspaceId: 'w1', listenerEpoch: 'listener-b' },
    ]);
  });

  it('reports strict authority health only with roster capability and a gap-free listener', async () => {
    const health: boolean[] = [];
    let resolveUnhealthy!: () => void;
    const unhealthy = new Promise<void>((resolve) => {
      resolveUnhealthy = resolve;
    });

    subscriber = startHubEventsSubscriber({
      resolveEndpoint: async () => ({
        url: 'https://hub/events',
        headers: {},
        workspaceId: 'w1',
      }),
      onEvent: () => undefined,
      onAuthorityHealthChange: (state) => {
        health.push(state.healthy);
        if (health.length === 3) resolveUnhealthy();
      },
      fetchImpl: async () => sseResponse([
        'event: ready\ndata: {"workspaceId":"w1","capabilities":["workspace-member-events-v1","workspace-event-listener-status-v1"],"listenerEpoch":"listener-a","listenerHealth":"healthy","sourceGap":false}\n\n',
        'event: heartbeat\ndata: {"listenerEpoch":"listener-a","listenerHealth":"healthy","sourceGap":false}\n\n',
        'event: source-status\ndata: {"listenerEpoch":"listener-a","listenerHealth":"healthy","sourceGap":true}\n\n',
      ], { holdOpen: true }),
    });

    await unhealthy;
    expect(health).toEqual([false, true, false]);
  });

  it('keeps adaptive authority unhealthy when an old server omits roster capability', async () => {
    let resolveHealth!: () => void;
    const observed = new Promise<boolean>((resolve) => {
      resolveHealth = () => resolve(false);
    });
    let actual = true;

    subscriber = startHubEventsSubscriber({
      resolveEndpoint: async () => ({
        url: 'https://hub/events',
        headers: {},
        workspaceId: 'w1',
      }),
      onEvent: () => undefined,
      onAuthorityHealthChange: ({ healthy }) => {
        actual = healthy;
        resolveHealth();
      },
      fetchImpl: async () => sseResponse([
        'event: ready\ndata: {"workspaceId":"w1","capabilities":["workspace-event-listener-status-v1"],"listenerEpoch":"listener-a","listenerHealth":"healthy","sourceGap":false}\n\n',
      ], { holdOpen: true }),
    });

    await observed;
    expect(actual).toBe(false);
  });

  it('delivers workspace-events and reports connected state', async () => {
    const events: unknown[] = [];
    const states: string[] = [];
    let resolveDone!: () => void;
    const done = new Promise<void>((r) => {
      resolveDone = r;
    });

    subscriber = startHubEventsSubscriber({
      resolveEndpoint: async () => ({ url: 'https://hub/api/v1/collab/events', headers: {} }),
      onEvent: (event) => {
        events.push(event);
        resolveDone();
      },
      onStateChange: (state) => states.push(state),
      fetchImpl: async () => sseResponse([READY, HEARTBEAT, COMMENT_EVENT], { holdOpen: true }),
    });

    await done;
    expect(events).toEqual([
      { type: 'comment-changed', workspaceId: 'w1', projectId: 'p1', seq: 7 },
    ]);
    expect(states).toEqual(['connected']);
    expect(subscriber.connected()).toBe(true);
  });

  it('delivers a capable account-directory event even when its new workspace differs from the carrier', async () => {
    const directoryEvents: unknown[] = [];
    let resolveDone!: () => void;
    const done = new Promise<void>((resolve) => {
      resolveDone = resolve;
    });
    subscriber = startHubEventsSubscriber({
      resolveEndpoint: async () => ({
        url: 'https://hub/events',
        headers: {},
        workspaceId: 'w1',
      }),
      onEvent: () => undefined,
      onDirectoryEvent: (event) => {
        directoryEvents.push(event);
        resolveDone();
      },
      fetchImpl: async () => sseResponse([
        'event: ready\ndata: {"workspaceId":"w1","capabilities":["workspace-directory-events-v1"]}\n\n',
        'event: workspace-directory-changed\ndata: {"type":"workspace-directory-changed","workspaceId":"workspace-new","change":"created","at":"2026-08-14T00:00:00.000Z"}\n\n',
      ], { holdOpen: true }),
    });

    await done;
    expect(directoryEvents).toEqual([{
      type: 'workspace-directory-changed',
      workspaceId: 'workspace-new',
      change: 'created',
      at: '2026-08-14T00:00:00.000Z',
    }]);
  });

  it('drops account-directory frames from an old server that did not advertise the capability', async () => {
    const onDirectoryEvent = vi.fn();
    const onDrop = vi.fn();
    subscriber = startHubEventsSubscriber({
      resolveEndpoint: async () => ({
        url: 'https://hub/events',
        headers: {},
        workspaceId: 'w1',
      }),
      onEvent: () => undefined,
      onDirectoryEvent,
      onDrop,
      fetchImpl: async () => sseResponse([
        'event: ready\ndata: {"workspaceId":"w1","capabilities":[]}\n\n',
        'event: workspace-directory-changed\ndata: {"type":"workspace-directory-changed","workspaceId":"workspace-new","change":"created"}\n\n',
      ], { holdOpen: true }),
    });

    await vi.waitFor(() => expect(onDrop).toHaveBeenCalledWith({
      reason: 'invalid-payload',
      eventName: 'workspace-directory-changed',
    }));
    expect(onDirectoryEvent).not.toHaveBeenCalled();
  });

  it('accepts an F14b workspace-settings-changed frame on the directory event without an invalid-payload drop', async () => {
    const onDrop = vi.fn();
    const onDirectoryEvent = vi.fn();
    const settingsEvents: unknown[] = [];
    let resolveDone!: () => void;
    const done = new Promise<void>((resolve) => {
      resolveDone = resolve;
    });
    subscriber = startHubEventsSubscriber({
      resolveEndpoint: async () => ({
        url: 'https://hub/events',
        headers: {},
        workspaceId: 'g1',
      }),
      onEvent: () => undefined,
      onDirectoryEvent,
      onWorkspaceSettingsEvent: (event) => {
        settingsEvents.push(event);
        resolveDone();
      },
      onDrop,
      fetchImpl: async () => sseResponse([
        'event: ready\ndata: {"workspaceId":"g1","capabilities":["workspace-directory-events-v1"]}\n\n',
        'event: workspace-directory-changed\ndata: {"type":"workspace-settings-changed","workspaceId":"g1","revision":2,"at":"2026-09-08T00:00:00.000Z"}\n\n',
      ], { holdOpen: true }),
    });

    await done;
    expect(settingsEvents).toEqual([
      { type: 'workspace-settings-changed', workspaceId: 'g1', revision: 2, at: '2026-09-08T00:00:00.000Z' },
    ]);
    expect(onDirectoryEvent).not.toHaveBeenCalled();
    expect(onDrop).not.toHaveBeenCalled();
  });

  it('reports terminal access revocation only after exact-scope ready verification', async () => {
    const revocations: unknown[] = [];
    let resolveRevoked!: () => void;
    const revoked = new Promise<void>((resolve) => {
      resolveRevoked = resolve;
    });

    subscriber = startHubEventsSubscriber({
      resolveEndpoint: async () => ({
        url: 'https://hub/events',
        headers: {},
        workspaceId: 'w1',
      }),
      onEvent: () => undefined,
      onAccessRevoked: (revocation) => {
        revocations.push(revocation);
        resolveRevoked();
      },
      backoffMinMs: 1_000_000,
      fetchImpl: async () => sseResponse([
        'event: ready\ndata: {"workspaceId":"w1","capabilities":["workspace-member-events-v1"]}\n\n',
        'event: access-revoked\ndata: {"reason":"member-removed"}\n\n',
      ], { holdOpen: true }),
    });

    await revoked;
    expect(revocations).toEqual([
      { workspaceId: 'w1', reason: 'member-removed' },
    ]);
    await vi.waitFor(() => expect(subscriber?.connected()).toBe(false));
  });

  it('backs terminal revocation reconnects off to the maximum interval', async () => {
    let fetches = 0;
    let resolveRevoked!: () => void;
    const revoked = new Promise<void>((resolve) => {
      resolveRevoked = resolve;
    });
    subscriber = startHubEventsSubscriber({
      resolveEndpoint: async () => ({
        url: 'https://hub/events',
        headers: {},
        workspaceId: 'w1',
      }),
      onEvent: () => undefined,
      onAccessRevoked: () => resolveRevoked(),
      backoffMinMs: 1,
      backoffMaxMs: 50,
      fetchImpl: async () => {
        fetches += 1;
        return sseResponse([
          'event: ready\ndata: {"workspaceId":"w1","capabilities":["workspace-member-events-v1"]}\n\n',
          'event: access-revoked\ndata: {"reason":"member-removed"}\n\n',
        ], { holdOpen: true });
      },
    });

    await revoked;
    expect(fetches).toBe(1);
    await new Promise((resolve) => setTimeout(resolve, 15));
    expect(fetches).toBe(1);
  });

  it('fires onReconnect only from the second successful connect on', async () => {
    let connects = 0;
    const reconnects: number[] = [];
    let resolveSecond!: () => void;
    const second = new Promise<void>((r) => {
      resolveSecond = r;
    });

    subscriber = startHubEventsSubscriber({
      resolveEndpoint: async () => ({ url: 'https://hub/events', headers: {} }),
      onEvent: () => undefined,
      onReconnect: () => {
        reconnects.push(connects);
        resolveSecond();
      },
      backoffMinMs: 1,
      backoffMaxMs: 2,
      fetchImpl: async () => {
        connects += 1;
        return sseResponse([READY]); // closes immediately → next loop reconnects
      },
    });

    await second;
    expect(reconnects[0]).toBeGreaterThanOrEqual(2);
  });

  it('fires the content catch-up hook on both the first connection and a reconnect', async () => {
    const connections: boolean[] = [];
    let fetches = 0;
    let resolveSecond!: () => void;
    const second = new Promise<void>((resolve) => {
      resolveSecond = resolve;
    });
    const options = {
      resolveEndpoint: async () => ({ url: 'https://hub/events', headers: {} }),
      onEvent: () => undefined,
      onConnect: ({ reconnect }: { reconnect: boolean }) => {
        connections.push(reconnect);
        if (connections.length === 2) resolveSecond();
      },
      backoffMinMs: 1,
      backoffMaxMs: 2,
      fetchImpl: async () => {
        fetches += 1;
        return sseResponse([READY]);
      },
    };

    // `onReconnect` deliberately skips the first successful connection. The
    // content catch-up hook must not: a published head may already exist when
    // this daemon establishes its very first stream.
    subscriber = startHubEventsSubscriber(options as Parameters<typeof startHubEventsSubscriber>[0]);

    await second;
    subscriber.stop();
    expect(fetches).toBeGreaterThanOrEqual(2);
    expect(connections).toEqual([false, true]);
  });

  it('reports ready capabilities per verified connection without retaining stale values', async () => {
    const capabilities: string[][] = [];
    let fetches = 0;
    let resolveSecond!: () => void;
    const second = new Promise<void>((resolve) => {
      resolveSecond = resolve;
    });
    subscriber = startHubEventsSubscriber({
      resolveEndpoint: async () => ({
        url: 'https://hub/events',
        headers: {},
        workspaceId: 'w1',
      }),
      onEvent: () => undefined,
      onConnect: ({ capabilities: readyCapabilities }) => {
        capabilities.push([...readyCapabilities]);
        if (capabilities.length === 2) resolveSecond();
      },
      backoffMinMs: 1,
      backoffMaxMs: 2,
      fetchImpl: async () => {
        fetches += 1;
        return sseResponse([
          fetches === 1
            ? 'event: ready\ndata: {"workspaceId":"w1","capabilities":["authoritative-project-presence-v1"]}\n\n'
            : 'event: ready\ndata: {"workspaceId":"w1","capabilities":[]}\n\n',
        ]);
      },
    });

    await second;
    expect(capabilities).toEqual([['authoritative-project-presence-v1'], []]);
  });

  it('immediately re-resolves and reconnects when the active workspace changes', async () => {
    let activeWorkspaceId = 'w1';
    const resolvedScopes: string[] = [];
    const connectedScopes: string[] = [];
    const abortedScopes: string[] = [];
    const errors: unknown[] = [];
    let resolveFirst!: () => void;
    const first = new Promise<void>((resolve) => {
      resolveFirst = resolve;
    });
    let resolveSecond!: () => void;
    const second = new Promise<void>((resolve) => {
      resolveSecond = resolve;
    });

    subscriber = startHubEventsSubscriber({
      resolveEndpoint: async () => {
        const workspaceId = activeWorkspaceId;
        resolvedScopes.push(workspaceId);
        return {
          url: 'https://hub/events',
          headers: { 'x-design-loom-workspace-id': workspaceId },
          workspaceId,
        };
      },
      onEvent: () => undefined,
      onConnect: ({ workspaceId }) => {
        if (!workspaceId) return;
        connectedScopes.push(workspaceId);
        if (workspaceId === 'w1') resolveFirst();
        if (workspaceId === 'w2') resolveSecond();
      },
      onError: (error) => errors.push(error),
      backoffMinMs: 1_000_000,
      backoffMaxMs: 1_000_000,
      fetchImpl: async (_url, init) => {
        const workspaceId = String(
          (init?.headers as Record<string, string>)?.['x-design-loom-workspace-id'],
        );
        return abortableSseResponse(
          [`event: ready\ndata: {"workspaceId":"${workspaceId}"}\n\n`],
          init?.signal,
          () => abortedScopes.push(workspaceId),
        );
      },
    });

    await first;
    activeWorkspaceId = 'w2';
    subscriber.refreshEndpoint();
    await second;

    expect(resolvedScopes.slice(0, 2)).toEqual(['w1', 'w2']);
    expect(connectedScopes).toEqual(['w1', 'w2']);
    expect(abortedScopes).toContain('w1');
    expect(errors).toEqual([]);
  });

  it('does not verify or dispatch a workspace event before the ready frame', async () => {
    const events: unknown[] = [];
    const connections: boolean[] = [];
    const drops: string[] = [];
    let resolveReady!: () => void;
    const ready = new Promise<void>((resolve) => {
      resolveReady = resolve;
    });
    subscriber = startHubEventsSubscriber({
      resolveEndpoint: async () => ({
        url: 'https://hub/events',
        headers: {},
        workspaceId: 'w1',
      }),
      onEvent: (event) => events.push(event),
      onConnect: ({ reconnect }) => {
        connections.push(reconnect);
        resolveReady();
      },
      onDrop: ({ reason }) => drops.push(reason),
      fetchImpl: async () => sseResponse([COMMENT_EVENT, READY, COMMENT_EVENT], { holdOpen: true }),
    });

    await ready;
    await vi.waitFor(() => expect(events).toHaveLength(1));
    expect(connections).toEqual([false]);
    expect(drops).toContain('unverified-scope');
  });

  it('reports a ready workspace mismatch and never runs connection catch-up', async () => {
    const onConnect = vi.fn();
    const onDrop = vi.fn();
    const states: string[] = [];
    subscriber = startHubEventsSubscriber({
      resolveEndpoint: async () => ({
        url: 'https://hub/events',
        headers: {},
        workspaceId: 'w1',
      }),
      onEvent: () => undefined,
      onConnect,
      onDrop,
      onStateChange: (state) => states.push(state),
      backoffMinMs: 1_000_000,
      fetchImpl: async () =>
        sseResponse(['event: ready\ndata: {"workspaceId":"w2"}\n\n'], { holdOpen: true }),
    });

    await vi.waitFor(() => {
      expect(onDrop).toHaveBeenCalledWith({
        reason: 'workspace-mismatch',
        eventName: 'ready',
        expectedWorkspaceId: 'w1',
        actualWorkspaceId: 'w2',
      });
    });
    expect(onConnect).not.toHaveBeenCalled();
    expect(states).toEqual([]);
  });


  it('idles when the endpoint resolves null and stops cleanly', async () => {
    let resolved = 0;
    subscriber = startHubEventsSubscriber({
      resolveEndpoint: async () => {
        resolved += 1;
        return null;
      },
      onEvent: () => undefined,
      backoffMaxMs: 5,
      fetchImpl: async () => {
        throw new Error('must not fetch');
      },
    });
    await new Promise((r) => setTimeout(r, 30));
    expect(resolved).toBeGreaterThanOrEqual(2);
    subscriber.stop();
    const after = resolved;
    await new Promise((r) => setTimeout(r, 20));
    expect(resolved).toBe(after);
  });

  it('aborts a silent stream once the heartbeat watchdog expires', async () => {
    let aborted = false;
    let resolveAborted!: () => void;
    const abortedOnce = new Promise<void>((r) => {
      resolveAborted = r;
    });

    subscriber = startHubEventsSubscriber({
      resolveEndpoint: async () => ({ url: 'https://hub/events', headers: {} }),
      onEvent: () => undefined,
      heartbeatTimeoutMs: 20,
      backoffMinMs: 1_000_000, // park after the abort so we observe exactly one cycle
      fetchImpl: async (_url, init) => {
        init?.signal?.addEventListener('abort', () => {
          if (!aborted) {
            aborted = true;
            resolveAborted();
          }
        });
        return sseResponse([READY], { holdOpen: true }); // then silence
      },
    });

    await abortedOnce;
    expect(aborted).toBe(true);
  });
});
