// F14c §9 — e2e seeding for GitLab-backed projects. F14c has no create route
// and `metadata.gitlab` is daemon-owned (rejected on POST/PATCH), so a spec
// stamps the record into the tools-dev data root BEFORE the daemon starts —
// the same way `imported` specs seed `baseDir`. Goes through the daemon's
// built `dist/db.js` (runtime output, not private `src`) so the schema,
// migrations and JSON shape stay the daemon's.

import { randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import type { GitLabProjectMetadata } from '@open-design/contracts';

import type { FakeGitLab } from '../collab-hub-core/fake-gitlab.ts';

const daemonDist = fileURLToPath(new URL('../../../apps/daemon/dist/', import.meta.url));

type DaemonDb = {
  openDatabase(projectRoot: string, options: { dataDir: string }): unknown;
  closeDatabase(): void;
  insertProject(db: unknown, row: Record<string, unknown>): unknown;
  getProject(db: unknown, id: string): { metadata?: Record<string, unknown> } | null | undefined;
  updateProject(db: unknown, id: string, patch: Record<string, unknown>): unknown;
  ensureWorkspaceProject(db: unknown, input: Record<string, unknown>): unknown;
};

async function loadDaemonDb(): Promise<DaemonDb> {
  const mod = await import(join(daemonDist, 'db.js')) as DaemonDb;
  return mod;
}

export interface SeedGitLabProjectInput {
  dataDir: string;
  projectId: string;
  name?: string;
  pathWithNamespace: string;
  gitlabProjectId: number;
  namespaceId: number;
  gitlabUrl: string;
  defaultBranch?: string;
  metadata?: Record<string, unknown>;
  /**
   * Bind the row to a Workspace so a multi-user daemon's project gate admits
   * it. `visibility:'personal'` with a null creator lets every signed-in
   * member of the workspace read AND fetch (GitLab, not the daemon, decides
   * who may clone — that is what T6-e asserts).
   */
  workspaceId?: string;
}

/**
 * Insert (or stamp) a project row carrying `metadata.gitlab` into the daemon
 * data root. Call before `suite.with.toolsDev(...)`; the daemon migrates and
 * reads the same `app.sqlite`.
 */
export async function seedGitLabProject(input: SeedGitLabProjectInput): Promise<GitLabProjectMetadata> {
  await mkdir(input.dataDir, { recursive: true });
  const dbm = await loadDaemonDb();
  const db = dbm.openDatabase(input.dataDir, { dataDir: input.dataDir });
  const gitlab: GitLabProjectMetadata = {
    provider: 'gitlab',
    projectId: input.gitlabProjectId,
    namespaceId: input.namespaceId,
    pathWithNamespace: input.pathWithNamespace,
    webUrl: `${input.gitlabUrl}/${input.pathWithNamespace}`,
    defaultBranch: input.defaultBranch ?? 'main',
    visibility: 'private',
  };
  const metadata = { kind: 'prototype', history: { mode: 'gitlab', enabledAt: Date.now() }, ...(input.metadata ?? {}), gitlab };
  const now = Date.now();
  try {
    if (dbm.getProject(db, input.projectId)) {
      dbm.updateProject(db, input.projectId, { metadata });
    } else {
      dbm.insertProject(db, { id: input.projectId, name: input.name ?? 'GitLab project', metadata, createdAt: now, updatedAt: now });
    }
    if (input.workspaceId) {
      dbm.ensureWorkspaceProject(db, { projectId: input.projectId, workspaceId: input.workspaceId, visibility: 'personal', resourceState: 'active', createdByWorkspaceMemberId: null, syncState: 'local_only' });
    }
  } finally {
    dbm.closeDatabase();
  }
  return gitlab;
}

/** `startFakeGitLab`'s `validTokens` for the fake hub's `glpat-fake-<memberId>-<gen>` grammar. */
export function fakeHubTokenResolver(members: ReadonlyArray<{ memberId: string; userId: string; gitlabId?: number; username?: string }>): (token: string) => { memberId: string; userId: number; username: string } | null {
  return (token) => {
    const m = /^glpat-fake-(.+)-(\d{4})$/u.exec(token);
    if (!m) return null;
    const member = members.find((x) => x.memberId === m[1]);
    if (!member) return null;
    // `username` must match the hub's `gitlab.username` so personal namespaces (`<username>/<slug>`) line up (F14d).
    return { memberId: member.memberId, userId: member.gitlabId ?? (Number.parseInt(member.memberId.replace(/\D+/g, ''), 10) || 0) + 1000, username: member.username ?? member.memberId };
  };
}

export type { FakeGitLab };

// ---------------------------------------------------------------------------
// F14d §10 — scaffold through the production `POST /api/projects` and await
// the state machine's verdict through `GET …/gitlab/status` (no fixture
// backdoor: the row, the GitLab project and the own line are all daemon-made).
// ---------------------------------------------------------------------------

export interface ScaffoldProjectInput {
  webUrl: string;
  /** Request headers carrying the browser session + workspace selector. */
  headers: Record<string, string>;
  name: string;
  namespace: 'personal' | { groupId: number };
  slug?: string;
  /** Poll budget for the detached scaffold machine (default 90 s). */
  timeoutMs?: number;
}

export interface ScaffoldProjectResult {
  projectId: string;
  /** The `202` body's `project.metadata.gitlab` (pending row, `projectId:0`). */
  pendingGitLab: GitLabProjectMetadata;
  /** Final status once `scaffold.state !== 'pending'`. */
  status: Record<string, unknown> & { scaffold?: { state: string; step: string; code: string | null; attempt: number } };
  /** `metadata.gitlab` after the machine settled. */
  gitlab: GitLabProjectMetadata;
}

/** Drive the real create route and wait until the scaffold settles (`ready` or `failed`). */
export async function scaffoldProject(input: ScaffoldProjectInput): Promise<ScaffoldProjectResult> {
  const created = await fetch(new URL('/api/projects', input.webUrl), {
    method: 'POST',
    headers: { ...input.headers, 'content-type': 'application/json' },
    body: JSON.stringify({
      designSystemId: null,
      id: randomUUID(),
      metadata: { kind: 'prototype' },
      name: input.name,
      pendingPrompt: null,
      skillId: null,
      gitlab: { namespace: input.namespace, ...(input.slug ? { slug: input.slug } : {}) },
    }),
  });
  const text = await created.text();
  if (created.status !== 202) throw new Error(`POST /api/projects (gitlab) → ${created.status}: ${text.slice(0, 400)}`);
  const body = JSON.parse(text) as { project: { id: string; metadata: { gitlab: GitLabProjectMetadata } } };
  const projectId = body.project.id;
  const deadline = Date.now() + (input.timeoutMs ?? 90_000);
  let status: ScaffoldProjectResult['status'] | null = null;
  while (Date.now() < deadline) {
    const res = await fetch(new URL(`/api/projects/${projectId}/gitlab/status`, input.webUrl), { headers: input.headers });
    if (res.status === 200) {
      status = (await res.json()) as ScaffoldProjectResult['status'];
      if (status.scaffold && status.scaffold.state !== 'pending') break;
    } else {
      await res.text();
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  if (!status || !status.scaffold || status.scaffold.state === 'pending') throw new Error(`scaffold ${projectId} did not settle: ${JSON.stringify(status)}`);
  const projectRes = await fetch(new URL(`/api/projects/${projectId}`, input.webUrl), { headers: input.headers });
  const project = (await projectRes.json()) as { metadata?: { gitlab?: GitLabProjectMetadata }; project?: { metadata?: { gitlab?: GitLabProjectMetadata } } };
  const gitlab = project.metadata?.gitlab ?? project.project?.metadata?.gitlab;
  if (!gitlab) throw new Error(`project ${projectId} lost its gitlab metadata`);
  return { projectId, pendingGitLab: body.project.metadata.gitlab, status, gitlab };
}
