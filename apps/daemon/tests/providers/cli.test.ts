import { describe, expect, it } from 'vitest';

import { runProviderCli } from '../../src/cli/providers.js';

function harness(responses: Record<string, Array<{ status?: number; body: unknown }>>) {
  const calls: Array<{ method: string; path: string; body: unknown }> = [];
  const out: string[] = [];
  const err: string[] = [];
  const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const key = `${init?.method ?? 'GET'} ${url.pathname}`;
    calls.push({ method: init?.method ?? 'GET', path: `${url.pathname}${url.search}`, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    const queue = responses[key];
    const next = queue && (queue.length > 1 ? queue.shift()! : queue[0]!);
    if (!next) return new Response(JSON.stringify({ error: { message: 'no route' } }), { status: 404 });
    return new Response(JSON.stringify(next.body), { status: next.status ?? 200, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  const deps = {
    baseUrl: async () => 'http://daemon.test',
    readFile: (p: string) => (p === 'key.txt' ? 'sk-from-file\n' : ''),
    fetch: fakeFetch,
    sleep: async () => undefined,
    stdout: (s: string) => { out.push(s); },
    stderr: (s: string) => { err.push(s); },
  };
  return { deps, calls, out, err };
}

describe('od provider', () => {
  it('copilot login prints the code, polls, and reports the credential reference', async () => {
    const h = harness({
      'POST /api/providers/copilot/device/start': [{ body: { flowId: 'cdf_1', userCode: 'ABCD-1234', verificationUri: 'https://github.com/login/device', expiresIn: 900, interval: 5 } }],
      'POST /api/providers/copilot/device/poll': [{ body: { status: 'pending', interval: 10 } }, { body: { status: 'authorized', credentialId: 'cred_x', credential: { id: 'cred_x', kind: 'copilot' }, login: 'octo', fingerprint: 'f' } }],
    });
    expect(await runProviderCli(['copilot', 'login', '--json'], h.deps)).toBe(0);
    const events = h.out.join('').trim().split('\n').map((line) => JSON.parse(line));
    expect(events[0]).toMatchObject({ event: 'device_code', userCode: 'ABCD-1234' });
    expect(events[1]).toMatchObject({ event: 'authorized', credentialId: 'cred_x', login: 'octo' });
    expect(h.calls.filter((c) => c.path.endsWith('/poll')).every((c) => (c.body as { flowId: string }).flowId === 'cdf_1')).toBe(true);
  });

  it('copilot login fails on expiry', async () => {
    const h = harness({
      'POST /api/providers/copilot/device/start': [{ body: { flowId: 'cdf_1', userCode: 'X', verificationUri: 'u', expiresIn: 900, interval: 5 } }],
      'POST /api/providers/copilot/device/poll': [{ body: { status: 'expired' } }],
    });
    expect(await runProviderCli(['copilot', 'login'], h.deps)).toBe(1);
    expect(h.err.join('')).toContain('expired');
  });

  it('map sends the Claude slots and models lists a catalog', async () => {
    const h = harness({
      'GET /api/providers/bindings/bind-1/model-mapping': [{ body: { runner: 'claude', effective: {}, mapping: null } }],
      'PUT /api/providers/bindings/bind-1/model-mapping': [{ body: { effective: { ANTHROPIC_MODEL: 'claude-opus-4.5' }, warning: null } }],
      'GET /api/providers/prs_x/models': [{ body: { kind: 'copilot', models: [{ id: 'gpt-5', name: 'GPT-5', supportedEndpoints: ['/responses'] }], account: { login: 'octo', sku: 's', tokenBasedBilling: true } } }],
    });
    // The runner comes from the binding (one GET), then the Claude slots are PUT.
    expect(await runProviderCli(['map', 'bind-1', '--model', 'claude-opus-4.5', '--haiku', 'claude-haiku-4.5'], h.deps)).toBe(0);
    expect(h.calls.map((c) => c.method)).toEqual(['GET', 'PUT']);
    expect(h.calls[1]!.body).toEqual({ mapping: { ANTHROPIC_MODEL: 'claude-opus-4.5', ANTHROPIC_DEFAULT_HAIKU_MODEL: 'claude-haiku-4.5' } });
    // A runner that contradicts the binding is refused.
    expect(await runProviderCli(['map', 'bind-1', '--runner', 'codex', '--model', 'gpt-5'], h.deps)).toBe(2);
    expect(await runProviderCli(['models', 'prs_x', '--refresh'], h.deps)).toBe(0);
    expect(h.calls.at(-1)!.path).toBe('/api/providers/prs_x/models?refresh=1');
    expect(h.out.join('')).toContain('token-based billing=yes');
  });

  it('custom test reads the key from a file and never prints it', async () => {
    const h = harness({
      'POST /api/providers/custom/test': [{ body: { ok: true, endpoint: 'https://gw.example/v1', method: 'openai-responses', models: [{ id: 'gpt-5' }], error: null } }],
    });
    expect(await runProviderCli(['custom', 'test', '--method', 'openai-responses', '--endpoint', 'https://gw.example/v1', '--key-file', 'key.txt'], h.deps)).toBe(0);
    expect(h.calls[0]!.body).toEqual({ method: 'openai-responses', endpoint: 'https://gw.example/v1', apiKey: 'sk-from-file' });
    expect(h.out.join('')).not.toContain('sk-from-file');
    expect(await runProviderCli(['custom', 'test', '--method', 'nope', '--endpoint', 'x', '--key-file', 'key.txt'], h.deps)).toBe(2);
  });
});
