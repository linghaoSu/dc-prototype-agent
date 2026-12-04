// Minimal smart-HTTP GitLab stand-in for daemon-level F14c/F14d suites: `git
// http-backend` CGI behind Basic auth (`oauth2:<token>`), a request log with
// the token's first 4 chars only, fault injection, and (F14d §10) a REST v4
// subset: groups/members, project create/read, protected branches (driving a
// real `pre-receive` hook), merge requests with CE-style approvals and a
// `sha`-preconditioned merge, metadata and pages. The full e2e harness lives
// in `e2e/lib/collab-hub-core/fake-gitlab.ts`; this one is deliberately small
// so `apps/daemon/tests` does not import e2e's private lib.

import { spawn, execFileSync } from 'node:child_process';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { chmodSync, writeFileSync } from 'node:fs';
import { chmod, mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

export interface FakeGitLabMember { id: number; username: string }

export interface FakeGitLabRestProject {
  id: number;
  bareDir: string;
  pathWithNamespace: string;
  defaultBranch: string;
  groupId: number | null;
  creatorId: number | null;
  visibility: 'private' | 'internal' | 'public';
  createBody: Record<string, unknown> | null;
  webUrl: string;
  profile?: Record<string, unknown>;
}

export interface FakeMergeRequest {
  iid: number;
  project: string;
  source_branch: string;
  target_branch: string;
  title: string;
  description: string;
  author: { id: number };
  state: 'opened' | 'merged' | 'closed';
  approved_by: Array<{ user: { id: number; username: string; name: string }; approved_at: string }>;
  notes: Array<{ id: number; body: string; author: { id: number; username: string; name: string }; created_at: string }>;
  merge_commit_sha: string | null;
  updated_at: string;
  merged_at: string | null;
  blocked: boolean;
  /** Remaining GETs that still report `checking` (GitLab's async mergeability check after a push). */
  checking?: number;
  /** ms epoch the MR was opened (its first diff version is never older). */
  createdAt?: number;
}

export interface FakeIssue {
  id: number;
  iid: number;
  project_id: number;
  project: string;
  title: string;
  description: string | null;
  state: 'opened' | 'closed';
  labels: string[];
  web_url: string;
  created_at: string;
  updated_at: string;
}

export type FakeFault = 'auth' | 'forbidden' | 'notfound' | 'unavailable' | 'merge-forbidden' | 'sha-mismatch' | 'mr-create-auth' | 'approve-forbidden';

export interface FakeGitLabServer {
  url: string;
  root: string;
  requestLog: Array<{ method: string; path: string; token4: string | null; status: number; authorization: string | null; body?: unknown }>;
  pushLog: Array<{ token4: string; project: string; refspecs: string[]; result: 'ok' | 'rejected' }>;
  mergeLog: Array<{ iid: number; token4: string; sha: string }>;
  /** F14h: every refspec name a receive-pack touched (or tried to), in order, with the pusher's token tail. */
  pushedRefspecs: Array<{ ref: string; token4: string; tokenTail: string; project: string; result: 'ok' | 'rejected' }>;
  /** F14h: recorded `POST /projects/:id/releases` bodies. */
  releases: Array<{ project: string; body: unknown }>;
  /** F14h: the next push touching `refs/tags/<name>` is refused by the pre-receive hook. */
  rejectTagPush(pathWithNamespace: string, name: string): void;
  /** F14h: tags of the bare repo (`v1.1.0` → peeled commit). */
  tagsOf(pathWithNamespace: string): Map<string, string>;
  /** F14h: recorded `protected_tags` rules. */
  protectedTagsOf(pathWithNamespace: string): Array<{ name: string; create_access_level: number }>;
  /** F14f: every approve / unapprove / note write with the token's first 4 chars (T-rv-g). */
  approvalsLog: Array<{ iid: number; token4: string; action: 'approve' | 'unapprove' | 'note' }>;
  createProject(input: { pathWithNamespace: string; defaultBranch?: string; seed?: Record<string, string>; groupId?: number | null; creatorId?: number | null }): Promise<{ id: number; bareDir: string }>;
  /** A group the REST surface knows; `members` = userId → access level. */
  addGroup(input: { id: number; fullPath: string; visibility?: 'private' | 'internal' | 'public'; members: Record<number, number> }): void;
  setGroupMember(groupId: number, userId: number, level: number): void;
  /** GitLab group `project_creation_level` (default `maintainer`). */
  setGroupProjectCreationLevel(groupId: number, level: 'noone' | 'owner' | 'maintainer' | 'developer'): void;
  headOf(pathWithNamespace: string, ref: string): string;
  /** `git log --first-parent --format=%B <ref>` of the bare repo. */
  logFirstParent(pathWithNamespace: string, ref: string): string[];
  refsOf(pathWithNamespace: string): Map<string, string>;
  projects(): FakeGitLabRestProject[];
  projectCount(): number;
  mergeRequests(): FakeMergeRequest[];
  issues(): FakeIssue[];
  failNext(kind: FakeFault, count?: number): void;
  /** Next request answers 401 with a body/realm that echoes the Authorization header (T2-d). */
  hostileStderrNext(): void;
  accessLevel(token: string, pathWithNamespace: string, level: 0 | 10 | 20 | 30 | 40): void;
  blockMerge(iid: number): void;
  /** The next `reads` MR reads report `checking`, and /merge answers 405 until they are used up. */
  checkMergeability(reads: number): void;
  setMetadata(meta: { version: string; enterprise: boolean }): void;
  pagesCapability(mode: 'parallel' | 'single' | 'off'): void;
  /** Push a commit onto `ref` from outside the daemon (a teammate). Returns the new sha. */
  seedCommit(pathWithNamespace: string, ref: string, files: Record<string, string | null>, message?: string): Promise<string>;
  close(): Promise<void>;
}

export interface StartFakeGitLabServerOptions {
  root: string;
  validTokens: (token: string) => boolean;
  /** REST identity behind a token; falls back to `{ id: 0, username: 'anon' }` for tokens `validTokens` accepts. */
  memberOf?: (token: string) => FakeGitLabMember | null;
  gitBin?: string;
}

function normalizePath(p: string): string {
  return p.replace(/^\/+|\/+$/g, '');
}

export async function startFakeGitLabServer(options: StartFakeGitLabServerOptions): Promise<FakeGitLabServer> {
  const gitBin = options.gitBin ?? 'git';
  await mkdir(options.root, { recursive: true });
  const requestLog: FakeGitLabServer['requestLog'] = [];
  const pushLog: FakeGitLabServer['pushLog'] = [];
  /** When each branch last moved through a push or seed (GitLab's own clock for MR diff versions). */
  const refMovedAt = new Map<string, { sha: string; at: number }>();
  let nextVersionId = 1;
  const mergeLog: FakeGitLabServer['mergeLog'] = [];
  const approvalsLog: FakeGitLabServer['approvalsLog'] = [];
  let nextNoteId = 1;
  const projects = new Map<string, FakeGitLabRestProject>();
  const groups = new Map<number, { id: number; full_path: string; visibility: 'private' | 'internal' | 'public'; members: Map<number, number>; projectCreationLevel: 'noone' | 'owner' | 'maintainer' | 'developer' }>();
  const creationFloor = { noone: Infinity, owner: 50, maintainer: 40, developer: 30 } as const;
  const access = new Map<string, number>(); // `${token}\0${project}` → level
  const protectedBranches = new Map<string, Map<string, { push: number; merge: number }>>(); // project → name → levels
  const protectedTags = new Map<string, Map<string, { create: number }>>(); // project → glob → create level (F14h)
  const rejectTags = new Map<string, Set<string>>(); // project → tag names refused once (F14h)
  const pushedRefspecs: FakeGitLabServer['pushedRefspecs'] = [];
  const releases: FakeGitLabServer['releases'] = [];
  const mrs: FakeMergeRequest[] = [];
  const issues: FakeIssue[] = [];
  let nextId = 1;
  let nextIid = 1;
  let nextIssueId = 1000;
  let nextIssueIid = 1;
  let pendingChecking = 0;
  let failQueue: FakeFault[] = [];
  let hostile = false;
  let metadata = { version: '17.6.0-ce', enterprise: false };
  let pages: 'parallel' | 'single' | 'off' | 'default' = 'default';

  const gitEnv = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', HOME: options.root, GIT_AUTHOR_NAME: 'seed', GIT_AUTHOR_EMAIL: 'seed@example.test', GIT_COMMITTER_NAME: 'seed', GIT_COMMITTER_EMAIL: 'seed@example.test' };
  const git = (cwd: string, args: string[], input?: string) => execFileSync(gitBin, args, { cwd, encoding: 'utf8', env: gitEnv, ...(input !== undefined ? { input } : {}) }).trim();

  const memberOf = (token: string | null): FakeGitLabMember | null => {
    if (!token || !options.validTokens(token)) return null;
    return options.memberOf?.(token) ?? { id: 0, username: 'anon' };
  };

  function levelFor(token: string, project: FakeGitLabRestProject): number {
    const explicit = access.get(`${token}\0${project.pathWithNamespace}`);
    if (explicit !== undefined) return explicit;
    const member = memberOf(token);
    if (project.groupId !== null) {
      const g = groups.get(project.groupId);
      return member ? (g?.members.get(member.id) ?? 0) : 0;
    }
    if (project.creatorId !== null) return member && member.id === project.creatorId ? 40 : 0;
    return 30; // legacy seeded project: every valid token is a Developer
  }

  function projectFor(reqPath: string): { key: string; project: FakeGitLabRestProject; rest: string } | null {
    for (const [key, project] of projects) {
      const prefix = `/${key}.git`;
      if (reqPath === prefix || reqPath.startsWith(`${prefix}/`)) return { key, project, rest: reqPath.slice(prefix.length) };
    }
    return null;
  }

  /**
   * pre-receive: GitLab's protected-branch semantics. `push_access_level:0`
   * rejects everyone; otherwise the pusher's level (passed as OD_FAKE_LEVEL
   * by the CGI env) must reach the branch's push level. `od/*` matches by
   * shell glob through `case`.
   */
  function protectHookScript(project: FakeGitLabRestProject): string {
    const rules = [...(protectedBranches.get(project.pathWithNamespace) ?? []).entries()];
    const tagRules = [...(protectedTags.get(project.pathWithNamespace) ?? []).entries()];
    const rejected = [...(rejectTags.get(project.pathWithNamespace) ?? [])];
    const cases: string[] = rules.map(([name, lv]) => `    refs/heads/${name})\n      if [ "${lv.push}" = "0" ] || [ "\${OD_FAKE_LEVEL:-0}" -lt "${lv.push}" ]; then echo "GitLab: You are not allowed to push code to protected branches on this project." >&2; exit 1; fi;;`);
    // F14h: an injected one-shot rejection wins; then GitLab's protected-tag semantics (create level;
    // an existing tag never moves — GitLab refuses updates/deletes of protected tags outright).
    // One-shot: the hook removes its own marker so the next push of the same tag goes through.
    for (const name of rejected) cases.unshift(`    refs/tags/${name})\n      if [ -f "${path.join(project.bareDir, `.od-reject-${name}`)}" ]; then rm -f "${path.join(project.bareDir, `.od-reject-${name}`)}"; echo "GitLab: injected rejection for refs/tags/${name}" >&2; exit 1; fi;;`);
    for (const [glob, lv] of tagRules) cases.push(`    refs/tags/${glob})\n      if [ "$old" != "0000000000000000000000000000000000000000" ]; then echo "GitLab: You are not allowed to change existing tags on this project." >&2; exit 1; fi\n      if [ "\${OD_FAKE_LEVEL:-0}" -lt "${lv.create}" ]; then echo "GitLab: You are not allowed to create this tag as it is protected." >&2; exit 1; fi;;`);
    if (cases.length === 0) return '#!/bin/sh\nexit 0\n';
    return `#!/bin/sh\nwhile read old new ref; do\n  case "$ref" in\n${cases.join('\n')}\n  esac\ndone\nexit 0\n`;
  }

  async function writeProtectHook(project: FakeGitLabRestProject): Promise<void> {
    const hook = path.join(project.bareDir, 'hooks', 'pre-receive');
    await writeFile(hook, protectHookScript(project));
    await chmod(hook, 0o755);
  }

  function writeProtectHookSync(project: FakeGitLabRestProject): void {
    const hook = path.join(project.bareDir, 'hooks', 'pre-receive');
    writeFileSync(hook, protectHookScript(project));
    chmodSync(hook, 0o755);
  }

  function projectJson(p: FakeGitLabRestProject) {
    let empty = true;
    try { empty = git(p.bareDir, ['for-each-ref', '--count=1', 'refs/heads/']).length === 0; } catch { empty = true; }
    return {
      id: p.id,
      path_with_namespace: p.pathWithNamespace,
      web_url: p.webUrl,
      default_branch: empty ? null : p.defaultBranch,
      empty_repo: empty,
      creator_id: p.creatorId,
      visibility: p.visibility,
      pages_access_level: pages === 'off' ? 'disabled' : 'private',
      namespace: { id: p.groupId ?? (10000 + (p.creatorId ?? 0)), kind: p.groupId === null ? 'user' : 'group', full_path: p.pathWithNamespace.slice(0, p.pathWithNamespace.lastIndexOf('/')) },
      ...(p.groupId === null && p.creatorId !== null ? { owner: { id: p.creatorId } } : {}),
      archived: false, merge_method: 'merge', squash_option: 'never', ci_config_path: null,
      repository_access_level: 'enabled', merge_requests_access_level: 'enabled',
      ...(p.profile ?? {}),
    };
  }

  function mrJson(mr: FakeMergeRequest, p: FakeGitLabRestProject) {
    let sha = '';
    try { sha = git(p.bareDir, ['rev-parse', '--verify', `refs/heads/${mr.source_branch}`]); } catch { sha = ''; }
    return {
      iid: mr.iid,
      state: mr.state,
      sha,
      web_url: `${p.webUrl}/-/merge_requests/${mr.iid}`,
      author: mr.author,
      detailed_merge_status: mr.blocked ? 'broken_status' : mr.checking ? 'checking' : 'mergeable',
      merge_commit_sha: mr.merge_commit_sha,
      updated_at: mr.updated_at,
      merged_at: mr.merged_at,
      source_branch: mr.source_branch,
      target_branch: mr.target_branch,
      title: mr.title,
      description: mr.description,
    };
  }

  function issueJson(issue: FakeIssue) {
    return {
      id: issue.id,
      iid: issue.iid,
      project_id: issue.project_id,
      title: issue.title,
      description: issue.description,
      state: issue.state,
      labels: issue.labels,
      web_url: issue.web_url,
      created_at: issue.created_at,
      updated_at: issue.updated_at,
    };
  }

  function tagsOf(project: FakeGitLabRestProject): Map<string, string> {
    const out = new Map<string, string>();
    try {
      for (const line of git(project.bareDir, ['for-each-ref', '--format=%(refname:short) %(*objectname) %(objectname)', 'refs/tags/']).split('\n')) {
        const [name, peeled, obj] = line.trim().split(' ');
        if (name) out.set(name, peeled && peeled.length === 40 ? peeled : obj!);
      }
    } catch { /* no tags */ }
    return out;
  }

  async function readJson(req: IncomingMessage): Promise<unknown> {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const text = Buffer.concat(chunks).toString('utf8');
    if (!text) return null;
    try { return JSON.parse(text); } catch { return null; }
  }

  async function createBare(key: string, branch: string, groupId: number | null, creatorId: number | null, createBody: Record<string, unknown> | null): Promise<FakeGitLabRestProject> {
    const bareDir = path.join(options.root, `${key}.git`);
    await mkdir(path.dirname(bareDir), { recursive: true });
    git(options.root, ['init', '-q', '--bare', `--initial-branch=${branch}`, bareDir]);
    git(bareDir, ['config', 'http.receivepack', 'true']);
    git(bareDir, ['config', 'receive.denyNonFastForwards', 'true']);
    const requestedVisibility = createBody?.visibility;
    const visibility = requestedVisibility === 'internal' || requestedVisibility === 'public' ? requestedVisibility : 'private';
    const project: FakeGitLabRestProject = { id: nextId++, bareDir, pathWithNamespace: key, defaultBranch: branch, groupId, creatorId, visibility, createBody, webUrl: '' };
    projects.set(key, project);
    await writeProtectHook(project);
    return project;
  }

  async function handleRest(req: IncomingMessage, url: URL, token: string | null, entry: FakeGitLabServer['requestLog'][number], json: (status: number, body: unknown) => void): Promise<void> {
    const member = memberOf(token);
    if (!member) return json(401, { message: '401 Unauthorized' });
    const p = url.pathname.slice('/api/v4'.length);
    const method = req.method ?? 'GET';
    const body = method === 'POST' || method === 'PUT' ? await readJson(req) : null;
    if (body !== null) entry.body = body;
    const fault = failQueue[0];

    if (p === '/metadata') return json(200, metadata);
    if (p === '/projects' && method === 'GET') {
      const page = Number(url.searchParams.get('page') ?? '1');
      const items = [...projects.values()].filter(project => levelFor(token!, project) >= Number(url.searchParams.get('min_access_level') ?? '20') && project.pathWithNamespace.includes(url.searchParams.get('search') ?? ''));
      return json(200, items.slice((page - 1) * 100, page * 100).map(projectJson));
    }
    let m: RegExpExecArray | null;
    if ((m = /^\/groups\/(\d+)\/members\/all\/(\d+)$/u.exec(p))) {
      const g = groups.get(Number(m[1]));
      const level = g?.members.get(Number(m[2]));
      if (!g || level === undefined) return json(404, { message: '404 Not found' });
      return json(200, { id: Number(m[2]), username: `user-${m[2]}`, access_level: level });
    }
    if ((m = /^\/groups\/(\d+)$/u.exec(p))) {
      const g = groups.get(Number(m[1]));
      if (!g || !g.members.has(member.id)) return json(404, { message: '404 Group Not Found' });
      return json(200, { id: g.id, full_path: g.full_path, visibility: g.visibility, project_creation_level: g.projectCreationLevel });
    }
    if (p === '/projects' && method === 'POST') {
      const b = (body ?? {}) as Record<string, unknown>;
      const slug = String(b.path ?? '');
      let ns: string;
      let groupId: number | null = null;
      if (typeof b.namespace_id === 'number') {
        const g = groups.get(b.namespace_id);
        if (!g || (g.members.get(member.id) ?? 0) < creationFloor[g.projectCreationLevel]) return json(403, { message: '403 Forbidden' });
        ns = g.full_path;
        groupId = g.id;
      } else {
        ns = member.username;
      }
      const key = `${ns}/${slug}`;
      if (projects.has(key)) return json(400, { message: { name: ['has already been taken'], path: ['has already been taken'] } });
      const project = await createBare(key, String(b.default_branch ?? 'main'), groupId, member.id, b);
      project.webUrl = `${address()}/${key}`;
      // GitLab makes a creator below Maintainer in the group a Maintainer of the new project.
      if (groupId !== null && (groups.get(groupId)!.members.get(member.id) ?? 0) < 40) access.set(`${token}\0${key}`, 40);
      return json(201, projectJson(project));
    }
    const projectMatch = /^\/projects\/([^/]+)(?:\/(.*))?$/u.exec(p);
    if (!projectMatch) return json(404, { message: '404 Not Found' });
    const idOrPath = decodeURIComponent(projectMatch[1]!);
    const project = /^\d+$/u.test(idOrPath) ? [...projects.values()].find((x) => x.id === Number(idOrPath)) : projects.get(normalizePath(idOrPath));
    if (!project) return json(404, { message: '404 Project Not Found' });
    const level = levelFor(token!, project);
    if (level < 20) return json(404, { message: '404 Project Not Found' });
    const sub = projectMatch[2] ?? '';
    // F16b: `PUT /projects/:id { visibility }` — Maintainer only, capped by the owning group's visibility.
    if (sub === '' && method === 'PUT') {
      const requested = (body as { visibility?: unknown } | null)?.visibility;
      if (level < 40) return json(403, { message: '403 Forbidden' });
      if (requested !== 'private' && requested !== 'internal' && requested !== 'public') return json(400, { error: 'visibility does not have a valid value' });
      const rank = { private: 0, internal: 1, public: 2 } as const;
      const group = project.groupId !== null ? groups.get(project.groupId) : undefined;
      if (group && rank[requested] > rank[group.visibility]) {
        return json(400, { message: { visibility_level: [`${requested} is not allowed in a ${group.visibility} group.`] } });
      }
      project.visibility = requested;
      return json(200, projectJson(project));
    }
    if (sub === '' && method === 'GET') return json(200, projectJson(project));
    if ((m = /^members\/all\/(\d+)$/u.exec(sub))) {
      return Number(m[1]) === member.id ? json(200, { ...member, access_level: level }) : json(404, { message: 'not found' });
    }
    if ((m = /^repository\/branches\/(.+)$/u.exec(sub))) {
      try { return json(200, { name: decodeURIComponent(m[1]!), commit: { id: git(project.bareDir, ['rev-parse', '--verify', `refs/heads/${decodeURIComponent(m[1]!)}`]) } }); }
      catch { return json(404, { message: 'branch not found' }); }
    }
    if (sub === 'repository/tree') {
      const ref = url.searchParams.get('ref') ?? project.defaultBranch;
      const entries = git(project.bareDir, ['ls-tree', '-rz', '--end-of-options', ref]).split('\0').filter(Boolean).map(line => {
        const [header, rel] = line.split('\t'); const [mode, type, id] = header!.split(' ');
        return { id, mode, type, path: rel, name: path.posix.basename(rel!) };
      });
      const page = Number(url.searchParams.get('page') ?? '1');
      return json(200, entries.slice((page - 1) * 100, page * 100));
    }
    if ((m = /^repository\/blobs\/([0-9a-f]{40})$/u.exec(sub))) {
      const bytes = execFileSync(gitBin, ['cat-file', 'blob', m[1]!], { cwd: project.bareDir, env: gitEnv });
      return json(200, { size: bytes.length, encoding: 'base64', content: bytes.toString('base64') });
    }
    if (sub === 'pages') {
      if (pages === 'parallel' || pages === 'single') return json(200, { url: `http://pages.example.test/${project.pathWithNamespace}`, is_unique_domain_enabled: false });
      return json(404, { message: '404 Not Found' });
    }
    if (sub === 'protected_branches' && method === 'POST') {
      if (level < 40) return json(403, { message: '403 Forbidden' });
      const b = (body ?? {}) as { name?: string; push_access_level?: number; merge_access_level?: number };
      const set = protectedBranches.get(project.pathWithNamespace) ?? new Map();
      if (set.has(String(b.name))) return json(409, { message: "Protected branch 'x' already exists" });
      set.set(String(b.name), { push: Number(b.push_access_level ?? 40), merge: Number(b.merge_access_level ?? 40) });
      protectedBranches.set(project.pathWithNamespace, set);
      await writeProtectHook(project);
      return json(201, { name: b.name, push_access_levels: [{ access_level: b.push_access_level }], merge_access_levels: [{ access_level: b.merge_access_level }], allow_force_push: false });
    }
    if ((m = /^protected_branches\/(.+)$/u.exec(sub))) {
      const name = decodeURIComponent(m[1]!);
      const set = protectedBranches.get(project.pathWithNamespace);
      const rule = set?.get(name);
      if (method === 'GET') {
        if (!rule) return json(404, { message: '404 Not found' });
        return json(200, { name, push_access_levels: [{ access_level: rule.push }], merge_access_levels: [{ access_level: rule.merge }], allow_force_push: false });
      }
      if (method === 'DELETE') {
        if (level < 40) return json(403, { message: '403 Forbidden' });
        set?.delete(name);
        await writeProtectHook(project);
        return json(204, null);
      }
    }
    // F14h: protected tags (`name` glob, `create_access_level`).
    if (sub === 'protected_tags' && method === 'POST') {
      if (level < 40) return json(403, { message: '403 Forbidden' });
      const b = (body ?? {}) as { name?: string; create_access_level?: number };
      const set = protectedTags.get(project.pathWithNamespace) ?? new Map();
      if (set.has(String(b.name))) return json(409, { message: "Protected tag 'x' already exists" });
      set.set(String(b.name), { create: Number(b.create_access_level ?? 40) });
      protectedTags.set(project.pathWithNamespace, set);
      await writeProtectHook(project);
      return json(201, { name: b.name, create_access_levels: [{ access_level: b.create_access_level ?? 40 }] });
    }
    if (sub === 'protected_tags' && method === 'GET') {
      return json(200, [...(protectedTags.get(project.pathWithNamespace) ?? [])].map(([name, lv]) => ({ name, create_access_levels: [{ access_level: lv.create }] })));
    }
    if ((m = /^protected_tags\/(.+)$/u.exec(sub)) && method === 'GET') {
      const rule = protectedTags.get(project.pathWithNamespace)?.get(decodeURIComponent(m[1]!));
      if (!rule) return json(404, { message: '404 Not found' });
      return json(200, { name: decodeURIComponent(m[1]!), create_access_levels: [{ access_level: rule.create }] });
    }
    if (sub === 'repository/tags' && method === 'GET') {
      return json(200, [...tagsOf(project).entries()].map(([name, sha]) => ({ name, target: sha, commit: { id: sha } })));
    }
    if ((m = /^repository\/tags\/(.+)$/u.exec(sub)) && method === 'GET') {
      const sha = tagsOf(project).get(decodeURIComponent(m[1]!));
      if (!sha) return json(404, { message: '404 Tag Not Found' });
      return json(200, { name: decodeURIComponent(m[1]!), target: sha, commit: { id: sha } });
    }
    if (sub === 'releases' && method === 'POST') {
      if (level < 30) return json(403, { message: '403 Forbidden' });
      releases.push({ project: project.pathWithNamespace, body });
      return json(201, body);
    }
    if (sub === 'protected_branches' && method === 'GET') {
      return json(200, [...(protectedBranches.get(project.pathWithNamespace) ?? [])].map(([name, lv]) => ({ name, push_access_levels: [{ access_level: lv.push }], merge_access_levels: [{ access_level: lv.merge }] })));
    }
    if (sub === 'issues' && method === 'GET') {
      const state = url.searchParams.get('state');
      const labelsFilter = url.searchParams.get('labels')?.split(',').map((s) => s.trim()).filter(Boolean) ?? [];
      const out = issues.filter((x) => {
        if (x.project !== project.pathWithNamespace) return false;
        if (state && state !== 'all' && x.state !== state) return false;
        if (labelsFilter.length > 0 && !labelsFilter.every((l) => x.labels.includes(l))) return false;
        return true;
      });
      return json(200, out.map(issueJson));
    }
    if (sub === 'issues' && method === 'POST') {
      if (level < 20) return json(403, { message: '403 Forbidden' });
      const b = (body ?? {}) as { title?: string; description?: string; labels?: string | string[] };
      if (typeof b.title !== 'string' || !b.title.trim()) return json(400, { message: { title: ["can't be blank"] } });
      const iid = nextIssueIid++;
      const nowIso = new Date().toISOString();
      const labels = Array.isArray(b.labels)
        ? b.labels.map((s) => String(s).trim()).filter(Boolean)
        : typeof b.labels === 'string'
          ? b.labels.split(',').map((s) => s.trim()).filter(Boolean)
          : [];
      const issue: FakeIssue = {
        id: nextIssueId++,
        iid,
        project_id: project.id,
        project: project.pathWithNamespace,
        title: b.title.trim(),
        description: typeof b.description === 'string' ? b.description : null,
        state: 'opened',
        labels,
        web_url: `${project.webUrl}/-/issues/${iid}`,
        created_at: nowIso,
        updated_at: nowIso,
      };
      issues.push(issue);
      return json(201, issueJson(issue));
    }
    if ((m = /^issues\/(\d+)$/u.exec(sub))) {
      const issue = issues.find((x) => x.iid === Number(m![1]) && x.project === project.pathWithNamespace);
      if (!issue) return json(404, { message: '404 Issue Not Found' });
      if (method === 'GET') return json(200, issueJson(issue));
      if (method === 'PUT') {
        if (level < 20) return json(403, { message: '403 Forbidden' });
        const b = (body ?? {}) as { title?: string; description?: string; labels?: string | string[]; state_event?: 'close' | 'reopen' };
        if (typeof b.title === 'string' && b.title.trim()) issue.title = b.title.trim();
        if (typeof b.description === 'string') issue.description = b.description;
        if (Array.isArray(b.labels)) issue.labels = b.labels.map((s) => String(s).trim()).filter(Boolean);
        else if (typeof b.labels === 'string') issue.labels = b.labels.split(',').map((s) => s.trim()).filter(Boolean);
        if (b.state_event === 'close') issue.state = 'closed';
        else if (b.state_event === 'reopen') issue.state = 'opened';
        issue.updated_at = new Date().toISOString();
        return json(200, issueJson(issue));
      }
    }
    if (sub === 'merge_requests' && method === 'GET') {
      const src = url.searchParams.get('source_branch');
      const tgt = url.searchParams.get('target_branch');
      const state = url.searchParams.get('state');
      const out = mrs.filter((x) => x.project === project.pathWithNamespace && (!src || x.source_branch === src) && (!tgt || x.target_branch === tgt) && (!state || state === 'all' || x.state === state));
      return json(200, out.map((x) => mrJson(x, project)));
    }
    if (sub === 'merge_requests' && method === 'POST') {
      if (fault === 'mr-create-auth') { failQueue.shift(); return json(401, { message: '401 Unauthorized' }); }
      const b = (body ?? {}) as { source_branch?: string; target_branch?: string; title?: string; description?: string };
      if (mrs.some((x) => x.project === project.pathWithNamespace && x.source_branch === b.source_branch && x.target_branch === b.target_branch && x.state === 'opened')) {
        return json(409, { message: ['Another open merge request already exists for this source branch'] });
      }
      const mr: FakeMergeRequest = { iid: nextIid++, project: project.pathWithNamespace, source_branch: String(b.source_branch), target_branch: String(b.target_branch), title: String(b.title ?? ''), description: String(b.description ?? ''), author: { id: member.id }, state: 'opened', approved_by: [], notes: [], merge_commit_sha: null, updated_at: new Date().toISOString(), merged_at: null, blocked: false, createdAt: Date.now() };
      mrs.push(mr);
      return json(201, mrJson(mr, project));
    }
    if ((m = /^merge_requests\/(\d+)(?:\/(.*))?$/u.exec(sub))) {
      const mr = mrs.find((x) => x.iid === Number(m![1]) && x.project === project.pathWithNamespace);
      if (!mr) return json(404, { message: '404 Not found' });
      const action = m[2] ?? '';
      if (action === '' && method === 'GET') {
        if (pendingChecking > 0) { mr.checking = pendingChecking; pendingChecking = 0; }
        const body = mrJson(mr, project);
        if (mr.checking) mr.checking -= 1;
        return json(200, body);
      }
      if (action === '' && method === 'PUT') {
        const b = (body ?? {}) as { title?: string; description?: string };
        // Real GitLab refuses an MR update that names no field.
        if (Object.keys(b).length === 0) {
          return json(400, { error: 'assignee_id, assignee_ids, reviewer_ids, description, labels, title, state_event are missing, at least one parameter must be provided' });
        }
        if (typeof b.title === 'string') mr.title = b.title;
        if (typeof b.description === 'string') mr.description = b.description;
        mr.updated_at = new Date().toISOString();
        return json(200, mrJson(mr, project));
      }
      if (action === 'approvals' && method === 'GET') {
        // CE shape: `approvals_required` is always 0, `user_can_approve` is true even for the author.
        return json(200, { approved_by: mr.approved_by, approvals_required: 0, approvals_left: 0, user_has_approved: mr.approved_by.some((a) => a.user.id === member.id), user_can_approve: true });
      }
      if (action === 'versions' && method === 'GET') {
        // CE: one diff version per push GitLab processed; only the latest is modelled.
        let head = '';
        try { head = git(project.bareDir, ['rev-parse', '--verify', `refs/heads/${mr.source_branch}`]); } catch { head = ''; }
        const moved = refMovedAt.get(`${project.pathWithNamespace}\0refs/heads/${mr.source_branch}`);
        if (!head || !moved || moved.sha !== head) return json(200, []);
        return json(200, [{ id: nextVersionId++, head_commit_sha: head, created_at: new Date(Math.max(moved.at, mr.createdAt ?? 0)).toISOString() }]);
      }
      if (action === 'approve' && method === 'POST') {
        if (fault === 'approve-forbidden') { failQueue.shift(); return json(403, { message: '403 Forbidden - You are not allowed to approve this merge request' }); }
        // CE: Developer (30) may approve; CE records self-approval — the daemon's exclusion of the author is what gets tested.
        if (level < 30) return json(403, { message: '403 Forbidden' });
        const wanted = (body as { sha?: unknown } | null)?.sha;
        if (typeof wanted === 'string' && wanted) {
          let head = '';
          try { head = git(project.bareDir, ['rev-parse', '--verify', `refs/heads/${mr.source_branch}`]); } catch { head = ''; }
          if (head !== wanted) return json(409, { message: 'SHA does not match HEAD of source branch' });
        }
        approvalsLog.push({ iid: mr.iid, token4: token!.slice(0, 4), action: 'approve' });
        if (!mr.approved_by.some((a) => a.user.id === member.id)) mr.approved_by.push({ user: { id: member.id, username: member.username, name: member.username }, approved_at: new Date().toISOString() });
        return json(201, { approved_by: mr.approved_by });
      }
      if (action === 'unapprove' && method === 'POST') {
        approvalsLog.push({ iid: mr.iid, token4: token!.slice(0, 4), action: 'unapprove' });
        const idx = mr.approved_by.findIndex((a) => a.user.id === member.id);
        if (idx < 0) return json(404, { message: '404 Not found' });
        mr.approved_by.splice(idx, 1);
        return json(201, { approved_by: mr.approved_by });
      }
      if (action === 'notes' && method === 'GET') return json(200, mr.notes);
      if (action === 'notes' && method === 'POST') {
        const b = (body ?? {}) as { body?: string };
        if (typeof b.body !== 'string' || !b.body) return json(400, { message: 'body is missing' });
        approvalsLog.push({ iid: mr.iid, token4: token!.slice(0, 4), action: 'note' });
        const note = { id: nextNoteId++, body: b.body, author: { id: member.id, username: member.username, name: member.username }, created_at: new Date().toISOString() };
        mr.notes.push(note);
        return json(201, note);
      }
      if (action === 'merge' && method === 'PUT') {
        if (fault === 'merge-forbidden') { failQueue.shift(); return json(403, { message: '403 Forbidden - You are not allowed to merge this merge request' }); }
        if (fault === 'sha-mismatch') { failQueue.shift(); return json(409, { message: 'SHA does not match HEAD of source branch' }); }
        if (mr.state !== 'opened') return json(405, { message: '405 Method Not Allowed' });
        if (level < 30) return json(403, { message: '403 Forbidden' });
        const b = (body ?? {}) as { sha?: string };
        const head = git(project.bareDir, ['rev-parse', '--verify', `refs/heads/${mr.source_branch}`]);
        mergeLog.push({ iid: mr.iid, token4: token!.slice(0, 4), sha: String(b.sha ?? '') });
        if (typeof b.sha !== 'string' || b.sha !== head) return json(409, { message: 'SHA does not match HEAD of source branch' });
        if (mr.blocked || mr.checking) return json(405, { message: '405 Method Not Allowed' });
        const target = git(project.bareDir, ['rev-parse', '--verify', `refs/heads/${mr.target_branch}`]);
        let tree: string;
        try {
          tree = git(project.bareDir, ['merge-tree', '--write-tree', target, head]);
        } catch {
          return json(405, { message: '405 Method Not Allowed' });
        }
        const commit = git(project.bareDir, ['commit-tree', tree, '-p', target, '-p', head], `Merge branch '${mr.source_branch}' into '${mr.target_branch}'\n\n${mr.title}\n\nSee merge request !${mr.iid}\n`);
        git(project.bareDir, ['update-ref', `refs/heads/${mr.target_branch}`, commit, target]);
        mr.state = 'merged';
        mr.merge_commit_sha = commit;
        mr.updated_at = new Date().toISOString();
        mr.merged_at = mr.updated_at;
        return json(200, mrJson(mr, project));
      }
    }
    return json(404, { message: '404 Not Found' });
  }

  const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const auth = req.headers.authorization ?? null;
    let token: string | null = null;
    if (auth?.startsWith('Basic ')) {
      const decoded = Buffer.from(auth.slice(6), 'base64').toString('utf8');
      const idx = decoded.indexOf(':');
      token = idx >= 0 ? decoded.slice(idx + 1) : null;
    } else if (auth?.startsWith('Bearer ')) {
      token = auth.slice(7);
    }
    const entry: FakeGitLabServer['requestLog'][number] = { method: req.method ?? 'GET', path: url.pathname, token4: token ? token.slice(0, 4) : null, status: 0, authorization: auth };
    requestLog.push(entry);
    const finish = (status: number, body: string, headers: Record<string, string> = {}) => {
      entry.status = status;
      res.writeHead(status, { 'content-type': 'text/plain', ...headers });
      res.end(body);
    };
    const json = (status: number, body: unknown) => finish(status, body === null ? '' : JSON.stringify(body), { 'content-type': 'application/json' });
    if (hostile && auth) {
      // Git's first request is anonymous and gets a normal 401; the hostile echo answers the credentialed retry.
      hostile = false;
      return finish(401, `HTTP Basic: Access denied. You sent ${auth ?? '<nothing>'}\n`, { 'www-authenticate': `Basic realm="echo ${auth ?? ''}"` });
    }
    const isRest = url.pathname.startsWith('/api/v4/');
    const fault = failQueue[0];
    if (fault && fault !== 'merge-forbidden' && fault !== 'sha-mismatch' && fault !== 'mr-create-auth' && fault !== 'approve-forbidden') {
      failQueue.shift();
      if (fault === 'auth') return finish(401, 'HTTP Basic: Access denied\n', { 'www-authenticate': 'Basic realm="GitLab"' });
      if (fault === 'forbidden') return finish(403, isRest ? '{"message":"403 Forbidden"}' : 'HTTP 403 forbidden\n');
      if (fault === 'notfound') return finish(404, isRest ? '{"message":"404 Not Found"}' : 'HTTP 404 not found\n');
      if (fault === 'unavailable') return finish(503, isRest ? '{"message":"503 Service Unavailable"}' : 'HTTP 503 unavailable\n');
    }
    if (isRest) {
      void handleRest(req, url, token, entry, json).catch((err) => json(500, { message: String(err) }));
      return;
    }
    const match = projectFor(url.pathname);
    if (!match) return finish(404, 'not found\n');
    if (!token || !options.validTokens(token)) return finish(401, 'HTTP Basic: Access denied\n', { 'www-authenticate': 'Basic realm="GitLab"' });
    const level = levelFor(token, match.project);
    if (level < 20) return finish(404, 'HTTP 404 not found\n'); // GitLab hides non-member repos
    const isReceive = url.searchParams.get('service') === 'git-receive-pack' || match.rest.endsWith('/git-receive-pack');
    if (isReceive && level < 30) return finish(403, 'HTTP 403 forbidden\n');
    const env: NodeJS.ProcessEnv = {
      PATH: process.env.PATH ?? '',
      GIT_PROJECT_ROOT: options.root,
      GIT_HTTP_EXPORT_ALL: '1',
      PATH_INFO: url.pathname,
      REQUEST_METHOD: req.method ?? 'GET',
      QUERY_STRING: url.search.slice(1),
      CONTENT_TYPE: req.headers['content-type'] ?? '',
      REMOTE_USER: 'oauth2',
      REMOTE_ADDR: '127.0.0.1',
      GIT_CONFIG_NOSYSTEM: '1',
      HOME: options.root,
      OD_FAKE_LEVEL: String(level),
    };
    if (req.headers['content-length']) env.CONTENT_LENGTH = String(req.headers['content-length']);
    const isPushPack = isReceive && match.rest.endsWith('/git-receive-pack');
    const before = isPushPack ? snapshotRefs(match.project.bareDir) : null;
    const cgi = spawn(gitBin, ['http-backend'], { env, stdio: ['pipe', 'pipe', 'pipe'] });
    req.pipe(cgi.stdin);
    const chunks: Buffer[] = [];
    cgi.stdout.on('data', (c: Buffer) => chunks.push(c));
    cgi.on('close', () => {
      const out = Buffer.concat(chunks);
      const sep = out.indexOf('\r\n\r\n');
      const headerText = sep >= 0 ? out.subarray(0, sep).toString('utf8') : '';
      const body = sep >= 0 ? out.subarray(sep + 4) : out;
      const headers: Record<string, string> = {};
      let status = 200;
      for (const line of headerText.split('\r\n')) {
        const i = line.indexOf(':');
        if (i < 0) continue;
        const name = line.slice(0, i).trim();
        const value = line.slice(i + 1).trim();
        if (name.toLowerCase() === 'status') status = Number.parseInt(value, 10) || 200;
        else headers[name] = value;
      }
      if (before !== null) {
        const after = snapshotRefs(match.project.bareDir);
        const changed: string[] = [];
        for (const [ref, sha] of after) if (before.get(ref) !== sha) { changed.push(ref); refMovedAt.set(`${match.project.pathWithNamespace}\0${ref}`, { sha, at: Date.now() }); }
        const text = body.toString('latin1');
        const rejected = text.includes('ng ') || text.includes('pre-receive hook declined') || text.includes('non-fast-forward');
        const named = changed.length > 0 ? changed : refsNamedIn(text);
        pushLog.push({ token4: token!.slice(0, 4), project: match.project.pathWithNamespace, refspecs: named, result: rejected ? 'rejected' : 'ok' });
        for (const ref of named) pushedRefspecs.push({ ref, token4: token!.slice(0, 4), tokenTail: token!.slice(-4), project: match.project.pathWithNamespace, result: rejected ? 'rejected' : 'ok' });
        // Sideband-framed refusals carry the ref name in the hook's own stderr line; record those too.
        if (rejected && named.length === 0) {
          for (const m of text.matchAll(/injected rejection for (refs\/tags\/[^\s"']+)|protected branches on this project|change existing tags|create this tag as it is protected/gu)) {
            if (m[1]) pushedRefspecs.push({ ref: m[1], token4: token!.slice(0, 4), tokenTail: token!.slice(-4), project: match.project.pathWithNamespace, result: 'rejected' });
          }
        }
      }
      entry.status = status;
      res.writeHead(status, headers);
      res.end(body);
    });
  });

  function snapshotRefs(bareDir: string): Map<string, string> {
    const out = new Map<string, string>();
    try {
      for (const line of git(bareDir, ['for-each-ref', '--format=%(refname) %(objectname)']).split('\n')) {
        const [ref, sha] = line.trim().split(' ');
        if (ref && sha) out.set(ref, sha);
      }
    } catch { /* empty */ }
    return out;
  }
  function refsNamedIn(text: string): string[] {
    return Array.from(text.matchAll(/\b(?:ok|ng) (refs\/[^\s\0]+)/gu)).map((m) => m[1]!);
  }

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  const address = () => `http://127.0.0.1:${port}`;

  const projectOf = (pathWithNamespace: string): FakeGitLabRestProject => {
    const project = projects.get(normalizePath(pathWithNamespace));
    if (!project) throw new Error(`unknown project ${pathWithNamespace}`);
    return project;
  };

  return {
    url: address(),
    root: options.root,
    requestLog,
    pushLog,
    mergeLog,
    pushedRefspecs,
    releases,
    rejectTagPush(pathWithNamespace, name) {
      const project = projectOf(pathWithNamespace);
      const set = rejectTags.get(project.pathWithNamespace) ?? new Set<string>();
      set.add(name);
      rejectTags.set(project.pathWithNamespace, set);
      writeFileSync(path.join(project.bareDir, `.od-reject-${name}`), '1');
      // Synchronous rewrite: the hook must be in place before the next receive-pack.
      writeProtectHookSync(project);
    },
    tagsOf(pathWithNamespace) { return tagsOf(projectOf(pathWithNamespace)); },
    protectedTagsOf(pathWithNamespace) {
      return [...(protectedTags.get(projectOf(pathWithNamespace).pathWithNamespace) ?? [])].map(([name, lv]) => ({ name, create_access_level: lv.create }));
    },
    approvalsLog,
    async createProject(input) {
      const key = normalizePath(input.pathWithNamespace);
      const branch = input.defaultBranch ?? 'main';
      const project = await createBare(key, branch, input.groupId ?? null, input.creatorId ?? null, null);
      project.webUrl = `${address()}/${key}`;
      if (input.seed && Object.keys(input.seed).length > 0) {
        const work = path.join(options.root, `.seed-${project.id}`);
        await mkdir(work, { recursive: true });
        git(work, ['init', '-q', `--initial-branch=${branch}`]);
        for (const [rel, body] of Object.entries(input.seed)) {
          const target = path.join(work, rel);
          await mkdir(path.dirname(target), { recursive: true });
          await writeFile(target, body);
        }
        git(work, ['add', '-A']);
        git(work, ['commit', '-q', '-m', 'seed']);
        git(work, ['push', '-q', project.bareDir, `HEAD:refs/heads/${branch}`]);
      }
      return { id: project.id, bareDir: project.bareDir };
    },
    addGroup(input) {
      groups.set(input.id, { id: input.id, full_path: input.fullPath, visibility: input.visibility ?? 'private', members: new Map(Object.entries(input.members).map(([k, v]) => [Number(k), v])), projectCreationLevel: 'maintainer' });
    },
    setGroupProjectCreationLevel(groupId, level) {
      const g = groups.get(groupId);
      if (!g) throw new Error(`unknown group ${groupId}`);
      g.projectCreationLevel = level;
    },
    setGroupMember(groupId, userId, level) {
      const g = groups.get(groupId);
      if (!g) throw new Error(`unknown group ${groupId}`);
      if (level <= 0) g.members.delete(userId); else g.members.set(userId, level);
    },
    headOf(pathWithNamespace, ref) {
      return git(projectOf(pathWithNamespace).bareDir, ['rev-parse', '--verify', ref]);
    },
    logFirstParent(pathWithNamespace, ref) {
      const out = git(projectOf(pathWithNamespace).bareDir, ['log', '--first-parent', '--format=%B%x00', ref]);
      return out.split('\0').map((s) => s.trim()).filter(Boolean);
    },
    refsOf(pathWithNamespace) {
      return snapshotRefs(projectOf(pathWithNamespace).bareDir);
    },
    projects: () => [...projects.values()],
    projectCount: () => projects.size,
    mergeRequests: () => mrs,
    issues: () => issues,
    failNext(kind, count = 1) {
      failQueue = [...failQueue, ...Array.from({ length: count }, () => kind)];
    },
    hostileStderrNext() {
      hostile = true;
    },
    accessLevel(token, pathWithNamespace, level) {
      access.set(`${token}\0${normalizePath(pathWithNamespace)}`, level);
    },
    checkMergeability(reads) {
      pendingChecking = reads;
    },
    blockMerge(iid) {
      const mr = mrs.find((x) => x.iid === iid);
      if (mr) mr.blocked = true;
    },
    setMetadata(meta) { metadata = { ...meta }; },
    pagesCapability(mode) {
      pages = mode;
      if (mode === 'parallel') metadata = { version: '17.9.0-ee', enterprise: true };
    },
    async seedCommit(pathWithNamespace, ref, files, message = 'teammate change') {
      const project = projectOf(pathWithNamespace);
      const fullRef = ref.startsWith('refs/') ? ref : `refs/heads/${ref}`;
      let parent: string | null = null;
      try { parent = git(project.bareDir, ['rev-parse', '--verify', fullRef]); } catch { parent = null; }
      const indexFile = path.join(options.root, `.idx-${project.id}-${Date.now()}-${Math.random().toString(16).slice(2)}`);
      const env = { ...gitEnv, GIT_INDEX_FILE: indexFile, GIT_DIR: project.bareDir };
      const run = (args: string[], input?: string) => execFileSync(gitBin, args, { cwd: project.bareDir, encoding: 'utf8', env, ...(input !== undefined ? { input } : {}) }).trim();
      if (parent) run(['read-tree', parent]); else run(['read-tree', '--empty']);
      const lines: string[] = [];
      for (const [rel, body] of Object.entries(files)) {
        if (body === null) { lines.push(`0 ${'0'.repeat(40)}\t${rel}`); continue; }
        const blob = run(['hash-object', '-w', '--stdin'], body);
        lines.push(`100644 ${blob}\t${rel}`);
      }
      run(['update-index', '--index-info'], `${lines.join('\n')}\n`);
      const tree = run(['write-tree']);
      const commit = run(parent ? ['commit-tree', tree, '-p', parent] : ['commit-tree', tree], `${message}\n`);
      run(['update-ref', fullRef, commit, ...(parent ? [parent] : [])]);
      refMovedAt.set(`${pathWithNamespace}\0${fullRef}`, { sha: commit, at: Date.now() });
      return commit;
    },
    close: () => new Promise<void>((resolve) => { server.closeAllConnections?.(); server.close(() => resolve()); }),
  };
}
