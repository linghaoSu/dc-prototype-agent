// Real git objects + external REST/smart HTTP. Hub authorization is covered
// separately by the native-server suite; this suite exercises graph/push seams.
import { execFileSync } from 'node:child_process';
import { chmod, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createRepositoryAssociationService, inspectAssociationTrees, type RepositoryAssociationInput } from '../../src/services/gitlab/associate.js';
import { createGitLabApi } from '../../src/services/gitlab/gitlab-api.js';
import { inTreeRepo } from '../../src/services/gitlab/connect.js';
import { readHead } from '../../src/services/project-history/repo.js';
import { scaffoldHarness, type ScaffoldHarness } from './helpers.js';

const git = (cwd: string, args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] }).trim();
describe('R3a existing repository graph and authority', () => {
  let h: ScaffoldHarness;
  afterEach(async () => { if (h) { await h.gitlab.close(); h.db.close(); await rm(h.dataDir, { recursive: true, force: true }); } });
  async function setup(remoteFiles: Record<string, string> = { 'remote.html': '<p>remote</p>' }) {
    h = await scaffoldHarness(); h.insertManagedProject('associated');
    const root = path.join(h.projectsDir, 'associated'); await mkdir(root, { recursive: true });
    const localVersions: string[] = [];
    for (let i = 1; i <= 2; i += 1) {
      await writeFile(path.join(root, 'local.html'), `<p>local ${i}</p>`);
      const result = await h.history.commitRun({ project: h.project('associated'), actor: h.actorU, runId: `local-${i}`, paths: ['local.html'], prompt: 'local' });
      expect(result.kind).toBe('committed'); localVersions.push((await readHead(h.git, inTreeRepo(root)))!);
    }
    const dots = { '.gitignore': await readFile(path.join(root, '.gitignore'), 'utf8'), '.gitattributes': await readFile(path.join(root, '.gitattributes'), 'utf8') };
    const remote = await h.gitlab.createProject({ pathWithNamespace: 'platform-design/existing', groupId: 100, creatorId: 42, seed: { ...dots, ...remoteFiles } });
    const initialRemote = h.gitlab.headOf('platform-design/existing', 'refs/heads/main');
    const remoteHead = await h.gitlab.seedCommit('platform-design/existing', 'main', { 'other.html': '<p>other</p>' });
    let persisted: RepositoryAssociationInput | undefined;
    const service = createRepositoryAssociationService({ git: h.git, api: createGitLabApi({ gitlabUrl: () => h.gitlab.url }), remote: h.remote, lease: h.lease, clones: h.clones, limits: { maxFileBytes: 1024 * 1024, maxFilesPerCommit: 2000 }, projectRoot: () => root, repositoryInUse: () => false, persistPlan: (_id, input) => { persisted = structuredClone(input); }, gitlabUrl: () => h.gitlab.url });
    const inspect = () => service.inspect(h.actorU, 'associated', localVersions[1]!, remote.id, async () => ({ workspaceId: 'group100', workspaceMemberId: 'm-u', workspaceType: 'team' }));
    return { root, remote, initialRemote, remoteHead, localVersions, service, inspect, persisted: () => persisted };
  }
  it('preserves both reachable graphs, first-parent local history and current files; pushes only the new own line', async () => {
    const s = await setup(); const checked = await s.inspect(); expect(checked.preview.canAssociate).toBe(true);
    const project = { id: 'associated', metadata: { gitlab: { provider: 'gitlab' as const, projectId: s.remote.id, pathWithNamespace: 'platform-design/existing', webUrl: `${h.gitlab.url}/platform-design/existing`, defaultBranch: 'main', namespaceKind: 'group' as const, groupId: 100, ...s.service.metadata(checked.plan), namespaceId: 100, visibility: checked.preview.repository.visibility } } };
    const prepared = await s.service.prepare(h.actorU, project, checked.plan);
    expect(s.persisted()?.preparedVersionId).toBe(prepared);
    await s.service.push(h.actorU, project, checked.plan);
    expect(h.gitlab.headOf('platform-design/existing', 'refs/heads/main')).toBe(s.remoteHead);
    expect(await readHead(h.git, inTreeRepo(s.root))).toBe(s.localVersions[1]);
    expect(git(s.remote.bareDir, ['rev-parse', `${prepared}^1`])).toBe(s.localVersions[1]);
    expect(git(s.remote.bareDir, ['rev-parse', `${prepared}^2`])).toBe(s.remoteHead);
    for (const sha of [...s.localVersions, s.initialRemote, s.remoteHead]) expect(() => git(s.remote.bareDir, ['merge-base', '--is-ancestor', sha, prepared])).not.toThrow();
    const firstParent = git(s.remote.bareDir, ['log', '--first-parent', '--format=%H', prepared]).split('\n');
    expect(firstParent).toEqual(expect.arrayContaining(s.localVersions));
    const clone = h.clones.cloneRootFor(h.actorU.hubUserId, 'associated');
    expect(await readFile(path.join(clone.root, 'local.html'), 'utf8')).toBe('<p>local 2</p>');
    expect(await readFile(path.join(clone.root, 'remote.html'), 'utf8')).toBe('<p>remote</p>');
    expect(await readFile(path.join(clone.root, 'other.html'), 'utf8')).toBe('<p>other</p>');
    expect(h.gitlab.requestLog.some(r => r.method !== 'GET' && r.path.startsWith('/api/v4/'))).toBe(false);
    expect(h.gitlab.pushedRefspecs.map(r => r.ref)).toEqual([checked.plan.ownRef]);
    expect(h.spawned.filter(p => p.argv.includes('push')).every(p => p.argv.at(-1) === `${checked.plan.ownRef}:${checked.plan.ownRef}`)).toBe(true);
    // Exact sealed retry adopts its own already-pushed object, no second receive.
    await s.service.push(h.actorU, project, structuredClone(s.persisted()!));
    expect(h.gitlab.pushedRefspecs).toHaveLength(1);
  });
  it('blocks conflicting files and foreign CI without any clone or remote write', async () => {
    const s = await setup({ 'local.html': '<p>different</p>' }); const checked = await s.inspect();
    expect(checked.preview.canAssociate).toBe(false); expect(checked.preview.conflicts).toContainEqual({ path: 'local.html', reason: 'content' });
    expect(h.gitlab.pushedRefspecs).toEqual([]); expect(s.persisted()).toBeUndefined();
    await h.gitlab.seedCommit('platform-design/existing', 'main', { '.gitlab-ci.yml': 'custom:\n  script: do-important-work\n' });
    const ci = await s.inspect(); expect(ci.preview.blockers).toContain('unsupported_ci'); expect(ci.preview.canAssociate).toBe(false);
    expect(await readHead(h.git, inTreeRepo(s.root))).toBe(s.localVersions[1]);
  });
  it('revalidates repository rights despite an existing clone and rejects stale remote snapshots', async () => {
    const s = await setup(); const checked = await s.inspect();
    const project = { id: 'associated', metadata: { gitlab: { provider: 'gitlab' as const, projectId: s.remote.id, pathWithNamespace: checked.preview.repository.pathWithNamespace, webUrl: checked.preview.repository.webUrl, defaultBranch: 'main', namespaceKind: 'group' as const, ...s.service.metadata(checked.plan), namespaceId: 100, visibility: checked.preview.repository.visibility } } };
    await h.clones.ensureUserClone(h.actorU, project);
    h.gitlab.accessLevel('glpat-fake-user-u-0001-SECRET-abcdefgh', 'platform-design/existing', 10);
    await expect(s.service.authority(h.actorU, project, 20)).rejects.toMatchObject({ code: 'GITLAB_FORBIDDEN', status: 403 });
    h.gitlab.accessLevel('glpat-fake-user-u-0001-SECRET-abcdefgh', 'platform-design/existing', 40);
    await h.gitlab.seedCommit('platform-design/existing', 'main', { 'late.html': '<p>late</p>' });
    await expect(s.service.verify(h.actorU, 'associated', checked.plan)).rejects.toMatchObject({ code: 'GITLAB_ASSOCIATION_REF_MOVED', status: 409 });
    expect(h.gitlab.pushedRefspecs).toEqual([]);
  });
  it('refuses unsaved managed dotfiles and executable-mode changes', async () => {
    const s = await setup();
    const ignore = await readFile(path.join(s.root, '.gitignore'));
    await writeFile(path.join(s.root, '.gitignore'), Buffer.concat([ignore, Buffer.from('\nlocal.html\n')]));
    expect((await s.inspect()).preview).toMatchObject({ canAssociate: false, blockers: ['uncommitted_changes'] });
    await writeFile(path.join(s.root, '.gitignore'), ignore);
    await chmod(path.join(s.root, 'local.html'), 0o755);
    expect((await s.inspect()).preview).toMatchObject({ canAssociate: false, blockers: ['uncommitted_changes'] });
    expect(h.gitlab.pushedRefspecs).toEqual([]);
  });
});

it('detects file-directory prefix collisions without choosing a side', () => {
  const entry = (p: string) => ({ path: p, mode: '100644', type: 'blob', sha: 'a'.repeat(40), size: 1 });
  expect(inspectAssociationTrees(new Map([['assets', entry('assets')]]), new Map([['assets/icon.svg', entry('assets/icon.svg')]])).conflicts).toContainEqual({ path: 'assets', reason: 'prefix' });
});
