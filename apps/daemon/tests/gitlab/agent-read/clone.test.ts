// #27 G2 — clone-ro end to end through its route (specs/current/agent-gitlab-access.md
// §2.4, §8.2 G2 red list): a real Express app with `registerGitLabReadRoutes`,
// the real token lease against a stub hub, the GET-only REST client against
// the fake REST GitLab, and the narrowed read git tool against a real
// smart-HTTP GitLab (`git http-backend`). The run's scratch dir stands in for
// `executionIsolation.runTmpDir(handle, run.id)`.

import { execFile, execFileSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';

import express, { type Express } from 'express';
import { afterEach, describe, expect, it } from 'vitest';

import type { GitLabCloneResponse, GitLabReadDiagnostic } from '@open-design/contracts';

import { createUserPrincipal, principalForToolGrant, sealRunActor, type RunActor } from '../../../src/auth/principal.js';
import { registerGitLabReadRoutes } from '../../../src/gitlab-read-routes.js';
import { sendApiError } from '../../../src/http/api-errors.js';
import { createAgentReadGitTool } from '../../../src/services/gitlab/agent-read/git-tool.js';
import { createAgentGitLabRead } from '../../../src/services/gitlab/agent-read/index.js';
import { createGitLabReadApi } from '../../../src/services/gitlab/gitlab-api.js';
import { createTokenLeaseService } from '../../../src/services/gitlab/token-lease.js';
import { prepareGitHome } from '../../../src/services/project-history/git.js';
import { CHAT_TOOL_OPERATIONS, ToolTokenRegistry } from '../../../src/tool-tokens.js';
import { startFakeGitLabServer, type FakeGitLabServer } from '../fake-gitlab-server.js';
import { gitAvailable } from '../helpers.js';
import { startFakeReadGitLab, type FakeReadGitLab } from './fake-read-gitlab.js';

const T = 'glpat-alice-0001-SECRET-abcdefgh';
const LFS = 'version https://git-lfs.github.com/spec/v1\noid sha256:4d7a214614ab2935c943f9e0ff69d22eadbb8f32b1258daaa5e2ca24d17e2393\nsize 12345\n';

function actor(): RunActor {
  return sealRunActor({ hubUserId: 'alice', hubUrl: 'https://hub.example.test', username: 'alice', origin: 'principal', runtimeKey: 'odr_alice', gitlab: { id: 101, username: 'alice' } });
}

/** Write `entries` as one commit on `refs/heads/main` of `bareDir` (plumbing only, so `..` and links survive). */
function commitTree(bareDir: string, entries: Array<{ path: string; mode: string; content?: string | Buffer; sha?: string }>): string {
  const g = (args: string[], input?: string | Buffer) => execFileSync('git', args, { cwd: bareDir, env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 's', GIT_AUTHOR_EMAIL: 's@x', GIT_COMMITTER_NAME: 's', GIT_COMMITTER_EMAIL: 's@x' }, ...(input !== undefined ? { input } : {}) }).toString('utf8').trim();
  type Node = { blobs: string[]; dirs: Map<string, Node> };
  const root: Node = { blobs: [], dirs: new Map() };
  for (const e of entries) {
    const parts = e.path.split('/');
    let node = root;
    for (const dir of parts.slice(0, -1)) {
      if (!node.dirs.has(dir)) node.dirs.set(dir, { blobs: [], dirs: new Map() });
      node = node.dirs.get(dir)!;
    }
    const sha = e.sha ?? g(['hash-object', '-w', '--stdin'], e.content ?? '');
    node.blobs.push(`${e.mode} ${e.mode === '160000' ? 'commit' : 'blob'} ${sha}\t${parts.at(-1)}`);
  }
  const write = (node: Node): string => {
    const lines = [...node.blobs];
    for (const [name, sub] of node.dirs) lines.push(`040000 tree ${write(sub)}\t${name}`);
    return g(['mktree', '--missing'], `${lines.join('\n')}\n`);
  };
  const tree = write(root);
  const parent = g(['rev-parse', 'refs/heads/main']);
  const commit = g(['commit-tree', tree, '-p', parent, '-m', 'snapshot fixture']);
  g(['update-ref', 'refs/heads/main', commit]);
  return commit;
}

interface Setup {
  url: string;
  rest: FakeReadGitLab;
  smart: FakeGitLabServer;
  sha: string;
  scratch: string;
  gitTmpRoot: string;
  reveals: Array<Record<string, unknown>>;
  spawned: Array<{ argv: string[]; env: Record<string, string> }>;
  diagnostics: GitLabReadDiagnostic[];
  logs: string[];
  runToken(operations?: readonly string[]): string;
}

const open: Array<() => Promise<void>> = [];
afterEach(async () => { for (const close of open.splice(0)) await close(); });

async function setup(opts: { limits?: Record<string, number>; entries?: Parameters<typeof commitTree>[1] } = {}): Promise<Setup> {
  const root = mkdtempSync(path.join(os.tmpdir(), 'od-clone-ro-'));
  const smart = await startFakeGitLabServer({ root: path.join(root, 'gitlab'), validTokens: (t) => t === T });
  const created = await smart.createProject({ pathWithNamespace: 'fe/infery-ui', seed: { 'README.md': 'seed\n' } });
  const sha = commitTree(created.bareDir, opts.entries ?? [
    { path: 'README.md', mode: '100644', content: '# infery-ui\n' },
    { path: 'src/App.tsx', mode: '100644', content: 'export const App = () => null;\n' },
    { path: 'src/theme/tokens.css', mode: '100644', content: ':root{--brand:#0af}\n' },
    { path: 'bin/run.sh', mode: '100755', content: '#!/bin/sh\necho hi\n' },
    { path: 'link', mode: '120000', content: '/etc/passwd' },
    { path: 'vendor/lib', mode: '160000', sha: 'd'.repeat(40) },
    { path: 'assets/hero.png', mode: '100644', content: LFS },
    { path: 'assets/big.bin', mode: '100644', content: Buffer.alloc(4096, 1) },
    { path: '.env', mode: '100644', content: 'API_KEY=hunter2\n' },
    { path: '.env.example', mode: '100644', content: 'API_KEY=\n' },
    { path: 'certs/server.pem', mode: '100644', content: '-----BEGIN PRIVATE KEY-----\n' },
    { path: '../escape.txt', mode: '100644', content: 'outside\n' },
    { path: 'a/.git/config', mode: '100644', content: '[core]\n' },
  ]);
  const rest = await startFakeReadGitLab({ tokens: [T], repos: [{ id: created.id, path: 'fe/infery-ui', defaultBranch: 'main', branches: { main: sha }, commits: { [sha]: {} } }] });
  const home = await prepareGitHome(root, { env: { OD_GITLAB_ALLOW_INSECURE_TEST: '1' }, warn: () => {} });
  const spawned: Setup['spawned'] = [];
  const git = createAgentReadGitTool({
    config: { gitBin: 'git', ...home },
    execFileImpl: ((file: string, argv: string[], options: { env: Record<string, string> }, cb: (...a: unknown[]) => void) => {
      spawned.push({ argv: [...argv], env: { ...options.env } });
      return execFile(file, argv, options as never, cb as never);
    }) as never,
  });
  const reveals: Setup['reveals'] = [];
  const logs: string[] = [];
  const lease = createTokenLeaseService({
    hub: {
      async reveal(runtimeKey, body) {
        reveals.push({ runtimeKey, ...(body.purpose as Record<string, unknown>) });
        if (runtimeKey !== 'odr_alice') return { status: 401, body: {} };
        return { status: 200, body: { values: { GITLAB_ACCESS_TOKEN: T }, unavailable: [], reasons: {}, expiresAt: { GITLAB_ACCESS_TOKEN: new Date(Date.now() + 3_600_000).toISOString() } } };
      },
    },
    multiUser: true, daemonInstanceId: 'd1', timeoutMs: 5_000, onSessionRevoked: () => {}, log: (m) => logs.push(m),
  });
  const gitTmpRoot = path.join(root, 'daemon-tmp');
  mkdirSync(gitTmpRoot);
  const diagnostics: GitLabReadDiagnostic[] = [];
  const service = createAgentGitLabRead({
    mode: 'on', multiUser: true, lease,
    api: createGitLabReadApi({ gitlabUrl: () => rest.url }),
    gitlabUrl: () => 'https://gitlab.example.test',
    log: (m) => logs.push(m),
    clone: { git, cloneUrl: (p) => `${smart.url}/${p}.git`, gitTmpRoot, ...(opts.limits ? { limits: opts.limits } : {}) },
    onRead: (_ctx, record) => diagnostics.push(record),
  });
  const scratch = path.join(root, 'users', 'alice', 'run-tmp', 'run-1');
  mkdirSync(scratch, { recursive: true, mode: 0o700 });
  const registry = new ToolTokenRegistry();
  const app: Express = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    const bearer = /^Bearer (.+)$/u.exec(req.get('authorization') ?? '')?.[1];
    if (bearer?.startsWith('odtt_')) {
      const v = registry.validate(bearer);
      if (v.ok) {
        req.toolGrant = v.grant;
        req.principal = principalForToolGrant(v.grant, () => actor());
      }
    } else if (req.get('x-test-user')) {
      req.principal = createUserPrincipal({ kind: 'user', hubUserId: 'alice', user: { id: 'alice', email: 'a@x' }, source: { via: 'bearer' }, hubUrl: 'https://hub.example.test', controlKey: 'odc_alice', runtimeKey: 'odr_alice' });
    }
    next();
  });
  registerGitLabReadRoutes(app, {
    service,
    sendApiError: (res, status, code, message, init) => sendApiError(res, status, code as never, message, init as never),
    ownRepositoryIdForProject: () => null,
    agentReads: null,
    scratchForRun: (runId) => (runId === 'run-1' ? { host: scratch, subject: '/od/run-tmp/run-1' } : null),
  });
  const server: Server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', () => resolve()));
  open.push(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rest.close();
    await smart.close();
    rmSync(root, { recursive: true, force: true });
  });
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    rest, smart, sha, scratch, gitTmpRoot, reveals, spawned, diagnostics, logs,
    runToken: (operations) => registry.mint({ runId: 'run-1', projectId: 'od-p', ...(operations ? { allowedOperations: operations } : {}) }).token,
  };
}

async function clone(s: Setup, body: unknown, headers: Record<string, string>, repo = 'fe/infery-ui'): Promise<{ status: number; body: any }> {
  const res = await fetch(`${s.url}/api/gitlab/repos/${encodeURIComponent(repo)}/clone`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
  return { status: res.status, body: await res.json() };
}
const tool = (token: string) => ({ authorization: `Bearer ${token}` });

function walk(dir: string, rel = ''): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    const r = rel ? `${rel}/${name}` : name;
    if (lstatSync(full).isDirectory()) out.push(`${r}/`, ...walk(full, r));
    else out.push(r);
  }
  return out;
}

describe.skipIf(!gitAvailable())('#27 G2 clone-ro', () => {
  it('materialises a depth-1 snapshot without .git into the run scratch dir; links, submodules, LFS, big, secret-like and unsafe paths are skipped; the git dir is gone', async () => {
    const s = await setup({ limits: { maxFileBytes: 1024 } });
    const r = await clone(s, {}, tool(s.runToken()));
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const body = r.body as GitLabCloneResponse;
    const dirName = `${s.rest.repos[0]!.id}-${s.sha.slice(0, 12)}`;
    expect(body).toMatchObject({ repository: { pathWithNamespace: 'fe/infery-ui' }, sha: s.sha, subjectPath: `/od/run-tmp/run-1/gitlab/${dirName}`, lifetime: 'run', files: 5 });
    expect(body.skipped).toEqual([
      { path: '../escape.txt', reason: 'reserved' },
      { path: '.env', reason: 'secret_like' },
      { path: 'a/.git/config', reason: 'reserved' },
      { path: 'assets/big.bin', reason: 'too_large' },
      { path: 'assets/hero.png', reason: 'lfs_pointer' },
      { path: 'certs/server.pem', reason: 'secret_like' },
      { path: 'link', reason: 'symlink' },
      { path: 'vendor/lib', reason: 'submodule' },
    ]);
    const snapshot = path.join(s.scratch, 'gitlab', dirName);
    expect(walk(snapshot).sort()).toEqual(['.env.example', 'README.md', 'bin/', 'bin/run.sh', 'src/', 'src/App.tsx', 'src/theme/', 'src/theme/tokens.css'].sort());
    expect(readFileSync(path.join(snapshot, 'src/App.tsx'), 'utf8')).toBe('export const App = () => null;\n');
    expect(body.bytes).toBe(walk(snapshot).filter((p) => !p.endsWith('/')).reduce((n, p) => n + statSync(path.join(snapshot, p)).size, 0));
    expect(statSync(path.join(snapshot, 'README.md')).mode & 0o777).toBe(0o444);
    expect(statSync(path.join(snapshot, 'bin/run.sh')).mode & 0o777).toBe(0o555);
    expect(statSync(snapshot).mode & 0o777).toBe(0o755);
    // Nothing escaped the snapshot, and the throwaway git dir is gone.
    expect(existsSync(path.join(s.scratch, 'gitlab', 'escape.txt'))).toBe(false);
    expect(existsSync(path.join(s.scratch, 'escape.txt'))).toBe(false);
    expect(readdirSync(s.scratch)).toEqual(['gitlab']);
    expect(readdirSync(s.gitTmpRoot)).toEqual([]);
    // One read lease, verb clone, against the run's actor.
    expect(s.reveals).toEqual([{ runtimeKey: 'odr_alice', kind: 'gitlab', daemonInstanceId: 'd1', operation: 'read', verb: 'clone', runId: 'run-1', projectId: 'od-p', targetRepositoryPath: 'fe/infery-ui' }]);
    // The narrowed tool ran only read verbs; one result diagnostic, names only.
    const verbs = s.spawned.map((c) => c.argv.find((a) => ['init', 'fetch', 'ls-tree', 'cat-file', 'rev-parse', 'ls-remote'].includes(a)));
    expect(new Set(verbs)).toEqual(new Set(['init', 'fetch', 'ls-tree', 'cat-file']));
    expect(s.diagnostics).toEqual([{ type: 'gitlab_read', verb: 'clone', repository: { id: s.rest.repos[0]!.id, pathWithNamespace: 'fe/infery-ui' }, sha: s.sha, files: 5, bytes: body.bytes, outcome: 'ok', code: null }]);
  });

  it('A4: the credential reaches only the fetch child as OD_GIT_CREDENTIAL; never argv, never another git call, never a log line or the response', async () => {
    const s = await setup();
    const r = await clone(s, {}, tool(s.runToken()));
    expect(r.status).toBe(200);
    const fetches = s.spawned.filter((c) => c.argv.includes('fetch'));
    expect(fetches).toHaveLength(1);
    // The fetch child — and only it — receives the leased token, for the daemon askpass.
    expect(fetches[0]!.env.OD_GIT_CREDENTIAL).toBe(T);
    expect(fetches[0]!.argv).toEqual(expect.arrayContaining(['--depth', '1', '--no-tags', '--no-write-fetch-head', '--', `${s.smart.url}/fe/infery-ui.git`, s.sha]));
    for (const call of s.spawned) {
      expect(call.argv.join(' ')).not.toContain(T);
      if (!call.argv.includes('fetch')) expect(call.env.OD_GIT_CREDENTIAL).toBeUndefined();
    }
    expect(JSON.stringify(r.body)).not.toContain(T);
    expect(s.logs.join('\n')).not.toContain(T);
    expect(JSON.stringify(s.diagnostics)).not.toContain(T);
  });

  it('the same (repository, commit) in one run is reused without another fetch; after the run dir is released it is made again', async () => {
    const s = await setup();
    const tok = s.runToken();
    const first = await clone(s, {}, tool(tok));
    const second = await clone(s, { ref: 'main' }, tool(tok));
    expect(second.status).toBe(200);
    expect(second.body).toMatchObject({ subjectPath: first.body.subjectPath, files: first.body.files, reused: true });
    expect(s.spawned.filter((c) => c.argv.includes('fetch'))).toHaveLength(1);
    rmSync(s.scratch, { recursive: true, force: true });
    mkdirSync(s.scratch, { mode: 0o700 });
    const third = await clone(s, {}, tool(tok));
    expect(third.status).toBe(200);
    expect(third.body.reused).toBeUndefined();
    expect(s.spawned.filter((c) => c.argv.includes('fetch'))).toHaveLength(2);
  });

  it('two concurrent clones of the same commit in one run fetch once; the second reuses the first', async () => {
    const s = await setup();
    const tok = s.runToken();
    const [a, b] = await Promise.all([clone(s, {}, tool(tok)), clone(s, {}, tool(tok))]);
    expect([a.status, b.status]).toEqual([200, 200]);
    expect(a.body.subjectPath).toBe(b.body.subjectPath);
    expect([a.body.reused, b.body.reused].filter(Boolean)).toEqual([true]);
    expect(s.spawned.filter((c) => c.argv.includes('fetch'))).toHaveLength(1);
    expect(readdirSync(s.gitTmpRoot)).toEqual([]);
  });

  it('names a case-insensitive file system folds together keep the snapshot: the second is skipped as reserved', async () => {
    const s = await setup({ entries: [
      { path: 'README.md', mode: '100644', content: 'upper\n' },
      { path: 'readme.md', mode: '100644', content: 'lower\n' },
      { path: 'src/a.ts', mode: '100644', content: 'a\n' },
    ] });
    const r = await clone(s, {}, tool(s.runToken()));
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const reserved = (r.body.skipped as Array<{ path: string; reason: string }>).filter((x) => x.reason === 'reserved').map((x) => x.path);
    // Case-sensitive FS: all three written. Case-insensitive (macOS): one of the pair skipped.
    expect(r.body.files + reserved.length).toBe(3);
    expect(reserved.every((p) => p.toLowerCase() === 'readme.md')).toBe(true);
  });

  it('--path materialises one subtree', async () => {
    const s = await setup();
    const r = await clone(s, { path: 'src/theme/' }, tool(s.runToken()));
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.subjectPath).toMatch(/^\/od\/run-tmp\/run-1\/gitlab\/\d+-[0-9a-f]{12}-[0-9a-f]{8}\/src\/theme$/u);
    expect(r.body.files).toBe(1);
    const missing = await clone(s, { path: 'nope' }, tool(s.runToken()));
    expect(missing).toMatchObject({ status: 404, body: { error: { code: 'GITLAB_REF_NOT_FOUND' } } });
    const bad = await clone(s, { path: '../x' }, tool(s.runToken()));
    expect(bad).toMatchObject({ status: 400, body: { error: { code: 'BAD_REQUEST' } } });
  });

  it('over the per-snapshot budget the snapshot is refused and nothing stays on disk', async () => {
    const s = await setup({ limits: { maxBytes: 40 } });
    const r = await clone(s, {}, tool(s.runToken()));
    expect(r).toMatchObject({ status: 413, body: { error: { code: 'GITLAB_READ_TOO_LARGE' } } });
    expect(readdirSync(s.scratch)).toEqual([]);
    expect(readdirSync(s.gitTmpRoot)).toEqual([]);
    expect(s.diagnostics.at(-1)).toMatchObject({ verb: 'clone', outcome: 'error', code: 'GITLAB_READ_TOO_LARGE' });
  });

  it('a symlink planted at <run-tmp>/gitlab is refused; nothing is written through it', async () => {
    const s = await setup();
    const elsewhere = path.join(path.dirname(s.scratch), 'elsewhere');
    mkdirSync(elsewhere);
    symlinkSync(elsewhere, path.join(s.scratch, 'gitlab'));
    const r = await clone(s, {}, tool(s.runToken()));
    expect(r.status).toBe(503);
    expect(readdirSync(elsewhere)).toEqual([]);
    expect(readdirSync(s.gitTmpRoot)).toEqual([]);
  });

  it('only a run may clone: a user principal is GITLAB_READ_RUN_REQUIRED, a token without gitlab:clone is refused', async () => {
    const s = await setup();
    const user = await clone(s, {}, { 'x-test-user': 'alice' });
    expect(user).toMatchObject({ status: 409, body: { error: { code: 'GITLAB_READ_RUN_REQUIRED' } } });
    const narrowed = await clone(s, {}, tool(s.runToken(CHAT_TOOL_OPERATIONS.filter((op) => op !== 'gitlab:clone'))));
    expect(narrowed).toMatchObject({ status: 403, body: { error: { code: 'TOOL_OPERATION_DENIED' } } });
    expect(s.reveals).toEqual([]);
    expect(s.spawned).toEqual([]);
  });

  it('a repository the user cannot read is GITLAB_REPO_UNAVAILABLE before any git runs', async () => {
    const s = await setup();
    const r = await clone(s, {}, tool(s.runToken()), 'secret/elsewhere');
    expect(r).toMatchObject({ status: 404, body: { error: { code: 'GITLAB_REPO_UNAVAILABLE' } } });
    expect(s.spawned).toEqual([]);
    writeFileSync(path.join(s.scratch, 'marker'), '');
  });
});
