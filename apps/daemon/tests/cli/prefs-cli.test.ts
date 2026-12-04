// `od prefs get|set` against a fake fetch: read-modify-write of one layer,
// "" clears a field, --effective prints value + source, read-only exits 3.
import { describe, expect, it } from 'vitest';

import { runPrefsCli } from '../../src/cli/prefs.js';

function harness(layer: Record<string, unknown>, canEdit = true) {
  const requests: Array<{ method: string; url: string; body: unknown; headers: Record<string, string> }> = [];
  const fetch = (async (url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    requests.push({ method, url, body, headers: (init?.headers ?? {}) as Record<string, string> });
    if (url.includes('/effective')) {
      return new Response(JSON.stringify({ projectId: 'p1', workspaceId: 'g1', agent: 'codex', runner: { value: 'codex', source: 'workspace' }, model: { value: null, source: 'provider-mapping' }, reasoningEffort: { value: 'high', source: 'project' }, providerRoute: { credentialId: 'c', credentialName: 'Team Copilot', layer: 'workspace' } }));
    }
    if (method === 'PUT') return new Response(JSON.stringify({ scope: body.scope, preferences: body.preferences, canEdit: true, updatedAt: 't', updatedBy: 'u' }));
    return new Response(JSON.stringify({ scope: 'project:p1', preferences: layer, canEdit, updatedAt: null, updatedBy: null }));
  }) as unknown as typeof globalThis.fetch;
  const out: string[] = [];
  const err: string[] = [];
  const run = (args: string[]) => runPrefsCli(args, { baseUrl: async () => 'http://daemon', fetch, stdout: (s) => out.push(s), stderr: (s) => err.push(s) });
  return { run, requests, out, err };
}

describe('od prefs', () => {
  it('set merges one field into the layer and "" clears another', async () => {
    const h = harness({ runner: 'claude', agents: { codex: { model: 'gpt-5', reasoningEffort: 'low' } } });
    expect(await h.run(['set', '--scope', 'project:p1', '--agent', 'codex', '--reasoning', 'high', '--model', '', '--json'])).toBe(0);
    const put = h.requests.find((r) => r.method === 'PUT')!;
    expect(put.body).toEqual({ scope: 'project:p1', preferences: { runner: 'claude', agents: { codex: { model: null, reasoningEffort: 'high' } } } });
  });

  it('--clear empties the layer; read-only scopes exit 3 without writing', async () => {
    const h = harness({ runner: 'claude' });
    expect(await h.run(['set', '--scope', 'project:p1', '--clear'])).toBe(0);
    expect(h.requests.find((r) => r.method === 'PUT')!.body).toEqual({ scope: 'project:p1', preferences: {} });
    const ro = harness({ runner: 'claude' }, false);
    expect(await ro.run(['set', '--scope', 'system', '--runner', 'codex'])).toBe(3);
    expect(ro.requests.some((r) => r.method === 'PUT')).toBe(false);
  });

  it('get --effective prints each field with its source', async () => {
    const h = harness({});
    expect(await h.run(['get', '--effective', '--project', 'p1'])).toBe(0);
    expect(h.requests[0]!.url).toBe('http://daemon/api/run-preferences/effective?projectId=p1');
    expect(h.out.join('')).toContain('reasoning\thigh\t(project)');
    expect(h.out.join('')).toContain('Team Copilot');
  });

  it('--workspace / --workspace-member scope every request to a team workspace', async () => {
    const h = harness({ runner: 'claude' });
    expect(await h.run(['get', '--effective', '--project', 'p1', '--workspace', 'g1', '--workspace-member', 'm1', '--json'])).toBe(0);
    expect(await h.run(['set', '--scope', 'project:p1', '--runner', 'codex', '--workspace', 'g1', '--workspace-member', 'm1'])).toBe(0);
    expect(h.requests).toHaveLength(3);
    for (const request of h.requests) expect(request.headers).toMatchObject({ 'x-od-workspace-id': 'g1', 'x-od-workspace-member-id': 'm1' });
    const lone = harness({});
    expect(await lone.run(['get', '--effective', '--workspace', 'g1'])).toBe(2);
    expect(lone.requests).toHaveLength(0);
  });

  it('rejects incomplete argv before any request', async () => {
    const h = harness({});
    expect(await h.run(['set', '--scope', 'system', '--model', 'x'])).toBe(2);
    expect(await h.run(['get'])).toBe(2);
    expect(h.requests).toHaveLength(0);
  });
});
