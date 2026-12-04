import { describe, expect, it } from 'vitest';

import { credentialBadgeFor, type CredentialBadgeInput } from '../../../src/runtime/account/credential-badge';

const base: CredentialBadgeInput = {
  mode: 'multi-user',
  accountStatus: 'ready',
  secrets: [],
  credentialFiles: [],
  appConfigCredentialSource: null,
  secretHealth: {},
  lastRunOrigin: {},
};

describe('credentialBadgeFor', () => {

  it('prefers the origin the last run reported', () => {
    expect(credentialBadgeFor('codex', { ...base, lastRunOrigin: { codex: 'local-fallback' }, secrets: [{ name: 'CODEX_API_KEY' }] }))
      .toEqual({ variant: 'local-fallback', name: 'CODEX_API_KEY' });
    expect(credentialBadgeFor('codex', { ...base, lastRunOrigin: { codex: 'hub' } })).toEqual({ variant: 'hub', name: 'CODEX_API_KEY' });
  });

  it('lets invalid beat hub', () => {
    expect(credentialBadgeFor('codex', { ...base, secrets: [{ name: 'CODEX_API_KEY' }], secretHealth: { CODEX_API_KEY: 'invalid' } }))
      .toEqual({ variant: 'invalid', name: 'CODEX_API_KEY' });
  });

  it('reports hub when any name of the set is stored', () => {
    expect(credentialBadgeFor('codex', { ...base, secrets: [{ name: 'OPENAI_API_KEY' }] })).toEqual({ variant: 'hub', name: 'OPENAI_API_KEY' });
  });

  it('reports local-fallback when app-config holds the key and a hub is in play', () => {
    const src = { codex: { CODEX_API_KEY: 'app-config' as const } };
    expect(credentialBadgeFor('codex', { ...base, appConfigCredentialSource: src })).toEqual({ variant: 'local-fallback', name: 'CODEX_API_KEY' });
    expect(credentialBadgeFor('codex', { ...base, mode: 'local', accountStatus: 'ready', appConfigCredentialSource: src })).toEqual({ variant: 'local-fallback', name: 'CODEX_API_KEY' });
  });

  it('returns null for pure local (today\'s UI) and missing for multi-user with nothing', () => {
    const src = { codex: { CODEX_API_KEY: 'app-config' as const } };
    expect(credentialBadgeFor('codex', { ...base, mode: 'local', accountStatus: 'hub_login_required', appConfigCredentialSource: src })).toBeNull();
    expect(credentialBadgeFor('codex', { ...base, mode: 'local', accountStatus: 'hub_login_required' })).toBeNull();
    expect(credentialBadgeFor('codex', base)).toEqual({ variant: 'missing', name: 'CODEX_API_KEY' });
  });

  it('reports process-env', () => {
    expect(credentialBadgeFor('claude', { ...base, appConfigCredentialSource: { claude: { ANTHROPIC_API_KEY: 'process-env' } } }))
      .toEqual({ variant: 'process-env', name: 'ANTHROPIC_API_KEY' });
  });
});

// F13a §6.2 / §8.5 — media provider card badge.
import { mediaCredentialBadgeFor, type MediaCredentialBadgeInput } from '../../../src/runtime/account/credential-badge';

const mediaBase: MediaCredentialBadgeInput = {
  mode: 'multi-user',
  accountStatus: 'ready',
  secrets: [],
  providerSource: undefined,
  credentialsRequired: true,
  secretHealth: {},
};

describe('mediaCredentialBadgeFor', () => {
  it('returns null for providers that need no key', () => {
    expect(mediaCredentialBadgeFor('hyperframes', { ...mediaBase, credentialsRequired: false })).toBeNull();
    expect(mediaCredentialBadgeFor('hyperframes', { ...mediaBase, credentialsRequired: false, providerSource: 'stored' })).toBeNull();
  });

  it('lets invalid beat hub', () => {
    expect(mediaCredentialBadgeFor('openai', { ...mediaBase, secrets: [{ name: 'MEDIA_API_KEY:openai' }], secretHealth: { 'MEDIA_API_KEY:openai': 'invalid' } }))
      .toEqual({ variant: 'invalid', name: 'MEDIA_API_KEY:openai' });
  });

  it('reports hub from the account read or from the daemon source', () => {
    expect(mediaCredentialBadgeFor('openai', { ...mediaBase, secrets: [{ name: 'MEDIA_API_KEY:openai' }] }))
      .toEqual({ variant: 'hub', name: 'MEDIA_API_KEY:openai' });
    expect(mediaCredentialBadgeFor('openai', { ...mediaBase, providerSource: 'hub' }))
      .toEqual({ variant: 'hub', name: 'MEDIA_API_KEY:openai' });
    // another provider's secret is not this card's
    expect(mediaCredentialBadgeFor('openai', { ...mediaBase, secrets: [{ name: 'MEDIA_API_KEY:tavily' }] }))
      .toEqual({ variant: 'missing', name: 'MEDIA_API_KEY:openai' });
  });

  it('reports local-fallback for stored / external sources only once a hub is in play', () => {
    for (const source of ['stored', 'codex-auth', 'oauth-xai-device']) {
      expect(mediaCredentialBadgeFor('openai', { ...mediaBase, mode: 'local', accountStatus: 'ready', providerSource: source }))
        .toEqual({ variant: 'local-fallback', name: 'MEDIA_API_KEY:openai' });
      expect(mediaCredentialBadgeFor('openai', { ...mediaBase, mode: 'local', accountStatus: 'hub_login_required', providerSource: source }))
        .toBeNull();
    }
  });

  it('reports process-env', () => {
    expect(mediaCredentialBadgeFor('openai', { ...mediaBase, providerSource: 'env' }))
      .toEqual({ variant: 'process-env', name: 'MEDIA_API_KEY:openai' });
    expect(mediaCredentialBadgeFor('openai', { ...mediaBase, mode: 'local', accountStatus: 'hub_login_required', providerSource: 'env' }))
      .toEqual({ variant: 'process-env', name: 'MEDIA_API_KEY:openai' });
  });

  it('returns null for pure local with nothing and missing for multi-user', () => {
    expect(mediaCredentialBadgeFor('openai', { ...mediaBase, mode: 'local', accountStatus: 'hub_login_required' })).toBeNull();
    expect(mediaCredentialBadgeFor('openai', { ...mediaBase, mode: 'local', accountStatus: 'hub_login_required', providerSource: 'unset' })).toBeNull();
    expect(mediaCredentialBadgeFor('openai', mediaBase)).toEqual({ variant: 'missing', name: 'MEDIA_API_KEY:openai' });
    expect(mediaCredentialBadgeFor('openai', { ...mediaBase, providerSource: 'unset' })).toEqual({ variant: 'missing', name: 'MEDIA_API_KEY:openai' });
  });
});

describe('credentialBadgeFor · P1 credential route', () => {
  const routeBase = { projectId: null, workspaceId: null, agent: 'codex', mode: 'prefer' as const, effectiveModelMapping: null };
  it('a bound credential decides the badge, even with no personal key', () => {
    const route = { ...routeBase, fallback: null, route: { ok: true as const, layer: 'workspace' as const, scope: 'workspace:g1', bindingId: 'b1', credential: { id: 'cred_cp', name: 'Team Copilot', kind: 'copilot' as const, ownerHubUserId: 'u2', status: 'active' as const, origin: 'stored' as const, tail: '' }, modelMapping: null, owner: null } };
    expect(credentialBadgeFor('codex', { ...base, route })).toEqual({ variant: 'routed', name: 'Team Copilot', layer: 'workspace' });
    // Not "Missing: add CODEX_API_KEY" although the account holds no key.
    expect(credentialBadgeFor('codex', { ...base, route })?.variant).not.toBe('missing');
  });
  it('a refused route says runs will fail with the route hint, not the personal-key copy', () => {
    const route = { ...routeBase, mode: 'enforce' as const, fallback: null, route: { ok: false as const, code: 'BLOCKED_CREDENTIAL_SCOPE' as const, reason: 'no_binding' as const, layer: null, retryable: false, hintKey: 'credentialRoute.hint.noBinding' } };
    expect(credentialBadgeFor('codex', { ...base, secrets: [{ name: 'CODEX_API_KEY' }], route })).toEqual({ variant: 'route-blocked', name: 'no_binding', hintKey: 'credentialRoute.hint.noBinding' });
  });
  it('the personal fallback (prefer, nothing bound) keeps the personal-key badge', () => {
    const route = { ...routeBase, fallback: 'personal' as const, route: { ok: false as const, code: 'BLOCKED_CREDENTIAL_SCOPE' as const, reason: 'no_binding' as const, layer: null, retryable: false, hintKey: 'credentialRoute.hint.noBinding' } };
    expect(credentialBadgeFor('codex', { ...base, route })).toEqual({ variant: 'missing', name: 'CODEX_API_KEY' });
    expect(credentialBadgeFor('codex', { ...base, route, secrets: [{ name: 'CODEX_API_KEY' }] })).toEqual({ variant: 'hub', name: 'CODEX_API_KEY' });
  });
});
