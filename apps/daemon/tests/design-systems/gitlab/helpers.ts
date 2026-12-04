// F14h shared harness: a GitLab-backed design system scaffolded through the
// F14d machine with `kind:'design-system'` (protected tags `v*`), the hidden
// `ds-<id>` project row, the `design_system_gitlab` row, the own-line /
// publish services and the versions service under test. Built on
// `tests/gitlab/helpers.ts` `scaffoldHarness` (fake GitLab + purpose-logging hub).

import { rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

import type { DesignSystemGitLabLatest } from '@open-design/contracts';

import type { RunActor } from '../../../src/auth/principal.js';
import { getProjectGitLabScaffold, insertProject, upsertDesignSystemGitLab } from '../../../src/db.js';
import { __resetGitLabCloneResolverForTests, installGitLabCloneResolver } from '../../../src/projects.js';
import { cloneRootFor } from '../../../src/services/gitlab/clone.js';
import { createOwnLineService, type OwnLineService } from '../../../src/services/gitlab/own-line.js';
import { createPublishService, type MergePolicy, type PublishService } from '../../../src/services/gitlab/publish.js';
import { designSystemCloneId, designSystemRecordFrom, type DesignSystemGitLabRecord } from '../../../src/services/design-systems/gitlab/layout.js';
import { createDesignSystemVersionsService, type DesignSystemVersionsServiceWithHook } from '../../../src/services/design-systems/gitlab/versions.js';
import { GIT_TIMEOUTS } from '../../../src/services/project-history/git.js';
import { formatCommitMessage } from '../../../src/services/project-history/message.js';
import { changedLinesFor, commitStaged, readHead, repoRunOpts, stagePaths } from '../../../src/services/project-history/repo.js';
import { scaffoldHarness, type ScaffoldHarness } from '../../gitlab/helpers.js';

export const DS_ID = 'acme-ds';

export function dsRoster(version = '1.0.0', extra: Record<string, string> = {}): Array<{ name: string; content: string }> {
  const files: Record<string, string> = {
    'manifest.json': `${JSON.stringify({ schemaVersion: 'od-design-system-project/v1', id: DS_ID, name: 'Acme DS', version, files: { design: 'DESIGN.md', tokens: 'tokens.css', components: 'components.html' } }, null, 2)}\n`,
    'DESIGN.md': '# Acme DS\n\nUse Acme controls.\n',
    'USAGE.md': '# Usage\n\nImport tokens.css.\n',
    'tokens.css': ':root {\n  --color-primary: #0066ff;\n  --spacing-card: 16px;\n}\n',
    'components.html': '<button class="btn">Continue</button>\n',
    'components.manifest.json': '{"components":[]}\n',
    ...extra,
  };
  return Object.entries(files).map(([name, content]) => ({ name, content }));
}

export interface DsHarness {
  h: ScaffoldHarness;
  ds: () => DesignSystemGitLabRecord;
  ownLine: OwnLineService;
  publish: PublishService;
  versions: DesignSystemVersionsServiceWithHook;
  policy: { current: MergePolicy };
  hubNotifications: Array<{ designSystemId: string; latest: DesignSystemGitLabLatest }>;
  dsEvents: Array<Record<string, unknown>>;
  /** What the service asked `dependentsCount` for (it answers 3). */
  dependentsCalls: Array<{ designSystemId: string; alsoWorkspaceId: string | null | undefined }>;
  /** Writes `files` into `actor`'s clone and records one own-line version (edit trigger) + push. */
  edit(actor: RunActor, files: Record<string, string>): Promise<string>;
  close(): Promise<void>;
}

export async function dsHarness(policy: MergePolicy = { mergePolicy: 'direct_merge', requiredApprovals: 0 }, opts: { version?: string; extraFiles?: Array<{ name: string; content: string | Buffer }> } = {}): Promise<DsHarness> {
  const h = await scaffoldHarness();
  const cloneId = designSystemCloneId(DS_ID);
  const now = () => h.now.value ?? Date.now();
  // The hidden project row (`kind:'design-system'`) that the F14c tables key on.
  insertProject(h.db, {
    id: cloneId,
    name: 'Acme DS',
    metadata: {
      kind: 'design-system',
      name: 'Acme DS',
      gitlab: { provider: 'gitlab', kind: 'design-system', projectId: 0, pathWithNamespace: '', webUrl: '', defaultBranch: 'main', visibility: null, namespaceKind: 'group', namespaceId: 100, groupId: 100, workspaceId: 'ws-100', pagesMode: 'none', pagesUrl: null, scaffoldedBy: 'user-u' },
      history: { mode: 'gitlab' },
    },
    createdAt: now(),
    updatedAt: now(),
  });
  await h.scaffold.start(h.actorU, cloneId, { namespace: { groupId: 100 }, slug: DS_ID, templateFiles: [...dsRoster(opts.version ?? '1.0.0'), ...(opts.extraFiles ?? [])], kind: 'design-system' });
  await h.scaffold.settle(cloneId);
  const state = getProjectGitLabScaffold(h.db, cloneId);
  if (state?.state !== 'ready') throw new Error(`scaffold not ready: ${JSON.stringify(state)} ${h.logs.join(' | ')}`);
  const project = h.project(cloneId);
  upsertDesignSystemGitLab(h.db, { designSystemId: DS_ID, gitlabProjectId: project.metadata.gitlab.projectId, pathWithNamespace: project.metadata.gitlab.pathWithNamespace, defaultBranch: 'main', workspaceId: 'ws-100', updatedAt: now() });
  const dataDir = h.dataDir;
  installGitLabCloneResolver((projectId, actor) => cloneRootFor(dataDir, actor!.hubUserId, projectId).root);
  const ds = (): DesignSystemGitLabRecord => {
    const p = h.project(cloneId);
    const rowNow = { designSystemId: DS_ID, gitlabProjectId: p.metadata.gitlab.projectId, pathWithNamespace: p.metadata.gitlab.pathWithNamespace, defaultBranch: 'main', workspaceId: 'ws-100', latestVersion: null, latestTag: null, latestCommit: null, latestDigest: null, latestAt: null, latestStale: false, updatedAt: now() };
    return designSystemRecordFrom(rowNow, { webUrl: p.metadata.gitlab.webUrl, namespaceId: 100, groupId: 100, visibility: p.metadata.gitlab.visibility, scaffold: p.metadata.gitlab.scaffold!, title: 'Acme DS' });
  };
  const ownLine = createOwnLineService({ db: h.db, git: h.git, remote: h.remote, clones: h.clones, emit: (_id, p) => h.events.push(p as never), log: (m) => h.logs.push(m) });
  const pol = { current: policy };
  const hubNotifications: DsHarness['hubNotifications'] = [];
  const dsEvents: DsHarness['dsEvents'] = [];
  const ref: { versions: DesignSystemVersionsServiceWithHook | null } = { versions: null };
  const publish = createPublishService({
    db: h.db, git: h.git, api: h.api, remote: h.remote, lease: h.lease, clones: h.clones, ownLine,
    limits: { maxFileBytes: 1024 * 1024 }, hasActiveRun: () => false,
    gitlabUrl: () => h.gitlab.url,
    mergePolicyFor: async () => pol.current,
    emit: (_id, p) => h.events.push(p as never),
    log: (m) => h.logs.push(m),
    onMerged: async ({ actor, project: p, iid, token }) => {
      if ((p.metadata.gitlab as { kind?: string }).kind !== 'design-system') return;
      await ref.versions!.onMerged(actor, ds(), iid, token);
    },
  });
  const dependentsCalls: DsHarness['dependentsCalls'] = [];
  const versions = createDesignSystemVersionsService({
    db: h.db, dataDir: h.dataDir, git: h.git, api: h.api, remote: h.remote, lease: h.lease, clones: h.clones, ownLine, publish,
    limits: { maxFileBytes: 1024 * 1024, maxFilesPerCommit: 2000 },
    titleFor: () => 'Acme DS',
    dependentsCount: (designSystemId, opts) => { dependentsCalls.push({ designSystemId, alsoWorkspaceId: opts?.alsoWorkspaceId }); return 3; },
    notifyHub: async (_actor, d, latest) => { hubNotifications.push({ designSystemId: d.designSystemId, latest }); },
    emit: (p) => dsEvents.push(p as never),
    now,
    log: (m) => h.logs.push(m),
  }) as DesignSystemVersionsServiceWithHook;
  ref.versions = versions;
  async function edit(actor: RunActor, files: Record<string, string>): Promise<string> {
    const { repo, ref: own } = await ownLine.ensure(actor, ds());
    for (const [name, content] of Object.entries(files)) await writeFile(path.join(repo.root, name), content);
    const staging = await stagePaths(h.git, repo, Object.keys(files), { maxFileBytes: 1024 * 1024, maxFilesPerCommit: 2000 }, new Set());
    const head = await readHead(h.git, repo);
    const identity = { name: actor.username, email: `${actor.hubUserId}@example.test`, date: Math.floor(now() / 1000) };
    const message = formatCommitMessage({ type: 'edit', title: 'edit tokens', kind: 'edit', actor: actor.hubUserId, work: own.slug, changed: changedLinesFor(staging.staged) });
    const out = await commitStaged(h.git, { repo, staged: staging.staged, message, author: identity, committer: identity, parent: head, indexTag: 'edit', ref: own.ref });
    if (out.kind !== 'committed') throw new Error('edit produced no version');
    await h.git.run('rev-parse', ['--verify', out.sha], { ...repoRunOpts(repo), timeoutMs: GIT_TIMEOUTS.read });
    await ownLine.push(actor, ds(), { versionId: out.sha, trigger: 'edit', ref: own.ref });
    return out.sha;
  }
  return {
    h, ds, ownLine, publish, versions, policy: pol, hubNotifications, dsEvents, dependentsCalls, edit,
    async close() {
      __resetGitLabCloneResolverForTests();
      await h.gitlab.close();
      await rm(h.dataDir, { recursive: true, force: true });
    },
  };
}
