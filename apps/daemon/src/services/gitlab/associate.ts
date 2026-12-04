// R3a associates a compatible, nonempty repository without a default-branch
// push or any repository setting changes. Preview is read-only. The persisted
// plan contains server facts and version conditions, never credentials.
import { createHash } from 'node:crypto';
import { constants, promises as fs } from 'node:fs';
import path from 'node:path';
import { gitlabUrls, type GitLabProjectMetadata, type GitLabRepositoriesResponse, type GitLabRepositoryBlocker, type GitLabRepositoryCandidate, type GitLabRepositoryPreview } from '@open-design/contracts';
import type { RunActor } from '../../auth/principal.js';
import { isReservedProjectFilePath, validateProjectPath } from '../../projects.js';
import { GIT_TIMEOUTS, ProjectHistoryError, identityEnv, type GitTool } from '../project-history/git.js';
import { compareToWorking, listTreeEntries, type TreeEntry } from '../project-history/read.js';
import { formatCommitMessage } from '../project-history/message.js';
import { PROJECT_HISTORY_GITIGNORE_V1, PROJECT_HISTORY_GITIGNORE_V2, readHead, repoRunOpts, withRepoLock, writeTreeFromEntries, type RepoHandle, type RepoLimits } from '../project-history/repo.js';
import type { CloneService, GitLabProjectRecord } from './clone.js';
import type { GitRemote } from './git-remote.js';
import type { GitLabApi, GitLabProject, GitLabRepositoryApi } from './gitlab-api.js';
import { ciFileFor, PROJECT_HISTORY_GITLAB_CI_V1 } from './pages-ci.js';
import { ownBranchFor } from './refs.js';
import type { RetrySignal, TokenLeaseService } from './token-lease.js';
import type { GitLabWorkspaceDestination } from './workspace-destination.js';

const SHA = /^[0-9a-f]{40}$/u;
const ZERO = '0'.repeat(40);
const MAX_CONFLICTS = 100;
export interface RepositoryAssociationInput {
  actorId: string;
  repository: GitLabRepositoryCandidate;
  ownerId: number | null;
  localVersionId: string;
  remoteVersionId: string;
  ownRef: string;
  preparedVersionId?: string;
}
type Namespace = 'personal' | { groupId: number };
interface AssociationDeps {
  git: GitTool; api: GitLabApi & GitLabRepositoryApi; remote: GitRemote;
  lease: TokenLeaseService; clones: CloneService; limits: RepoLimits;
  projectRoot: (id: string) => string;
  /** Metadata/scaffold uniqueness is checked against the daemon's existing rows. */
  repositoryInUse: (repositoryId: number, exceptProjectId: string) => boolean;
  persistPlan: (projectId: string, plan: RepositoryAssociationInput) => void;
  gitlabUrl: () => string | null;
}
function refusal(code: string, message: string, details?: Record<string, unknown>): never {
  throw new ProjectHistoryError(code, 409, message, details);
}
function candidateFor(p: GitLabProject, base: string | null): GitLabRepositoryCandidate {
  const ns = p.namespace;
  if (!ns || !Number.isSafeInteger(ns.id) || ns.id <= 0 || !['user', 'group'].includes(ns.kind)
    || typeof ns.full_path !== 'string' || !ns.full_path || !Number.isSafeInteger(p.id) || p.id <= 0
    || typeof p.path_with_namespace !== 'string' || !/^[a-zA-Z0-9._-]+(?:\/[a-zA-Z0-9._-]+)+$/u.test(p.path_with_namespace)
    || p.path_with_namespace.split('/').some(s => s === '.' || s === '..') || !p.path_with_namespace.startsWith(`${ns.full_path}/`)
    || p.path_with_namespace.slice(ns.full_path.length + 1).includes('/')
    || !['private', 'internal', 'public'].includes(p.visibility ?? '') || typeof p.empty_repo !== 'boolean'
    || typeof p.archived !== 'boolean') refusal('GITLAB_ASSOCIATION_UNSUPPORTED', 'GitLab did not return a complete repository profile');
  const blockers: GitLabRepositoryBlocker[] = [];
  if (p.empty_repo) blockers.push('empty_repository');
  if (p.archived) blockers.push('archived');
  if (p.default_branch !== 'main') blockers.push('unsupported_default_branch');
  if (p.ci_config_path !== null && p.ci_config_path !== '' && p.ci_config_path !== '.gitlab-ci.yml') blockers.push('unsupported_ci_path');
  if (p.ci_config_path === undefined) blockers.push('unsupported_ci_path');
  if (p.merge_method !== 'merge') blockers.push('unsupported_merge_method');
  if (p.squash_option !== 'never') blockers.push('unsupported_squash');
  if (p.repository_access_level !== 'enabled' && p.repository_access_level !== 'private'
    || p.merge_requests_access_level !== 'enabled' && p.merge_requests_access_level !== 'private') blockers.push('unsupported_namespace');
  if (!base) throw new ProjectHistoryError('GITLAB_UNAVAILABLE', 503, 'GitLab is not configured');
  return { repositoryId: p.id, pathWithNamespace: p.path_with_namespace, webUrl: gitlabUrls({ gitlabUrl: base }).web(p.path_with_namespace),
    namespace: { kind: ns.kind === 'user' ? 'personal' : 'group', id: ns.id, fullPath: ns.full_path },
    defaultBranch: p.default_branch, empty: p.empty_repo, visibility: p.visibility as GitLabRepositoryCandidate['visibility'], blockers };
}
function namespaceFor(p: GitLabRepositoryCandidate): Namespace { return p.namespace.kind === 'personal' ? 'personal' : { groupId: p.namespace.id }; }
function safeEntry(e: { path: string; mode: string; type: string; size?: number }, limits: RepoLimits): boolean {
  try {
    return validateProjectPath(e.path) === e.path && !isReservedProjectFilePath(e.path)
      && e.path !== '.od-clone.json' && !e.path.split('/').some(s => s === '.git')
      && e.type === 'blob' && ['100644', '100755'].includes(e.mode)
      && (e.size === undefined || e.size <= limits.maxFileBytes);
  } catch { return false; }
}
const blobSha = (text: string): string => createHash('sha1').update(`blob ${Buffer.byteLength(text)}\0`).update(text).digest('hex');
const DAEMON_GITIGNORE_SHAS = new Set([blobSha(PROJECT_HISTORY_GITIGNORE_V1), blobSha(PROJECT_HISTORY_GITIGNORE_V2)]);

/**
 * #70: a repository the daemon created before `.gitignore` V2 and a project
 * created after it differ only in which daemon text they carry. That is not a
 * conflict: the local `.gitignore` (the prepared commit's base) wins.
 */
function dropDaemonGitignoreVersionSkew(local: Map<string, TreeEntry>, remote: Map<string, TreeEntry>): void {
  const a = local.get('.gitignore');
  const b = remote.get('.gitignore');
  if (a && b && a.sha !== b.sha && DAEMON_GITIGNORE_SHAS.has(a.sha) && DAEMON_GITIGNORE_SHAS.has(b.sha)) remote.delete('.gitignore');
}

/** Pure content oracle: no winner, no work-tree write, prefix conflicts included. */
export function inspectAssociationTrees(local: Map<string, TreeEntry>, remote: Map<string, TreeEntry>): Pick<GitLabRepositoryPreview, 'counts' | 'conflicts' | 'conflictsTruncated'> {
  const conflicts: GitLabRepositoryPreview['conflicts'] = [];
  let localOnly = 0, remoteOnly = 0, unchanged = 0;
  for (const [name, a] of local) {
    const b = remote.get(name);
    if (!b) localOnly += 1;
    else if (a.mode !== b.mode) conflicts.push({ path: name, reason: 'mode' });
    else if (a.sha !== b.sha) conflicts.push({ path: name, reason: 'content' });
    else unchanged += 1;
  }
  for (const name of remote.keys()) if (!local.has(name)) remoteOnly += 1;
  const names = [...new Set([...local.keys(), ...remote.keys()])].sort();
  for (let i = 0; i < names.length - 1; i += 1) if (names[i + 1]!.startsWith(`${names[i]!}/`)) conflicts.push({ path: names[i]!, reason: 'prefix' });
  return { counts: { localOnly, remoteOnly, unchanged, conflicts: conflicts.length }, conflicts: conflicts.slice(0, MAX_CONFLICTS), conflictsTruncated: conflicts.length > MAX_CONFLICTS };
}
function managedCi(bytes: Buffer): boolean {
  const text = bytes.toString('utf8');
  return text === PROJECT_HISTORY_GITLAB_CI_V1.subfolder || text === PROJECT_HISTORY_GITLAB_CI_V1['path-prefix'];
}
function sourceRepo(root: string): RepoHandle { return { root, gitDir: path.join(root, '.git'), layout: 'in-tree', ref: 'refs/heads/main' }; }

export function createRepositoryAssociationService(deps: AssociationDeps) {
  function assertAvailable(repositoryId: number, exceptProjectId: string): void {
    if (deps.repositoryInUse(repositoryId, exceptProjectId)) refusal('GITLAB_REPOSITORY_ALREADY_LINKED', 'this repository is already associated with a project');
  }
  async function facts(token: string, actor: RunActor, repositoryId: number, minimum: number, retry: RetrySignal): Promise<{ raw: GitLabProject; repository: GitLabRepositoryCandidate }> {
    const raw = await deps.api.project(token, repositoryId, retry);
    if (!raw || !actor.gitlab) throw new ProjectHistoryError('GITLAB_FORBIDDEN', 403, 'the repository is not available to the current user');
    const repository = candidateFor(raw, deps.gitlabUrl());
    if (repository.namespace.kind === 'personal') {
      if (raw.owner?.id !== actor.gitlab.id) throw new ProjectHistoryError('GITLAB_FORBIDDEN', 403, 'only your own personal repository can be associated');
    } else {
      const member = await deps.api.projectMember(token, repositoryId, actor.gitlab.id, retry);
      if (!member || member.id !== actor.gitlab.id || member.access_level < minimum) throw new ProjectHistoryError('GITLAB_FORBIDDEN', 403, 'current repository access is required');
    }
    return { raw, repository };
  }
  async function remoteTree(token: string, id: number, sha: string, retry: RetrySignal | null): Promise<Map<string, TreeEntry>> {
    const entries = new Map<string, TreeEntry>();
    for (let page = 1; page <= Math.ceil(deps.limits.maxFilesPerCommit / 100) + 1; page += 1) {
      const batch = await deps.api.repositoryTree(token, id, sha, page, retry);
      if (!Array.isArray(batch)) refusal('GITLAB_ASSOCIATION_UNSUPPORTED', 'GitLab did not return a repository tree');
      for (const e of batch) {
        if (e.type === 'tree') continue;
        if (!safeEntry(e, deps.limits) || !SHA.test(e.id) || entries.has(e.path)) refusal('GITLAB_ASSOCIATION_UNSUPPORTED', 'the repository contains unsupported files', { blockers: ['unsupported_files'] });
        if (entries.size >= deps.limits.maxFilesPerCommit) refusal('GITLAB_ASSOCIATION_UNSUPPORTED', 'repository file limit exceeded', { blockers: ['limit_exceeded'] });
        const blob = await deps.api.repositoryBlob(token, id, e.id, retry);
        if (!Number.isSafeInteger(blob.size) || blob.size < 0 || blob.size > deps.limits.maxFileBytes || blob.encoding !== 'base64'
          || typeof blob.content !== 'string' || blob.content.length > Math.ceil(deps.limits.maxFileBytes / 3) * 4 + 4) refusal('GITLAB_ASSOCIATION_UNSUPPORTED', 'repository file size limit exceeded', { blockers: ['limit_exceeded'] });
        const bytes = Buffer.from(blob.content, 'base64');
        const hash = createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
        if (hash !== e.id || bytes.length !== blob.size) refusal('GITLAB_ASSOCIATION_UNSUPPORTED', 'GitLab returned an inconsistent file snapshot');
        if (bytes.subarray(0, 128).toString('utf8').startsWith('version https://git-lfs.github.com/spec/v1\n')) refusal('GITLAB_ASSOCIATION_UNSUPPORTED', 'LFS files require a supported materializer', { blockers: ['unsupported_files'] });
        if (e.path === '.gitlab-ci.yml' && !managedCi(bytes)) refusal('GITLAB_ASSOCIATION_UNSUPPORTED', 'the existing CI pipeline will not be overwritten', { blockers: ['unsupported_ci'] });
        entries.set(e.path, { path: e.path, mode: e.mode, type: 'blob', sha: e.id, size: blob.size });
      }
      if (batch.length < 100) return entries;
    }
    refusal('GITLAB_ASSOCIATION_UNSUPPORTED', 'repository file limit exceeded', { blockers: ['limit_exceeded'] });
  }
  async function localTree(id: string, expected: string): Promise<Map<string, TreeEntry>> {
    const repo = sourceRepo(deps.projectRoot(id));
    if (await readHead(deps.git, repo) !== expected) refusal('GITLAB_ASSOCIATION_REF_MOVED', 'the local version changed; check the association again');
    const entries = await listTreeEntries(deps.git, repo, expected);
    if (entries.size > deps.limits.maxFilesPerCommit || [...entries.values()].some(e => !safeEntry(e, deps.limits))) refusal('GITLAB_ASSOCIATION_UNSUPPORTED', 'the local version contains unsupported files', { blockers: ['unsupported_files'] });
    // The generic history comparison deliberately skips daemon-owned dotfiles
    // and modes. Association must preserve the exact saved source snapshot.
    for (const entry of entries.values()) {
      const segments = entry.path.split('/');
      for (let i = 1; i < segments.length; i += 1) {
        const parent = await fs.lstat(path.join(repo.root, ...segments.slice(0, i))).catch(() => null);
        if (!parent?.isDirectory() || parent.isSymbolicLink()) refusal('GITLAB_ASSOCIATION_UNSUPPORTED', 'save local changes before checking the repository', { blockers: ['uncommitted_changes'] });
      }
      const file = path.join(repo.root, entry.path);
      const st = await fs.lstat(file).catch(() => null);
      if (!st?.isFile() || (st.mode & 0o111 ? '100755' : '100644') !== entry.mode) refusal('GITLAB_ASSOCIATION_UNSUPPORTED', 'save local changes before checking the repository', { blockers: ['uncommitted_changes'] });
      if (entry.path === '.gitignore' || entry.path === '.gitattributes') {
        const handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
        try {
          const held = await handle.stat();
          if (!held.isFile() || held.size > deps.limits.maxFileBytes) refusal('GITLAB_ASSOCIATION_UNSUPPORTED', 'save local changes before checking the repository', { blockers: ['uncommitted_changes'] });
          const bytes = await handle.readFile();
          if (createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex') !== entry.sha) refusal('GITLAB_ASSOCIATION_UNSUPPORTED', 'save local changes before checking the repository', { blockers: ['uncommitted_changes'] });
        } finally { await handle.close(); }
      }
    }
    if ((await compareToWorking({ git: deps.git, productName: 'Design Loom', productEmail: '' }, repo, expected)).length) refusal('GITLAB_ASSOCIATION_UNSUPPORTED', 'save local changes before checking the repository', { blockers: ['uncommitted_changes'] });
    const ci = entries.get('.gitlab-ci.yml');
    if (ci && !managedCi((await deps.git.run('cat-file', ['blob', '--end-of-options', ci.sha], repoRunOpts(repo))).stdout)) refusal('GITLAB_ASSOCIATION_UNSUPPORTED', 'the local CI pipeline will not be overwritten', { blockers: ['unsupported_ci'] });
    return entries;
  }
  async function inspectLeased(token: string, retry: RetrySignal, actor: RunActor, id: string, prior: string, repositoryId: number, destinationFor: (namespace: Namespace) => Promise<GitLabWorkspaceDestination>): Promise<{ preview: GitLabRepositoryPreview; plan: RepositoryAssociationInput; namespace: Namespace; destination: GitLabWorkspaceDestination }> {
      const { raw, repository } = await facts(token, actor, repositoryId, 40, retry);
      const namespace = namespaceFor(repository);
      const destination = await destinationFor(namespace);
      const branch = repository.defaultBranch ? await deps.api.branch(token, repositoryId, repository.defaultBranch, retry) : null;
      const remoteVersionId = branch?.commit.id ?? null;
      if (remoteVersionId !== null && !SHA.test(remoteVersionId)) refusal('GITLAB_ASSOCIATION_UNSUPPORTED', 'GitLab did not return a valid remote version');
      const seed = createHash('sha256').update(`${id}\0${actor.hubUserId}\0${prior}\0${remoteVersionId}`).digest('hex').slice(0, 24);
      const ownRef = ownBranchFor(actor, `associate-${seed}`).ref;
      let treeResult = inspectAssociationTrees(new Map(), new Map());
      const blockers = [...repository.blockers];
      if (!remoteVersionId && !blockers.includes('empty_repository')) blockers.push('empty_repository');
      if (blockers.length === 0 && remoteVersionId) {
        try {
          const local = await localTree(id, prior), remote = await remoteTree(token, repositoryId, remoteVersionId, retry);
          // Known managed CI is upgraded explicitly on the own line; custom CI
          // was refused by both tree readers before it reaches this exception.
          local.delete('.gitlab-ci.yml'); remote.delete('.gitlab-ci.yml');
          dropDaemonGitignoreVersionSkew(local, remote);
          treeResult = inspectAssociationTrees(local, remote);
          if (new Set([...local.keys(), ...remote.keys(), '.gitlab-ci.yml']).size > deps.limits.maxFilesPerCommit) blockers.push('limit_exceeded');
        }
        catch (error) {
          if (error instanceof ProjectHistoryError && error.code === 'GITLAB_ASSOCIATION_UNSUPPORTED' && Array.isArray(error.details?.blockers)) blockers.push(...error.details.blockers as GitLabRepositoryBlocker[]);
          else throw error;
        }
      }
      const preview: GitLabRepositoryPreview = { repository, source: { projectId: id, priorVersionId: prior }, remoteVersionId, destination: { workspaceId: destination.workspaceId, workspaceMemberId: destination.workspaceMemberId }, ownBranch: ownRef.slice('refs/heads/'.length), ...treeResult, blockers: [...new Set(blockers)], canAssociate: blockers.length === 0 && treeResult.counts.conflicts === 0 };
      return { preview, plan: { actorId: actor.hubUserId, repository, ownerId: raw.owner?.id ?? null, localVersionId: prior, remoteVersionId: remoteVersionId ?? '', ownRef }, namespace, destination };
  }
  async function inspect(actor: RunActor, id: string, prior: string, repositoryId: number, destinationFor: (namespace: Namespace) => Promise<GitLabWorkspaceDestination>): Promise<{ preview: GitLabRepositoryPreview; plan: RepositoryAssociationInput; namespace: Namespace; destination: GitLabWorkspaceDestination }> {
    assertAvailable(repositoryId, id);
    return deps.lease.withGitLabToken(actor, { operation: 'api', projectId: id }, (lease, retry) => inspectLeased(lease.token, retry, actor, id, prior, repositoryId, destinationFor));
  }
  async function verifyLeased(token: string, retry: RetrySignal, actor: RunActor, id: string, plan: RepositoryAssociationInput): Promise<void> {
    if (actor.hubUserId !== plan.actorId) throw new ProjectHistoryError('GITLAB_FORBIDDEN', 403, 'only the original user can retry this association');
    const result = await inspectLeased(token, retry, actor, id, plan.localVersionId, plan.repository.repositoryId, async () => ({ workspaceId: 'internal-check', workspaceMemberId: 'internal-check', workspaceType: plan.repository.namespace.kind === 'group' ? 'team' : 'personal' }));
    if (result.preview.remoteVersionId !== plan.remoteVersionId || JSON.stringify(result.plan.repository.namespace) !== JSON.stringify(plan.repository.namespace)
      || result.plan.repository.pathWithNamespace !== plan.repository.pathWithNamespace || result.plan.ownerId !== plan.ownerId) refusal('GITLAB_ASSOCIATION_REF_MOVED', 'the repository changed; check the association again');
    if (!result.preview.canAssociate) refusal(result.preview.counts.conflicts ? 'GITLAB_ASSOCIATION_CONFLICTS' : 'GITLAB_ASSOCIATION_UNSUPPORTED', 'this repository cannot be associated', { blockers: result.preview.blockers, conflicts: result.preview.conflicts });
  }
  async function verify(actor: RunActor, id: string, plan: RepositoryAssociationInput): Promise<void> {
    return deps.lease.withGitLabToken(actor, { operation: 'api', projectId: id }, (lease, retry) => verifyLeased(lease.token, retry, actor, id, plan));
  }
  async function prepare(actor: RunActor, project: GitLabProjectRecord, plan: RepositoryAssociationInput): Promise<string> {
    await verify(actor, project.id, plan);
    const original = sourceRepo(deps.projectRoot(project.id));
    const clone = await deps.clones.ensureUserClone(actor, project);
    if (!clone.created) await deps.clones.fetchUserClone(actor, project, { force: true });
    const repo = { ...clone.repo, ref: plan.ownRef };
    return withRepoLock(original.gitDir, async () => withRepoLock(repo.gitDir, async () => {
      const local = await localTree(project.id, plan.localVersionId);
      const remote = await listTreeEntries(deps.git, repo, plan.remoteVersionId);
      local.delete('.gitlab-ci.yml'); remote.delete('.gitlab-ci.yml');
      dropDaemonGitignoreVersionSkew(local, remote);
      const inspected = inspectAssociationTrees(local, remote);
      if (inspected.counts.conflicts) refusal('GITLAB_ASSOCIATION_CONFLICTS', 'local and repository files conflict', { conflicts: inspected.conflicts });
      if ([...remote.values()].some(e => !safeEntry(e, deps.limits))) refusal('GITLAB_ASSOCIATION_UNSUPPORTED', 'repository contains unsupported files');
      const existing = (await deps.git.run('rev-parse', ['--verify', '--end-of-options', plan.ownRef], { ...repoRunOpts(repo), okExitCodes: [0, 128] })).stdout.toString('utf8').trim();
      if (plan.preparedVersionId) {
        if (!existing) await deps.git.run('update-ref', ['--end-of-options', plan.ownRef, plan.preparedVersionId, ZERO], repoRunOpts(repo));
        else if (existing !== plan.preparedVersionId) refusal('GITLAB_ASSOCIATION_REF_MOVED', 'the prepared work line changed');
        return plan.preparedVersionId;
      }
      if (existing) refusal('GITLAB_ASSOCIATION_REF_MOVED', 'the work line is already occupied');
      const packed = await deps.git.run('pack-objects', ['--stdout', '--revs'], { ...repoRunOpts(original), stdin: `${plan.localVersionId}\n`, timeoutMs: GIT_TIMEOUTS.gc });
      await deps.git.run('unpack-objects', ['-r'], { ...repoRunOpts(repo), stdin: packed.stdout, timeoutMs: GIT_TIMEOUTS.gc });
      const additions = [...remote.values()].filter(e => !local.has(e.path)).map(e => ({ path: e.path, mode: e.mode, sha: e.sha }));
      const ci = ciFileFor('subfolder');
      const ciSha = (await deps.git.run('hash-object', ['-w', '--no-filters', '--stdin'], { ...repoRunOpts(repo), stdin: ci })).stdout.toString('utf8').trim();
      additions.push({ path: '.gitlab-ci.yml', mode: '100644', sha: ciSha });
      const tree = await writeTreeFromEntries(deps.git, repo, plan.localVersionId, additions, 'associate');
      const at = Math.floor(Date.now() / 1000);
      const identity = { name: actor.displayName ?? actor.username, email: actor.email ?? `${actor.hubUserId}@users.noreply.localhost`, date: at };
      const message = formatCommitMessage({ type: 'chore', kind: 'connect', title: 'Associate existing GitLab repository', actor: actor.hubUserId, connectFrom: plan.localVersionId });
      const prepared = (await deps.git.run('commit-tree', ['-p', plan.localVersionId, '-p', plan.remoteVersionId, '-F', '-', '--end-of-options', tree], { ...repoRunOpts(repo), env: identityEnv(identity, identity), stdin: message, timeoutMs: GIT_TIMEOUTS.commit })).stdout.toString('utf8').trim();
      // Persist the exact object before the first local ref CAS or external push.
      plan.preparedVersionId = prepared; deps.persistPlan(project.id, plan);
      await deps.git.run('update-ref', ['--end-of-options', plan.ownRef, prepared, ZERO], repoRunOpts(repo));
      return prepared;
    }));
  }
  async function push(actor: RunActor, project: GitLabProjectRecord, plan: RepositoryAssociationInput): Promise<void> {
    if (!plan.preparedVersionId) refusal('GITLAB_ASSOCIATION_REF_MOVED', 'the prepared work line is missing');
    const clone = await deps.clones.ensureUserClone(actor, project);
    const repo = { ...clone.repo, ref: plan.ownRef };
    await deps.lease.withGitLabToken(actor, { operation: 'push', projectId: project.id, ref: plan.ownRef }, async (lease, retry) => withRepoLock(repo.gitDir, async () => {
      await verifyLeased(lease.token, retry, actor, project.id, plan);
      const heads = await deps.remote.lsRemoteHeadsWithToken(repo, plan.repository.pathWithNamespace, lease.token, retry);
      const own = plan.ownRef.slice('refs/heads/'.length);
      if (heads.get('main') !== plan.remoteVersionId) refusal('GITLAB_ASSOCIATION_REF_MOVED', 'the repository version changed');
      const remoteOwn = heads.get(own);
      if (remoteOwn && remoteOwn !== plan.preparedVersionId) refusal('GITLAB_ASSOCIATION_REF_MOVED', 'the work line is already occupied');
      const local = await readHead(deps.git, repo);
      if (local !== plan.preparedVersionId) refusal('GITLAB_ASSOCIATION_REF_MOVED', 'the prepared work line changed');
      if (!remoteOwn) await deps.remote.createOwnLineWithToken(repo, plan.repository.pathWithNamespace, actor, plan.ownRef, lease.token, retry);
      const after = await deps.remote.lsRemoteHeadsWithToken(repo, plan.repository.pathWithNamespace, lease.token, retry);
      if (after.get('main') !== plan.remoteVersionId || after.get(own) !== plan.preparedVersionId) refusal('GITLAB_ASSOCIATION_REF_MOVED', 'the repository changed while preparing the work line');
      await verifyLeased(lease.token, retry, actor, project.id, plan);
    }));
    await deps.clones.materializeWorkLine(actor, project, plan.ownRef, plan.preparedVersionId);
  }
  async function authority(actor: RunActor, project: GitLabProjectRecord, minimum: number): Promise<void> {
    const meta = project.metadata.gitlab;
    if (!meta.association) return;
    await deps.lease.withGitLabToken(actor, { operation: 'api', projectId: project.id }, async (lease, retry) => {
      const { raw, repository } = await facts(lease.token, actor, meta.projectId, minimum, retry);
      if (repository.pathWithNamespace !== meta.pathWithNamespace || repository.namespace.id !== meta.association!.namespaceId
        || repository.namespace.kind !== meta.namespaceKind || (raw.owner?.id ?? null) !== meta.association!.ownerId
        || repository.defaultBranch !== meta.defaultBranch || repository.empty || raw.archived) throw new ProjectHistoryError('GITLAB_FORBIDDEN', 403, 'the repository binding changed');
    });
  }
  async function profile(token: string, project: GitLabProjectRecord, retry: RetrySignal | null): Promise<void> {
    const meta = project.metadata.gitlab;
    if (!meta.association) return;
    const raw = await deps.api.project(token, meta.projectId, retry);
    if (!raw) throw new ProjectHistoryError('GITLAB_FORBIDDEN', 403, 'the repository is no longer available');
    const repository = candidateFor(raw, deps.gitlabUrl());
    if (repository.blockers.length || repository.pathWithNamespace !== meta.pathWithNamespace || repository.namespace.id !== meta.association.namespaceId || repository.namespace.kind !== meta.namespaceKind || (raw.owner?.id ?? null) !== meta.association.ownerId) refusal('GITLAB_ASSOCIATION_UNSUPPORTED', 'the repository publishing configuration changed', { blockers: repository.blockers });
    const branch = await deps.api.branch(token, meta.projectId, 'main', retry);
    if (!branch || !SHA.test(branch.commit.id)) refusal('GITLAB_ASSOCIATION_REF_MOVED', 'the repository version is missing');
    await remoteTree(token, meta.projectId, branch.commit.id, retry);
  }
  return { assertAvailable, inspect, verify, prepare, push, authority, profile,
    async mutationAuthority(actor: RunActor, project: GitLabProjectRecord): Promise<void> {
      if (!project.metadata.gitlab.association) return;
      await authority(actor, project, 30);
      await deps.lease.withGitLabToken(actor, { operation: 'api', projectId: project.id }, (lease, retry) => profile(lease.token, project, retry));
    },
    async list(actor: RunActor, projectId: string, namespace: Namespace, search: string, cursor: string | null): Promise<GitLabRepositoriesResponse> {
      const page = cursor === null ? 1 : Number(cursor);
      if (!Number.isSafeInteger(page) || page < 1 || page > 10000 || search.length > 200) throw new ProjectHistoryError('BAD_REQUEST', 400, 'invalid repository search');
      return deps.lease.withGitLabToken(actor, { operation: 'api', projectId }, async (lease, retry) => {
        const rows = await deps.api.repositories(lease.token, search, page, retry);
        if (!Array.isArray(rows) || rows.length > 100) refusal('GITLAB_ASSOCIATION_UNSUPPORTED', 'GitLab returned an invalid repository page');
        const items: GitLabRepositoryCandidate[] = [];
        for (const raw of rows) {
          if (namespace === 'personal' ? raw.namespace?.kind !== 'user' || raw.owner?.id !== actor.gitlab?.id : raw.namespace?.kind !== 'group' || raw.namespace.id !== namespace.groupId) continue;
          const candidate = candidateFor(raw, deps.gitlabUrl());
          if (deps.repositoryInUse(candidate.repositoryId, projectId)) continue;
          items.push(candidate);
        }
        return { items, nextCursor: rows.length === 100 ? String(page + 1) : null };
      });
    },
    metadata(plan: RepositoryAssociationInput): Partial<GitLabProjectMetadata> {
      return { projectId: plan.repository.repositoryId, pathWithNamespace: plan.repository.pathWithNamespace, webUrl: plan.repository.webUrl, defaultBranch: 'main', visibility: plan.repository.visibility, namespaceId: plan.repository.namespace.id, association: { kind: 'existing', namespaceId: plan.repository.namespace.id, ownerId: plan.ownerId, ciPolicy: 'managed-only' } };
    },
  };
}
export type RepositoryAssociationService = ReturnType<typeof createRepositoryAssociationService>;
