import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { NATIVE_HUB_WORKSPACE_HEADER, NATIVE_HUB_INVOCATION_SOURCE_HEADER, type NativeHubCapabilitiesResponse } from '@open-design/contracts';
import { createNativeHubCommandRunner } from '../../src/integrations/native-hub-command.js';
import { bindResourceHubSession, cloneResourceHubPrincipal, resourceHubAuthorityPartitionKey, type ResourceHubPrincipal } from '../../src/collab/resource-principal.js';
import { createNativeHubResourceAdapter } from '../../src/collab/native-hub-resource-adapter.js';
import { runWithoutPrincipal } from '../../src/auth/principal-context.js';
import { CollabPublishScheduler } from '../../src/collab/publish-scheduler.js';
import { createTeamResourceShareService } from '../../src/collab/team-resource-share.js';
import { createTeamResourceListCache } from '../../src/collab/team-resource-list-cache.js';
import { ConcurrencyGate } from '../../src/collab/concurrency-gate.js';
import { createScopedNativeHubTeamProjectCatalogClientCache, createNativeHubTeamProjectCatalog, createNativeHubTeamProjectCatalogClient } from '../../src/collab/native-hub-team-projects.js';
import type { NativeHubTeamProjectRecord } from '../../src/integrations/native-hub-team-projects.js';

const caps: NativeHubCapabilitiesResponse = {
  schemaVersion: 1,
  protocol: 'design-loom-hub',
  capabilities: [
    'gitlab-authority-v1',
    'workspace-authority-fresh-v1',
    'user-settings-cas-v1',
    'user-secrets-v1',
    'resources-cas-v1',
    'collaboration-v1',
    'review-events-v1',
  ],
  workspaceHeader: NATIVE_HUB_WORKSPACE_HEADER,
  invocationSourceHeader: NATIVE_HUB_INVOCATION_SOURCE_HEADER,
  authentication: { gitlab: true, controlKeys: true },
};
const session = (key: string) => ({ apiUrl: 'http://hub.test', controlKey: key, user: null });
const principal = (): ResourceHubPrincipal => ({ teamId: 'workspace-a', memberId: 'member-a', role: 'owner', lifecycleState: 'active', workspaceType: 'team' });
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const roots: string[] = [];
afterEach(async () => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))); });

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}
const catalogRecord = (projectId: string): NativeHubTeamProjectRecord => ({
  id: 'catalog-' + projectId, workspaceId: 'workspace-a', projectId, resourceId: 'project-' + projectId,
  ownerMemberId: 'member-a', displayName: projectId, syncState: 'synced', lastSyncedVersionId: 'v1', publishedVersionId: 'v1',
  createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z', originProjectUpdatedAt: null,
  access: { canView: true, canComment: true, canEdit: true, frozen: false },
});

describe('native Hub consumer authority', () => {
  it.each(['', '_bad', '-bad', 'a'.repeat(129)])('rejects malformed scope %j before discovery or key transmission', async (workspace) => {
    const fetcher = vi.fn();
    const run = createNativeHubCommandRunner({ readSession: () => session('key-a'), fetch: fetcher });
    await expect(run('resource', ['shared', '--json'], workspace)).rejects.toThrow('explicit workspace scope');
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('rejects an old/cloud protocol without sending its bearer', async () => {
    const fetcher = vi.fn(async (_url: string, init: RequestInit) => {
      expect(new Headers(init.headers).has('authorization')).toBe(false);
      return json({ ok: true });
    });
    await expect(createNativeHubCommandRunner({ readSession: () => session('key-a'), fetch: fetcher })('resource', ['shared', '--json'], 'workspace-a')).rejects.toMatchObject({ status: 501 });
    expect(fetcher).toHaveBeenCalledOnce();
  });

  it('aborts a stalled native presence request at its deadline without spawning a CLI', async () => {
    const fetcher = vi.fn(async (url: string, init: RequestInit = {}) => {
      if (url.endsWith('/capabilities')) return json(caps);
      return new Promise<Response>((_resolve, reject) => {
        init.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
      });
    });
    await expect(createNativeHubCommandRunner({ readSession: () => session('key-a'), fetch: fetcher, timeoutMs: 20 })('collab', ['presence', 'list', 'p1'], 'workspace-a')).rejects.toThrow();
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it('uses a captured live authority for A/B background publishes and never a machine key', async () => {
    vi.stubEnv('OD_MULTI_USER', '1');
    vi.stubEnv('OD_HUB_CONTROL_KEY', 'machine-key');
    const dir = await mkdtemp(path.join(tmpdir(), 'native-resource-')); roots.push(dir);
    await writeFile(path.join(dir, 'index.html'), 'content');
    const keys: string[] = [];
    vi.stubGlobal('fetch', async (url: string, init: RequestInit = {}) => {
      const p = new URL(url).pathname;
      if (p.endsWith('/capabilities')) { expect(new Headers(init.headers).has('authorization')).toBe(false); return json(caps); }
      const key = new Headers(init.headers).get('authorization')!;
      keys.push(key);
      expect(new Headers(init.headers).get(NATIVE_HUB_WORKSPACE_HEADER)).toBe('workspace-a');
      if (p.endsWith('/head')) return json({ version: null, versionId: null });
      if (p.endsWith('/missing')) return json({ missing: [] });
      if (p.endsWith('/versions')) return json({ version: 1, versionId: 'v1' });
      throw new Error(p);
    });
    let liveA = true;
    const a = bindResourceHubSession(principal(), () => liveA ? session('key-a') : null, { identityKey: 'opaque-a', owner: {} });
    const b = bindResourceHubSession(principal(), () => session('key-b'), { identityKey: 'opaque-b', owner: {} });
    expect(JSON.stringify(a)).not.toContain('key-a');
    const adapter = createNativeHubResourceAdapter({ resolveProjectDir: () => dir, hasTeamIdentity: (p) => p != null });
    const timers: CollabPublishScheduler[] = [];
    try {
      await runWithoutPrincipal(() => Promise.all([a, b].map((bound, i) => new Promise<void>((resolve, reject) => {
        const scheduler = new CollabPublishScheduler({ adapter: { publish: (input) => adapter.publish({ ...input, principal: bound }) }, debounceMs: 1, onPublished: () => resolve(), onError: ({ error }) => reject(error) });
        timers.push(scheduler);
        scheduler.notifyChanged(`p-${i}`, 'timer');
      }))));
      expect(new Set(keys)).toEqual(new Set(['Bearer key-a', 'Bearer key-b']));
      liveA = false;
      const before = keys.length;
      const error = await runWithoutPrincipal(() => new Promise<unknown>((resolve) => {
        const scheduler = new CollabPublishScheduler({ adapter: { publish: (input) => adapter.publish({ ...input, principal: a }) }, debounceMs: 1, onError: ({ error }) => resolve(error) });
        timers.push(scheduler);
        scheduler.notifyChanged('revoked-a', 'timer');
      }));
      expect(error).toBeInstanceOf(Error);
      expect(String(error)).toContain('user session');
      expect(keys).toHaveLength(before);
    } finally { timers.forEach((timer) => timer.dispose()); }
    const before = keys.length;
    await expect(runWithoutPrincipal(() => adapter.publish({ projectId: 'p-a', principal: principal(), reason: 'restart' }))).rejects.toThrow('captured native Hub authority');
    expect(keys).toHaveLength(before);
  });

  it('preserves a captured reader through clone and separates same-member SWR caches by authority partition', async () => {
    vi.stubEnv('OD_MULTI_USER', '1');
    const seen: string[] = [];
    vi.stubGlobal('fetch', async (url: string, init: RequestInit = {}) => {
      if (url.endsWith('/capabilities')) return json(caps);
      seen.push(new Headers(init.headers).get('authorization')!);
      return json({ projects: [] });
    });
    const a = bindResourceHubSession(principal(), () => session('key-a'), { identityKey: 'opaque-a', owner: {} });
    const b = bindResourceHubSession(principal(), () => session('key-b'), { identityKey: 'opaque-b', owner: {} });
    expect(resourceHubAuthorityPartitionKey(cloneResourceHubPrincipal(a))).toBe(resourceHubAuthorityPartitionKey(a));
    expect(resourceHubAuthorityPartitionKey(a)).not.toBe(resourceHubAuthorityPartitionKey(b));
    const cache = createScopedNativeHubTeamProjectCatalogClientCache(createNativeHubTeamProjectCatalogClient());
    await runWithoutPrincipal(() => cache.list(a));
    await runWithoutPrincipal(() => cache.list(b));
    expect(seen).toEqual(['Bearer key-a', 'Bearer key-b']);
  });
});


describe('native generic resource listing authority', () => {
  it('partitions parsed listing caches for two sessions of the same member and retains authority through SWR', async () => {
    vi.stubEnv('OD_MULTI_USER', '1');
    const seen: string[] = [];
    let liveA = true;
    let failB = false;
    vi.stubGlobal('fetch', async (url: unknown, init: RequestInit = {}) => {
      if (new URL(String(url)).pathname.endsWith('/capabilities')) return json(caps);
      const key = new Headers(init.headers).get('authorization')!;
      seen.push(key);
      if (key === 'Bearer key-b' && failB) return json({ error: 'unavailable' }, 503);
      return json({ resources: key === 'Bearer key-a' ? [{ id: 'skill-workspace-a-private-a', kind: 'skill', ownerMemberId: 'member-a', createdAt: '2026-01-01' }] : [] });
    });
    const a = bindResourceHubSession(principal(), () => liveA ? session('key-a') : null, { identityKey: 'opaque-a', owner: {} });
    const b = bindResourceHubSession(principal(), () => session('key-b'), { identityKey: 'opaque-b', owner: {} });
    const share = createTeamResourceShareService({ kind: 'skill', idPrefix: 'skill', resolveDir: () => '/unused', env: { OD_MULTI_USER: '1' } });
    const cache = createTeamResourceListCache({ share, invalidateSharedCommand: () => {}, gate: new ConcurrencyGate(2) });
    await runWithoutPrincipal(() => cache({ principal: a, canShare: true }));
    await runWithoutPrincipal(() => cache({ principal: b, canShare: true }));
    expect(seen).toEqual(['Bearer key-a', 'Bearer key-b']);
    liveA = false;
    await expect(runWithoutPrincipal(() => cache.authoritative({ principal: a, canShare: true }))).rejects.toThrow();
    expect(seen).toEqual(['Bearer key-a', 'Bearer key-b']);
    await runWithoutPrincipal(() => cache.authoritative({ principal: b, canShare: true }));
    expect(seen.at(-1)).toBe('Bearer key-b');
    failB = true;
    expect(await runWithoutPrincipal(() => share.sharedResources({ principal: b, canShare: true }))).toEqual([]);
  });
});

describe('native catalog mutation authority', () => {
  it('keeps normal bound A/B catalog writes off the ambient machine key', async () => {
    vi.stubEnv('OD_MULTI_USER', '1'); vi.stubEnv('OD_HUB_CONTROL_KEY', 'machine-key');
    const seen: Array<{ method: string; key: string | null; workspace: string | null; projectId: string; resourceId?: string }> = [];
    vi.stubGlobal('fetch', async (url: string, init: RequestInit = {}) => {
      if (url.endsWith('/capabilities')) { expect(new Headers(init.headers).has('authorization')).toBe(false); return json(caps); }
      const projectId = new URL(url).pathname.split('/').at(-1)!;
      seen.push({ method: init.method!, key: new Headers(init.headers).get('authorization'), workspace: new Headers(init.headers).get(NATIVE_HUB_WORKSPACE_HEADER), projectId, ...(init.body ? { resourceId: JSON.parse(String(init.body)).resourceId } : {}) });
      return json(init.method === 'DELETE' ? { ok: true } : catalogRecord(projectId));
    });
    const a = bindResourceHubSession(principal(), () => session('key-a'), { identityKey: 'opaque-a', owner: {} });
    const b = bindResourceHubSession({ ...principal(), teamId: 'workspace-b', memberId: 'member-b' }, () => session('key-b'), { identityKey: 'opaque-b', owner: {} });
    const catalog = createNativeHubTeamProjectCatalog({ });
    await runWithoutPrincipal(() => Promise.all([catalog.upsert({ projectId: 'p-a', resourceId: 'project-p-a' }, a), catalog.upsert({ projectId: 'p-b', resourceId: 'project-p-b' }, b)]));
    await runWithoutPrincipal(() => Promise.all([catalog.remove('p-a', a), catalog.remove('p-b', b)]));
    expect(seen).toEqual(expect.arrayContaining([
      { method: 'PUT', key: 'Bearer key-a', workspace: 'workspace-a', projectId: 'p-a', resourceId: 'project-p-a' },
      { method: 'PUT', key: 'Bearer key-b', workspace: 'workspace-b', projectId: 'p-b', resourceId: 'project-p-b' },
      { method: 'DELETE', key: 'Bearer key-a', workspace: 'workspace-a', projectId: 'p-a' },
      { method: 'DELETE', key: 'Bearer key-b', workspace: 'workspace-b', projectId: 'p-b' },
    ]));
    expect(seen).toHaveLength(4);
    await expect(runWithoutPrincipal(() => catalog.upsert({ projectId: 'unbound', resourceId: 'project-unbound' }, principal()))).rejects.toThrow('captured native Hub authority');
    expect(seen).toHaveLength(4);
  });

  it.each(['upsert', 'remove', 'list', 'get'] as const)('blocks revoked catalog %s while discovery awaits', async operation => {
    const discovery = deferred<Response>(), entered = deferred<void>();
    let live = true, bearingRequests = 0;
    const run = createNativeHubCommandRunner({ readSession: () => live ? session('key-a') : null, fetch: async (url, init = {}) => {
      if (url.endsWith('/capabilities')) { expect(new Headers(init.headers).has('authorization')).toBe(false); entered.resolve(); return discovery.promise; }
      bearingRequests++; return json(operation === 'list' ? { projects: [] } : operation === 'remove' ? { ok: true } : catalogRecord('p-a'));
    } });
    const args = operation === 'upsert' ? [operation, 'p-a', '--resource-id', 'project-p-a'] : operation === 'list' ? [operation] : [operation, 'p-a'];
    const pending = runWithoutPrincipal(() => run('team-projects', args, 'workspace-a'));
    await entered.promise; live = false; discovery.resolve(json(caps));
    const outcome = await pending.then(() => ({ rejected: false, status: null, code: null }), error => ({ rejected: true, status: error.status, code: error.code }));
    console.info('CATALOG_DISCOVERY_WITNESS', JSON.stringify({ operation, bearingRequests, ...outcome }));
    expect(bearingRequests, 'revoked discovery must send no catalog bearer').toBe(0);
    expect(outcome).toEqual({ rejected: true, status: 401, code: 'hub_session_changed' });
  });

  it('rejects a late catalog result when its reader expires during transport', async () => {
    const response = deferred<Response>(), entered = deferred<void>();
    let live = true, bearingRequests = 0;
    const run = createNativeHubCommandRunner({ readSession: () => live ? session('key-a') : null, fetch: async (url, init = {}) => {
      if (url.endsWith('/capabilities')) return json(caps);
      expect(new Headers(init.headers).get('authorization')).toBe('Bearer key-a');
      bearingRequests++; entered.resolve(); return response.promise;
    } });
    const pending = runWithoutPrincipal(() => run('team-projects', ['list'], 'workspace-a'));
    await entered.promise; live = false; response.resolve(json({ projects: [catalogRecord('late')] }));
    await expect(pending).rejects.toMatchObject({ status: 401, code: 'hub_session_changed' });
    expect(bearingRequests).toBe(1);
  });
});

describe('native catalog cache liveness', () => {
  it('rejects a revoked warm catalog before reading cached rows', async () => {
    vi.stubEnv('OD_MULTI_USER', '1');
    let live = true, upstream = 0;
    vi.stubGlobal('fetch', async (url: string) => {
      if (url.endsWith('/capabilities')) return json(caps);
      upstream++; return json({ projects: [catalogRecord('warm')] });
    });
    const bound = bindResourceHubSession(principal(), () => live ? session('key-a') : null, { identityKey: 'opaque-a', owner: {} });
    const cache = createScopedNativeHubTeamProjectCatalogClientCache(createNativeHubTeamProjectCatalogClient({ }));
    expect((await runWithoutPrincipal(() => cache.list(bound))).map(row => row.projectId)).toEqual(['warm']);
    live = false;
    const outcome = await runWithoutPrincipal(() => cache.list(bound)).then(rows => ({ rejected: false, returnedRows: rows.length }), () => ({ rejected: true, returnedRows: 0 }));
    console.info('CATALOG_WARM_WITNESS', JSON.stringify({ upstream, ...outcome }));
    expect(outcome).toEqual({ rejected: true, returnedRows: 0 });
    expect(upstream).toBe(1);
  });

  it('rechecks a warm catalog after its cached promise awaits', async () => {
    vi.stubEnv('OD_MULTI_USER', '1');
    let live = true;
    const list = vi.fn(async () => [catalogRecord('warm')]);
    const bound = bindResourceHubSession(principal(), () => live ? session('key-a') : null, { identityKey: 'opaque-a', owner: {} });
    const cache = createScopedNativeHubTeamProjectCatalogClientCache({ list, upsert: async () => null });
    await cache.list(bound);
    const pending = cache.list(bound); live = false;
    await expect(pending).rejects.toThrow('user session');
    expect(list).toHaveBeenCalledOnce();
  });

  it('refetches the same identity in a new generation and refuses its old reader', async () => {
    vi.stubEnv('OD_MULTI_USER', '1');
    let oldLive = true, upstream = 0;
    vi.stubGlobal('fetch', async (url: string) => {
      if (url.endsWith('/capabilities')) return json(caps);
      upstream++; return json({ projects: [catalogRecord(upstream === 1 ? 'old-generation' : 'new-generation')] });
    });
    const old = bindResourceHubSession(principal(), () => oldLive ? session('same-key') : null, { identityKey: 'same-identity', owner: {} });
    const next = bindResourceHubSession(principal(), () => session('same-key'), { identityKey: 'same-identity', owner: {} });
    const cache = createScopedNativeHubTeamProjectCatalogClientCache(createNativeHubTeamProjectCatalogClient({ }));
    expect((await cache.list(old)).map(row => row.projectId)).toEqual(['old-generation']);
    oldLive = false;
    expect((await cache.list(next)).map(row => row.projectId)).toEqual(['new-generation']);
    await expect(cache.list(old)).rejects.toThrow('user session');
    expect(upstream).toBe(2);
  });

  it('discards a cold result whose captured reader is lost while awaiting', async () => {
    vi.stubEnv('OD_MULTI_USER', '1');
    const response = deferred<NativeHubTeamProjectRecord[]>();
    let live = true;
    const list = vi.fn().mockImplementationOnce(() => response.promise).mockResolvedValue([catalogRecord('fresh')]);
    const bound = bindResourceHubSession(principal(), () => live ? session('key-a') : null, { identityKey: 'opaque-a', owner: {} });
    const cache = createScopedNativeHubTeamProjectCatalogClientCache({ list, upsert: async () => null });
    const pending = cache.list(bound); live = false; response.resolve([catalogRecord('late')]);
    await expect(pending).rejects.toThrow('user session');
    // A nullable reader can recover; its rejected result must not become a hit.
    live = true;
    expect((await cache.list(bound)).map(row => row.projectId)).toEqual(['fresh']);
    expect(list).toHaveBeenCalledTimes(2);
  });

  it('discards an invalidated SWR result instead of warming it for a later live read', async () => {
    vi.stubEnv('OD_MULTI_USER', '1'); vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(0);
    const response = deferred<NativeHubTeamProjectRecord[]>();
    let live = true;
    const list = vi.fn().mockResolvedValueOnce([catalogRecord('original')]).mockImplementationOnce(() => response.promise).mockResolvedValue([catalogRecord('fresh')]);
    const bound = bindResourceHubSession(principal(), () => live ? session('key-a') : null, { identityKey: 'opaque-a', owner: {} });
    const cache = createScopedNativeHubTeamProjectCatalogClientCache({ list, upsert: async () => null });
    await cache.list(bound); vi.setSystemTime(3001);
    expect((await cache.list(bound)).map(row => row.projectId)).toEqual(['original']);
    live = false; response.resolve([catalogRecord('late')]);
    await response.promise; await Promise.resolve(); await Promise.resolve();
    await expect(cache.list(bound)).rejects.toThrow('user session');
    live = true;
    expect((await cache.list(bound)).map(row => row.projectId)).toEqual(['original']);
    await Promise.resolve(); await Promise.resolve();
    expect((await cache.list(bound)).map(row => row.projectId)).toEqual(['fresh']);
    expect(list).toHaveBeenCalledTimes(3);
  });
});
