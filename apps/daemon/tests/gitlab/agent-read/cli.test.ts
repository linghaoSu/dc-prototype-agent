// #27 G1 — `od gitlab resolve|repos|refs|tree|read|issue|mr|reads` against a
// stub daemon: request shapes, `--json` passthrough, the run's tool token as
// bearer, `path@ref`, `--out` confinement and the exit-code table of spec §2.5.

import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { installCliDaemonAuth, installCliDaemonSessionAuth } from '../../../src/cli-auth.js';
import { runGitLabCli } from '../../../src/cli/gitlab.js';

interface Call { method: string; url: string; headers: Record<string, string>; body: unknown }

function stub(respond: (call: Call) => { status: number; body: unknown }) {
  const calls: Call[] = [];
  const fetchImpl = (async (url: string, init: RequestInit = {}) => {
    const call: Call = { method: init.method ?? 'GET', url: String(url), headers: Object.fromEntries(new Headers(init.headers).entries()), body: init.body ? JSON.parse(String(init.body)) : undefined };
    calls.push(call);
    const r = respond(call);
    return new Response(JSON.stringify(r.body), { status: r.status, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  return { calls, fetchImpl };
}

async function run(args: string[], respond: (call: Call) => { status: number; body: unknown }, extra: { env?: Record<string, string>; cwd?: string } = {}) {
  const s = stub(respond);
  let out = '';
  let err = '';
  const code = await runGitLabCli(args, {
    baseUrl: async () => 'http://daemon.test',
    fetch: s.fetchImpl,
    env: extra.env ?? {},
    cwd: extra.cwd ?? process.cwd(),
    stdout: (t) => { out += t; },
    stderr: (t) => { err += t; },
  });
  return { code, out, err, calls: s.calls };
}

const REPO = { repositoryId: 4217, pathWithNamespace: 'ai-engineering/infery-ui', webUrl: 'https://g/x', defaultBranch: 'main', visibility: 'private', archived: false, isOwnProject: false };
const errorBody = (code: string, details?: unknown) => ({ error: { code, message: `m-${code}`, ...(details ? { details } : {}) } });

const tmp: string[] = [];
afterEach(async () => { for (const d of tmp.splice(0)) await rm(d, { recursive: true, force: true }); });

describe('od gitlab (CLI)', () => {
  it('resolve posts the reference with the run tool token and prints the daemon JSON verbatim under --json', async () => {
    const body = { repository: REPO, ref: 'main', sha: 'a'.repeat(40), target: { kind: 'repository' }, resolvedBy: 'suffix' };
    const r = await run(['resolve', '…-engineering/infery-ui', '--json'], () => ({ status: 200, body }), { env: { OD_TOOL_TOKEN: 'odtt_x' } });
    expect(r.code).toBe(0);
    expect(r.calls).toEqual([{ method: 'POST', url: 'http://daemon.test/api/gitlab/resolve', headers: expect.objectContaining({ authorization: 'Bearer odtt_x', 'content-type': 'application/json' }), body: { reference: '…-engineering/infery-ui' } }]);
    expect(JSON.parse(r.out)).toEqual(body);
    const human = await run(['resolve', 'x/y'], () => ({ status: 200, body }));
    expect(human.out).toContain('ai-engineering/infery-ui');
    expect(human.out).toContain('aaaaaaaaaaaa');
    expect(human.calls[0]!.headers.authorization).toBeUndefined();
  });

  it('every verb builds its route and query', async () => {
    const ok = () => ({ status: 200, body: { repository: REPO, items: [], entries: [], files: [], nextCursor: null, issue: { iid: 1, title: 't', state: 's', webUrl: 'u', labels: [], updatedAt: 'x', description: '' }, mergeRequest: { iid: 2, title: 't', state: 's', webUrl: 'u', sourceBranch: 'a', targetBranch: 'b', updatedAt: 'x', description: '', sha: 'c' } } });
    const urls: string[] = [];
    for (const args of [
      ['repos', '--search', 'infery'],
      ['refs', 'g/p', '--type', 'tag', '--search', 'v1'],
      ['tree', 'g/p', '--ref', 'main', '--path', 'src', '--recursive'],
      ['issue', 'g/p', '12', '--notes'],
      ['issue', 'list', 'g/p', '--state', 'opened'],
      ['mr', 'g/p', '34', '--notes', '--diffs'],
      ['mr', 'list', 'g/p', '--search', 'theme'],
      ['reads', '--limit', '5'],
    ]) {
      const r = await run([...args, '--json'], ok);
      expect(r.code, args.join(' ')).toBe(0);
      urls.push(`${r.calls[0]!.method} ${r.calls[0]!.url.replace('http://daemon.test', '')}`);
    }
    expect(urls).toEqual([
      'GET /api/gitlab/repos?search=infery',
      'GET /api/gitlab/repos/g%2Fp/refs?type=tag&search=v1',
      'GET /api/gitlab/repos/g%2Fp/tree?ref=main&path=src&recursive=1',
      'GET /api/gitlab/repos/g%2Fp/issues/12?notes=1',
      'GET /api/gitlab/repos/g%2Fp/issues?state=opened',
      'GET /api/gitlab/repos/g%2Fp/merge-requests/34?notes=1&diffs=1',
      'GET /api/gitlab/repos/g%2Fp/merge-requests?search=theme',
      'GET /api/gitlab/agent-reads?limit=5',
    ]);
  });

  it('read groups path@ref by ref; --ref takes paths verbatim', async () => {
    const r = await run(['read', 'g/p', 'src/a.ts@feature/x', 'README.md', 'src/b.ts@feature/x', '--json'], (call) => ({ status: 200, body: { repository: REPO, ref: null, sha: 's', files: (call.body as { paths: string[] }).paths.map((p) => ({ path: p, status: 'ok', encoding: 'utf8', content: p })) } }));
    expect(r.code).toBe(0);
    expect(r.calls.map((c) => c.body)).toEqual([{ paths: ['src/a.ts', 'src/b.ts'], ref: 'feature/x' }, { paths: ['README.md'] }]);
    const verbatim = await run(['read', 'g/p', 'img/logo@2x.png', '--ref', 'main', '--max-bytes', '100'], () => ({ status: 200, body: { repository: REPO, ref: 'main', sha: 's', files: [{ path: 'img/logo@2x.png', status: 'binary' }] } }));
    expect(verbatim.calls[0]!.body).toEqual({ paths: ['img/logo@2x.png'], ref: 'main', maxBytesPerFile: 100 });
    expect(verbatim.out).toContain('binary');
  });

  it('read --out writes files under the directory (binary included) and refuses a directory outside cwd', async () => {
    const cwd = await mkdtemp(path.join(os.tmpdir(), 'od-gl-cli-'));
    tmp.push(cwd);
    const body = { repository: REPO, ref: 'main', sha: 's', files: [
      { path: 'src/a.ts', status: 'ok', encoding: 'utf8', content: 'export {}\n' },
      { path: 'logo.png', status: 'ok', encoding: 'base64', content: Buffer.from([1, 2, 0]).toString('base64') },
      { path: 'gone.md', status: 'not_found' },
    ] };
    const r = await run(['read', 'g/p', 'src/a.ts', 'logo.png', 'gone.md', '--out', 'snap'], () => ({ status: 200, body }), { cwd });
    expect(r.code).toBe(0);
    expect(r.calls[0]!.body).toEqual({ paths: ['src/a.ts', 'logo.png', 'gone.md'], includeBinary: true });
    expect(await readFile(path.join(cwd, 'snap/src/a.ts'), 'utf8')).toBe('export {}\n');
    expect([...(await readFile(path.join(cwd, 'snap/logo.png')))]).toEqual([1, 2, 0]);
    const outside = await run(['read', 'g/p', 'a', '--out', '/etc/od-test'], () => ({ status: 200, body }), { cwd });
    expect(outside.code).toBe(2);
    expect(outside.calls).toEqual([]);
    const escaping = await run(['read', 'g/p', '../x'], () => ({ status: 200, body: { ...body, files: [{ path: '../x', status: 'ok', encoding: 'utf8', content: 'x' }] } }), { cwd });
    expect(escaping.code).toBe(2);
  });

  it.each([
    ['GITLAB_REPO_UNAVAILABLE', 404, 3],
    ['GITLAB_REF_NOT_FOUND', 404, 3],
    ['GITLAB_REF_AMBIGUOUS', 409, 4],
    ['GITLAB_READ_TOO_LARGE', 413, 5],
    ['GITLAB_READ_RATE_LIMITED', 429, 5],
    ['GITLAB_READ_DISABLED', 409, 6],
    ['GITLAB_READ_NOT_CONFIGURED', 409, 6],
    ['GITLAB_ACTOR_REQUIRED', 403, 6],
    ['GITLAB_HOST_NOT_CONFIGURED', 400, 6],
    ['BAD_REQUEST', 400, 2],
    ['GITLAB_UNAVAILABLE', 503, 1],
  ])('%s → exit %i', async (code, status, exit) => {
    const r = await run(['tree', 'g/p'], () => ({ status, body: errorBody(code, code === 'GITLAB_READ_RATE_LIMITED' ? { retryAfterSec: 9 } : undefined) }));
    expect(r.code).toBe(exit);
    expect(r.err).toContain(code);
    if (code === 'GITLAB_READ_RATE_LIMITED') expect(r.err).toContain('9');
  });

  it('ambiguous under --json prints the candidates on stdout', async () => {
    const r = await run(['resolve', 'infery-ui', '--json'], () => ({ status: 409, body: errorBody('GITLAB_REF_AMBIGUOUS', { candidates: [REPO, { ...REPO, repositoryId: 9001, pathWithNamespace: 'web-engineering/infery-ui' }] }) }));
    expect(r.code).toBe(4);
    expect(JSON.parse(r.out).error.details.candidates).toHaveLength(2);
    const human = await run(['resolve', 'infery-ui'], () => ({ status: 409, body: errorBody('GITLAB_REF_AMBIGUOUS', { candidates: [REPO, { ...REPO, pathWithNamespace: 'web-engineering/infery-ui' }] }) }));
    expect(human.err).toContain('web-engineering/infery-ui');
  });

  it('outside a run it authenticates like every od verb: the session cookie or control key cli.ts installs on fetch; a run token wins', async () => {
    const seen: Array<Record<string, string>> = [];
    const original = globalThis.fetch;
    globalThis.fetch = (async (_url: string, init: RequestInit = {}) => {
      seen.push(Object.fromEntries(new Headers(init.headers).entries()));
      return new Response(JSON.stringify({ items: [], nextCursor: null }), { status: 200 });
    }) as typeof fetch;
    const invoke = (env: Record<string, string>) => runGitLabCli(['reads', '--json'], { baseUrl: async () => 'http://daemon.test:7456', env, stdout: () => {}, stderr: () => {} });
    try {
      const restoreSession = installCliDaemonSessionAuth('http://daemon.test:7456', { schemaVersion: 1, daemonOrigin: 'http://daemon.test:7456', cookieValue: 'sess-123' });
      expect(await invoke({})).toBe(0);
      expect(seen.at(-1)!.cookie).toContain('sess-123');
      expect(seen.at(-1)!.authorization).toBeUndefined();
      expect(await invoke({ OD_TOOL_TOKEN: 'odtt_run' })).toBe(0);
      expect(seen.at(-1)!.authorization).toBe('Bearer odtt_run');
      expect(seen.at(-1)!.cookie).toBeUndefined();
      restoreSession();
      const restoreKey = installCliDaemonAuth('http://daemon.test:7456', { token: 'odc_alice', source: 'env' } as never);
      expect(await invoke({})).toBe(0);
      expect(seen.at(-1)!.authorization).toBe('Bearer odc_alice');
      restoreKey();
    } finally {
      globalThis.fetch = original;
    }
  });

  it('#27 G2 clone-ro posts {ref, path} to the clone route with the run token; human output names the snapshot; errors map to the exit table', async () => {
    const body = { repository: REPO, sha: 'b'.repeat(40), subjectPath: '/od/run-tmp/r1/gitlab/4217-bbbbbbbbbbbb', files: 12, bytes: 3_200_000, skipped: [{ path: '.env', reason: 'secret_like' }, { path: 'link', reason: 'symlink' }] };
    const r = await run(['clone-ro', 'ai-engineering/infery-ui', '--ref', 'main', '--path', 'src', '--json'], () => ({ status: 200, body }), { env: { OD_TOOL_TOKEN: 'odtt_x' } });
    expect(r.code).toBe(0);
    expect(r.calls).toEqual([{ method: 'POST', url: 'http://daemon.test/api/gitlab/repos/ai-engineering%2Finfery-ui/clone', headers: expect.objectContaining({ authorization: 'Bearer odtt_x' }), body: { ref: 'main', path: 'src' } }]);
    expect(JSON.parse(r.out)).toEqual(body);
    const human = await run(['clone-ro', 'g/p'], () => ({ status: 200, body }));
    expect(human.calls[0]!.body).toEqual({});
    expect(human.out).toContain('/od/run-tmp/r1/gitlab/4217-bbbbbbbbbbbb');
    expect(human.out).toContain('12 files');
    expect(human.out).toContain('2 skipped');
    expect(human.out).toContain('valid for this run only');
    expect((await run(['clone-ro', 'g/p'], () => ({ status: 409, body: errorBody('GITLAB_READ_RUN_REQUIRED') }))).code).toBe(6);
    expect((await run(['clone-ro', 'g/p'], () => ({ status: 413, body: errorBody('GITLAB_READ_TOO_LARGE') }))).code).toBe(5);
    expect((await run(['clone-ro', 'g/p'], () => ({ status: 404, body: errorBody('GITLAB_REPO_UNAVAILABLE') }))).code).toBe(3);
    for (const args of [['clone-ro'], ['clone-ro', 'g/p', 'extra'], ['clone-ro', 'g/p', '--out', 'x'], ['clone-ro', 'g/p', '--path', '../x']]) {
      const bad = await run(args, () => ({ status: 200, body }));
      expect(bad.code, args.join(' ')).toBe(2);
      expect(bad.calls).toEqual([]);
    }
  });

  it('usage errors and unknown verbs exit 2 without calling the daemon; there is no write verb', async () => {
    for (const args of [[], ['push', 'g/p'], ['tag', 'g/p', 'v1'], ['merge', 'g/p', '1'], ['comment', 'g/p'], ['tree'], ['read', 'g/p'], ['issue', 'g/p', 'x'], ['refs', 'g/p', '--type', 'commit'], ['tree', 'g/p', '--bogus'], ['resolve', 'g/p', '--project', 'od-own']]) {
      const r = await run(args, () => ({ status: 200, body: {} }));
      expect(r.code, args.join(' ')).toBe(2);
      expect(r.calls).toEqual([]);
    }
    const help = await run(['--help'], () => ({ status: 200, body: {} }));
    expect(help.code).toBe(0);
    expect(help.out).toContain('gitlab resolve');
  });
});
