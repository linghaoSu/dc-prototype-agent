import { describe, expect, it } from 'vitest';
import type { CredentialBindingView, CredentialRouteResponse, CredentialSummary } from '@open-design/contracts';

import {
  apiKeyProblem,
  credentialFitsRunner,
  credentialRunners,
  endpointProblem,
  mappingSummary,
  runnerOptions,
  topBinding,
} from '../../src/runtime/credentials/credential-view';
import { buildMappingPayload } from '../../src/runtime/credentials/model-mapping-form';
import { describeRoute, providerModelLock } from '../../src/runtime/credentials/route-view';
import { appendErrorStatusEvent, runFailureFieldsFromError } from '../../src/runtime/chat-events';
import { credentialRouteHintKey, daemonFailureVerdictFrom, resolveRunFailureUi } from '../../src/runtime/run-failure-ui';

function cred(over: Partial<CredentialSummary>): CredentialSummary {
  return {
    id: 'cred_x', ownerHubUserId: 'u1', name: 'x', kind: 'native-api-key', agents: [], status: 'active', disabledReason: null,
    envName: null, tail: '1234', settings: {}, verification: { lastVerifiedAt: null, ok: null, error: null }, origin: 'stored',
    readOnly: false, createdAt: '', updatedAt: '', ...over,
  };
}

function binding(over: Partial<CredentialBindingView>): CredentialBindingView {
  return {
    id: 'b1', scope: 'project:p1', workspaceId: 'w1', runner: 'codex', credentialId: 'cred_a', order: 0, createdBy: 'u1', createdAt: '',
    modelMapping: null, credential: { id: 'cred_a', name: 'Team key', kind: 'native-api-key', ownerHubUserId: 'u2', status: 'active', origin: 'stored', tail: '9999' },
    owner: null, canUnbind: false, ...over,
  };
}

describe('credential ⇄ runner fit (mirrors the daemon)', () => {
  it('native keys fit only their runners and env names', () => {
    expect(credentialFitsRunner(cred({ agents: ['codex'], envName: 'OPENAI_API_KEY' }), 'codex')).toBe(true);
    expect(credentialFitsRunner(cred({ agents: ['codex'], envName: 'OPENAI_API_KEY' }), 'claude')).toBe(false);
    expect(credentialFitsRunner(cred({ agents: ['claude'], envName: 'OPENAI_API_KEY' }), 'claude')).toBe(false);
    expect(credentialFitsRunner(cred({ agents: [], origin: 'legacy-secret', envName: 'ANTHROPIC_API_KEY' }), 'claude')).toBe(true);
    expect(credentialFitsRunner(cred({ agents: ['opencode'] }), 'opencode')).toBe(false);
  });

  it('copilot drives codex and claude; custom follows its protocol', () => {
    expect(credentialRunners(cred({ kind: 'copilot' }))).toEqual(['codex', 'claude']);
    expect(credentialRunners(cred({ kind: 'custom-provider', settings: { method: 'openai-responses' } }))).toEqual(['codex']);
    expect(credentialRunners(cred({ kind: 'custom-provider', settings: { method: 'anthropic-messages' } }))).toEqual(['claude']);
    expect(credentialRunners(cred({ kind: 'native-login-json', agents: ['opencode'] }))).toEqual(['opencode']);
  });
});

describe('runnerOptions', () => {
  it('lists bindings in routing order, then my unbound credentials that fit', () => {
    const mine = [cred({ id: 'cred_a', agents: ['codex'], envName: 'OPENAI_API_KEY' }), cred({ id: 'cred_b', name: 'mine', kind: 'copilot' }), cred({ id: 'cred_c', kind: 'native-login-json', agents: ['claude'] })];
    const options = runnerOptions('codex', [binding({ id: 'b2', order: 1, credentialId: 'cred_z' }), binding({ id: 'b1', order: 0 })], mine, 'u1');
    expect(options.map((o) => o.value)).toEqual(['binding:b1', 'binding:b2', 'credential:cred_b']);
    expect(options[0]!.mine).toBe(false);
    expect(topBinding('codex', [binding({ id: 'b2', order: 1 }), binding({ id: 'b1', order: 0 })])?.id).toBe('b1');
  });
});

describe('form grammar', () => {
  it('API keys are paste-only tokens', () => {
    expect(apiKeyProblem('')).toBe('empty');
    expect(apiKeyProblem('sk-abc def')).toBe('whitespace');
    expect(apiKeyProblem('sk-"x"')).toBe('whitespace');
    expect(apiKeyProblem('sk-abc')).toBeNull();
  });
  it('endpoints must be absolute http(s) URLs', () => {
    expect(endpointProblem('gateway/v1')).toBe('invalid');
    expect(endpointProblem('ftp://x/v1')).toBe('invalid');
    expect(endpointProblem('https://gw.example/v1')).toBeNull();
  });
  it('mapping payload keeps the suggestion for an empty main slot and drops empty optional slots', () => {
    expect(buildMappingPayload('claude', { ANTHROPIC_DEFAULT_HAIKU_MODEL: ' haiku-x ' }, { ANTHROPIC_MODEL: 'sonnet-4.6' })).toEqual({
      mapping: { ANTHROPIC_MODEL: 'sonnet-4.6', ANTHROPIC_DEFAULT_HAIKU_MODEL: 'haiku-x' },
      invalid: [],
    });
    expect(buildMappingPayload('codex', {}, {})).toEqual({ mapping: null, invalid: ['model'] });
    expect(buildMappingPayload('codex', { model: 'gpt 5' }, {})).toEqual({ mapping: null, invalid: ['model'] });
    expect(mappingSummary({ ANTHROPIC_MODEL: 'a', ANTHROPIC_DEFAULT_OPUS_MODEL: 'b' })).toBe('a +1');
  });
});

describe('route view', () => {
  const base = { projectId: 'p1', workspaceId: 'w1', agent: 'codex', mode: 'prefer' as const, fallback: null, effectiveModelMapping: null };
  it('a provider route locks the composer model to its mapping', () => {
    const response: CredentialRouteResponse = {
      ...base,
      route: { ok: true, layer: 'workspace', scope: 'workspace:w1', bindingId: 'b1', credential: { id: 'c', name: 'Copilot', kind: 'copilot', ownerHubUserId: 'u2', status: 'active', origin: 'stored', tail: '' }, modelMapping: { model: 'gpt-5.4' }, owner: null },
    };
    expect(describeRoute(response)).toMatchObject({ state: 'routed', layer: 'workspace', provider: true });
    expect(providerModelLock(response)).toEqual({ credentialName: 'Copilot', model: 'gpt-5.4' });
    // Nothing stored on the binding: the lock names the model the run actually uses, not a placeholder.
    const unmapped: CredentialRouteResponse = { ...response, route: { ...response.route, modelMapping: null } as CredentialRouteResponse['route'], effectiveModelMapping: { model: 'gpt-5' } };
    expect(providerModelLock(unmapped)).toEqual({ credentialName: 'Copilot', model: 'gpt-5' });
    expect(providerModelLock({ ...unmapped, effectiveModelMapping: { ANTHROPIC_MODEL: 'claude-sonnet-4.5' } })).toEqual({ credentialName: 'Copilot', model: 'claude-sonnet-4.5' });
  });
  it('no binding under prefer is the personal fallback; enforce is blocked with the hint', () => {
    const denied = { ok: false as const, code: 'BLOCKED_CREDENTIAL_SCOPE' as const, reason: 'no_binding' as const, layer: null, retryable: false, hintKey: 'credentialRoute.hint.noBinding' };
    expect(describeRoute({ ...base, route: denied, fallback: 'personal' })).toEqual({ state: 'personal', mode: 'prefer' });
    expect(describeRoute({ ...base, mode: 'enforce', route: denied })).toMatchObject({ state: 'blocked', hintKey: 'credentialRoute.hint.noBinding' });
    expect(providerModelLock({ ...base, route: denied })).toBeNull();
  });
});

describe('run failure card for credential scopes', () => {
  /** The product path: SSE error → persisted status:error event → card. */
  function cardFor(code: string, details: Record<string, unknown> | undefined) {
    const err = Object.assign(new Error('credential route refused'), { code, ...(details ? { details } : {}) });
    const message = appendErrorStatusEvent({ id: 'm1', role: 'assistant', content: '' }, err.message, code, runFailureFieldsFromError(err));
    const event = (message.events ?? []).find((e) => e.kind === 'status' && e.label === 'error');
    return { event, ui: resolveRunFailureUi(code, null, 'codex', null, daemonFailureVerdictFrom(event)) };
  }
  it('BLOCKED_CREDENTIAL_SCOPE shows the daemon hint key carried on the persisted event, and offers binding', () => {
    const { event, ui } = cardFor('BLOCKED_CREDENTIAL_SCOPE:no_binding', { code: 'BLOCKED_CREDENTIAL_SCOPE', reason: 'no_binding', hintKey: 'credentialRoute.hint.noBinding' });
    expect(event).toMatchObject({ hintKey: 'credentialRoute.hint.noBinding' });
    expect(ui).toMatchObject({ primaryAction: 'open-credential-binding', titleKey: 'credentialRoute.blockedTitle', messageKey: 'credentialRoute.hint.noBinding', secondaryRetry: true });
    expect(resolveRunFailureUi('BLOCKED_CREDENTIAL_SCOPE:explicit_not_allowed', null, 'codex').primaryAction).toBe('open-my-credentials');
    expect(resolveRunFailureUi('BLOCKED_CREDENTIAL_SCOPE:route_unavailable', null, 'codex').primaryAction).toBe('retry');
    expect(resolveRunFailureUi('BLOCKED_CREDENTIAL_SCOPE:actor_not_member', null, 'codex').primaryAction).toBe('contact-support');
  });
  it('reads the hint from the daemon, never from the reason suffix', () => {
    // A hint that disagrees with the suffix wins: the web does not re-derive it.
    expect(cardFor('BLOCKED_CREDENTIAL_SCOPE:no_binding', { hintKey: 'credentialRoute.hint.runnerMismatch' }).ui.messageKey).toBe('credentialRoute.hint.runnerMismatch');
    // No (or an unknown) hint: a neutral sentence, not one guessed from the reason.
    expect(cardFor('BLOCKED_CREDENTIAL_SCOPE:credential_disabled', undefined).ui.messageKey).toBe('credentialRoute.hint.unknown');
    expect(credentialRouteHintKey('not-a-key')).toBe('credentialRoute.hint.unknown');
  });
  it('never falls back to the "isn\'t signed in" login copy', () => {
    const ui = resolveRunFailureUi('BLOCKED_CREDENTIAL_SCOPE:credential_disabled', 'missing_api_key', 'codex', null, { hintKey: 'credentialRoute.hint.credentialDisabled' });
    expect(ui.titleKey).not.toBe('chat.runError.title.loginMissing');
    expect(ui.messageKey).toBe('credentialRoute.hint.credentialDisabled');
  });
  it('PROVIDER_* codes point at my credentials or the binding', () => {
    expect(resolveRunFailureUi('PROVIDER_AUTH_FAILED', null, 'codex')).toMatchObject({ primaryAction: 'open-my-credentials', messageKey: 'credentials.failure.providerAuthMessage' });
    expect(resolveRunFailureUi('PROVIDER_MODEL_UNAVAILABLE:copilot', null, 'claude').primaryAction).toBe('open-credential-binding');
    expect(resolveRunFailureUi('PROVIDER_UNREACHABLE', null, 'claude').primaryAction).toBe('retry');
    expect(resolveRunFailureUi('PROVIDER_RUNTIME_UNAVAILABLE:copilot', null, 'claude')).toMatchObject({ primaryAction: 'contact-support', messageKey: 'credentialRoute.providerRuntimeUnavailable' });
  });
});

describe('run failure card for the workspace budget', () => {
  it('USAGE_BUDGET_EXCEEDED explains the daily budget and opens Settings → Workspace instead of offering a futile retry', () => {
    expect(resolveRunFailureUi('USAGE_BUDGET_EXCEEDED', null, 'codex')).toEqual({
      primaryAction: 'open-workspace-budget',
      titleKey: 'chat.runError.title.usageBudgetExceeded',
      messageKey: 'chat.runError.usageBudgetExceededMessage',
      secondaryRetry: false,
    });
  });
});
