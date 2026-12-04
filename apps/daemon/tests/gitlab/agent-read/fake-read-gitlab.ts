// #27 G1 — a tiny GitLab REST v4 stand-in for the agent read seam: projects
// (with per-token visibility: unknown tokens get 404, `forbidden` tokens 403),
// branches / tags / commits, a tree derived from per-commit file maps, raw
// files, issues and merge requests with notes and diffs, GitLab-style
// `x-next-page` pagination, and a request log carrying only the token's first
// four characters. Faults: `echoTokenOn5xx` makes every 5xx body repeat the
// Authorization header (the leak a scrubber must catch).

import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';

export interface FakeReadRepo {
  id: number;
  path: string;
  defaultBranch: string | null;
  visibility?: 'private' | 'internal' | 'public';
  archived?: boolean;
  branches?: Record<string, string>;
  tags?: Record<string, string>;
  /** sha → { path → content } */
  commits?: Record<string, Record<string, string | Buffer>>;
  /** Tokens that may read it; omitted = every known token. */
  readers?: string[];
  /** Tokens that get 403 instead of 404. */
  forbidden?: string[];
  issues?: Array<{ iid: number; title: string; state: string; description: string; labels: string[]; notes?: Array<{ author: string; body: string; system?: boolean }> }>;
  mergeRequests?: Array<{ iid: number; title: string; state: string; description: string; source: string; target: string; sha: string; notes?: Array<{ author: string; body: string }>; diffs?: Array<{ old_path: string; new_path: string; diff: string }> }>;
}

export interface FakeReadGitLab {
  url: string;
  requests: Array<{ method: string; path: string; token4: string | null; status: number }>;
  repos: FakeReadRepo[];
  echoTokenOn5xx: boolean;
  /** Paths (`/api/v4/...` without query) that answer 500. */
  failPaths: Set<string>;
  close(): Promise<void>;
}

export async function startFakeReadGitLab(input: { tokens: string[]; repos: FakeReadRepo[] }): Promise<FakeReadGitLab> {
  const state: FakeReadGitLab = {
    url: '',
    requests: [],
    repos: input.repos,
    echoTokenOn5xx: false,
    failPaths: new Set(),
    close: async () => {},
  };
  const known = new Set(input.tokens);

  const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? '/', 'http://fake');
    const auth = req.headers.authorization ?? '';
    const token = /^Bearer (.+)$/u.exec(auth)?.[1] ?? null;
    const send = (status: number, body: unknown, headers: Record<string, string> = {}) => {
      state.requests.push({ method: req.method ?? 'GET', path: url.pathname + url.search, token4: token ? token.slice(0, 4) : null, status });
      if (Buffer.isBuffer(body)) {
        res.writeHead(status, { 'content-type': 'application/octet-stream', 'content-length': String(body.length), ...headers });
        res.end(body);
        return;
      }
      res.writeHead(status, { 'content-type': 'application/json', ...headers });
      res.end(JSON.stringify(body));
    };
    if (req.method !== 'GET') return send(405, { message: '405 Method Not Allowed' });
    if (!token || !known.has(token)) return send(401, { message: '401 Unauthorized' });
    if (state.failPaths.has(url.pathname)) return send(500, { message: state.echoTokenOn5xx ? `internal error for ${auth}` : 'internal error' });

    const page = Math.max(1, Number(url.searchParams.get('page') ?? 1));
    const perPage = Math.max(1, Number(url.searchParams.get('per_page') ?? 20));
    const paged = <T>(items: T[]) => {
      const slice = items.slice((page - 1) * perPage, page * perPage);
      const more = page * perPage < items.length;
      return send(200, slice, more ? { 'x-next-page': String(page + 1) } : { 'x-next-page': '' });
    };
    const projectJson = (r: FakeReadRepo) => ({
      id: r.id,
      path_with_namespace: r.path,
      web_url: `https://gitlab.example.test/${r.path}`,
      default_branch: r.defaultBranch,
      empty_repo: r.defaultBranch === null,
      creator_id: null,
      visibility: r.visibility ?? 'private',
      archived: r.archived ?? false,
    });
    const canRead = (r: FakeReadRepo) => !r.readers || r.readers.includes(token);
    const parts = url.pathname.replace(/^\/api\/v4\//u, '').split('/').map((p) => decodeURIComponent(p));

    if (parts[0] === 'projects' && parts.length === 1) {
      const search = (url.searchParams.get('search') ?? '').toLowerCase();
      const visible = state.repos.filter(canRead).filter((r) => !search || r.path.toLowerCase().includes(search));
      return paged(visible.map(projectJson));
    }
    if (parts[0] !== 'projects' || !parts[1]) return send(404, { message: '404 Not Found' });
    const repo = state.repos.find((r) => String(r.id) === parts[1] || r.path === parts[1]);
    if (!repo) return send(404, { message: '404 Project Not Found' });
    if (repo.forbidden?.includes(token)) return send(403, { message: `403 Forbidden - repo ${repo.path} exists` });
    if (!canRead(repo)) return send(404, { message: '404 Project Not Found' });
    const rest = parts.slice(2);
    if (rest.length === 0) return send(200, projectJson(repo));

    const commitsOf = repo.commits ?? {};
    if (rest[0] === 'repository') {
      if (rest[1] === 'branches' && rest.length === 2) return paged(Object.entries(repo.branches ?? {}).map(([name, sha]) => ({ name, commit: { id: sha }, default: name === repo.defaultBranch })));
      if (rest[1] === 'tags' && rest.length === 2) return paged(Object.entries(repo.tags ?? {}).map(([name, sha]) => ({ name, commit: { id: sha } })));
      if (rest[1] === 'branches' || rest[1] === 'tags') {
        const name = rest.slice(2).join('/');
        const sha = (rest[1] === 'branches' ? repo.branches : repo.tags)?.[name];
        return sha ? send(200, { name, commit: { id: sha } }) : send(404, { message: '404 Not Found' });
      }
      if (rest[1] === 'commits') {
        const want = rest[2] ?? '';
        const sha = Object.keys(commitsOf).find((s) => s === want || (want.length >= 7 && s.startsWith(want)));
        return sha ? send(200, { id: sha }) : send(404, { message: '404 Commit Not Found' });
      }
      if (rest[1] === 'tree') {
        const files = commitsOf[url.searchParams.get('ref') ?? ''];
        if (!files) return send(404, { message: '404 Tree Not Found' });
        const base = url.searchParams.get('path') ?? '';
        const recursive = url.searchParams.get('recursive') === 'true';
        const prefix = base ? `${base}/` : '';
        const entries = new Map<string, { id: string; name: string; path: string; type: 'blob' | 'tree'; mode: string }>();
        for (const p of Object.keys(files).sort()) {
          if (!p.startsWith(prefix)) continue;
          const segs = p.slice(prefix.length).split('/');
          const upto = recursive ? segs.length : 1;
          for (let i = 1; i <= upto; i += 1) {
            const sub = prefix + segs.slice(0, i).join('/');
            const isFile = i === segs.length;
            if (!entries.has(sub)) entries.set(sub, { id: 'x', name: segs[i - 1]!, path: sub, type: isFile ? 'blob' : 'tree', mode: isFile ? '100644' : '040000' });
          }
        }
        if (base && entries.size === 0) return send(404, { message: '404 Tree Not Found' });
        return paged([...entries.values()]);
      }
      if (rest[1] === 'files' && rest[rest.length - 1] === 'raw') {
        const filePath = rest.slice(2, -1).join('/');
        const files = commitsOf[url.searchParams.get('ref') ?? ''];
        const content = files?.[filePath];
        if (content === undefined) return send(404, { message: '404 File Not Found' });
        const bytes = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8');
        return send(200, bytes, { 'x-gitlab-size': String(bytes.length) });
      }
    }
    if (rest[0] === 'issues') {
      const issues = repo.issues ?? [];
      const row = (i: (typeof issues)[number]) => ({ iid: i.iid, title: i.title, state: i.state, web_url: `https://gitlab.example.test/${repo.path}/-/issues/${i.iid}`, labels: i.labels, updated_at: '2026-11-01T00:00:00Z', description: i.description });
      if (rest.length === 1) return paged(issues.filter((i) => !url.searchParams.get('state') || url.searchParams.get('state') === 'all' || i.state === url.searchParams.get('state')).map(row));
      const issue = issues.find((i) => String(i.iid) === rest[1]);
      if (!issue) return send(404, { message: '404 Issue Not Found' });
      if (rest[2] === 'notes') return paged((issue.notes ?? []).map((n) => ({ body: n.body, author: { username: n.author }, created_at: '2026-11-01T00:00:00Z', system: n.system ?? false })));
      return send(200, row(issue));
    }
    if (rest[0] === 'merge_requests') {
      const mrs = repo.mergeRequests ?? [];
      const row = (m: (typeof mrs)[number]) => ({ iid: m.iid, title: m.title, state: m.state, web_url: `https://gitlab.example.test/${repo.path}/-/merge_requests/${m.iid}`, source_branch: m.source, target_branch: m.target, updated_at: '2026-11-01T00:00:00Z', description: m.description, sha: m.sha });
      if (rest.length === 1) return paged(mrs.map(row));
      const mr = mrs.find((m) => String(m.iid) === rest[1]);
      if (!mr) return send(404, { message: '404 Not found' });
      if (rest[2] === 'notes') return paged((mr.notes ?? []).map((n) => ({ body: n.body, author: { username: n.author }, created_at: '2026-11-01T00:00:00Z', system: false })));
      if (rest[2] === 'diffs') return paged(mr.diffs ?? []);
      return send(200, row(mr));
    }
    return send(404, { message: '404 Not Found' });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  state.url = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`;
  state.close = () => new Promise<void>((resolve) => server.close(() => resolve()));
  return state;
}
