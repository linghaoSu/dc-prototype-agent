// @vitest-environment jsdom
// Settings → Runners & models: the team layers of the run-preference chain
// (project / workspace / system) and the per-runner credential line.
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentInfo } from '@open-design/contracts';

import { MyCredentialsBlock, byokMigration } from '../../../src/components/settings/credentials/MyCredentialsBlock';
import { RunnerCredentialLine } from '../../../src/components/settings/run-preferences/RunnerCredentialLine';
import { RunPreferencesScopeBar, TeamRunPreferencesPanel } from '../../../src/components/settings/run-preferences/TeamRunPreferencesPanel';
import { draftFromPreferences, manageTargetForLayer, preferencesFromDraft } from '../../../src/runtime/run-preferences/view';

type Handler = (init: RequestInit | undefined, url: URL) => unknown;
let routes: Record<string, Handler>;
let calls: Array<{ method: string; path: string; body: unknown }>;
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

beforeEach(() => {
  routes = {};
  calls = [];
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), 'http://localhost');
    const method = (init?.method ?? 'GET').toUpperCase();
    calls.push({ method, path: url.pathname + url.search, body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined });
    const handler = routes[`${method} ${url.pathname}`];
    if (!handler) return json(404, { error: { code: 'NOT_FOUND', message: url.pathname } });
    const out = await handler(init, url);
    return out instanceof Response ? out : json(200, out);
  }));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const agents: AgentInfo[] = [
  { id: 'codex', name: 'Codex CLI', bin: 'codex', available: true, models: [{ id: 'gpt-5.5', label: 'gpt-5.5' }], reasoningOptions: [{ id: 'low', label: 'Low' }, { id: 'high', label: 'High' }] },
  { id: 'claude', name: 'Claude Code', bin: 'claude', available: true, models: [] },
];

const noBinding = { projectId: 'p1', workspaceId: null, agent: 'codex', mode: 'prefer', fallback: 'personal', route: { ok: false, code: 'BLOCKED_CREDENTIAL_SCOPE', reason: 'no_binding', layer: null, retryable: false, hintKey: 'credentialRoute.hint.no_binding' } };
const copilotRoute = {
  projectId: 'p1', workspaceId: 'g1', agent: 'codex', mode: 'prefer', fallback: null,
  route: { ok: true, layer: 'workspace', scope: 'workspace:g1', bindingId: 'b1', modelMapping: { model: 'gpt-4.1' }, credential: { id: 'c1', name: 'Team Copilot', kind: 'copilot', ownerHubUserId: '2', status: 'active', origin: 'stored', tail: '' } },
};

describe('TeamRunPreferencesPanel', () => {
  it('shows inherited values, saves only what this layer sets, and locks a provider-routed model', async () => {
    let stored = { runner: 'codex' } as Record<string, unknown>;
    routes['GET /api/run-preferences'] = () => ({ scope: 'project:p1', preferences: stored, canEdit: true, updatedAt: null, updatedBy: null });
    routes['PUT /api/run-preferences'] = (init) => {
      stored = JSON.parse(String(init!.body)).preferences;
      return { scope: 'project:p1', preferences: stored, canEdit: true, updatedAt: 't', updatedBy: 'u' };
    };
    routes['GET /api/run-preferences/effective'] = (_init, url) => ({
      projectId: 'p1', workspaceId: 'g1', agent: url.searchParams.get('agent'),
      runner: { value: 'codex', source: 'project' },
      model: url.searchParams.get('agent') === 'codex' ? { value: null, source: 'provider-mapping' } : { value: 'sonnet', source: 'workspace' },
      reasoningEffort: { value: 'high', source: 'system' },
      providerRoute: null,
    });
    routes['GET /api/credential-route'] = (_init, url) => (url.searchParams.get('agent') === 'codex' ? copilotRoute : { ...noBinding, agent: 'claude' });
    render(<TeamRunPreferencesPanel scope="project" projectId="p1" workspaceId="g1" agents={agents} credentialRouting onManageCredentials={vi.fn()} />);

    expect(await screen.findByTestId('run-prefs-model-locked-codex')).toHaveTextContent('Decided by the model mapping of Team Copilot');
    await waitFor(() => expect(screen.getByTestId('run-prefs-model-claude')).toHaveAttribute('placeholder', 'Inherit · sonnet (the workspace)'));
    expect((screen.getByTestId('run-prefs-runner') as HTMLSelectElement).value).toBe('codex');
    expect(screen.getByTestId('runner-credential-line-codex')).toHaveTextContent('Credential in effect here: Team Copilot');

    const save = screen.getByTestId('run-prefs-save');
    expect(save).toBeDisabled();
    fireEvent.change(screen.getByTestId('run-prefs-reasoning-codex'), { target: { value: 'low' } });
    expect(save).not.toBeDisabled();
    await act(async () => { fireEvent.click(save); });
    const put = calls.find((c) => c.method === 'PUT')!;
    expect(put.body).toEqual({ scope: 'project:p1', preferences: { runner: 'codex', agents: { codex: { reasoningEffort: 'low' } } } });
    expect(await screen.findByText('Saved')).toBeInTheDocument();
  });

  it('is read-only when the daemon says the caller cannot edit this scope', async () => {
    routes['GET /api/run-preferences'] = () => ({ scope: 'system', preferences: { runner: 'claude' }, canEdit: false, updatedAt: null, updatedBy: null });
    render(<TeamRunPreferencesPanel scope="system" projectId={null} workspaceId={null} agents={agents} credentialRouting={false} onManageCredentials={vi.fn()} />);
    expect(await screen.findByTestId('run-prefs-read-only')).toBeInTheDocument();
    expect(screen.getByTestId('run-prefs-runner')).toBeDisabled();
    expect(screen.queryByTestId('run-prefs-save')).toBeNull();
    expect(calls.some((c) => c.path.startsWith('/api/credential-route'))).toBe(false);
  });
});

describe('RunnerCredentialLine', () => {
  it('says runs fail when enforce leaves no binding, and links to the nearest scope', async () => {
    routes['GET /api/credential-route'] = () => ({ ...noBinding, mode: 'enforce', fallback: null });
    const onManage = vi.fn();
    render(<RunnerCredentialLine agent="codex" projectId="p1" enabled onManage={onManage} />);
    const line = await screen.findByText('Not bound · runs will fail');
    expect(line.closest('[data-state]')).toHaveAttribute('data-state', 'blocked');
    fireEvent.click(screen.getByTestId('runner-credential-manage-codex'));
    expect(onManage).toHaveBeenCalledWith('projectCredentials');
  });

  it('renders nothing for runners outside credential routing or when disabled', () => {
    const { container } = render(<><RunnerCredentialLine agent="gemini" enabled onManage={vi.fn()} /><RunnerCredentialLine agent="codex" enabled={false} onManage={vi.fn()} /></>);
    expect(container).toBeEmptyDOMElement();
    expect(calls).toHaveLength(0);
  });
});

describe('RunPreferencesScopeBar', () => {
  it('hides system on a single-user daemon and disables unavailable scopes', () => {
    const onChange = vi.fn();
    render(<RunPreferencesScopeBar value="personal" onChange={onChange} projectAvailable workspaceAvailable={false} systemAvailable={false} />);
    expect(screen.queryByTestId('run-prefs-scope-system')).toBeNull();
    expect(screen.getByTestId('run-prefs-scope-workspace')).toBeDisabled();
    fireEvent.click(screen.getByTestId('run-prefs-scope-project'));
    expect(onChange).toHaveBeenCalledWith('project');
  });
});

describe('run-preference view helpers', () => {
  it('round-trips a layer through the draft and maps layers to their settings section', () => {
    const prefs = { runner: 'codex', agents: { codex: { model: 'gpt-5.5' } } };
    expect(preferencesFromDraft(draftFromPreferences(prefs))).toEqual(prefs);
    expect(preferencesFromDraft({ runner: '', agents: { codex: { model: ' ', reasoningEffort: '' } } })).toEqual({});
    expect(manageTargetForLayer('workspace', {})).toBe('workspace');
    expect(manageTargetForLayer(null, { workspaceId: 'g1' })).toBe('workspace');
    expect(manageTargetForLayer(null, {})).toBe('systemCredentials');
  });
});

describe('My credentials · credentials migrated from API provider settings', () => {
  const base = { ownerHubUserId: 'u1', kind: 'custom-provider', agents: [], status: 'active', disabledReason: null, envName: null, tail: 'ZULU', verification: { lastVerifiedAt: null, ok: null, error: null }, origin: 'stored', readOnly: false, createdAt: '', updatedAt: '' };
  it('flags unbound migrated credentials with a bind shortcut; chat gateways explain why none applies', async () => {
    routes['GET /api/credentials'] = () => ({ credentials: [
      { ...base, id: 'cred_gw', name: 'Gateway', settings: { method: 'openai-responses', endpoint: 'https://gw/v1', migratedFrom: 'byok:gateway' } },
      { ...base, id: 'cred_chat', name: 'Chat', settings: { method: 'openai-chat', endpoint: 'https://chat/v1', migratedFrom: 'byok:chat' } },
      { ...base, id: 'cred_done', name: 'Done', settings: { method: 'anthropic-messages', endpoint: 'https://a/v1', migratedFrom: 'byok:a', byokRetiredAt: 't' } },
    ] });
    const onBind = vi.fn();
    render(<MyCredentialsBlock onBindCredential={onBind} />);
    const banners = await screen.findAllByTestId('my-credential-byok-banner');
    expect(banners).toHaveLength(2);
    expect(screen.getAllByTestId('my-credential-byok-migrated')).toHaveLength(3);
    expect(banners[1]).toHaveTextContent('Codex does not support it');
    expect(screen.getAllByTestId('my-credential-byok-bind')).toHaveLength(1);
    fireEvent.click(screen.getByTestId('my-credential-byok-bind'));
    expect(onBind).toHaveBeenCalledWith(expect.objectContaining({ id: 'cred_gw' }));
    expect(byokMigration({ settings: {} })).toBeNull();
  });
});
