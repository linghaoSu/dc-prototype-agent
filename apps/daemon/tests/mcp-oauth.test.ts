import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';

import {
  PendingAuthCache,
  buildAuthorizeUrl,
  deriveCodeChallenge,
  exchangeCodeForToken,
  generateCodeVerifier,
  generateState,
  refreshAccessToken,
} from '../src/mcp-oauth.js';

type FetchInput = Parameters<typeof fetch>[0];
type FetchInit = Parameters<typeof fetch>[1];

describe('PKCE helpers', () => {
  it('generates a 43+ char code_verifier per RFC 7636', () => {
    const verifier = generateCodeVerifier();
    expect(verifier.length).toBeGreaterThanOrEqual(43);
    expect(verifier).toMatch(/^[A-Za-z0-9_-]+$/);
  });

  it('generates a different verifier each call (randomness sanity check)', () => {
    const a = generateCodeVerifier();
    const b = generateCodeVerifier();
    expect(a).not.toBe(b);
  });

  it('derives a S256 challenge that matches the spec example', () => {
    // RFC 7636 Appendix B test vector.
    const verifier = 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk';
    const expected = 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM';
    expect(deriveCodeChallenge(verifier)).toBe(expected);
  });

  it('derived challenge is exactly base64url(sha256(verifier))', () => {
    const verifier = generateCodeVerifier();
    const expected = createHash('sha256')
      .update(verifier)
      .digest('base64')
      .replace(/\+/g, '-')
      .replace(/\//g, '_')
      .replace(/=+$/g, '');
    expect(deriveCodeChallenge(verifier)).toBe(expected);
  });

  it('generates a base64url-safe state token', () => {
    const state = generateState();
    expect(state).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(state.length).toBeGreaterThan(20);
  });
});

describe('buildAuthorizeUrl', () => {
  it('emits all the required PKCE-flow parameters', () => {
    const url = buildAuthorizeUrl({
      authServer: {
        issuer: 'https://auth.example.com',
        authorization_endpoint: 'https://auth.example.com/authorize',
        token_endpoint: 'https://auth.example.com/token',
      },
      clientId: 'client-xyz',
      redirectUri: 'https://app.example.com/oauth/callback',
      state: 'state-abc',
      codeChallenge: 'challenge-pqr',
      scope: 'openid email',
      resource: 'https://mcp.example.com/mcp',
    });
    const parsed = new URL(url);
    expect(parsed.origin + parsed.pathname).toBe('https://auth.example.com/authorize');
    expect(parsed.searchParams.get('response_type')).toBe('code');
    expect(parsed.searchParams.get('client_id')).toBe('client-xyz');
    expect(parsed.searchParams.get('redirect_uri')).toBe(
      'https://app.example.com/oauth/callback',
    );
    expect(parsed.searchParams.get('state')).toBe('state-abc');
    expect(parsed.searchParams.get('code_challenge')).toBe('challenge-pqr');
    expect(parsed.searchParams.get('code_challenge_method')).toBe('S256');
    expect(parsed.searchParams.get('scope')).toBe('openid email');
    expect(parsed.searchParams.get('resource')).toBe('https://mcp.example.com/mcp');
  });
});

describe('exchangeCodeForToken / refreshAccessToken', () => {
  it('POSTs the form-encoded grant_type=authorization_code with PKCE verifier', async () => {
    let captured: { headers: Record<string, string>; body: string } | null = null;
    const fetchImpl = (async (input: FetchInput, init?: FetchInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url === 'https://auth.example.com/token') {
        captured = {
          headers: (init?.headers ?? {}) as Record<string, string>,
          body: String(init?.body ?? ''),
        };
        return new Response(
          JSON.stringify({
            access_token: 'tok-xyz',
            token_type: 'Bearer',
            refresh_token: 'ref-xyz',
            expires_in: 3600,
            scope: 'a b',
          }),
          { headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response('?', { status: 404 });
    }) as typeof fetch;

    const out = await exchangeCodeForToken(
      {
        tokenEndpoint: 'https://auth.example.com/token',
        clientId: 'cid',
        redirectUri: 'https://app.example.com/cb',
        code: 'AUTHCODE',
        codeVerifier: 'verifier-1',
        resource: 'https://mcp.example.com/mcp',
      },
      fetchImpl,
    );
    expect(out.access_token).toBe('tok-xyz');
    expect(captured).not.toBeNull();
    const params = new URLSearchParams(captured!.body);
    expect(params.get('grant_type')).toBe('authorization_code');
    expect(params.get('code')).toBe('AUTHCODE');
    expect(params.get('client_id')).toBe('cid');
    expect(params.get('code_verifier')).toBe('verifier-1');
    expect(params.get('redirect_uri')).toBe('https://app.example.com/cb');
    expect(params.get('resource')).toBe('https://mcp.example.com/mcp');
  });

  it('refresh exchange uses grant_type=refresh_token', async () => {
    let captured = '';
    const fetchImpl = (async (input: FetchInput, init?: FetchInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url === 'https://auth.example.com/token') {
        captured = String(init?.body ?? '');
        return new Response(
          JSON.stringify({ access_token: 'rotated', token_type: 'Bearer' }),
          { headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response('?', { status: 404 });
    }) as typeof fetch;

    const out = await refreshAccessToken(
      {
        tokenEndpoint: 'https://auth.example.com/token',
        clientId: 'cid',
        refreshToken: 'old-refresh',
      },
      fetchImpl,
    );
    expect(out.access_token).toBe('rotated');
    const params = new URLSearchParams(captured);
    expect(params.get('grant_type')).toBe('refresh_token');
    expect(params.get('refresh_token')).toBe('old-refresh');
  });

  it('throws when the token endpoint returns a non-2xx', async () => {
    const fetchImpl = (async () =>
      new Response('access_denied', { status: 400 })) as unknown as typeof fetch;
    await expect(
      exchangeCodeForToken(
        {
          tokenEndpoint: 'https://auth.example.com/token',
          clientId: 'cid',
          redirectUri: 'https://app.example.com/cb',
          code: 'AUTHCODE',
          codeVerifier: 'verifier-1',
        },
        fetchImpl,
      ),
    ).rejects.toThrow(/HTTP 400/);
  });
});

describe('PendingAuthCache', () => {
  it('round-trips a value through put/consume', () => {
    const cache = new PendingAuthCache(60_000);
    cache.put('state-1', {
      serverId: 'higgsfield',
      authServerIssuer: 'https://auth.example.com',
      tokenEndpoint: 'https://auth.example.com/token',
      clientId: 'cid',
      redirectUri: 'https://app.example.com/cb',
      codeVerifier: 'verifier',
      createdAt: Date.now(),
    });
    expect(cache.size()).toBe(1);
    const got = cache.consume('state-1');
    expect(got?.serverId).toBe('higgsfield');
    expect(cache.consume('state-1')).toBeNull();
    cache.stop();
  });

  it('drops entries past TTL', () => {
    const cache = new PendingAuthCache(10);
    cache.put('s', {
      serverId: 'x',
      authServerIssuer: 'i',
      tokenEndpoint: 't',
      clientId: 'c',
      redirectUri: 'r',
      codeVerifier: 'v',
      createdAt: Date.now() - 1000,
    });
    expect(cache.consume('s')).toBeNull();
    cache.stop();
  });
});

