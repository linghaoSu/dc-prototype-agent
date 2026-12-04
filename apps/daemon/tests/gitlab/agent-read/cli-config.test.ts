// #27 G3 — `od gitlab config show|set|clear` (spec §4): a round trip through a
// stub daemon that keeps the config the way the real route does, `--json`
// passthrough, usage errors exit 2, and a multi-user daemon's 409
// GITLAB_READ_CONFIG_LOCAL_ONLY exits 6 without changing anything.

import { describe, expect, it } from 'vitest';

import { runGitLabCli } from '../../../src/cli/gitlab.js';

interface Call { method: string; url: string; body: unknown }

function daemon(opts: { multiUser?: boolean; loggedIn?: boolean } = {}) {
  let config: unknown = null;
  const calls: Call[] = [];
  const fetchImpl = (async (url: string, init: RequestInit = {}) => {
    const call: Call = { method: init.method ?? 'GET', url: String(url), body: init.body ? JSON.parse(String(init.body)) : undefined };
    calls.push(call);
    const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
    if (call.url.endsWith('/api/gitlab/read-config/check') && !opts.multiUser) {
      return reply(200, config ? (opts.loggedIn === false ? { ok: false, host: 'gitlab.example.test', code: 'GITLAB_READ_NOT_CONFIGURED', message: 'glab has no login for gitlab.example.test' } : { ok: true, host: 'gitlab.example.test', code: null, message: null }) : { ok: false, host: null, code: 'GITLAB_READ_NOT_CONFIGURED', message: 'not set up' });
    }
    if (!call.url.endsWith('/api/gitlab/read-config')) return reply(404, { error: { code: 'NOT_FOUND', message: 'nope' } });
    if (opts.multiUser) return reply(409, { error: { code: 'GITLAB_READ_CONFIG_LOCAL_ONLY', message: 'a team Design Loom reads GitLab with each user\'s own sign-in' } });
    if (call.method === 'PUT') {
      const body = call.body as Record<string, unknown>;
      config = body.clear === true ? null : { url: String(body.url).replace(/\/$/u, ''), source: body.source };
    }
    return reply(200, { config });
  }) as typeof fetch;
  return { calls, fetchImpl };
}

async function run(args: string[], d: ReturnType<typeof daemon>) {
  let out = '';
  let err = '';
  const code = await runGitLabCli(['config', ...args], {
    baseUrl: async () => 'http://daemon.test',
    fetch: d.fetchImpl,
    env: {},
    stdout: (t) => { out += t; },
    stderr: (t) => { err += t; },
  });
  return { code, out, err };
}

describe('od gitlab config (CLI)', () => {
  it('show → set → show round trip; --json prints the daemon body', async () => {
    const d = daemon();
    const before = await run(['show'], d);
    expect(before.code).toBe(0);
    expect(before.out).toMatch(/not set up/iu);
    const set = await run(['set', '--url', 'https://gitlab.example.test/', '--source', 'glab'], d);
    expect(set.code).toBe(0);
    expect(d.calls.at(-1)).toEqual({ method: 'PUT', url: 'http://daemon.test/api/gitlab/read-config', body: { url: 'https://gitlab.example.test/', source: 'glab' } });
    const after = await run(['show', '--json'], d);
    expect(JSON.parse(after.out)).toEqual({ config: { url: 'https://gitlab.example.test', source: 'glab' } });
    const human = await run(['show'], d);
    expect(human.out).toContain('https://gitlab.example.test');
    expect(human.out).toContain('glab');
    expect((await run(['clear'], d)).code).toBe(0);
    expect(d.calls.at(-1)!.body).toEqual({ clear: true });
  });

  it('show --check asks the daemon to try the chosen tool; a missing login exits 6 with the reason (S5)', async () => {
    const d = daemon();
    await run(['set', '--url', 'https://gitlab.example.test', '--source', 'glab'], d);
    const ok = await run(['show', '--check'], d);
    expect(ok.code).toBe(0);
    expect(d.calls.at(-1)).toMatchObject({ method: 'POST', url: 'http://daemon.test/api/gitlab/read-config/check' });
    expect(ok.out).toMatch(/sign-in works/iu);
    const json = await run(['show', '--check', '--json'], d);
    expect(JSON.parse(json.out)).toEqual({ config: { url: 'https://gitlab.example.test', source: 'glab' }, check: { ok: true, host: 'gitlab.example.test', code: null, message: null } });
    const out = daemon({ loggedIn: false });
    await run(['set', '--url', 'https://gitlab.example.test', '--source', 'glab'], out);
    const missing = await run(['show', '--check'], out);
    expect(missing.code).toBe(6);
    expect(missing.err).toContain('glab has no login for gitlab.example.test');
  });

  it('--help says single-user reads are a convenience, not a permission boundary (S2)', async () => {
    const r = await run(['help'], daemon());
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/not a permission boundary/iu);
  });

  it('usage errors exit 2 without calling the daemon; there is no token flag', async () => {
    const d = daemon();
    for (const args of [[], ['set'], ['set', '--url', 'https://g'], ['set', '--source', 'glab'], ['set', '--url', 'https://g', '--source', 'pat'], ['set', '--url', 'https://g', '--source', 'glab', '--token', 'x'], ['remove'], ['set', '--url', 'https://g', '--source', 'glab', '--check'], ['clear', '--check']]) {
      expect((await run(args, d)).code, args.join(' ')).toBe(2);
    }
    expect(d.calls).toEqual([]);
  });

  it('a multi-user daemon answers 409 GITLAB_READ_CONFIG_LOCAL_ONLY → exit 6', async () => {
    const d = daemon({ multiUser: true });
    for (const args of [['show'], ['set', '--url', 'https://gitlab.example.test', '--source', 'glab']]) {
      const r = await run(args, d);
      expect(r.code).toBe(6);
      expect(r.err).toContain('GITLAB_READ_CONFIG_LOCAL_ONLY');
    }
  });
});
