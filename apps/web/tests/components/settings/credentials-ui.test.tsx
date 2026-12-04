// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CredentialBindingView, CredentialSummary } from '@open-design/contracts';

import { MyCredentialsBlock } from '../../../src/components/settings/credentials/MyCredentialsBlock';
import { NewCredentialDialog } from '../../../src/components/settings/credentials/NewCredentialDialog';
import { RunnerCredentialsPanel } from '../../../src/components/settings/credentials/RunnerCredentialsPanel';
import { useSystemCredentialsAdmin } from '../../../src/components/settings/credentials/CredentialScopeSections';

type Handler = (init: RequestInit | undefined, url: URL) => unknown | Promise<unknown>;
let routes: Record<string, Handler>;
let calls: Array<{ method: string; path: string; body: unknown }>;

function json(status: number, body: unknown) {
  return new Response(status === 204 ? null : JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

beforeEach(() => {
  routes = {};
  calls = [];
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), 'http://localhost');
    const method = (init?.method ?? 'GET').toUpperCase();
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
    calls.push({ method, path: url.pathname + url.search, body });
    const handler = routes[`${method} ${url.pathname}`];
    if (!handler) return json(404, { error: { code: 'NOT_FOUND', message: `${method} ${url.pathname}` } });
    const out = await handler(init, url);
    if (out instanceof Response) return out;
    return json(200, out);
  }));
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function cred(over: Partial<CredentialSummary>): CredentialSummary {
  return {
    id: 'cred_a', ownerHubUserId: 'u1', name: 'OpenAI key', kind: 'native-api-key', agents: ['codex'], status: 'active', disabledReason: null,
    envName: 'OPENAI_API_KEY', tail: 'AbCd', settings: {}, verification: { lastVerifiedAt: null, ok: null, error: null }, origin: 'stored',
    readOnly: false, createdAt: '', updatedAt: '', ...over,
  };
}

describe('MyCredentialsBlock', () => {
  it('lists credentials with kind, runners, verification, and read-only migrated rows', async () => {
    routes['GET /api/credentials'] = () => ({
      credentials: [
        cred({}),
        cred({ id: 'legacy:file:u1:codex', name: 'codex login', kind: 'native-login-json', origin: 'legacy-login-file', readOnly: true, envName: null, tail: '' }),
        cred({ id: 'cred_cp', name: 'Copilot', kind: 'copilot', agents: [], envName: null, verification: { lastVerifiedAt: null, ok: true, error: null } }),
      ],
    });
    render(<MyCredentialsBlock />);
    const rows = await screen.findAllByTestId('my-credential-row');
    expect(rows).toHaveLength(3);
    expect(within(rows[0]!).getByText('••••AbCd')).toBeInTheDocument();
    expect(within(rows[0]!).getByTestId('my-credential-verification')).toHaveAttribute('data-state', 'never');
    expect(within(rows[1]!).getByTestId('my-credential-legacy')).toBeInTheDocument();
    expect(within(rows[1]!).queryByTestId('my-credential-delete')).toBeNull();
    expect(within(rows[1]!).queryByTestId('my-credential-toggle')).toBeNull();
    expect(within(rows[2]!).getByTestId('my-credential-needs-mapping')).toBeInTheDocument();
    expect(within(rows[2]!).getByText(/Codex · Claude Code/)).toBeInTheDocument();
  });

  it('verify, disable and delete call the routes and re-read the list', async () => {
    let list = [cred({})];
    routes['GET /api/credentials'] = () => ({ credentials: list });
    routes['POST /api/credentials/cred_a/verify'] = () => {
      list = [cred({ verification: { lastVerifiedAt: new Date().toISOString(), ok: false, error: '401' } })];
      return { credentialId: 'cred_a', verification: list[0]!.verification, persisted: true };
    };
    routes['PATCH /api/credentials/cred_a'] = () => {
      list = [cred({ status: 'disabled', disabledReason: 'owner' })];
      return list[0];
    };
    routes['DELETE /api/credentials/cred_a'] = () => {
      list = [];
      return new Response(null, { status: 204 });
    };
    render(<MyCredentialsBlock />);
    fireEvent.click(await screen.findByTestId('my-credential-verify'));
    await waitFor(() => expect(screen.getByTestId('my-credential-verification')).toHaveAttribute('data-state', 'failed'));
    expect(calls.find((c) => c.path === '/api/credentials/cred_a/verify')?.body).toEqual({ agent: 'codex' });
    fireEvent.click(screen.getByTestId('my-credential-toggle'));
    await waitFor(() => expect(screen.getByTestId('my-credential-status')).toHaveTextContent('Disabled'));
    expect(calls.find((c) => c.method === 'PATCH')?.body).toEqual({ status: 'disabled' });
    fireEvent.click(screen.getByTestId('my-credential-delete'));
    fireEvent.click(await screen.findByTestId('confirm-danger-accept'));
    await screen.findByTestId('my-credentials-empty');
  });

  it('opens the audit drawer with the credential history', async () => {
    routes['GET /api/credentials'] = () => ({ credentials: [cred({})] });
    routes['GET /api/credentials/cred_a/audit'] = () => ({
      credentialId: 'cred_a',
      entries: [{ id: 1, at: '2026-10-30T08:00:00Z', action: 'credential_bound', credentialId: 'cred_a', actorHubUserId: 'u1', ownerHubUserId: 'u1', bindingId: 'b1', scope: 'project:p1', runner: 'codex', runId: null, reason: null }],
    });
    render(<MyCredentialsBlock />);
    fireEvent.click(await screen.findByTestId('my-credential-audit'));
    const row = await screen.findByTestId('credential-audit-row');
    expect(row).toHaveAttribute('data-action', 'credential_bound');
    expect(row).toHaveTextContent('project:p1');
  });
});

describe('NewCredentialDialog', () => {
  it('API key: picks the source, takes a pasted key and posts a native-api-key credential', async () => {
    routes['POST /api/credentials'] = (init) => cred({ name: JSON.parse(String(init!.body)).name });
    const onClose = vi.fn();
    render(<NewCredentialDialog onClose={onClose} />);
    fireEvent.click(screen.getByTestId('new-credential-source-api-key'));
    fireEvent.change(screen.getByTestId('new-credential-name'), { target: { value: 'Team OpenAI' } });
    const secret = screen.getByTestId('new-credential-secret');
    fireEvent.keyDown(secret, { key: 'x' });
    expect(screen.getByText(/Paste the key instead of typing it/)).toBeInTheDocument();
    fireEvent.paste(secret, { clipboardData: { getData: () => '  sk-live-123  ' } });
    fireEvent.click(screen.getByTestId('new-credential-save'));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(calls.find((c) => c.method === 'POST')?.body).toEqual({ name: 'Team OpenAI', kind: 'native-api-key', agents: ['codex'], envName: 'OPENAI_API_KEY', secret: 'sk-live-123' });
  });

  it('Copilot: shows the device code, polls until authorized and flags the model mapping', async () => {
    let polls = 0;
    routes['POST /api/providers/copilot/device/start'] = () => ({ flowId: 'f1', userCode: 'WXYZ-9876', verificationUri: 'https://github.com/login/device', expiresIn: 900, interval: 1 });
    routes['POST /api/providers/copilot/device/poll'] = () => {
      polls += 1;
      return polls < 2
        ? { status: 'pending', interval: 1 }
        : { status: 'authorized', credentialId: 'cred_cp', credential: cred({ id: 'cred_cp', name: 'GitHub Copilot (octo)', kind: 'copilot' }), login: 'octo', fingerprint: 'f' };
    };
    const onClose = vi.fn();
    render(<NewCredentialDialog onClose={onClose} initialSource="copilot" />);
    fireEvent.click(screen.getByTestId('copilot-connect'));
    expect(await screen.findByTestId('copilot-user-code')).toHaveTextContent('WXYZ-9876');
    expect(screen.getByTestId('copilot-waiting')).toBeInTheDocument();
    // The flow is mid-poll: the dialog cannot be dismissed by Escape.
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(onClose).not.toHaveBeenCalled();
    await screen.findByTestId('copilot-authorized', undefined, { timeout: 4000 });
    expect(screen.getByTestId('copilot-needs-mapping')).toBeInTheDocument();
    expect(polls).toBe(2);
    expect(calls.filter((c) => c.path === '/api/providers/copilot/device/poll').every((c) => (c.body as { flowId: string }).flowId === 'f1')).toBe(true);
    fireEvent.click(screen.getByTestId('copilot-done'));
    expect(onClose).toHaveBeenCalled();
  }, 10_000);

  it('Copilot: an expired code offers to start again', async () => {
    routes['POST /api/providers/copilot/device/start'] = () => ({ flowId: 'f1', userCode: 'AAAA-0000', verificationUri: 'https://github.com/login/device', expiresIn: 900, interval: 1 });
    routes['POST /api/providers/copilot/device/poll'] = () => ({ status: 'expired' });
    render(<NewCredentialDialog onClose={() => {}} initialSource="copilot" />);
    fireEvent.click(screen.getByTestId('copilot-connect'));
    await screen.findByTestId('copilot-expired', undefined, { timeout: 4000 });
    expect(screen.getByTestId('copilot-connect')).toHaveTextContent('Start again');
  }, 10_000);

  it('custom provider: tests the gateway, lists models, then saves', async () => {
    routes['POST /api/providers/custom/test'] = () => ({ ok: true, endpoint: 'https://gw.example/v1', method: 'anthropic-messages', models: [{ id: 'claude-x', name: null, vendor: null, supportedEndpoints: [], preview: false, billingMultiplier: null }], error: null });
    routes['POST /api/providers/custom'] = () => new Response(JSON.stringify({ ok: true, credentialId: 'cred_c', credential: cred({ id: 'cred_c', kind: 'custom-provider' }), endpoint: '', method: 'anthropic-messages', models: [], error: null }), { status: 201 });
    const onClose = vi.fn();
    render(<NewCredentialDialog onClose={onClose} initialSource="custom" />);
    fireEvent.change(screen.getByTestId('new-credential-method'), { target: { value: 'anthropic-messages' } });
    fireEvent.change(screen.getByTestId('new-credential-endpoint'), { target: { value: 'https://gw.example/v1' } });
    fireEvent.paste(screen.getByTestId('new-credential-secret'), { clipboardData: { getData: () => 'gw-key' } });
    fireEvent.click(screen.getByTestId('custom-test'));
    expect(await screen.findByTestId('custom-test-ok')).toHaveTextContent('claude-x');
    fireEvent.click(screen.getByTestId('new-credential-save'));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(calls.find((c) => c.path === '/api/providers/custom')?.body).toEqual({ method: 'anthropic-messages', endpoint: 'https://gw.example/v1', apiKey: 'gw-key' });
  });
});

describe('RunnerCredentialsPanel', () => {
  const boundCopilot = (over: Partial<CredentialBindingView> = {}): CredentialBindingView => ({
    id: 'b_cp', scope: 'project:p1', workspaceId: 'w1', runner: 'claude', credentialId: 'cred_cp', order: 0, createdBy: 'u1', createdAt: '',
    modelMapping: { ANTHROPIC_MODEL: 'claude-sonnet-4.6' },
    credential: { id: 'cred_cp', name: 'Copilot', kind: 'copilot', ownerHubUserId: 'u1', status: 'active', origin: 'stored', tail: '' },
    owner: null, canUnbind: true, ...over,
  });

  function setup() {
    let bindings: CredentialBindingView[] = [boundCopilot()];
    routes['GET /api/credentials'] = () => ({ credentials: [cred({}), cred({ id: 'cred_cp', name: 'Copilot', kind: 'copilot', agents: [], envName: null })] });
    routes['GET /api/credential-bindings'] = () => ({ scope: 'project:p1', bindings, canBind: true });
    routes['PUT /api/credential-bindings'] = (init) => {
      const body = JSON.parse(String(init!.body));
      bindings = [...bindings, boundCopilot({ id: 'b_new', runner: body.runner, credentialId: body.credentialId, modelMapping: null, credential: { id: body.credentialId, name: 'OpenAI key', kind: 'native-api-key', ownerHubUserId: 'u1', status: 'active', origin: 'stored', tail: 'AbCd' } })];
      return { binding: bindings.at(-1), created: true };
    };
    routes['GET /api/credential-route'] = (_init, url) => {
      const agent = url.searchParams.get('agent');
      const top = bindings.find((b) => b.runner === agent);
      return top
        ? { projectId: 'p1', workspaceId: 'w1', agent, mode: 'prefer', fallback: null, effectiveModelMapping: null, route: { ok: true, layer: 'project', scope: 'project:p1', bindingId: top.id, credential: top.credential, modelMapping: top.modelMapping } }
        : { projectId: 'p1', workspaceId: 'w1', agent, mode: 'prefer', fallback: 'personal', effectiveModelMapping: null, route: { ok: false, code: 'BLOCKED_CREDENTIAL_SCOPE', reason: 'no_binding', layer: null, retryable: false, hintKey: 'credentialRoute.hint.noBinding' } };
    };
  }

  it('shows the route in effect per runner and binds a chosen credential', async () => {
    setup();
    render(<RunnerCredentialsPanel scope="project:p1" routeContext={{ projectId: 'p1' }} myHubUserId="u1" />);
    const rows = await screen.findAllByTestId('runner-credential-row');
    expect(rows.map((r) => r.getAttribute('data-runner'))).toEqual(['codex', 'claude', 'opencode']);
    const claude = rows[1]!;
    await waitFor(() => expect(within(claude).getByTestId('runner-credential-effective')).toHaveTextContent('In effect: Copilot from the project (you).'));
    expect(within(claude).getByTestId('runner-credential-mapping')).toHaveTextContent('claude-sonnet-4.6');
    const codex = rows[0]!;
    await waitFor(() => expect(within(codex).getByTestId('runner-credential-effective')).toHaveTextContent(/Nothing is bound/));
    fireEvent.change(within(codex).getByTestId('runner-credential-select'), { target: { value: 'credential:cred_a' } });
    await waitFor(() => expect(calls.find((c) => c.method === 'PUT')?.body).toEqual({ scope: 'project:p1', runner: 'codex', credentialId: 'cred_a' }));
    await waitFor(() => expect(within(codex).getByTestId('runner-credential-effective')).toHaveTextContent('In effect: OpenAI key from the project (you).'));
  });

  it('names another member\'s credential by its owner display name, not the hub user id', async () => {
    setup();
    const bob = { hubUserId: 'u2', name: 'Bob Builder', username: 'bob', avatarUrl: null };
    routes['GET /api/credential-bindings'] = () => ({ scope: 'project:p1', canBind: true, bindings: [boundCopilot({ credential: { id: 'cred_cp', name: 'Copilot', kind: 'copilot', ownerHubUserId: 'u2', status: 'active', origin: 'stored', tail: '' }, owner: bob, canUnbind: false, modelMapping: null })] });
    routes['GET /api/credential-route'] = (_init, url) => ({ projectId: 'p1', workspaceId: 'w1', agent: url.searchParams.get('agent'), mode: 'prefer', fallback: null,
      effectiveModelMapping: { ANTHROPIC_MODEL: 'claude-sonnet-4.5', ANTHROPIC_DEFAULT_HAIKU_MODEL: 'claude-haiku-4.5', ANTHROPIC_DEFAULT_SONNET_MODEL: 'claude-sonnet-4.5', ANTHROPIC_DEFAULT_OPUS_MODEL: 'claude-opus-4.5' },
      route: { ok: true, layer: 'project', scope: 'project:p1', bindingId: 'b_cp', credential: { id: 'cred_cp', name: 'Copilot', kind: 'copilot', ownerHubUserId: 'u2', status: 'active', origin: 'stored', tail: '' }, modelMapping: null, owner: bob } });
    render(<RunnerCredentialsPanel scope="project:p1" routeContext={{ projectId: 'p1' }} myHubUserId="u1" />);
    const claude = (await screen.findAllByTestId('runner-credential-row'))[1]!;
    await waitFor(() => expect(within(claude).getByTestId('runner-credential-effective')).toHaveTextContent('In effect: Copilot from the project (Bob Builder).'));
    expect(within(claude).getByTestId('runner-credential-select')).toHaveTextContent('Copilot · Bob Builder');
    expect(claude).not.toHaveTextContent('user u2');
    // Nothing stored on the binding: the row names the models the run injects.
    expect(within(claude).getByTestId('runner-credential-mapping')).toHaveTextContent('claude-sonnet-4.5 +3');
  });

  it('#89: a bound codex sign-in login warns that it serves one run at a time across members; an API key does not', async () => {
    setup();
    const login = boundCopilot({ id: 'b_login', runner: 'codex', credentialId: 'legacy:file:u2:codex', modelMapping: null, canUnbind: false,
      credential: { id: 'legacy:file:u2:codex', name: 'codex login', kind: 'native-login-json', ownerHubUserId: 'u2', status: 'active', origin: 'legacy-login-file', tail: '' } });
    routes['GET /api/credential-bindings'] = () => ({ scope: 'project:p1', canBind: true, bindings: [login, boundCopilot()] });
    render(<RunnerCredentialsPanel scope="project:p1" routeContext={{ projectId: 'p1' }} myHubUserId="u1" />);
    const rows = await screen.findAllByTestId('runner-credential-row');
    expect(within(rows[0]!).getByTestId('runner-credential-shared-login')).toHaveTextContent('only one run at a time, across all members');
    expect(within(rows[1]!).queryByTestId('runner-credential-shared-login')).toBeNull();
  });

  it('model mapping: saves the slots, shows the warning and cannot be closed while saving', async () => {
    setup();
    let release!: () => void;
    routes['GET /api/providers/bindings/b_cp/model-mapping'] = () => ({ bindingId: 'b_cp', runner: 'claude', mapping: { ANTHROPIC_MODEL: 'claude-sonnet-4.6' }, effective: { ANTHROPIC_MODEL: 'claude-sonnet-4.6' }, suggested: { ANTHROPIC_MODEL: 'claude-sonnet-4.5', ANTHROPIC_DEFAULT_HAIKU_MODEL: 'claude-haiku-4.5' }, updatedAt: null, canEdit: true });
    routes['GET /api/providers/cred_cp/models'] = () => ({ kind: 'copilot', models: [{ id: 'claude-opus-4.6', name: null, vendor: null, supportedEndpoints: [], preview: false, billingMultiplier: null }], fetchedAt: '' });
    routes['PUT /api/providers/bindings/b_cp/model-mapping'] = () => new Promise((resolve) => {
      release = () => resolve({ bindingId: 'b_cp', runner: 'claude', mapping: {}, effective: {}, suggested: {}, updatedAt: null, warning: 'The model catalog could not be read; the mapping was saved without a catalog check.' });
    });
    render(<RunnerCredentialsPanel scope="project:p1" routeContext={{ projectId: 'p1' }} myHubUserId="u1" />);
    fireEvent.click(await screen.findByTestId('runner-credential-mapping-open'));
    const dialog = await screen.findByTestId('model-mapping-dialog');
    await waitFor(() => expect(within(dialog).getAllByTestId('model-mapping-slot')).toHaveLength(4));
    expect(within(dialog).getByTestId('model-mapping-input-ANTHROPIC_DEFAULT_HAIKU_MODEL')).toHaveAttribute('placeholder', 'claude-haiku-4.5');
    fireEvent.change(within(dialog).getByTestId('model-mapping-input-ANTHROPIC_DEFAULT_OPUS_MODEL'), { target: { value: 'claude-opus-4.6' } });
    fireEvent.click(within(dialog).getByTestId('model-mapping-save'));
    await waitFor(() => expect(within(dialog).getByTestId('model-mapping-close')).toBeDisabled());
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.getByTestId('model-mapping-dialog')).toBeInTheDocument();
    await act(async () => { release(); });
    expect(await within(dialog).findByTestId('model-mapping-warning')).toHaveTextContent('catalog');
    expect(calls.find((c) => c.method === 'PUT' && c.path.includes('model-mapping'))?.body).toEqual({ runner: 'claude', mapping: { ANTHROPIC_MODEL: 'claude-sonnet-4.6', ANTHROPIC_DEFAULT_OPUS_MODEL: 'claude-opus-4.6' } });
  });
});

describe('system administration entry', () => {
  function Probe() {
    return <span data-testid="system-admin">{String(useSystemCredentialsAdmin(true))}</span>;
  }
  it('reads the daemon capability answer instead of inferring it from system bindings', async () => {
    routes['GET /api/credential-bindings'] = () => ({ scope: 'system', bindings: [], canBind: false });
    routes['GET /api/auth/capabilities'] = () => ({ isSystemAdmin: true, daemonAdmin: true, hubAdmin: true });
    render(<Probe />);
    await waitFor(() => expect(screen.getByTestId('system-admin')).toHaveTextContent('true'));
    expect(calls.some((c) => c.path.startsWith('/api/credential-bindings'))).toBe(false);
  });
  it('an OD_ADMIN_USERS member the hub does not list is not a system administrator', async () => {
    routes['GET /api/auth/capabilities'] = () => ({ isSystemAdmin: false, daemonAdmin: true, hubAdmin: false });
    render(<Probe />);
    await waitFor(() => expect(calls.some((c) => c.path === '/api/auth/capabilities')).toBe(true));
    expect(screen.getByTestId('system-admin')).toHaveTextContent('false');
  });
});
