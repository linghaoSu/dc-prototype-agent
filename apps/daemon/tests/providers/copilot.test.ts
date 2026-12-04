import { mkdtemp, readFile, readdir, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { createCopilotDeviceFlows } from '../../src/services/providers/copilot/device-flow.js';
import { createCopilotSessions } from '../../src/services/providers/copilot/sessions.js';
import { COPILOT_BEARER_REFRESH_BUFFER_MS, COPILOT_GITHUB_CLIENT_ID, copilotApiBaseFrom } from '../../src/services/providers/copilot/constants.js';
import { ProviderError } from '../../src/services/providers/errors.js';
import { createFileSecretStore, createMemorySecretStore } from '../../src/services/providers/secret-store.js';
import { startMockCopilot, type MockCopilotServer } from './mock-copilot.js';

let clock = 1_800_000_000_000;
const now = () => clock;
let mock: MockCopilotServer;
const endpoints = () => ({ github: mock.url, githubApi: mock.url, copilotApi: mock.url });

beforeEach(async () => {
  clock = 1_800_000_000_000;
  mock = await startMockCopilot(now);
});
afterEach(async () => {
  await mock.close();
});

describe('copilot device flow', () => {
  it('keeps the device code server-side and walks pending → slow_down → authorized', async () => {
    const secrets = createMemorySecretStore(now);
    const flows = createCopilotDeviceFlows({ secrets, now, endpoints: endpoints() });
    const started = await flows.start('user-a');
    expect(started).toMatchObject({ userCode: 'ABCD-1234', verificationUri: 'https://github.com/login/device', expiresIn: 900, interval: 5 });
    expect(JSON.stringify(started)).not.toContain('dev_123');
    const startCall = mock.state.requests.find((r) => r.path === '/login/device/code')!;
    expect(JSON.parse(startCall.body)).toEqual({ client_id: COPILOT_GITHUB_CLIENT_ID, scope: 'read:user' });

    // Too early: no GitHub round-trip.
    expect(await flows.poll('user-a', started.flowId)).toEqual({ status: 'pending', interval: 5 });
    expect(mock.count('/login/oauth/access_token')).toBe(0);

    mock.state.pollResults = [{ error: 'authorization_pending' }, { error: 'slow_down' }, { access_token: 'gho_secret' }];
    clock += 5_000;
    expect(await flows.poll('user-a', started.flowId)).toEqual({ status: 'pending', interval: 5 });
    clock += 5_000;
    expect(await flows.poll('user-a', started.flowId)).toEqual({ status: 'pending', interval: 10 });
    clock += 5_000;
    expect(await flows.poll('user-a', started.flowId)).toEqual({ status: 'pending', interval: 10 });
    expect(mock.count('/login/oauth/access_token')).toBe(2);
    clock += 5_000;
    const done = await flows.poll('user-a', started.flowId);
    expect(done).toMatchObject({ status: 'authorized', login: 'octo' });
    if (done.status !== 'authorized') throw new Error('unreachable');
    expect(JSON.stringify(done)).not.toContain('gho_secret');
    expect(await secrets.get(done.secretRef)).toMatchObject({ kind: 'copilot-github-token', owner: 'user-a', value: 'gho_secret' });
    const poll = JSON.parse(mock.state.requests.find((r) => r.path === '/login/oauth/access_token')!.body);
    expect(poll).toEqual({ client_id: COPILOT_GITHUB_CLIENT_ID, device_code: 'dev_123', grant_type: 'urn:ietf:params:oauth:grant-type:device_code' });
    // Finished flows are gone.
    await expect(flows.poll('user-a', started.flowId)).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('binds a flow to its owner and reports expiry and denial', async () => {
    const flows = createCopilotDeviceFlows({ secrets: createMemorySecretStore(now), now, endpoints: endpoints() });
    const a = await flows.start('user-a');
    await expect(flows.poll('user-b', a.flowId)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    clock += 901_000;
    expect(await flows.poll('user-a', a.flowId)).toEqual({ status: 'expired' });

    const b = await flows.start('user-a');
    mock.state.pollResults = [{ error: 'access_denied' }];
    clock += 5_000;
    expect(await flows.poll('user-a', b.flowId)).toEqual({ status: 'denied' });
    expect(flows.pendingCount()).toBe(0);

    const c = await flows.start(null);
    mock.state.pollResults = [{ error: 'expired_token' }];
    clock += 5_000;
    expect(await flows.poll(null, c.flowId)).toEqual({ status: 'expired' });
  });
});

describe('copilot sessions', () => {
  it('exchanges, caches with a refresh buffer, and reports account facts', async () => {
    const secrets = createMemorySecretStore(now);
    const ref = await secrets.put({ kind: 'copilot-github-token', owner: null, value: 'gho_x' });
    const sessions = createCopilotSessions({ secrets, now, endpoints: endpoints() });
    const first = await sessions.bearer(ref);
    expect(first.token).toBe('cop_bearer_1');
    expect(first.account).toEqual({ login: 'octo', sku: 'copilot_enterprise_seat', apiBase: mock.url, tokenBasedBilling: true, chatEnabled: true });
    const exchange = mock.state.requests.find((r) => r.path === '/copilot_internal/v2/token')!;
    expect(exchange.headers.authorization).toBe('token gho_x');
    expect(exchange.headers['editor-version']).toBe('vscode/1.110.1');

    // Still well before expiry → cached.
    clock += 10 * 60_000;
    expect((await sessions.bearer(ref)).token).toBe('cop_bearer_1');
    // Inside the refresh buffer → a new exchange.
    clock = first.expiresAtMs - COPILOT_BEARER_REFRESH_BUFFER_MS + 1;
    expect((await sessions.bearer(ref)).token).toBe('cop_bearer_2');
    // Concurrent callers share one exchange.
    const [x, y] = await Promise.all([sessions.bearer(ref, { forceRefresh: true }), sessions.bearer(ref, { forceRefresh: true })]);
    expect(x.token).toBe(y.token);
    expect(mock.count('/copilot_internal/v2/token')).toBe(3);
  });

  it('separates a revoked token from an outage', async () => {
    const secrets = createMemorySecretStore(now);
    const ref = await secrets.put({ kind: 'copilot-github-token', owner: null, value: 'gho_x' });
    const sessions = createCopilotSessions({ secrets, now, endpoints: endpoints() });
    mock.state.tokenStatus = 401;
    await expect(sessions.bearer(ref)).rejects.toMatchObject({ code: 'PROVIDER_AUTH_FAILED', retryable: false });
    mock.state.tokenStatus = 503;
    await expect(sessions.bearer(ref)).rejects.toMatchObject({ code: 'PROVIDER_UNREACHABLE', retryable: true });
    await expect(sessions.bearer('prs_missing_missing_missing_missing0')).rejects.toBeInstanceOf(ProviderError);
    const wrongKind = await secrets.put({ kind: 'custom-provider', owner: null, value: '{}' });
    await expect(sessions.bearer(wrongKind)).rejects.toMatchObject({ code: 'PROVIDER_CREDENTIAL_UNUSABLE' });
  });

  it('reads the chat catalog with endpoint and billing facts and caches it', async () => {
    const secrets = createMemorySecretStore(now);
    const ref = await secrets.put({ kind: 'copilot-github-token', owner: null, value: 'gho_x' });
    const sessions = createCopilotSessions({ secrets, now, endpoints: endpoints() });
    const catalog = await sessions.catalog(ref);
    expect(catalog.models.map((m) => m.id)).toEqual(['claude-haiku-4.5', 'claude-opus-4.5', 'claude-sonnet-4.5', 'gpt-5']);
    expect(catalog.models.find((m) => m.id === 'gpt-5')).toMatchObject({ supportedEndpoints: ['/chat/completions', '/responses'], billingMultiplier: 1 });
    expect(catalog.account?.tokenBasedBilling).toBe(true);
    const modelsCall = mock.state.requests.find((r) => r.path === '/models')!;
    expect(modelsCall.headers.authorization).toBe('Bearer cop_bearer_1');
    expect(modelsCall.headers['copilot-integration-id']).toBe('vscode-chat');
    await sessions.catalog(ref);
    expect(mock.count('/models')).toBe(1);
    sessions.forget(ref);
    await sessions.catalog(ref);
    expect(mock.count('/models')).toBe(2);
  });
});

describe('copilot api base', () => {
  it('honours only https githubcopilot.com hosts', () => {
    expect(copilotApiBaseFrom('https://api.enterprise.githubcopilot.com')).toBe('https://api.enterprise.githubcopilot.com');
    expect(copilotApiBaseFrom('https://evil.example')).toBe('https://api.githubcopilot.com');
    expect(copilotApiBaseFrom('http://api.githubcopilot.com')).toBe('https://api.githubcopilot.com');
    expect(copilotApiBaseFrom('https://x.githubcopilot.com.evil.example')).toBe('https://api.githubcopilot.com');
    expect(copilotApiBaseFrom(undefined)).toBe('https://api.githubcopilot.com');
  });
});

describe('file secret store', () => {
  it('encrypts per ref at 0600 and refuses a blob moved to another ref', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'od-provider-secrets-'));
    const key = Buffer.alloc(32, 7);
    const store = createFileSecretStore({ dir, key });
    const ref = await store.put({ kind: 'copilot-github-token', owner: 'u1', value: 'gho_plain' });
    const file = path.join(dir, `${ref}.json`);
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    expect(await readFile(file, 'utf8')).not.toContain('gho_plain');
    expect(await store.get(ref)).toMatchObject({ value: 'gho_plain', owner: 'u1' });
    const other = await store.put({ kind: 'copilot-github-token', owner: 'u1', value: 'other' });
    const { writeFile } = await import('node:fs/promises');
    await writeFile(path.join(dir, `${other}.json`), await readFile(file, 'utf8'));
    await expect(store.get(other)).rejects.toThrow();
    expect(await store.get('../../etc/passwd')).toBeNull();
    await store.delete(ref);
    expect(await store.get(ref)).toBeNull();
    expect((await readdir(dir)).some((name) => name.endsWith('.tmp'))).toBe(false);
    expect(() => createFileSecretStore({ dir })).toThrow();
  });
});
