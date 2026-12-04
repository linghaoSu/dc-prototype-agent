// F14c §9 — fake self-hosted GitLab for the e2e suites: smart-HTTP through
// `git http-backend` CGI behind Basic auth (`oauth2:<token>`), bare repos with
// `receive.denyNonFastForwards`, a `pre-receive` hook for protected branches,
// request/push logs carrying only the token's first 4 chars, fault injection,
// per-member access levels, token revocation, and a minimal `/api/v4` surface.
// Lives in `e2e/lib`, outside guard G1 (the daemon never spawns git here).

import { execFileSync, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { chmodSync, writeFileSync } from 'node:fs';
import { chmod, mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

export interface FakeGitLabMember {
  memberId: string;
  userId: number;
  username: string;
}

export interface FakeGitLabOAuthUser extends FakeGitLabMember {
  name: string;
  email: string;
  scope: string;
}

export interface FakeGitLabProjectInput {
  pathWithNamespace: string;
  defaultBranch?: string;
  seed?: Record<string, string>;
  groupId?: number | null;
  creatorUserId?: number | null;
  profile?: Partial<{ archived: boolean; merge_method: string; squash_option: string; ci_config_path: string | null; repository_access_level: string; merge_requests_access_level: string }>;
  /** `accessLevel` per member (GitLab numbers: 0 none, 10 guest, 20 reporter, 30 developer, 40 maintainer). Unlisted members default to 30. */
  members?: Array<{ memberId: string; accessLevel: number }>;
}

export interface FakeGitLabProject {
  id: number;
  bareDir: string;
  pathWithNamespace: string;
  defaultBranch: string;
  /** F14d: REST-created projects remember their group and creator (orphan adoption, access). */
  groupId: number | null;
  creatorUserId: number | null;
  profile?: FakeGitLabProjectInput['profile'];
}

export interface FakeGitLabMergeRequest {
  iid: number;
  project: string;
  source_branch: string;
  target_branch: string;
  title: string;
  description: string;
  author: { id: number };
  state: 'opened' | 'merged' | 'closed';
  approved_by: Array<{ user: { id: number } }>;
  merge_commit_sha: string | null;
  updated_at: string;
  blocked: boolean;
}

interface FakeGitLabIssue {
  iid: number;
  title: string;
  description: string;
  labels: string[];
  state: 'opened' | 'closed';
  web_url: string;
}

export interface FakeGitLab {
  url: string;
  root: string;
  pushLog: Array<{ token4: string; project: string; refspecs: string[]; result: 'ok' | 'rejected' }>;
  requestLog: Array<{ method: string; path: string; token4: string | null; status: number; body?: unknown }>;
  /** F14d: every `PUT …/merge` the fake saw (`sha` = the body's precondition). */
  mergeLog: Array<{ iid: number; token4: string; sha: string }>;
  /** F14h: every ref a receive-pack touched (or tried to), in order, with the pusher's token head and tail. */
  pushedRefspecs: Array<{ ref: string; token4: string; tokenTail: string; project: string; result: 'ok' | 'rejected' }>;
  /** F14h: the next push touching `refs/tags/<name>` is refused by the pre-receive hook (one shot). */
  rejectTagPush(project: string, name: string): void;
  /** F14h: tags of the bare repo (`v1.1.0` → peeled commit). */
  tagsOf(project: string): Map<string, string>;
  /** F14h: recorded `protected_tags` rules. */
  protectedTagsOf(project: string): Array<{ name: string; create_access_level: number }>;
  /** `seedHead`: the seeded default-branch sha (null when unseeded). */
  createProject(input: FakeGitLabProjectInput): Promise<{ id: number; namespaceId: number; bareDir: string; seedHead: string | null }>;
  /** F14d §10: a group the REST surface knows; `members` = GitLab userId → access level. */
  addGroup(input: { id: number; fullPath: string; fullName?: string; visibility?: 'private' | 'internal' | 'public'; members: Record<number, number> }): void;
  setGroupMember(groupId: number, userId: number, level: number): void;
  projects(): FakeGitLabProject[];
  mergeRequests(): FakeGitLabMergeRequest[];
  blockMerge(iid: number): void;
  setMetadata(meta: { version: string; enterprise: boolean }): void;
  pagesCapability(mode: 'parallel' | 'single' | 'off'): void;
  /** `receive-pack-unavailable` fires only on the next `git-receive-pack` (push) request, leaving REST/fetch untouched. */
  failNext(kind: 'auth' | 'forbidden' | 'conflict' | 'unavailable' | 'merge-forbidden' | 'sha-mismatch' | 'receive-pack-unavailable', count?: number): void;
  /** Next credentialed request answers 401 with a body/realm that echoes the Authorization header (T2-d). */
  hostileStderrNext(): void;
  setBranchProtected(project: string, ref: string): void;
  revokeToken(memberId: string): void;
  accessLevel(memberId: string, project: string, level: 0 | 10 | 20 | 30 | 40): void;
  headOf(project: string, ref: string): Promise<string>;
  /** An external actor's real commit; the product never calls this fixture control. */
  commitOnMain(project: string, files: Record<string, string>): Promise<string>;
  /** F14e §9: a real merge commit of `source` into `main` in the bare repo (what F14f publishing produces), returning the merge sha. */
  mergeInto(project: string, target: string, source: string): Promise<string>;
  close(): Promise<void>;
}

export interface StartFakeGitLabOptions {
  root: string;
  gitBin?: string;
  /** Inverts the fake hub's `gitlabTokenFor` (`glpat-fake-<memberId>-<gen>`). */
  validTokens: (token: string) => FakeGitLabMember | null;
  /** Bind address; default loopback. The docker isolation lane binds `0.0.0.0` so a subject can reach it via `host.docker.internal`. */
  host?: string;
  /** Runs once for credentialed REST or Git smart HTTP, before the provider operation. */
  beforeRequest?: (request: { method: string; path: string }) => void | Promise<void>;
  /** External OAuth fixture for a REAL native Hub; no Hub protocol is mocked. */
  oauth?: { users: readonly FakeGitLabOAuthUser[]; browserUser: () => number | null };
}

function normalizePath(p: string): string {
  return p.replace(/^\/+|\/+$/g, '');
}

export async function startFakeGitLab(options: StartFakeGitLabOptions): Promise<FakeGitLab> {
  const oauthTokens = new Map<string, FakeGitLabOAuthUser>();
  const oauthRefresh = new Map<string, FakeGitLabOAuthUser>();
  const oauthCodes = new Map<string, { user: FakeGitLabOAuthUser; redirectUri: string; challenge: string | null }>();
  const gitBin = options.gitBin ?? 'git';
  await mkdir(options.root, { recursive: true });
  const requestLog: FakeGitLab['requestLog'] = [];
  const pushLog: FakeGitLab['pushLog'] = [];
  const pushedRefspecs: FakeGitLab['pushedRefspecs'] = [];
  const protectedTags = new Map<string, Map<string, { create: number }>>(); // F14h: project → glob → create level
  const rejectTags = new Map<string, Set<string>>(); // F14h: project → tag names refused once
  const projects = new Map<string, FakeGitLabProject>();
  const access = new Map<string, number>(); // `${memberId}\0${project}`
  // revokeToken(memberId): every token gen ≤ the last gen seen for that member is dead until the hub rotates.
  const lastGenSeen = new Map<string, number>();
  const revokedUpTo = new Map<string, number>();
  const tokenGen = (token: string): number => Number.parseInt(token.slice(token.lastIndexOf('-') + 1), 10) || 0;
  const resolveMember = (token: string | null): FakeGitLabMember | null => {
    if (!token) return null;
    const m = oauthTokens.get(token) ?? options.validTokens(token);
    if (!m) return null;
    const gen = tokenGen(token);
    lastGenSeen.set(m.memberId, Math.max(lastGenSeen.get(m.memberId) ?? 0, gen));
    const dead = revokedUpTo.get(m.memberId);
    if (dead !== undefined && gen <= dead) return null;
    return m;
  };
  const protectedRefs = new Map<string, Set<string>>();
  // F14d REST state.
  const groupNames = new Map<number, string>();
  const groups = new Map<number, { id: number; full_path: string; visibility: 'private' | 'internal' | 'public'; members: Map<number, number> }>();
  const protectedRules = new Map<string, Map<string, { push: number; merge: number }>>(); // project → branch name → levels
  const mrs: FakeGitLabMergeRequest[] = [];
  const issues = new Map<number, FakeGitLabIssue[]>();
  const mergeLog: FakeGitLab['mergeLog'] = [];
  let nextIid = 1;
  let metadata = { version: '17.6.0-ce', enterprise: false };
  let pagesMode: 'parallel' | 'single' | 'off' | 'default' = 'default';
  let nextId = 1;
  let failQueue: Array<'auth' | 'forbidden' | 'conflict' | 'unavailable' | 'merge-forbidden' | 'sha-mismatch' | 'receive-pack-unavailable'> = [];
  let hostile = false;

  const gitEnv = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', HOME: options.root, GIT_AUTHOR_NAME: 'seed', GIT_AUTHOR_EMAIL: 'seed@example.test', GIT_COMMITTER_NAME: 'seed', GIT_COMMITTER_EMAIL: 'seed@example.test' };
  const git = (cwd: string, args: string[]) => execFileSync(gitBin, args, { cwd, encoding: 'utf8', env: gitEnv }).trim();

  /** Effective level of `member` on `project`: explicit per-project → group membership → creator (40) → 30 (legacy seeded). */
  function levelFor(member: FakeGitLabMember, project: FakeGitLabProject): number {
    const explicit = access.get(`${member.memberId}\0${project.pathWithNamespace}`);
    if (explicit !== undefined) return explicit;
    if (project.groupId !== null) return groups.get(project.groupId)?.members.get(member.userId) ?? 0;
    if (project.creatorUserId !== null) return member.userId === project.creatorUserId ? 40 : 0;
    return 30;
  }

  function projectFor(reqPath: string): { project: FakeGitLabProject; rest: string } | null {
    for (const [key, project] of projects) {
      const prefix = `/${key}.git`;
      if (reqPath === prefix || reqPath.startsWith(`${prefix}/`)) return { project, rest: reqPath.slice(prefix.length) };
    }
    return null;
  }

  /**
   * pre-receive: `setBranchProtected` refs reject everyone (F14c); F14d REST
   * rules use GitLab semantics — `push_access_level:0` rejects everyone,
   * otherwise the pusher's level (`OD_FAKE_LEVEL` from the CGI env) must reach
   * the rule's push level; `od/*` matches by shell glob through `case`.
   */
  function protectHookScript(project: FakeGitLabProject): string {
    const refs = [...(protectedRefs.get(project.pathWithNamespace) ?? [])];
    const rules = [...(protectedRules.get(project.pathWithNamespace) ?? []).entries()];
    const tagRules = [...(protectedTags.get(project.pathWithNamespace) ?? []).entries()];
    const rejected = [...(rejectTags.get(project.pathWithNamespace) ?? [])];
    const fixed = refs.map((r) => `    ${r}) echo "GitLab: You are not allowed to push code to protected branches on this project." >&2; exit 1;;`);
    const ruled = rules.map(([name, lv]) => `    refs/heads/${name})\n      if [ "${lv.push}" = "0" ] || [ "\${OD_FAKE_LEVEL:-0}" -lt "${lv.push}" ]; then echo "GitLab: You are not allowed to push code to protected branches on this project." >&2; exit 1; fi;;`);
    // F14h: an injected one-shot rejection wins; then GitLab's protected-tag semantics (create level;
    // an existing protected tag never moves).
    const injected = rejected.map((name) => `    refs/tags/${name})\n      echo "GitLab: injected rejection for refs/tags/${name}" >&2; exit 1;;`);
    const tagged = tagRules.map(([glob, lv]) => `    refs/tags/${glob})\n      if [ "$old" != "0000000000000000000000000000000000000000" ]; then echo "GitLab: You are not allowed to change existing tags on this project." >&2; exit 1; fi\n      if [ "\${OD_FAKE_LEVEL:-0}" -lt "${lv.create}" ]; then echo "GitLab: You are not allowed to create this tag as it is protected." >&2; exit 1; fi;;`);
    const cases = [...injected, ...fixed, ...ruled, ...tagged];
    if (cases.length === 0) return '#!/bin/sh\nexit 0\n';
    return `#!/bin/sh\nwhile read old new ref; do\n  case "$ref" in\n${cases.join('\n')}\n  esac\ndone\nexit 0\n`;
  }

  async function writeProtectHook(project: FakeGitLabProject): Promise<void> {
    const hook = path.join(project.bareDir, 'hooks', 'pre-receive');
    await writeFile(hook, protectHookScript(project));
    await chmod(hook, 0o755);
  }

  function writeProtectHookSync(project: FakeGitLabProject): void {
    const hook = path.join(project.bareDir, 'hooks', 'pre-receive');
    writeFileSync(hook, protectHookScript(project));
    chmodSync(hook, 0o755);
  }

  function tagsOf(project: FakeGitLabProject): Map<string, string> {
    const out = new Map<string, string>();
    try {
      for (const line of git(project.bareDir, ['for-each-ref', '--format=%(refname:short) %(*objectname) %(objectname)', 'refs/tags/']).split('\n')) {
        const [name, peeled, obj] = line.trim().split(' ');
        if (name) out.set(name, peeled && peeled.length === 40 ? peeled : obj!);
      }
    } catch { /* no tags */ }
    return out;
  }

  function isEmptyRepo(project: FakeGitLabProject): boolean {
    try { return git(project.bareDir, ['for-each-ref', '--count=1', 'refs/heads/']).length === 0; } catch { return true; }
  }

  function projectJson(project: FakeGitLabProject) {
    const empty = isEmptyRepo(project);
    return { id: project.id, path_with_namespace: project.pathWithNamespace, web_url: `${address()}/${project.pathWithNamespace}`, default_branch: empty ? null : project.defaultBranch, empty_repo: empty, creator_id: project.creatorUserId, visibility: 'private', pages_access_level: pagesMode === 'off' ? 'disabled' : 'private',
      namespace: { id: project.groupId ?? (10000 + (project.creatorUserId ?? 0)), kind: project.groupId === null ? 'user' : 'group', full_path: project.pathWithNamespace.slice(0, project.pathWithNamespace.lastIndexOf('/')) },
      ...(project.groupId === null && project.creatorUserId !== null ? { owner: { id: project.creatorUserId } } : {}),
      archived: false, merge_method: 'merge', squash_option: 'never', ci_config_path: null,
      repository_access_level: 'enabled', merge_requests_access_level: 'enabled', ...(project.profile ?? {}) };
  }

  function mrJson(mr: FakeGitLabMergeRequest, project: FakeGitLabProject) {
    let sha = '';
    try { sha = git(project.bareDir, ['rev-parse', '--verify', `refs/heads/${mr.source_branch}`]); } catch { sha = ''; }
    return { iid: mr.iid, state: mr.state, sha, web_url: `${address()}/${project.pathWithNamespace}/-/merge_requests/${mr.iid}`, author: mr.author, detailed_merge_status: mr.blocked ? 'broken_status' : 'mergeable', merge_commit_sha: mr.merge_commit_sha, updated_at: mr.updated_at, source_branch: mr.source_branch, target_branch: mr.target_branch, title: mr.title, description: mr.description };
  }

  async function createBare(key: string, branch: string, groupId: number | null, creatorUserId: number | null): Promise<FakeGitLabProject> {
    const bareDir = path.join(options.root, `${key}.git`);
    await mkdir(path.dirname(bareDir), { recursive: true });
    git(options.root, ['init', '-q', '--bare', `--initial-branch=${branch}`, bareDir]);
    git(bareDir, ['config', 'http.receivepack', 'true']);
    git(bareDir, ['config', 'receive.denyNonFastForwards', 'true']);
    const project: FakeGitLabProject = { id: nextId++, bareDir, pathWithNamespace: key, defaultBranch: branch, groupId, creatorUserId };
    projects.set(key, project);
    await writeProtectHook(project);
    return project;
  }

  async function readBody(req: IncomingMessage): Promise<unknown> {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const text = Buffer.concat(chunks).toString('utf8');
    if (!text) return null;
    try { return JSON.parse(text); } catch { return null; }
  }

  /** F14d §10 — the REST v4 subset the scaffold / publish flows call. */
  async function handleRest(req: IncomingMessage, url: URL, member: FakeGitLabMember, token: string, entry: FakeGitLab['requestLog'][number], json: (status: number, body: unknown) => void, raw: (status: number, bytes: Buffer) => void = (status, bytes) => json(status, bytes.toString('utf8'))): Promise<void> {
    const p = url.pathname.slice('/api/v4'.length);
    const method = req.method ?? 'GET';
    await options.beforeRequest?.({ method, path: url.pathname });
    const body = method === 'POST' || method === 'PUT' ? await readBody(req) : null;
    if (body !== null) entry.body = body;
    if (p === '/metadata') return json(200, metadata);
    if (p === '/user' && method === 'GET') {
      const user = options.oauth?.users.find((u) => u.userId === member.userId);
      return json(200, { id: member.userId, username: member.username, name: user?.name ?? member.username, email: user?.email ?? `${member.username}@example.test`, avatar_url: null, state: 'active' });
    }
    const groupWire = (g: { id: number; full_path: string; visibility: string }) => {
      const name = groupNames.get(g.id) ?? g.full_path;
      return { id: g.id, name, full_name: name, full_path: g.full_path, path: g.full_path.split('/').at(-1), parent_id: null, visibility: g.visibility, web_url: `${address()}/${g.full_path}` };
    };
    if (p === '/groups' && method === 'GET') return json(200, [...groups.values()].filter((g) => (g.members.get(member.userId) ?? 0) >= Number(url.searchParams.get('min_access_level') ?? 1)).map(groupWire));
    let m: RegExpExecArray | null;
    if ((m = /^\/groups\/(\d+)\/members\/all\/(\d+)$/u.exec(p))) {
      const level = groups.get(Number(m[1]))?.members.get(Number(m[2]));
      if (level === undefined) return json(404, { message: '404 Not found' });
      return json(200, { id: Number(m[2]), username: `user-${m[2]}`, access_level: level });
    }
    if ((m = /^\/groups\/(\d+)$/u.exec(p))) {
      const g = groups.get(Number(m[1]));
      if (!g || !g.members.has(member.userId)) return json(404, { message: '404 Group Not Found' });
      return json(200, groupWire(g));
    }
    if (p === '/projects' && method === 'GET') {
      const search = (url.searchParams.get('search') ?? '').toLowerCase();
      const requestedFloor = Number(url.searchParams.get('min_access_level') ?? '20');
      const floor = Math.max(20, requestedFloor);
      const page = Number(url.searchParams.get('page') ?? '1');
      const perPage = Math.min(100, Number(url.searchParams.get('per_page') ?? '100'));
      if (!Number.isSafeInteger(page) || page < 1 || !Number.isSafeInteger(perPage) || perPage < 1 || !Number.isSafeInteger(requestedFloor) || requestedFloor < 0) return json(400, { message: 'invalid pagination' });
      const items = [...projects.values()].filter((project) => levelFor(member, project) >= floor && project.pathWithNamespace.toLowerCase().includes(search));
      return json(200, items.slice((page - 1) * perPage, page * perPage).map(projectJson));
    }
    if (p === '/projects' && method === 'POST') {
      const b = (body ?? {}) as Record<string, unknown>;
      let ns = member.username;
      let groupId: number | null = null;
      if (typeof b.namespace_id === 'number') {
        const g = groups.get(b.namespace_id);
        if (!g || (g.members.get(member.userId) ?? 0) < 40) return json(403, { message: '403 Forbidden' });
        ns = g.full_path;
        groupId = g.id;
      }
      const key = `${ns}/${String(b.path ?? '')}`;
      if (projects.has(key)) return json(400, { message: { name: ['has already been taken'], path: ['has already been taken'] } });
      const project = await createBare(key, String(b.default_branch ?? 'main'), groupId, member.userId);
      return json(201, projectJson(project));
    }
    const pm = /^\/projects\/([^/]+)(?:\/(.*))?$/u.exec(p);
    if (!pm) return json(404, { message: '404 Not Found' });
    const idOrPath = decodeURIComponent(pm[1]!);
    const project = /^\d+$/u.test(idOrPath) ? [...projects.values()].find((x) => x.id === Number(idOrPath)) : projects.get(normalizePath(idOrPath));
    if (!project) return json(404, { message: '404 Project Not Found' });
    const level = levelFor(member, project);
    if (level < 20) return json(404, { message: '404 Project Not Found' });
    const sub = pm[2] ?? '';
    if (sub === '' && method === 'GET') return json(200, projectJson(project));
    if ((m = /^members\/all\/(\d+)$/u.exec(sub)) && method === 'GET') {
      if (Number(m[1]) !== member.userId) return json(404, { message: '404 Member Not Found' });
      return json(200, { id: member.userId, username: member.username, access_level: level });
    }
    if (sub.startsWith('repository/branches/') && method === 'GET') {
      const branch = decodeURIComponent(sub.slice('repository/branches/'.length));
      try { return json(200, { name: branch, commit: { id: git(project.bareDir, ['rev-parse', '--verify', `refs/heads/${branch}`]) } }); }
      catch { return json(404, { message: 'branch not found' }); }
    }
    if (sub === 'repository/tree' && method === 'GET') {
      const ref = url.searchParams.get('ref') ?? project.defaultBranch;
      const page = Number(url.searchParams.get('page') ?? '1');
      if (!Number.isSafeInteger(page) || page < 1) return json(400, { message: 'invalid pagination' });
      try {
        const entries = git(project.bareDir, ['ls-tree', '-rz', '--end-of-options', ref]).split('\0').filter(Boolean).map((line) => {
          const tab = line.indexOf('\t'); const [mode, type, id] = line.slice(0, tab).split(' '); const rel = line.slice(tab + 1);
          return { id, mode, type, path: rel, name: path.posix.basename(rel) };
        });
        return json(200, entries.slice((page - 1) * 100, page * 100));
      } catch { return json(404, { message: 'ref not found' }); }
    }
    // #27 G2: the agent read seam's raw file and commit lookups.
    if ((m = /^repository\/files\/([^/]+)\/raw$/u.exec(sub)) && method === 'GET') {
      const filePath = decodeURIComponent(m[1]!);
      const ref = url.searchParams.get('ref') ?? project.defaultBranch;
      try {
        const bytes = execFileSync(gitBin, ['cat-file', 'blob', `${ref}:${filePath}`], { cwd: project.bareDir, env: gitEnv, stdio: ['ignore', 'pipe', 'ignore'] });
        return raw(200, bytes);
      } catch { return json(404, { message: '404 File Not Found' }); }
    }
    if ((m = /^repository\/commits\/([0-9a-f]{7,40})$/u.exec(sub)) && method === 'GET') {
      try { return json(200, { id: git(project.bareDir, ['rev-parse', '--verify', `${m[1]}^{commit}`]) }); }
      catch { return json(404, { message: '404 Commit Not Found' }); }
    }
    if (/^repository\/blobs\/[0-9a-f]{40}$/u.test(sub) && method === 'GET') {
      try {
        const bytes = execFileSync(gitBin, ['cat-file', 'blob', sub.slice('repository/blobs/'.length)], { cwd: project.bareDir, env: gitEnv });
        return json(200, { size: bytes.length, encoding: 'base64', content: bytes.toString('base64') });
      } catch { return json(404, { message: 'blob not found' }); }
    }
    if (sub === 'repository/branches') {
      const out = git(project.bareDir, ['for-each-ref', '--format=%(refname:short) %(objectname)', 'refs/heads/']).split('\n').filter(Boolean).map((l) => { const [name, sha] = l.split(' '); return { name, commit: { id: sha }, protected: protectedRefs.get(project.pathWithNamespace)?.has(`refs/heads/${name}`) ?? protectedRules.get(project.pathWithNamespace)?.has(name!) ?? false }; });
      return json(200, out);
    }
    if (sub === 'pages') {
      if (pagesMode === 'parallel' || pagesMode === 'single') return json(200, { url: `http://pages.example.test/${project.pathWithNamespace}` });
      return json(404, { message: '404 Not Found' });
    }
    // F14h: protected tags (`name` glob, `create_access_level`), tags, releases.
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
      return json(201, body);
    }
    if (sub === 'protected_branches' && method === 'GET') {
      return json(200, [...(protectedRules.get(project.pathWithNamespace) ?? [])].map(([name, lv]) => ({ name, push_access_levels: [{ access_level: lv.push }], merge_access_levels: [{ access_level: lv.merge }] })));
    }
    if (sub === 'protected_branches' && method === 'POST') {
      if (level < 40) return json(403, { message: '403 Forbidden' });
      const b = (body ?? {}) as { name?: string; push_access_level?: number; merge_access_level?: number };
      const set = protectedRules.get(project.pathWithNamespace) ?? new Map();
      if (set.has(String(b.name))) return json(409, { message: 'Protected branch already exists' });
      set.set(String(b.name), { push: Number(b.push_access_level ?? 40), merge: Number(b.merge_access_level ?? 40) });
      protectedRules.set(project.pathWithNamespace, set);
      await writeProtectHook(project);
      return json(201, { name: b.name, push_access_levels: [{ access_level: b.push_access_level }], merge_access_levels: [{ access_level: b.merge_access_level }], allow_force_push: false });
    }
    if ((m = /^protected_branches\/(.+)$/u.exec(sub))) {
      const name = decodeURIComponent(m[1]!);
      const rule = protectedRules.get(project.pathWithNamespace)?.get(name);
      if (method === 'GET') return rule ? json(200, { name, push_access_levels: [{ access_level: rule.push }], merge_access_levels: [{ access_level: rule.merge }], allow_force_push: false }) : json(404, { message: '404 Not found' });
      if (method === 'DELETE') {
        if (level < 40) return json(403, { message: '403 Forbidden' });
        protectedRules.get(project.pathWithNamespace)?.delete(name);
        await writeProtectHook(project);
        return json(204, null);
      }
    }
    if (sub === 'issues' && method === 'POST') {
      const input = (body ?? {}) as { title?: string; description?: string; labels?: string };
      if (!input.title?.trim()) return json(400, { message: 'Missing issue title' });
      const records = issues.get(project.id) ?? [];
      const iid = records.length + 1;
      const issue: FakeGitLabIssue = {
        iid, title: input.title, description: input.description ?? '', state: 'opened',
        labels: input.labels ? input.labels.split(',') : [],
        web_url: `${address()}/${project.pathWithNamespace}/-/issues/${iid}`,
      };
      records.push(issue);
      issues.set(project.id, records);
      return json(201, issue);
    }
    if ((m = /^issues\/(\d+)$/u.exec(sub))) {
      const issue = issues.get(project.id)?.[Number(m[1]) - 1];
      if (!issue) return json(404, { message: '404 Issue Not Found' });
      if (method === 'GET') return json(200, issue);
      if (method === 'PUT') {
        const input = (body ?? {}) as { labels?: string; state_event?: 'close' | 'reopen' };
        if (typeof input.labels === 'string') issue.labels = input.labels.split(',').filter(Boolean);
        if (input.state_event === 'close') issue.state = 'closed';
        if (input.state_event === 'reopen') issue.state = 'opened';
        return json(200, issue);
      }
    }
    if (sub === 'merge_requests' && method === 'GET') {
      const src = url.searchParams.get('source_branch');
      const tgt = url.searchParams.get('target_branch');
      const state = url.searchParams.get('state');
      return json(200, mrs.filter((x) => x.project === project.pathWithNamespace && (!src || x.source_branch === src) && (!tgt || x.target_branch === tgt) && (!state || x.state === state)).map((x) => mrJson(x, project)));
    }
    if (sub === 'merge_requests' && method === 'POST') {
      const b = (body ?? {}) as { source_branch?: string; target_branch?: string; title?: string; description?: string };
      if (mrs.some((x) => x.project === project.pathWithNamespace && x.source_branch === b.source_branch && x.target_branch === b.target_branch && x.state === 'opened')) return json(409, { message: ['Another open merge request already exists for this source branch'] });
      const mr: FakeGitLabMergeRequest = { iid: nextIid++, project: project.pathWithNamespace, source_branch: String(b.source_branch), target_branch: String(b.target_branch), title: String(b.title ?? ''), description: String(b.description ?? ''), author: { id: member.userId }, state: 'opened', approved_by: [], merge_commit_sha: null, updated_at: new Date().toISOString(), blocked: false };
      mrs.push(mr);
      return json(201, mrJson(mr, project));
    }
    if ((m = /^merge_requests\/(\d+)(?:\/(.*))?$/u.exec(sub))) {
      const mr = mrs.find((x) => x.iid === Number(m![1]) && x.project === project.pathWithNamespace);
      if (!mr) return json(404, { message: '404 Not found' });
      const action = m[2] ?? '';
      if (action === '' && method === 'GET') return json(200, mrJson(mr, project));
      if (action === '' && method === 'PUT') {
        const b = (body ?? {}) as { title?: string; description?: string };
        if (typeof b.title === 'string') mr.title = b.title;
        if (typeof b.description === 'string') mr.description = b.description;
        mr.updated_at = new Date().toISOString();
        return json(200, mrJson(mr, project));
      }
      if (action === 'approvals' && method === 'GET') return json(200, { approved_by: mr.approved_by, approvals_required: 0, approvals_left: 0 });
      if (action === 'approve' && method === 'POST') {
        if (!mr.approved_by.some((a) => a.user.id === member.userId)) mr.approved_by.push({ user: { id: member.userId } });
        return json(201, { approved_by: mr.approved_by });
      }
      if (action === 'merge' && method === 'PUT') {
        const fault = failQueue[0];
        if (fault === 'merge-forbidden') { failQueue.shift(); return json(403, { message: '403 Forbidden - You are not allowed to merge this merge request' }); }
        if (fault === 'sha-mismatch') { failQueue.shift(); return json(409, { message: 'SHA does not match HEAD of source branch' }); }
        if (mr.state !== 'opened') return json(405, { message: '405 Method Not Allowed' });
        if (level < 30) return json(403, { message: '403 Forbidden' });
        const b = (body ?? {}) as { sha?: string };
        const head = git(project.bareDir, ['rev-parse', '--verify', `refs/heads/${mr.source_branch}`]);
        mergeLog.push({ iid: mr.iid, token4: token.slice(0, 4), sha: String(b.sha ?? '') });
        if (typeof b.sha !== 'string' || b.sha !== head) return json(409, { message: 'SHA does not match HEAD of source branch' });
        if (mr.blocked) return json(405, { message: '405 Method Not Allowed' });
        const target = git(project.bareDir, ['rev-parse', '--verify', `refs/heads/${mr.target_branch}`]);
        let tree: string;
        try { tree = git(project.bareDir, ['merge-tree', '--write-tree', target, head]); } catch { return json(405, { message: '405 Method Not Allowed' }); }
        const commit = execFileSync(gitBin, ['commit-tree', tree, '-p', target, '-p', head], { cwd: project.bareDir, encoding: 'utf8', env: gitEnv, input: `Merge branch '${mr.source_branch}' into '${mr.target_branch}'\n\n${mr.title}\n\nSee merge request !${mr.iid}\n` }).trim();
        git(project.bareDir, ['update-ref', `refs/heads/${mr.target_branch}`, commit, target]);
        mr.state = 'merged';
        mr.merge_commit_sha = commit;
        mr.updated_at = new Date().toISOString();
        return json(200, mrJson(mr, project));
      }
    }
    return json(404, { message: '404 Not Found' });
  }

  const server: Server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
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
    const entry: FakeGitLab['requestLog'][number] = { method: req.method ?? 'GET', path: url.pathname, token4: token ? token.slice(0, 4) : null, status: 0 };
    requestLog.push(entry);
    const finish = (status: number, body: string, headers: Record<string, string> = {}) => {
      entry.status = status;
      res.writeHead(status, { 'content-type': 'text/plain', ...headers });
      res.end(body);
    };
    const json = (status: number, body: unknown) => finish(status, JSON.stringify(body), { 'content-type': 'application/json' });
    if (options.oauth && url.pathname === '/oauth/authorize' && req.method === 'GET') {
      const redirectUri = url.searchParams.get('redirect_uri');
      const user = options.oauth.users.find((u) => u.userId === options.oauth!.browserUser());
      if (!redirectUri || url.searchParams.get('response_type') !== 'code' || !user) return json(400, { error: 'access_denied' });
      const code = randomUUID();
      oauthCodes.set(code, { user, redirectUri, challenge: url.searchParams.get('code_challenge') });
      const target = new URL(redirectUri);
      target.searchParams.set('state', url.searchParams.get('state') ?? '');
      target.searchParams.set('code', code);
      return finish(302, '', { location: target.toString() });
    }
    if (options.oauth && url.pathname === '/oauth/token' && req.method === 'POST') {
      void (async () => {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(Buffer.from(chunk));
        const form = new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
        let user: FakeGitLabOAuthUser | undefined;
        if (form.get('grant_type') === 'authorization_code') {
          const code = form.get('code') ?? '';
          const record = oauthCodes.get(code);
          oauthCodes.delete(code);
          if (!record || record.redirectUri !== form.get('redirect_uri') || record.challenge && createHash('sha256').update(form.get('code_verifier') ?? '').digest('base64url') !== record.challenge) return json(400, { error: 'invalid_grant' });
          user = record.user;
        } else if (form.get('grant_type') === 'refresh_token') {
          const refresh = form.get('refresh_token') ?? '';
          user = oauthRefresh.get(refresh);
          oauthRefresh.delete(refresh);
        }
        if (!user) return json(400, { error: 'invalid_grant' });
        const access = `glpat-native-${randomUUID()}`, refresh = `gl-refresh-${randomUUID()}`;
        oauthTokens.set(access, user); oauthRefresh.set(refresh, user);
        return json(200, { access_token: access, refresh_token: refresh, token_type: 'Bearer', expires_in: 7200, created_at: Math.floor(Date.now() / 1000), scope: user.scope });
      })().catch(() => json(500, { error: 'fixture_token_failed' }));
      return;
    }
    const member = resolveMember(token);

    if (hostile && auth) {
      hostile = false;
      return finish(401, `HTTP Basic: Access denied. You sent ${auth}\n`, { 'www-authenticate': `Basic realm="echo ${auth}"` });
    }
    const isRest = url.pathname.startsWith('/api/v4/');
    const isReceiveReq = url.searchParams.get('service') === 'git-receive-pack' || url.pathname.endsWith('/git-receive-pack');
    const queued = failQueue[0];
    if (queued === 'receive-pack-unavailable') {
      if (isReceiveReq) { failQueue.shift(); return finish(503, 'HTTP 503 unavailable\n'); }
    } else if (queued && queued !== 'merge-forbidden' && queued !== 'sha-mismatch') {
      failQueue.shift();
      if (queued === 'auth') return finish(401, 'HTTP Basic: Access denied\n', { 'www-authenticate': 'Basic realm="GitLab"' });
      if (queued === 'forbidden') return finish(403, isRest ? '{"message":"403 Forbidden"}' : 'HTTP 403 forbidden\n');
      if (queued === 'conflict') return finish(409, isRest ? '{"message":"409 Conflict"}' : 'HTTP 409 conflict\n');
      if (queued === 'unavailable') return finish(503, isRest ? '{"message":"503 Service Unavailable"}' : 'HTTP 503 unavailable\n');
    }

    // F14d §10: REST v4 subset (groups, projects, protection, merge requests, metadata, pages).
    if (isRest) {
      if (!member || !token) return json(401, { message: '401 Unauthorized' });
      const raw = (status: number, bytes: Buffer) => {
        entry.status = status;
        res.writeHead(status, { 'content-type': 'application/octet-stream', 'content-length': String(bytes.length) });
        res.end(bytes);
      };
      void handleRest(req, url, member, token, entry, json, raw).catch((err) => json(500, { message: String(err) }));
      return;
    }

    const match = projectFor(url.pathname);
    if (!match) return finish(404, 'not found\n');
    if (!member) return finish(401, 'HTTP Basic: Access denied\n', { 'www-authenticate': 'Basic realm="GitLab"' });
    const level = levelFor(member, match.project);
    if (level < 20) return finish(404, 'HTTP 404 not found\n'); // GitLab hides non-member repos
    const isReceive = url.searchParams.get('service') === 'git-receive-pack' || match.rest.endsWith('/git-receive-pack');
    if (isReceive && level < 30) return finish(403, 'HTTP 403 forbidden\n');
    try { await options.beforeRequest?.({ method: req.method ?? 'GET', path: url.pathname }); }
    catch { return finish(503, 'external fixture request barrier failed\n'); }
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
    const before = isReceive && match.rest.endsWith('/git-receive-pack') ? git(match.project.bareDir, ['for-each-ref', '--format=%(refname) %(objectname)']) : null;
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
        const after = git(match.project.bareDir, ['for-each-ref', '--format=%(refname) %(objectname)']);
        const changed = after.split('\n').filter(Boolean).filter((l) => !before.includes(l)).map((l) => l.split(' ')[0]!);
        const text = body.toString('latin1');
        const rejected = text.includes('ng ') || text.includes('pre-receive hook declined') || text.includes('non-fast-forward');
        // A rejected push changes no ref: name the refs the report-status lines mention instead.
        const named = changed.length > 0 ? changed : [...text.matchAll(/\b(?:ok|ng) (refs\/[^\s\0]+)/gu)].map((mm) => mm[1]!);
        const refspecs = named;
        pushLog.push({ token4: token!.slice(0, 4), project: match.project.pathWithNamespace, refspecs, result: rejected ? 'rejected' : 'ok' });
        for (const ref of named) pushedRefspecs.push({ ref, token4: token!.slice(0, 4), tokenTail: token!.slice(-4), project: match.project.pathWithNamespace, result: rejected ? 'rejected' : 'ok' });
        // A one-shot injected tag rejection is consumed by the push that hit it.
        const rejectSet = rejectTags.get(match.project.pathWithNamespace);
        if (rejectSet && rejectSet.size > 0 && named.some((r) => r.startsWith('refs/tags/'))) {
          for (const r of named) if (r.startsWith('refs/tags/')) rejectSet.delete(r.slice('refs/tags/'.length));
          writeProtectHookSync(match.project);
        }
      }
      entry.status = status;
      res.writeHead(status, headers);
      res.end(body);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, options.host ?? '127.0.0.1', () => resolve()));
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  const address = () => `http://127.0.0.1:${port}`;

  return {
    url: address(),
    root: options.root,
    pushLog,
    requestLog,
    mergeLog,
    pushedRefspecs,
    rejectTagPush(project, name) {
      const p = projects.get(normalizePath(project));
      if (!p) throw new Error(`unknown project ${project}`);
      const set = rejectTags.get(p.pathWithNamespace) ?? new Set<string>();
      set.add(name);
      rejectTags.set(p.pathWithNamespace, set);
      writeProtectHookSync(p);
    },
    tagsOf(project) {
      const p = projects.get(normalizePath(project));
      if (!p) throw new Error(`unknown project ${project}`);
      return tagsOf(p);
    },
    protectedTagsOf(project) {
      const p = projects.get(normalizePath(project));
      if (!p) throw new Error(`unknown project ${project}`);
      return [...(protectedTags.get(p.pathWithNamespace) ?? [])].map(([name, lv]) => ({ name, create_access_level: lv.create }));
    },
    async createProject(input) {
      const key = normalizePath(input.pathWithNamespace);
      const branch = input.defaultBranch ?? 'main';
      const project = await createBare(key, branch, input.groupId ?? null, input.creatorUserId ?? null);
      project.profile = input.profile;
      const bareDir = project.bareDir;
      if (input.seed && Object.keys(input.seed).length > 0) {
        const work = path.join(options.root, `.seed-${project.id}`);
        await mkdir(work, { recursive: true });
        git(work, ['init', '-q', `--initial-branch=${branch}`]);
        for (const [rel, content] of Object.entries(input.seed)) {
          const target = path.join(work, rel);
          await mkdir(path.dirname(target), { recursive: true });
          await writeFile(target, content);
        }
        git(work, ['add', '-A']);
        git(work, ['commit', '-q', '-m', 'seed']);
        git(work, ['push', '-q', bareDir, `HEAD:refs/heads/${branch}`]);
      }
      for (const m of input.members ?? []) access.set(`${m.memberId}\0${key}`, m.accessLevel);
      let seedHead: string | null = null;
      try { seedHead = git(bareDir, ['rev-parse', '--verify', `refs/heads/${branch}`]); } catch { seedHead = null; }
      return {
        id: project.id,
        namespaceId: project.groupId ?? (10000 + (project.creatorUserId ?? 0)),
        bareDir,
        seedHead,
      };
    },
    addGroup(input) {
      groupNames.set(input.id, input.fullName ?? input.fullPath);
      groups.set(input.id, { id: input.id, full_path: input.fullPath, visibility: input.visibility ?? 'private', members: new Map(Object.entries(input.members).map(([k, v]) => [Number(k), v])) });
    },
    setGroupMember(groupId, userId, level) {
      const g = groups.get(groupId);
      if (!g) throw new Error(`unknown group ${groupId}`);
      if (level <= 0) g.members.delete(userId); else g.members.set(userId, level);
    },
    projects: () => [...projects.values()],
    mergeRequests: () => mrs,
    blockMerge(iid) { const mr = mrs.find((x) => x.iid === iid); if (mr) mr.blocked = true; },
    setMetadata(meta) { metadata = { ...meta }; },
    pagesCapability(mode) { pagesMode = mode; if (mode === 'parallel') metadata = { version: '17.9.0-ee', enterprise: true }; },
    failNext(kind, count = 1) {
      failQueue = [...failQueue, ...Array.from({ length: count }, () => kind)];
    },
    hostileStderrNext() { hostile = true; },
    setBranchProtected(project, ref) {
      const key = normalizePath(project);
      const set = protectedRefs.get(key) ?? new Set<string>();
      set.add(ref.startsWith('refs/') ? ref : `refs/heads/${ref}`);
      protectedRefs.set(key, set);
      const p = projects.get(key);
      if (p) void writeProtectHook(p);
    },
    revokeToken(memberId) {
      revokedUpTo.set(memberId, Math.max(lastGenSeen.get(memberId) ?? 1, 1));
    },
    accessLevel(memberId, project, level) {
      access.set(`${memberId}\0${normalizePath(project)}`, level);
    },
    async headOf(project, ref) {
      const p = projects.get(normalizePath(project));
      if (!p) throw new Error(`unknown project ${project}`);
      return git(p.bareDir, ['rev-parse', '--verify', ref]);
    },
    async commitOnMain(project, files) {
      const p = projects.get(normalizePath(project));
      if (!p) throw new Error(`unknown project ${project}`);
      for (const name of Object.keys(files)) {
        if (!name || name.includes('\\') || name.startsWith('/') || name.split('/').some((part) => !part || part === '.' || part === '..' || part === '.git')) throw new Error('invalid fixture file path');
      }
      const prior = git(p.bareDir, ['rev-parse', '--verify', 'refs/heads/main']);
      const index = path.join(p.bareDir, `.fixture-index-${randomUUID()}`);
      const run = (args: string[], input?: string) => execFileSync(gitBin, args, { cwd: p.bareDir, encoding: 'utf8', env: { ...gitEnv, GIT_INDEX_FILE: index }, input }).trim();
      try {
        run(['read-tree', prior]);
        for (const [name, content] of Object.entries(files)) {
          const blob = run(['hash-object', '-w', '--stdin'], content);
          run(['update-index', '--add', '--cacheinfo', `100644,${blob},${name}`]);
        }
        const tree = run(['write-tree']);
        const next = run(['commit-tree', tree, '-p', prior], 'External fixture actor update\n');
        run(['update-ref', 'refs/heads/main', next, prior]);
        return next;
      } finally {
        await rm(index, { force: true });
        await rm(`${index}.lock`, { force: true });
      }
    },
    async mergeInto(project, target, source) {
      const p = projects.get(normalizePath(project));
      if (!p) throw new Error(`unknown project ${project}`);
      const full = (r: string) => (r.startsWith('refs/') ? r : `refs/heads/${r}`);
      const targetSha = git(p.bareDir, ['rev-parse', '--verify', full(target)]);
      const sourceSha = git(p.bareDir, ['rev-parse', '--verify', full(source)]);
      const tree = git(p.bareDir, ['merge-tree', '--write-tree', targetSha, sourceSha]);
      const commit = execFileSync(gitBin, ['commit-tree', tree, '-p', targetSha, '-p', sourceSha], { cwd: p.bareDir, encoding: 'utf8', env: gitEnv, input: `Merge ${source} into ${target}\n` }).trim();
      git(p.bareDir, ['update-ref', full(target), commit, targetSha]);
      return commit;
    },
    close: () => new Promise<void>((resolve) => { server.closeAllConnections?.(); server.close(() => resolve()); }),
  };
}
