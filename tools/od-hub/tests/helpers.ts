import { MemoryHubStore, type MemoryHubStoreSeed } from '../src/server/memory-store.js';
import { createHubServer, type HubServer } from '../src/server/http.js';
import type { HubStore } from '../src/server/store.js';
import { createTokenCipher, type TokenCipher } from '../src/server/token-cipher.js';

export const CONTROL_KEY = 'odc_test_key_alice';
export const OTHER_KEY = 'odc_test_key_bob';
export const TEAM_WORKSPACE = 'g42';
export const PERSONAL_WORKSPACE = 'u1';

export const SEED: MemoryHubStoreSeed = {
      users: [
        { id: 'u1', email: 'alice@example.test', name: 'Alice', controlKey: CONTROL_KEY },
        { id: 'u2', email: 'bob@example.test', name: 'Bob', controlKey: OTHER_KEY },
      ],
      workspaces: [
        { id: PERSONAL_WORKSPACE, name: "Alice's workspace", kind: 'personal', members: [{ userId: 'u1', role: 'owner', gitlabAccessLevel: 50 }] },
        {
          id: TEAM_WORKSPACE,
          name: 'Design Team',
          kind: 'team',
          iconKey: 'https://gitlab.example.test/avatar.png',
          members: [
            { userId: 'u1', role: 'owner', gitlabAccessLevel: 50 },
            { userId: 'u2', role: 'member', gitlabAccessLevel: 30 },
          ],
        },
      ],
};

// Store writes and HTTP retention must observe the same fixture clock.
const fixtureNow = () => new Date('2026-09-08T00:00:00.000Z');

/**
 * Since e6f5e3ce64 every workspace-scoped route goes through the GitLab
 * session gate, which answers 428 `gitlab_scope_upgrade_required` unless the
 * user holds a grant with `api` + `write_repository`. Production users always
 * carry such a grant, so fixtures that exercise the routes behind that gate
 * seed one sealed with this fixed cipher and hand the same cipher to the hub.
 * Without `gitlab` configured the directory refresh is skipped and the stored
 * membership rows still decide.
 */
export const TEST_CIPHER: TokenCipher = createTokenCipher(Buffer.alloc(32, 7));
export const SUFFICIENT_GITLAB_SCOPE = 'api read_user write_repository';

export async function grantGitLabScope(store: HubStore, userIds: readonly string[], cipher: TokenCipher = TEST_CIPHER): Promise<void> {
  for (const userId of userIds) {
    await store.putOAuthGrant({
      userId,
      accessTokenEnc: cipher.encrypt(`glpat-test-${userId}`),
      refreshTokenEnc: null,
      keyId: cipher.keyId,
      accessExpiresAt: null,
      updatedAt: fixtureNow().toISOString(),
      scope: SUFFICIENT_GITLAB_SCOPE,
    });
  }
}

export function seededStore(): MemoryHubStore {
  return new MemoryHubStore(SEED, { now: fixtureNow });
}

export async function startHub(
  store = seededStore(),
  options: { grantGitLabScope?: boolean } = {},
): Promise<{ hub: HubServer; url: string; store: MemoryHubStore }> {
  if (options.grantGitLabScope !== false) await grantGitLabScope(store, (SEED.users ?? []).map((user) => user.id));
  const hub = createHubServer({ store, heartbeatIntervalMs: 50, now: fixtureNow, cipher: TEST_CIPHER });
  const { url } = await hub.listen(0);
  return { hub, url, store };
}

export function authHeaders(key = CONTROL_KEY, workspaceId?: string): Record<string, string> {
  const headers: Record<string, string> = { authorization: `Bearer ${key}` };
  if (workspaceId) headers['x-design-loom-workspace-id'] = workspaceId;
  return headers;
}

/** Read SSE frames until `count` events have been parsed, then abort. */
export async function readSseEvents(
  url: string,
  headers: Record<string, string>,
  count: number,
): Promise<Array<{ event: string; data: unknown }>> {
  const controller = new AbortController();
  const response = await fetch(url, { headers, signal: controller.signal });
  if (!response.ok || !response.body) throw new Error(`sse status ${response.status}`);
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  const events: Array<{ event: string; data: unknown }> = [];
  while (events.length < count) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let boundary = buffer.indexOf('\n\n');
    while (boundary !== -1) {
      const frame = buffer.slice(0, boundary);
      buffer = buffer.slice(boundary + 2);
      const event = /^event: (.*)$/m.exec(frame)?.[1] ?? 'message';
      const data = /^data: (.*)$/m.exec(frame)?.[1] ?? '';
      events.push({ event, data: JSON.parse(data) });
      boundary = buffer.indexOf('\n\n');
    }
  }
  controller.abort();
  return events.slice(0, count);
}

export interface SseSubscription {
  /** Frames received so far (ready and heartbeats included). */
  frames(): Array<{ event: string; data: unknown }>;
  /** Resolve with every frame once `done(frames)` holds; reject after `timeoutMs`. */
  until(done: (frames: Array<{ event: string; data: unknown }>) => boolean, timeoutMs?: number): Promise<Array<{ event: string; data: unknown }>>;
  close(): void;
}

/**
 * Open an SSE stream and resolve once its `ready` frame arrived: the hub
 * registers the subscriber in the same tick it writes `ready`, so anything the
 * caller mutates afterwards is delivered to this stream. Waiting on a
 * condition (not a frame count) keeps heartbeats on a loaded runner from
 * crowding the awaited event out of the window.
 */
export async function openSse(url: string, headers: Record<string, string>): Promise<SseSubscription> {
  const controller = new AbortController();
  const response = await fetch(url, { headers, signal: controller.signal });
  if (!response.ok || !response.body) throw new Error(`sse status ${response.status}`);
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const frames: Array<{ event: string; data: unknown }> = [];
  const waiters = new Set<() => void>();
  let buffer = '';
  let ended = false;
  const pump = (async () => {
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let boundary = buffer.indexOf('\n\n');
        while (boundary !== -1) {
          const frame = buffer.slice(0, boundary);
          buffer = buffer.slice(boundary + 2);
          const event = /^event: (.*)$/m.exec(frame)?.[1] ?? 'message';
          const data = /^data: (.*)$/m.exec(frame)?.[1] ?? '';
          frames.push({ event, data: JSON.parse(data) });
          boundary = buffer.indexOf('\n\n');
        }
        for (const wake of [...waiters]) wake();
      }
    } catch {
      // aborted by close()
    } finally {
      ended = true;
      for (const wake of [...waiters]) wake();
    }
  })();
  const subscription: SseSubscription = {
    frames: () => [...frames],
    until(done, timeoutMs = 10_000) {
      return new Promise((resolve, reject) => {
        const check = () => {
          if (done(frames)) { cleanup(); resolve([...frames]); return true; }
          if (ended) { cleanup(); reject(new Error(`sse ended; have ${JSON.stringify(frames)}`)); return true; }
          return false;
        };
        const timer = setTimeout(() => { cleanup(); reject(new Error(`sse wait timed out; have ${JSON.stringify(frames)}`)); }, timeoutMs);
        const cleanup = () => { clearTimeout(timer); waiters.delete(wake); };
        const wake = () => { check(); };
        if (!check()) waiters.add(wake);
      });
    },
    close() {
      controller.abort();
      void pump;
    },
  };
  await subscription.until((f) => f.some((frame) => frame.event === 'ready'));
  return subscription;
}

/** Workspace events (the payloads) among `frames`. */
export function workspaceEvents(frames: Array<{ event: string; data: unknown }>): Array<Record<string, unknown>> {
  return frames.filter((frame) => frame.event === 'workspace-event').map((frame) => frame.data as Record<string, unknown>);
}
