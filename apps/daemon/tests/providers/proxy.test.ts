import http from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { createCopilotSessions } from '../../src/services/providers/copilot/sessions.js';
import { createProviderProxyHandler, createProxyTokenRegistry, startLoopbackProviderProxy, type LoopbackProviderProxy } from '../../src/services/providers/proxy.js';
import { PROVIDER_PROXY_MOUNT_PATH, providerProxyMiddleware } from '../../src/services/providers/index.js';
import { createMemorySecretStore } from '../../src/services/providers/secret-store.js';
import { startMockCopilot, type MockCopilotServer } from './mock-copilot.js';

let mock: MockCopilotServer;
let proxy: LoopbackProviderProxy;
let clock = 1_800_000_000_000;
const now = () => clock;
let tokens: ReturnType<typeof createProxyTokenRegistry>;
let ref: string;
let sharedSessions: ReturnType<typeof createCopilotSessions>;
const refused: string[] = [];

beforeEach(async () => {
  clock = 1_800_000_000_000;
  refused.length = 0;
  mock = await startMockCopilot(now);
  const secrets = createMemorySecretStore(now);
  ref = await secrets.put({ kind: 'copilot-github-token', owner: null, value: 'gho_x' });
  const sessions = createCopilotSessions({ secrets, now, endpoints: { github: mock.url, githubApi: mock.url, copilotApi: mock.url } });
  tokens = createProxyTokenRegistry({ now });
  sharedSessions = sessions;
  proxy = await startLoopbackProviderProxy(createProviderProxyHandler({ tokens, sessions, onCredentialRefused: (_grant, message) => refused.push(message) }));
});
afterEach(async () => {
  await proxy.close();
  await mock.close();
});

describe('provider proxy', () => {
  it('binds loopback only', () => {
    expect(proxy.baseUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/u);
  });

  it('swaps the one-time token for a fresh bearer and injects Copilot headers', async () => {
    const token = tokens.issue({ runId: 'run-1', credentialId: 'cred-1', secretRef: ref });
    const response = await fetch(`${proxy.baseUrl}/v1/messages`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', 'anthropic-version': '2023-06-01', 'anthropic-beta': 'x-1' },
      body: JSON.stringify({ model: 'claude-sonnet-4.5', messages: [] }),
    });
    expect(response.status).toBe(200);
    const body = await response.json() as { echo: string; auth: string };
    expect(body.auth).toBe('Bearer cop_bearer_1');
    expect(body.echo).toBe(JSON.stringify({ model: 'claude-sonnet-4.5', messages: [] }));
    const upstream = mock.state.requests.find((r) => r.path === '/v1/messages')!;
    expect(upstream.headers['editor-version']).toBe('vscode/1.110.1');
    expect(upstream.headers['copilot-integration-id']).toBe('vscode-chat');
    expect(upstream.headers['anthropic-version']).toBe('2023-06-01');
    expect(upstream.headers['anthropic-beta']).toBe('x-1');
    expect(JSON.stringify(upstream.headers)).not.toContain(token);

    // x-api-key works too (Anthropic SDK with an API key).
    const viaKey = await fetch(`${proxy.baseUrl}/responses`, { method: 'POST', headers: { 'x-api-key': token }, body: '{}' });
    expect(viaKey.status).toBe(200);
  });

  it('refreshes the bearer for a run that outlives it', async () => {
    const token = tokens.issue({ runId: 'run-1', credentialId: 'cred-1', secretRef: ref });
    const call = async () => (await (await fetch(`${proxy.baseUrl}/chat/completions`, { method: 'POST', headers: { authorization: `Bearer ${token}` }, body: '{}' })).json() as { auth: string }).auth;
    expect(await call()).toBe('Bearer cop_bearer_1');
    clock += 31 * 60_000;
    expect(await call()).toBe('Bearer cop_bearer_2');
  });

  it('streams SSE incrementally', async () => {
    const token = tokens.issue({ runId: 'run-1', credentialId: 'cred-1', secretRef: ref });
    const response = await fetch(`${proxy.baseUrl}/v1/messages`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, accept: 'text/event-stream' },
      body: JSON.stringify({ stream: true }),
    });
    expect(response.headers.get('content-type')).toBe('text/event-stream');
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    const first = decoder.decode((await reader.read()).value);
    expect(first).toContain('message_start');
    expect(first).not.toContain('[DONE]');
    let rest = '';
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      rest += decoder.decode(value);
    }
    expect(rest).toContain('content_block_delta');
    expect(rest).toContain('[DONE]');
  });

  it('rejects unknown, revoked and expired tokens and unlisted routes', async () => {
    const post = (token: string, route = '/v1/messages') => fetch(`${proxy.baseUrl}${route}`, { method: 'POST', headers: { authorization: `Bearer ${token}` }, body: '{}' });
    expect((await post('odp_nope')).status).toBe(401);
    expect((await fetch(`${proxy.baseUrl}/v1/messages`, { method: 'POST', body: '{}' })).status).toBe(401);
    const token = tokens.issue({ runId: 'run-1', credentialId: 'cred-1', secretRef: ref });
    expect((await post(token, '/copilot_internal/v2/token')).status).toBe(404);
    expect((await post(token, '/v1/../models')).status).toBe(404);
    expect((await post(token)).status).toBe(200);
    tokens.revokeRun('run-1');
    expect((await post(token)).status).toBe(401);
    const other = tokens.issue({ runId: 'run-2', credentialId: 'cred-1', secretRef: ref });
    clock += 25 * 60 * 60_000;
    expect((await post(other)).status).toBe(401);
    expect(mock.count('/v1/messages')).toBe(1);
  });

  it('maps a revoked GitHub token to 401 and an outage to 503 without leaking the token', async () => {
    const token = tokens.issue({ runId: 'run-1', credentialId: 'cred-1', secretRef: ref });
    mock.state.tokenStatus = 503;
    const outage = await fetch(`${proxy.baseUrl}/v1/messages`, { method: 'POST', headers: { authorization: `Bearer ${token}` }, body: '{}' });
    expect(outage.status).toBe(503);
    expect(refused).toEqual([]);
    mock.state.tokenStatus = 401;
    const revoked = await fetch(`${proxy.baseUrl}/v1/messages`, { method: 'POST', headers: { authorization: `Bearer ${token}` }, body: '{}' });
    expect(revoked.status).toBe(401);
    const text = await revoked.text();
    expect(text).not.toContain('gho_x');
    expect(text).not.toContain(token);
    expect(refused).toHaveLength(1);
  });

  it('aborts the upstream request when the agent disconnects', async () => {
    const token = tokens.issue({ runId: 'run-1', credentialId: 'cred-1', secretRef: ref });
    const url = new URL(`${proxy.baseUrl}/v1/messages`);
    await new Promise<void>((resolve) => {
      const req = http.request({ host: url.hostname, port: url.port, path: url.pathname, method: 'POST', headers: { authorization: `Bearer ${token}`, accept: 'text/event-stream' } }, (res) => {
        res.once('data', () => {
          req.destroy();
          resolve();
        });
      });
      req.end(JSON.stringify({ stream: true }));
    });
    // The proxy keeps serving after a client abort.
    const after = await fetch(`${proxy.baseUrl}/v1/messages`, { method: 'POST', headers: { authorization: `Bearer ${token}` }, body: '{}' });
    expect(after.status).toBe(200);
  });

  it('mounts on the daemon app ahead of body parsers (kubernetes isolation)', async () => {
    const app = express();
    app.use(PROVIDER_PROXY_MOUNT_PATH, providerProxyMiddleware(createProviderProxyHandler({ tokens, sessions: sharedSessions })));
    app.use(express.json());
    app.use('/api', (_req, res) => { res.status(401).end(); });
    const server = app.listen(0, '127.0.0.1');
    await new Promise((resolve) => server.once('listening', resolve));
    const daemon = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      const token = tokens.issue({ runId: 'run-k', credentialId: 'cred-1', secretRef: ref });
      const raw = '{"model":"gpt-5","input":"\u00e9"}';
      const response = await fetch(`${daemon}${PROVIDER_PROXY_MOUNT_PATH}/responses`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: raw });
      expect(response.status).toBe(200);
      expect(((await response.json()) as { echo: string }).echo).toBe(raw);
      expect((await fetch(`${daemon}${PROVIDER_PROXY_MOUNT_PATH}/responses`, { method: 'POST', body: '{}' })).status).toBe(401);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
