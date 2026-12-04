// F14h §3.2 — a catalogue edit of a design system in GitLab is applied to the
// requester's clone as a change to specific files. Production lost an agent's
// manifest/DESIGN.md work when a rename mirrored the catalogue's older copy
// over the clone (A6/A7/A10), and binary assets and deletions never reached
// GitLab (B12).

import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';

import {
  createUserDesignSystemRevision,
  listUserDesignSystemRevisions,
  updateUserDesignSystem,
  updateUserDesignSystemRevisionStatus,
} from '../../../src/design-systems/index.js';
import { registerDesignSystemRoutes, type GitLabCatalogueEditor } from '../../../src/routes/design-systems.js';
import {
  CATALOGUE_BASE_FILE,
  readDesignSystemCatalogueBase,
  withDesignSystemCatalogueLock,
} from '../../../src/services/design-systems/gitlab/catalogue-refresh.js';
import type { DesignSystemGitLabRecord } from '../../../src/services/design-systems/gitlab/layout.js';
import { createDesignSystemOwnLineSync } from '../../../src/services/design-systems/gitlab/own-line-sync.js';
import { createFixture, fakeActor, type Fixture } from '../../project-history/helpers.js';

let f: Fixture | undefined;
afterEach(async () => { await f?.cleanup(); f = undefined; });

const ds = { id: 'ds-acme', designSystemId: 'acme' } as DesignSystemGitLabRecord;
const actor = fakeActor({ hubUserId: 'editor' });
const commitAs = ['-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '-q'];

const PUBLISHED_BODY = '# Acme\n\n> Category: Custom\n\nIntro paragraph.\n\nSpacer one.\n\nSpacer two.\n\n## Colors\n\nPrimary is blue.\n';
const manifest = (extra: Record<string, unknown> = {}) => `${JSON.stringify({ schemaVersion: 'od-design-system-project/v1', id: 'acme', name: 'Acme', version: '1.0.0', ...extra }, null, 2)}\n`;

async function setup(opts: { based?: boolean } = {}) {
  f = await createFixture();
  const fixture = f;
  const published: Record<string, string> = { 'DESIGN.md': PUBLISHED_BODY, 'manifest.json': manifest(), 'old.css': '.old{}\n' };
  for (const [name, body] of Object.entries(published)) await fixture.write('ds-acme', name, body);
  fixture.git('ds-acme', ['init', '-q', '-b', 'main']);
  fixture.git('ds-acme', ['add', '.']);
  fixture.git('ds-acme', [...commitAs, '-m', 'Published']);
  const base = fixture.git('ds-acme', ['rev-parse', 'HEAD']);
  const clone = await fixture.projectDir('ds-acme');
  const root = path.join(fixture.dataDir, 'design-systems');
  const dir = path.join(root, 'acme');
  await mkdir(dir, { recursive: true });
  for (const [name, body] of Object.entries(published)) await writeFile(path.join(dir, name), body);
  await writeFile(path.join(dir, 'metadata.json'), JSON.stringify({ title: 'Acme', artifactMode: 'agent-managed' }));
  if (opts.based !== false) await writeFile(path.join(dir, CATALOGUE_BASE_FILE), `${JSON.stringify({ commit: base })}\n`);
  const ownLine = {
    ensure: vi.fn().mockResolvedValue({ repo: { root: clone, gitDir: path.join(clone, '.git'), layout: 'in-tree' }, ref: { ref: 'refs/heads/main', slug: 'main' } }),
    push: vi.fn().mockResolvedValue(undefined),
  };
  const refreshCatalogue = vi.fn(async () => {});
  const sync = createDesignSystemOwnLineSync({
    git: fixture.service.git!, limits: fixture.service.limits, ownLine: ownLine as never,
    catalogueBase: () => readDesignSystemCatalogueBase(dir),
    refreshCatalogue,
    withCatalogueLock: (record, fn) => withDesignSystemCatalogueLock(fixture.dataDir, record.designSystemId, fn),
  });
  const renamed = vi.fn();
  const editor: GitLabCatalogueEditor = {
    root,
    apply: (input) => sync.applyEdit(actor, ds, input),
    withLock: (fn) => withDesignSystemCatalogueLock(fixture.dataDir, 'acme', fn),
    renamed,
  };
  const routes = new Map<string, (...args: any[]) => unknown>();
  const posts = new Map<string, (...args: any[]) => unknown>();
  const syncAssets = vi.fn();
  const services = registerDesignSystemRoutes({ get() {}, post: (route: string, handler: (...args: any[]) => unknown) => posts.set(route, handler), delete() {}, patch: (route: string, handler: (...args: any[]) => unknown) => routes.set(route, handler) } as never, {
    db: {}, paths: { USER_DESIGN_SYSTEMS_DIR: path.join(fixture.dataDir, 'personal-root-not-used'), CRAFT_DIR: '' }, projectFiles: {}, projectStore: {},
    workspaceResources: { getWorkspaceResource: () => undefined, getWorkspaceResourceByResourceId: () => undefined },
    verifyWorkspaceRequestAuthority: async () => { throw new Error('unexpected authority call'); },
    designSystems: { updateUserDesignSystem, updateUserDesignSystemRevisionStatus, canMutateUserDesignSystem: async () => true, syncUserDesignSystemAssetsFromWorkspace: syncAssets },
    generationJobs: {},
    gitlabCatalogueEditor: async () => editor,
    isGitLabDesignSystem: () => true,
  } as never);
  const call = async (route: string, request: Record<string, unknown>, table = routes) => {
    const res = { req: { method: 'PATCH', path: route }, status: vi.fn(), json: vi.fn() };
    res.status.mockReturnValue(res);
    await table.get(route)!({ headers: {}, get: () => undefined, ...request }, res);
    return res;
  };
  return { fixture, base, clone, dir, ownLine, refreshCatalogue, sync, renamed, call, syncAssets, posts, services };
}

async function agentCommits(fixture: Fixture, files: Record<string, string>) {
  for (const [name, body] of Object.entries(files)) await fixture.write('ds-acme', name, body);
  fixture.git('ds-acme', ['add', '.']);
  fixture.git('ds-acme', [...commitAs, '-m', 'Agent run']);
}

it('a rename keeps the agent\'s newer DESIGN.md and manifest and changes only the heading and name', async () => {
  const s = await setup();
  const agentBody = PUBLISHED_BODY.replace('Primary is blue.', 'Primary is the agent\'s teal; fonts registered.');
  await agentCommits(s.fixture, { 'DESIGN.md': agentBody, 'manifest.json': manifest({ fonts: ['assets/fonts/Inter.woff2'], logo: 'assets/logo.svg' }) });

  const res = await s.call('/api/design-systems/:id', { params: { id: 'user:acme' }, body: { title: 'Renamed Acme' } });

  expect(res.status, JSON.stringify(res.json.mock.calls)).not.toHaveBeenCalled();
  expect(s.fixture.git('ds-acme', ['show', 'HEAD:DESIGN.md'])).toBe(agentBody.replace('# Acme', '# Renamed Acme').trimEnd());
  expect(JSON.parse(s.fixture.git('ds-acme', ['show', 'HEAD:manifest.json']))).toMatchObject({ name: 'Renamed Acme', version: '1.0.0', fonts: ['assets/fonts/Inter.woff2'], logo: 'assets/logo.svg' });
  expect(s.fixture.git('ds-acme', ['show', '--name-only', '--format=', 'HEAD']).split('\n').sort()).toEqual(['DESIGN.md', 'manifest.json']);
  expect(s.fixture.git('ds-acme', ['show', 'HEAD:old.css'])).toBe('.old{}');
  expect(s.ownLine.push).toHaveBeenCalledWith(actor, ds, expect.objectContaining({ trigger: 'edit', ref: 'refs/heads/main' }));
  expect(s.renamed).toHaveBeenCalledWith('Renamed Acme');
  // The catalogue shows what was committed, not its older copy.
  expect(await readFile(path.join(s.dir, 'DESIGN.md'), 'utf8')).toContain('agent\'s teal');
});

// A project rename of the hidden ds-<id> project reaches GitLab through the
// same edit as PATCH /api/design-systems/:id { title } (not the catalogue only).
it('a rename requested through the hidden project is committed on the own line like a design-system rename', async () => {
  const s = await setup();
  const res = { status: vi.fn(), json: vi.fn() };
  res.status.mockReturnValue(res);

  const outcome = await s.services.renameGitLabDesignSystemForRequest({ headers: {}, get: () => undefined, params: { id: 'ds-acme' } }, res as never, 'user:acme', 'Renamed Acme');

  expect(outcome, JSON.stringify(res.json.mock.calls)).toBe('renamed');
  expect(res.status).not.toHaveBeenCalled();
  expect(JSON.parse(s.fixture.git('ds-acme', ['show', 'HEAD:manifest.json'])).name).toBe('Renamed Acme');
  expect(s.fixture.git('ds-acme', ['show', 'HEAD:DESIGN.md'])).toContain('# Renamed Acme');
  expect(s.ownLine.push).toHaveBeenCalledWith(actor, ds, expect.objectContaining({ trigger: 'edit' }));
  expect(s.renamed).toHaveBeenCalledWith('Renamed Acme');
  expect(await readFile(path.join(s.dir, 'DESIGN.md'), 'utf8')).toContain('# Renamed Acme');
});

it('a body save is merged with the agent\'s newer text instead of replacing it', async () => {
  const s = await setup();
  await agentCommits(s.fixture, { 'DESIGN.md': PUBLISHED_BODY.replace('Primary is blue.', 'Primary is teal.') });

  const saved = PUBLISHED_BODY.replace('Intro paragraph.', 'A sharper intro.');
  const res = await s.call('/api/design-systems/:id', { params: { id: 'user:acme' }, body: { body: saved } });

  expect(res.status, JSON.stringify(res.json.mock.calls)).not.toHaveBeenCalled();
  const committed = s.fixture.git('ds-acme', ['show', 'HEAD:DESIGN.md']);
  expect(committed).toContain('A sharper intro.');
  expect(committed).toContain('Primary is teal.');
});

it('accepting an old revision merges three-way onto the clone instead of reverting newer work', async () => {
  const s = await setup();
  const revision = await createUserDesignSystemRevision(path.dirname(s.dir), 'user:acme', {
    feedback: 'tighten the intro',
    baseBody: PUBLISHED_BODY,
    proposedBody: PUBLISHED_BODY.replace('Intro paragraph.', 'Revised intro.'),
    fileChanges: [{ path: 'tokens.css', baseContent: '', proposedContent: ':root{--brand:#123}\n' }],
  });
  await agentCommits(s.fixture, { 'DESIGN.md': PUBLISHED_BODY.replace('Primary is blue.', 'Primary is teal.') });

  const res = await s.call('/api/design-systems/:id/revisions/:revisionId', { params: { id: 'user:acme', revisionId: revision!.id }, body: { status: 'accepted' } });

  expect(res.status, JSON.stringify(res.json.mock.calls)).not.toHaveBeenCalled();
  const committed = s.fixture.git('ds-acme', ['show', 'HEAD:DESIGN.md']);
  expect(committed).toContain('Revised intro.');
  expect(committed).toContain('Primary is teal.');
  expect(s.fixture.git('ds-acme', ['show', 'HEAD:tokens.css'])).toBe(':root{--brand:#123}');
  expect(await readFile(path.join(s.dir, 'DESIGN.md'), 'utf8')).toContain('Primary is teal.');
});

it('refuses a conflicting revision with DS_CATALOGUE_STALE over HTTP and changes nothing', async () => {
  const s = await setup();
  const revision = await createUserDesignSystemRevision(path.dirname(s.dir), 'user:acme', {
    feedback: 'recolor',
    baseBody: PUBLISHED_BODY,
    proposedBody: PUBLISHED_BODY.replace('Primary is blue.', 'Primary is red.'),
  });
  await agentCommits(s.fixture, { 'DESIGN.md': PUBLISHED_BODY.replace('Primary is blue.', 'Primary is teal.') });
  const head = s.fixture.git('ds-acme', ['rev-parse', 'HEAD']);

  const res = await s.call('/api/design-systems/:id/revisions/:revisionId', { params: { id: 'user:acme', revisionId: revision!.id }, body: { status: 'accepted' } });

  expect(res.status).toHaveBeenCalledWith(409);
  expect(res.json).toHaveBeenCalledWith({ error: expect.objectContaining({ code: 'DS_CATALOGUE_STALE' }) });
  expect(s.fixture.git('ds-acme', ['rev-parse', 'HEAD'])).toBe(head);
  expect(await readFile(path.join(s.dir, 'DESIGN.md'), 'utf8')).toBe(PUBLISHED_BODY);
  expect((await listUserDesignSystemRevisions(path.dirname(s.dir), 'user:acme'))?.[0]?.status).toBe('pending');
  expect(s.ownLine.push).not.toHaveBeenCalled();
});

it('commits binary assets and deletions on the own line', async () => {
  const s = await setup();
  const logo = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0xff, 0x00]);
  const out = await s.sync.applyEdit(actor, ds, {
    title: 'upload logo',
    plan: async () => [
      { path: 'assets/logo.png', op: 'write', content: logo },
      { path: 'old.css', op: 'delete' },
    ],
  });

  expect(out.sha).toBe(s.fixture.git('ds-acme', ['rev-parse', 'HEAD']));
  expect(s.fixture.git('ds-acme', ['ls-tree', '-r', '--name-only', 'HEAD']).split('\n')).toEqual(expect.arrayContaining(['assets/logo.png']));
  expect(s.fixture.git('ds-acme', ['ls-tree', '-r', '--name-only', 'HEAD'])).not.toContain('old.css');
  expect(s.fixture.git('ds-acme', ['cat-file', '-s', 'HEAD:assets/logo.png'])).toBe(String(logo.length));
});

it('an unbased catalogue is refreshed before any edit and refused while still unbased', async () => {
  const s = await setup({ based: false });
  const res = await s.call('/api/design-systems/:id', { params: { id: 'user:acme' }, body: { title: 'Renamed Acme' } });

  expect(s.refreshCatalogue).toHaveBeenCalledWith(actor, ds);
  expect(res.status).toHaveBeenCalledWith(409);
  expect(res.json).toHaveBeenCalledWith({ error: expect.objectContaining({ code: 'DS_CATALOGUE_STALE' }) });
  expect(s.fixture.git('ds-acme', ['rev-list', '--count', 'HEAD'])).toBe('1');
  expect(JSON.parse(await readFile(path.join(s.dir, 'manifest.json'), 'utf8')).name).toBe('Acme');

  // Once the refresh records the team version, the edit proceeds.
  s.refreshCatalogue.mockImplementation(async () => {
    await writeFile(path.join(s.dir, CATALOGUE_BASE_FILE), `${JSON.stringify({ commit: s.base })}\n`);
  });
  const retried = await s.call('/api/design-systems/:id', { params: { id: 'user:acme' }, body: { title: 'Renamed Acme' } });
  expect(retried.status, JSON.stringify(retried.json.mock.calls)).not.toHaveBeenCalled();
  expect(JSON.parse(s.fixture.git('ds-acme', ['show', 'HEAD:manifest.json'])).name).toBe('Renamed Acme');
});

it('asset sync of a design system in GitLab is a no-op success, never a provider listFiles', async () => {
  const s = await setup();
  const res = await s.call('/api/design-systems/:id/sync-assets', { params: { id: 'user:acme' } }, s.posts);

  expect(res.status, JSON.stringify(res.json.mock.calls)).not.toHaveBeenCalled();
  expect(res.json).toHaveBeenCalledWith({ synced: [] });
  expect(s.syncAssets).not.toHaveBeenCalled();
  expect(s.fixture.git('ds-acme', ['rev-list', '--count', 'HEAD'])).toBe('1');
});
