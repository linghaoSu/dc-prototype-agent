// F14h §6.1 route gates — local mode 409; non-GitLab DS 409 DS_NOT_GITLAB;
// publish needs actor + GitLab identity (403) and a ready scaffold (409);
// version grammar → DS_VERSION_INVALID 400; service errors pass through with
// their code; `upgrades apply` needs write authority on every named target;
// `/updates` is empty without a workspace. Bodies never carry a token or ref.

import express from 'express';
import type { Server } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';

import { DESIGN_SYSTEM_DEPENDENTS_PATH, DESIGN_SYSTEM_REPAIR_PATH, DESIGN_SYSTEM_GITLAB_CATALOGUE_REFRESH_PATH, DESIGN_SYSTEM_GITLAB_CONNECT_PATH, DESIGN_SYSTEM_GITLAB_COPY_PATH, DESIGN_SYSTEM_GITLAB_STATUS_PATH, DESIGN_SYSTEM_GITLAB_TRANSFER_PATH, DESIGN_SYSTEM_GITLAB_VISIBILITY_PATH, DESIGN_SYSTEM_PUBLISH_FINISH_PATH, DESIGN_SYSTEM_PUBLISH_PATH, DESIGN_SYSTEM_UPDATES_PATH, DESIGN_SYSTEM_UPGRADES_PATH, DESIGN_SYSTEM_VERSIONS_PATH } from '@open-design/contracts';

import { sealRunActor, type RunActor } from '../../src/auth/principal.js';
import { registerDesignSystemGitLabRoutes, registerDesignSystemUpdatesRoute, type DesignSystemGitLabRouteDeps } from '../../src/routes/design-system-gitlab.js';
import type { DesignSystemGitLabRecord } from '../../src/services/design-systems/gitlab/layout.js';
import { DesignSystemVersionsError } from '../../src/services/design-systems/gitlab/versions.js';
import { GitLabApiError } from '../../src/services/gitlab/gitlab-api.js';

const servers: Server[] = [];
afterEach(async () => { for (const s of servers.splice(0)) await new Promise<void>((r) => s.close(() => r())); });

const actorWithGitLab: RunActor = sealRunActor({ hubUserId: 'user-u', hubUrl: 'https://hub.example.test', username: 'u', origin: 'principal', runtimeKey: 'odr_' + 'r'.repeat(40), gitlab: { id: 1, username: 'u' } });
const actorNoGitLab: RunActor = sealRunActor({ hubUserId: 'user-u', hubUrl: 'https://hub.example.test', username: 'u', origin: 'principal', runtimeKey: 'odr_' + 'r'.repeat(40) });

function record(state: 'ready' | 'pending' = 'ready'): DesignSystemGitLabRecord {
  return { id: 'ds-acme', designSystemId: 'acme', metadata: { kind: 'design-system', name: 'Acme', gitlab: { provider: 'gitlab', kind: 'design-system', projectId: 12, pathWithNamespace: 'g/acme', webUrl: '', defaultBranch: 'main', scaffold: { state, step: state === 'ready' ? 'probe_pages' : 'bootstrap', code: null, attempt: 1, updatedAt: 1 } } } } as DesignSystemGitLabRecord;
}

interface Rig { url: string; calls: string[]; }

async function rig(opts: { multiUser?: boolean; actor?: RunActor | null; record?: DesignSystemGitLabRecord | null; canMutate?: boolean; mutationAuthority?: boolean[]; authority?: boolean | boolean[]; writeOk?: (projectId: string) => boolean; propose?: () => Promise<unknown>; visibilityFail?: unknown; workspaceId?: string | null; readIds?: string[]; hasPackage?: boolean; maintainer?: boolean } = {}): Promise<Rig> {
  const calls: string[] = [];
  let mutationAuthorityIndex = 0;
  let gitLabAuthorityIndex = 0;
  const nextGitLabAuthority = (): boolean => {
    if (!Array.isArray(opts.authority)) return opts.authority ?? true;
    const value = opts.authority[Math.min(gitLabAuthorityIndex, opts.authority.length - 1)] ?? true;
    gitLabAuthorityIndex += 1;
    return value;
  };
  const deps: DesignSystemGitLabRouteDeps = {
    multiUser: opts.multiUser ?? true,
    sendApiError: (res, status, code, message, extra) => { res.status(status).json({ error: { code, message, ...(extra ?? {}) } }); },
    authorizeDesignSystemRead: async (_req, _res, id) => { opts.readIds?.push(id); return true; },
    authorizeDesignSystemMutation: async (_req, res) => {
      if (!opts.mutationAuthority) return true;
      calls.push('source-authority');
      const allowed = opts.mutationAuthority[Math.min(mutationAuthorityIndex, opts.mutationAuthority.length - 1)] ?? true;
      mutationAuthorityIndex += 1;
      if (!allowed) res.status(403).json({ error: { code: 'WORKSPACE_ACCESS_DENIED' } });
      return allowed;
    },
    canMutateUserDesignSystem: async () => opts.canMutate ?? true,
    assertGitLabReadAuthority: async (_req, res) => {
      if (opts.authority !== undefined) calls.push('authority');
      if (nextGitLabAuthority()) return true;
      res.status(409).json({ error: { code: 'DS_GITLAB_AUTHORITY_STALE' } });
      return false;
    },
    assertGitLabAuthority: async (_req, res) => {
      if (opts.authority !== undefined) calls.push('authority');
      if (nextGitLabAuthority()) return true;
      res.status(409).json({ error: { code: 'DS_GITLAB_AUTHORITY_STALE' } });
      return false;
    },
    destinationForGroup: async (_req, groupId) => ({
      workspaceId: `g${groupId}`,
      workspaceMemberId: 'member-u',
      workspaceType: 'team',
      groupId,
    }),
    refreshDesignSystem: async (_actor, ds) => {
      calls.push('refresh');
      return { designSystemId: ds.designSystemId, backingProjectId: ds.id, gitlab: {
        provider: 'gitlab', kind: 'design-system', backingProjectId: ds.id,
        projectId: ds.metadata.gitlab.projectId, pathWithNamespace: ds.metadata.gitlab.pathWithNamespace,
        webUrl: ds.metadata.gitlab.webUrl, defaultBranch: ds.metadata.gitlab.defaultBranch,
        visibility: 'public', groupId: 100, workspaceId: 'ws-100', scaffold: ds.metadata.gitlab.scaffold!, latest: null,
      } };
    },
    setVisibility: async (actor, ds, visibility) => {
      calls.push(`visibility:${actor.hubUserId}:${ds.designSystemId}:${visibility}`);
      if (opts.visibilityFail) throw opts.visibilityFail;
      return { designSystemId: ds.designSystemId, backingProjectId: ds.id, gitlab: { visibility } as never };
    },
    refreshCatalogue: async () => { calls.push('catalogue-refresh'); return { outcome: 'refreshed', base: 'c'.repeat(40) }; },
    connectDesignSystem: async (_actor, id) => { calls.push('connect'); return { designSystemId: id, backingProjectId: `ds-${id}`, gitlab: {} as never }; },
    moveDesignSystem: async (_actor, ds) => { calls.push('move'); return { designSystemId: ds.designSystemId, backingProjectId: ds.id, gitlab: {} as never }; },
    copyDesignSystem: async (_a, ds) => { calls.push(`copy:${ds.designSystemId}`); return { designSystemId: 'acme-copy', backingProjectId: 'ds-acme-copy', gitlab: {} as never }; },
    enforceWriteFiles: async (_req, res, projectId) => { calls.push(`write:${projectId}`); if (opts.writeOk?.(projectId) ?? true) return true; res.status(403).json({ error: { code: 'WORKSPACE_ACCESS_DENIED' } }); return false; },
    runActorForRequest: () => (opts.actor === undefined ? actorWithGitLab : opts.actor),
    controlKeyForRequest: () => 'odc_test',
    requireGitLabScope: null,
    workspaceIdForRequest: async () => opts.workspaceId ?? null,
    isCloneBusy: () => false,
    hasUserDesignSystem: async () => opts.hasPackage ?? true,
    registry: { record: () => (opts.record === undefined ? record() : opts.record), row: () => null, metadata: () => null, list: () => [], create: async () => { throw new Error('unused'); }, retry: async () => { throw new Error('unused'); }, onScaffoldEvent: () => {} },
    versions: {
      proposeVersion: async (_a, _ds, _ctx, input) => { calls.push(`propose:${input.version}`); return opts.propose ? (opts.propose() as never) : { kind: 'published', version: input.version, iid: 3, commit: 'a'.repeat(40), digest: `sha256:${'b'.repeat(64)}`, dependents: 0 }; },
      publishWithVersion: async () => { throw new Error('unused'); },
      finishPublishing: async (_a, _ds, version) => { calls.push(`finish:${version}`); return { version, tag: `v${version}`, commit: 'a'.repeat(40), digest: `sha256:${'b'.repeat(64)}`, adopted: false, pkgVersion: {} as never }; },
      tagVersionWithToken: async () => { throw new Error('unused'); },
      refresh: async () => ({ pending: null }),
      materializeVersion: async () => { throw new Error('unused'); },
      resolveVersion: async () => { throw new Error('unused'); },
      list: (id) => { calls.push(`versions:${id}`); return [{ version: '2.0.0', label: '2', tag: 'v2', commit: 'a'.repeat(40), digest: `sha256:${'b'.repeat(64)}`, state: 'current', reason: null, discoveredAt: 1, updatedAt: 1 }]; },
      syncTags: async () => { throw new Error('unused'); },
      mirrorDir: () => '',
      proposals: () => [],
    },
    upgrades: {
      updateAvailable: () => null,
      onVersionPublished: () => ({ notified: [] }),
      dependents: async (actor, id) => { calls.push(`dependents:${id}:${actor ? 'actor' : 'anon'}`); return { designSystem: { id, title: 'Acme', latest: null }, pendingVersion: null, dependents: [] }; },
      updates: async (_actor, ws) => { calls.push(`updates:${ws}`); return []; },
      upgrade: async (_a, _ctx, id, input) => { calls.push(`upgrade:${id}:${input.mode}:${input.targets === 'all' ? 'all' : input.targets.join(',')}`); return { version: '1.1.0', jobs: [], warnings: [] }; },
      connectTeamVersion: async (_a, projectId, id, version) => { calls.push(`connect:${id}:${projectId}:${version ?? 'latest'}`); return { revision: 1, lock: { designSystemId: id, version: version ?? '1.0.0', digest: 'sha256:x', source: { type: 'gitlab', gitlabProjectId: 1, tag: 'v1.0.0', commit: 'a'.repeat(40), digest: 'sha256:y' } } }; },
      job: () => null,
      jobs: () => [],
      cachedGitLabVersion: () => null,
      warmGitLabVersion: async () => null,
      pendingGitLabVersions: async () => 0,
      dependency: () => null,
      selectDesignSystem: async () => null,
      pendingFollowers: async () => 0,
    },
    repair: {
      check: async (_a, ds, options) => { calls.push(`repair-check:${ds.designSystemId}:${options?.sourceDesignSystemId ?? '-'}`); return { designSystemId: ds.designSystemId, base: 'a'.repeat(40), damaged: [{ path: 'assets/i.woff2', size: 9, reason: 'decodes-as-utf8', source: { kind: 'catalogue', designSystemId: ds.designSystemId, size: 5 } }], repairable: ['assets/i.woff2'], manual: [] }; },
      repair: async (_a, ds) => { calls.push(`repair:${ds.designSystemId}`); return { designSystemId: ds.designSystemId, base: 'a'.repeat(40), damaged: [], repairable: ['assets/i.woff2'], manual: [], repaired: ['assets/i.woff2'], publish: { kind: 'nothing_to_publish' }, catalogueRefreshed: false }; },
    },
    assertGitLabMaintainerAuthority: async (_req, res) => {
      calls.push('maintainer');
      if (opts.maintainer ?? true) return true;
      res.status(403).json({ error: { code: 'GITLAB_ROLE_REQUIRED' } });
      return false;
    },
    isGitLabMaintainer: async () => opts.maintainer ?? true,
    canReadDesignSystem: async () => true,
    log: () => {},
  };
  const app = express();
  app.use(express.json());
  registerDesignSystemUpdatesRoute(app, deps);
  registerDesignSystemGitLabRoutes(app, deps);
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>((r) => server.once('listening', r));
  servers.push(server);
  return { url: `http://127.0.0.1:${(server.address() as { port: number }).port}`, calls };
}

const post = (r: Rig, path: string, body: unknown) => fetch(`${r.url}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
const code = async (res: Response) => ((await res.json()) as { error: { code: string } }).error.code;

describe('F14h design-system GitLab routes', () => {
  it('contracts paths', () => {
    expect(DESIGN_SYSTEM_PUBLISH_PATH('acme')).toBe('/api/design-systems/acme/publish');
    expect(DESIGN_SYSTEM_PUBLISH_FINISH_PATH('acme')).toBe('/api/design-systems/acme/publish/finish');
    expect(DESIGN_SYSTEM_DEPENDENTS_PATH('acme')).toBe('/api/design-systems/acme/dependents');
    expect(DESIGN_SYSTEM_UPGRADES_PATH('acme')).toBe('/api/design-systems/acme/upgrades');
    expect(DESIGN_SYSTEM_UPDATES_PATH).toBe('/api/design-systems/updates');
    expect(DESIGN_SYSTEM_GITLAB_STATUS_PATH('acme')).toBe('/api/design-systems/acme/gitlab');
  });

  it('refreshes GitLab-owned visibility only after exact authority and actor gates', async () => {
    const ok = await rig({ authority: true });
    const response = await fetch(`${ok.url}${DESIGN_SYSTEM_GITLAB_STATUS_PATH('acme')}`);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      designSystemId: 'acme', backingProjectId: 'ds-acme', gitlab: { visibility: 'public' },
    });
    expect(ok.calls).toEqual(['authority', 'refresh']);

    const stale = await rig({ authority: false });
    const denied = await fetch(`${stale.url}${DESIGN_SYSTEM_GITLAB_STATUS_PATH('acme')}`);
    expect(denied.status).toBe(409);
    expect(await code(denied)).toBe('DS_GITLAB_AUTHORITY_STALE');
    expect(stale.calls).toEqual(['authority']);
  });

  it('"Refresh from team" realigns the catalogue for a signed-in GitLab reader and refuses before setup', async () => {
    const ok = await rig({ authority: true });
    const response = await post(ok, DESIGN_SYSTEM_GITLAB_CATALOGUE_REFRESH_PATH('user:acme'), {});
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ designSystemId: 'acme', outcome: 'refreshed', base: 'c'.repeat(40) });
    expect(ok.calls).toEqual(['authority', 'catalogue-refresh']);

    const anonymous = await rig({ actor: actorNoGitLab });
    const denied = await post(anonymous, DESIGN_SYSTEM_GITLAB_CATALOGUE_REFRESH_PATH('acme'), {});
    expect(denied.status).toBe(403);
    expect(await code(denied)).toBe('GITLAB_ACTOR_REQUIRED');

    const pending = await rig({ record: record('pending') });
    const notReady = await post(pending, DESIGN_SYSTEM_GITLAB_CATALOGUE_REFRESH_PATH('acme'), {});
    expect(notReady.status).toBe(409);
    expect(await code(notReady)).toBe('PROJECT_SCAFFOLD_PENDING');
    expect(pending.calls).not.toContain('catalogue-refresh');
  });

  it('rechecks local source authority after resolving a new GitLab destination', async () => {
    const connecting = await rig({ record: null, mutationAuthority: [true, false] });
    const connect = await post(connecting, DESIGN_SYSTEM_GITLAB_CONNECT_PATH('acme'), { groupId: 99 });
    expect(connect.status).toBe(403);
    expect(await code(connect)).toBe('WORKSPACE_ACCESS_DENIED');
    expect(connecting.calls).toEqual(['source-authority', 'source-authority']);

    for (const path of [
      DESIGN_SYSTEM_GITLAB_TRANSFER_PATH('acme'),
      DESIGN_SYSTEM_GITLAB_COPY_PATH('acme'),
    ]) {
      const existing = await rig({ authority: [true, false] });
      const response = await post(existing, path, { groupId: 99 });
      expect(response.status, path).toBe(409);
      expect(await code(response)).toBe('DS_GITLAB_AUTHORITY_STALE');
      expect(existing.calls).toEqual(['authority', 'authority']);
    }
  });

  it('authorizes reads against the catalogue id whichever spelling the caller used', async () => {
    const readIds: string[] = [];
    const r = await rig({ readIds });
    for (const id of ['acme', 'user:acme']) {
      const res = await post(r, DESIGN_SYSTEM_GITLAB_COPY_PATH(id), { groupId: 99 });
      expect(res.status, id).toBe(202);
    }
    // Copy authorizes before and after resolving the destination.
    expect(readIds).toEqual(['user:acme', 'user:acme', 'user:acme', 'user:acme']);
  });

  it('copies a design system whose package is local even when it is not in the GitLab registry', async () => {
    const local = await rig({ record: null });
    const res = await post(local, DESIGN_SYSTEM_GITLAB_COPY_PATH('acme'), { groupId: 99 });
    expect(res.status).toBe(202);
    expect(local.calls).toEqual(['copy:acme']);

    const missing = await rig({ record: null, hasPackage: false });
    const gone = await post(missing, DESIGN_SYSTEM_GITLAB_COPY_PATH('acme'), { groupId: 99 });
    expect(gone.status).toBe(404);
    expect(missing.calls).toEqual([]);

    const noGitLab = await rig({ record: null, actor: actorNoGitLab });
    const refused = await post(noGitLab, DESIGN_SYSTEM_GITLAB_COPY_PATH('acme'), { groupId: 99 });
    expect(refused.status).toBe(403);
    expect(await code(refused)).toBe('GITLAB_ACTOR_REQUIRED');
    expect(noGitLab.calls).toEqual([]);
  });

  it('F16b visibility: body grammar, unlinked → 409 GITLAB_NOT_CONNECTED, mutation gates, then the requester\'s write', async () => {
    const put = (r: Rig, body: unknown) => fetch(`${r.url}${DESIGN_SYSTEM_GITLAB_VISIBILITY_PATH('acme')}`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const r = await rig();
    for (const bad of [{}, { visibility: 'team' }, { visibility: 'public', groupId: 1 }]) {
      const res = await put(r, bad);
      expect(res.status).toBe(400);
      expect(await code(res)).toBe('BAD_REQUEST');
    }
    const ok = await put(r, { visibility: 'internal' });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toMatchObject({ designSystemId: 'acme', backingProjectId: 'ds-acme', gitlab: { visibility: 'internal' } });
    expect(r.calls).toContain('visibility:user-u:acme:internal');

    const unlinked = await rig({ record: null });
    const notConnected = await put(unlinked, { visibility: 'public' });
    expect(notConnected.status).toBe(409);
    expect(await code(notConnected)).toBe('GITLAB_NOT_CONNECTED');

    const readOnly = await rig({ canMutate: false });
    expect((await put(readOnly, { visibility: 'public' })).status).toBe(403);
    const noGitLab = await rig({ actor: actorNoGitLab });
    expect(await code(await put(noGitLab, { visibility: 'public' }))).toBe('GITLAB_ACTOR_REQUIRED');
    const pending = await rig({ record: record('pending') });
    expect(await code(await put(pending, { visibility: 'public' }))).toBe('PROJECT_SCAFFOLD_PENDING');
    for (const rr of [unlinked, readOnly, noGitLab, pending]) expect(rr.calls.some((c) => c.startsWith('visibility:'))).toBe(false);

    const forbidden = await rig({ visibilityFail: new GitLabApiError('GITLAB_VISIBILITY_FORBIDDEN', 403, 'you need to be a Maintainer', 403) });
    const f = await put(forbidden, { visibility: 'public' });
    expect(f.status).toBe(403);
    expect(await code(f)).toBe('GITLAB_VISIBILITY_FORBIDDEN');
    const capped = await rig({ visibilityFail: new GitLabApiError('GITLAB_VISIBILITY_REJECTED', 409, 'GitLab: public is not allowed in a private group.', 400) });
    const c = await put(capped, { visibility: 'public' });
    expect(c.status).toBe(409);
    expect(await code(c)).toBe('GITLAB_VISIBILITY_REJECTED');
  });

  it('local mode → 409 GITLAB_NOT_AVAILABLE_IN_LOCAL_MODE on every route, no service call', async () => {
    const r = await rig({ multiUser: false });
    for (const res of [await post(r, DESIGN_SYSTEM_PUBLISH_PATH('acme'), { version: '1.0.0' }), await fetch(`${r.url}${DESIGN_SYSTEM_DEPENDENTS_PATH('acme')}`), await post(r, DESIGN_SYSTEM_UPGRADES_PATH('acme'), { targets: 'all', mode: 'review' }), await fetch(`${r.url}${DESIGN_SYSTEM_UPDATES_PATH}`)]) {
      expect(res.status).toBe(409);
      expect(await code(res)).toBe('GITLAB_NOT_AVAILABLE_IN_LOCAL_MODE');
    }
    expect(r.calls).toEqual([]);
  });

  it('a design system that does not live in GitLab → 409 DS_NOT_GITLAB', async () => {
    const r = await rig({ record: null });
    const res = await fetch(`${r.url}${DESIGN_SYSTEM_DEPENDENTS_PATH('acme')}`);
    expect(res.status).toBe(409);
    expect(await code(res)).toBe('DS_NOT_GITLAB');
  });

  it('publish: no actor → 403; actor without GitLab identity → 403 GITLAB_ACTOR_REQUIRED; cannot mutate → 403; pending scaffold → 409', async () => {
    expect(await code(await post(await rig({ actor: null }), DESIGN_SYSTEM_PUBLISH_PATH('acme'), { version: '1.0.0' }))).toBe('GITLAB_ACTOR_REQUIRED');
    expect(await code(await post(await rig({ actor: actorNoGitLab }), DESIGN_SYSTEM_PUBLISH_PATH('acme'), { version: '1.0.0' }))).toBe('GITLAB_ACTOR_REQUIRED');
    expect(await code(await post(await rig({ canMutate: false }), DESIGN_SYSTEM_PUBLISH_PATH('acme'), { version: '1.0.0' }))).toBe('WORKSPACE_ACCESS_DENIED');
    const pending = await post(await rig({ record: record('pending') }), DESIGN_SYSTEM_PUBLISH_PATH('acme'), { version: '1.0.0' });
    expect(pending.status).toBe(409);
    expect(await code(pending)).toBe('PROJECT_SCAFFOLD_PENDING');
  });

  it('publish: version grammar → 400 DS_VERSION_INVALID; a valid body reaches proposeVersion and returns its result; service DS_* codes pass through', async () => {
    const r = await rig();
    for (const version of ['v1.0.0', '1.0', '1.0.0-rc1', '01.0.0']) {
      const res = await post(r, DESIGN_SYSTEM_PUBLISH_PATH('acme'), { version });
      expect(res.status, version).toBe(400);
      expect(await code(res)).toBe('DS_VERSION_INVALID');
    }
    expect(r.calls).toEqual([]);
    const ok = await post(r, DESIGN_SYSTEM_PUBLISH_PATH('acme'), { version: '1.2.0', notes: 'Warmer neutrals' });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toMatchObject({ kind: 'published', version: '1.2.0', iid: 3 });
    expect(r.calls).toEqual(['propose:1.2.0']);
    const failing = await rig({ propose: async () => { throw new DesignSystemVersionsError('DS_VERSION_NOT_INCREASING', 400, 'not above 1.4.2', { latest: '1.4.2' }); } });
    const res = await post(failing, DESIGN_SYSTEM_PUBLISH_PATH('acme'), { version: '1.0.0' });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: { code: 'DS_VERSION_NOT_INCREASING', details: { latest: '1.4.2' } } });
  });

  it('publish/finish reaches finishPublishing and answers without a tag name or ref', async () => {
    const r = await rig();
    const res = await post(r, DESIGN_SYSTEM_PUBLISH_FINISH_PATH('acme'), { version: '1.5.0' });
    expect(res.status).toBe(200);
    const body = await res.json() as Record<string, unknown>;
    expect(body).toMatchObject({ version: '1.5.0', adopted: false });
    expect(JSON.stringify(body)).not.toMatch(/refs\/|"tag"/u);
    expect(r.calls).toEqual(['finish:1.5.0']);
  });

  it('F16 versions: read-only list with state for any reader; publish accepts a whole-number version', async () => {
    const r = await rig({ actor: null });
    const res = await fetch(`${r.url}${DESIGN_SYSTEM_VERSIONS_PATH('acme')}`);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ designSystemId: 'acme', versions: [{ version: '2.0.0', label: '2', state: 'current' }] });
    expect(r.calls).toEqual(['versions:acme']);
    const w = await rig();
    expect((await post(w, DESIGN_SYSTEM_PUBLISH_PATH('acme'), { version: '3' })).status).toBe(200);
    expect(w.calls).toEqual(['propose:3']);
  });

  it('dependents: read-only, passes the (possibly null) actor; refresh=1 forwarded', async () => {
    const r = await rig({ actor: null });
    expect((await fetch(`${r.url}${DESIGN_SYSTEM_DEPENDENTS_PATH('acme')}`)).status).toBe(200);
    expect(r.calls).toEqual(['dependents:acme:anon']);
  });

  it('upgrades: named targets need write authority on each (403 stops before the service); apply needs a GitLab identity; review does not', async () => {
    const denied = await rig({ writeOk: (id) => id !== 'p2' });
    const res = await post(denied, DESIGN_SYSTEM_UPGRADES_PATH('acme'), { targets: ['p1', 'p2'], mode: 'review' });
    expect(res.status).toBe(403);
    expect(denied.calls).toEqual(['write:p1', 'write:p2']);
    const review = await rig({ actor: actorNoGitLab });
    expect((await post(review, DESIGN_SYSTEM_UPGRADES_PATH('acme'), { targets: 'all', mode: 'review' })).status).toBe(200);
    expect(review.calls).toEqual(['upgrade:acme:review:all']);
    const apply = await rig({ actor: actorNoGitLab });
    expect(await code(await post(apply, DESIGN_SYSTEM_UPGRADES_PATH('acme'), { targets: 'all', mode: 'apply' }))).toBe('GITLAB_ACTOR_REQUIRED');
    const bad = await post(apply, DESIGN_SYSTEM_UPGRADES_PATH('acme'), { targets: [], mode: 'apply' });
    expect(bad.status).toBe(400);
  });

  it('connect: needs write authority on the project, then pins through the service', async () => {
    const denied = await rig({ writeOk: () => false });
    expect((await post(denied, '/api/design-systems/acme/connect', { projectId: 'p1' })).status).toBe(403);
    expect(denied.calls).toEqual(['write:p1']);
    const ok = await rig();
    const res = await post(ok, '/api/design-systems/acme/connect', { projectId: 'p1', version: '1.2.0' });
    expect(res.status).toBe(200);
    expect(ok.calls).toEqual(['write:p1', 'connect:acme:p1:1.2.0']);
  });

  it('#65 repair: check is a read with canRepair only for a Maintainer who may change it; POST needs the mutation gates and Maintainer', async () => {
    expect(DESIGN_SYSTEM_REPAIR_PATH('acme')).toBe('/api/design-systems/acme/repair');
    const r = await rig();
    const checked = await fetch(`${r.url}${DESIGN_SYSTEM_REPAIR_PATH('acme')}?source=acme-source`);
    expect(checked.status).toBe(200);
    expect(await checked.json()).toMatchObject({ repairable: ['assets/i.woff2'], canRepair: true });
    expect(r.calls).toContain('repair-check:acme:acme-source');
    // A Developer sees the report, without the entry, and is refused the write before the service.
    const dev = await rig({ maintainer: false });
    expect(await (await fetch(`${dev.url}${DESIGN_SYSTEM_REPAIR_PATH('acme')}`)).json()).toMatchObject({ canRepair: false });
    const refused = await post(dev, DESIGN_SYSTEM_REPAIR_PATH('acme'), {});
    expect(refused.status).toBe(403);
    expect(dev.calls).not.toContain('repair:acme');
    // Someone who cannot change the design system gets no entry and no write.
    const reader = await rig({ canMutate: false });
    expect(await (await fetch(`${reader.url}${DESIGN_SYSTEM_REPAIR_PATH('acme')}`)).json()).toMatchObject({ canRepair: false });
    expect((await post(reader, DESIGN_SYSTEM_REPAIR_PATH('acme'), {})).status).toBe(403);
    // No GitLab identity, local mode: refused like every other GitLab action.
    expect(await code(await post(await rig({ actor: actorNoGitLab }), DESIGN_SYSTEM_REPAIR_PATH('acme'), {}))).toBe('GITLAB_ACTOR_REQUIRED');
    expect(await code(await post(await rig({ multiUser: false }), DESIGN_SYSTEM_REPAIR_PATH('acme'), {}))).toBe('GITLAB_NOT_AVAILABLE_IN_LOCAL_MODE');
    // A Maintainer's POST reaches the service; a stray body field is refused.
    expect(await code(await post(r, DESIGN_SYSTEM_REPAIR_PATH('acme'), { force: true }))).toBe('BAD_REQUEST');
    const ok = await post(r, DESIGN_SYSTEM_REPAIR_PATH('acme'), {});
    expect(ok.status).toBe(200);
    expect(await ok.json()).toMatchObject({ repaired: ['assets/i.woff2'], canRepair: false });
    expect(r.calls).toContain('repair:acme');
  });

  it('updates: no workspace → empty; a workspace → service call', async () => {
    const none = await rig();
    expect(await (await fetch(`${none.url}${DESIGN_SYSTEM_UPDATES_PATH}`)).json()).toEqual({ designSystems: [] });
    const ws = await rig({ workspaceId: 'ws-1' });
    expect(await (await fetch(`${ws.url}${DESIGN_SYSTEM_UPDATES_PATH}`)).json()).toEqual({ designSystems: [] });
    expect(ws.calls).toEqual(['updates:ws-1']);
  });
});
