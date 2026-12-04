// #27 G1 — MCP `gitlab_*` tools proxy the daemon's read routes; there is no
// clone tool and no tool that could write to GitLab.

import { describe, expect, it } from 'vitest';

import { localMcpToolDefinitions, validateMcpToolArgs } from '../../../src/mcp.js';
import { installCliDaemonSessionAuth } from '../../../src/cli-auth.js';
import { handleGitLabReadMcpTool } from '../../../src/mcp-gitlab-read.js';

describe('MCP gitlab_* tools', () => {
  it('are listed, read-only, and include no clone or write tool', () => {
    const names = localMcpToolDefinitions().map((tool) => tool.name).filter((name) => name.startsWith('gitlab_'));
    expect(names.sort()).toEqual([
      'gitlab_get_issue', 'gitlab_get_merge_request', 'gitlab_list_issues', 'gitlab_list_merge_requests',
      'gitlab_list_refs', 'gitlab_list_tree', 'gitlab_read_files', 'gitlab_resolve', 'gitlab_search_repos',
    ]);
    for (const tool of localMcpToolDefinitions().filter((t) => t.name.startsWith('gitlab_'))) {
      expect((tool.annotations as { readOnlyHint?: boolean }).readOnlyHint, tool.name).toBe(true);
    }
    expect(() => validateMcpToolArgs('gitlab_read_files', { repo: 'g/p', paths: ['a'], extra: 1 } as never)).toThrow(/unsupported/u);
    expect(() => validateMcpToolArgs('gitlab_get_issue', { repo: 'g/p' } as never)).toThrow(/iid is required/u);
  });

  it('outside a run it carries the user session installed on fetch', async () => {
    const seen: Array<Record<string, string>> = [];
    const original = globalThis.fetch;
    globalThis.fetch = (async (_url: string, init: RequestInit = {}) => {
      seen.push(Object.fromEntries(new Headers(init.headers).entries()));
      return new Response('{}', { status: 200 });
    }) as typeof fetch;
    const restore = installCliDaemonSessionAuth('http://d:1', { schemaVersion: 1, daemonOrigin: 'http://d:1', cookieValue: 'sess-9' });
    try {
      const r = await handleGitLabReadMcpTool('http://d:1', 'gitlab_search_repos', { search: 'x' }, undefined, {});
      expect(r.isError).toBeUndefined();
      expect(seen[0]!.cookie).toContain('sess-9');
    } finally {
      restore();
      globalThis.fetch = original;
    }
  });

  it('proxies to the read routes with the run tool token and surfaces typed errors', async () => {
    const calls: Array<{ method: string; url: string; auth: string | null; body: unknown }> = [];
    const fetchImpl = (async (url: string, init: RequestInit = {}) => {
      calls.push({ method: init.method ?? 'GET', url: String(url), auth: new Headers(init.headers).get('authorization'), body: init.body ? JSON.parse(String(init.body)) : null });
      if (String(url).includes('/issues/')) return new Response(JSON.stringify({ error: { code: 'GITLAB_REPO_UNAVAILABLE', message: 'no' } }), { status: 404 });
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as typeof fetch;
    const env = { OD_TOOL_TOKEN: 'odtt_run' };
    const read = await handleGitLabReadMcpTool('http://d', 'gitlab_read_files', { repo: 'g/p', paths: ['a.ts'], ref: 'main' }, fetchImpl, env);
    expect(read.isError).toBeUndefined();
    const mr = await handleGitLabReadMcpTool('http://d', 'gitlab_get_merge_request', { repo: '42', iid: 3, diffs: true }, fetchImpl, env);
    expect(mr.isError).toBeUndefined();
    const issue = await handleGitLabReadMcpTool('http://d', 'gitlab_get_issue', { repo: 'g/p', iid: 1 }, fetchImpl, env);
    expect(issue.isError).toBe(true);
    expect(issue.content[0]!.text).toContain('GITLAB_REPO_UNAVAILABLE');
    expect(calls).toEqual([
      { method: 'POST', url: 'http://d/api/gitlab/repos/g%2Fp/files/read', auth: 'Bearer odtt_run', body: { paths: ['a.ts'], ref: 'main' } },
      { method: 'GET', url: 'http://d/api/gitlab/repos/42/merge-requests/3?diffs=1', auth: 'Bearer odtt_run', body: null },
      { method: 'GET', url: 'http://d/api/gitlab/repos/g%2Fp/issues/1', auth: 'Bearer odtt_run', body: null },
    ]);
  });
});
