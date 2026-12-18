// F15b T-present / T-guard — contracts `loginFilePresent` shape, shared by
// daemon materialize and the Account login sheet warn.

import { describe, expect, it } from 'vitest';

import { loginFilePresent, lookupHubCredentialFile } from '../src/index.js';

describe('loginFilePresent', () => {
  it('codex auth.json: tokens.access_token or OPENAI_API_KEY', () => {
    expect(loginFilePresent('codex', 'auth.json', { tokens: { access_token: 'x' } })).toBe(true);
    expect(loginFilePresent('codex', 'auth.json', { OPENAI_API_KEY: 'sk' })).toBe(true);
    expect(loginFilePresent('codex', 'auth.json', {})).toBe(false);
    expect(loginFilePresent('codex', 'auth.json', { tokens: { access_token: '' } })).toBe(false);
    expect(loginFilePresent('codex', 'auth.json', [])).toBe(false);
  });

  it('cursor-agent auth.json: accessToken or apiKey', () => {
    expect(loginFilePresent('cursor-agent', 'auth.json', { accessToken: 'a', refreshToken: 'r' })).toBe(true);
    expect(loginFilePresent('cursor-agent', 'auth.json', { apiKey: 'k' })).toBe(true);
    expect(loginFilePresent('cursor-agent', 'auth.json', {})).toBe(false);
    expect(loginFilePresent('cursor-agent', 'auth.json', { accessToken: '' })).toBe(false);
    expect(loginFilePresent('cursor-agent', 'other.json', { accessToken: 'a' })).toBe(false);
  });

  it('claude .credentials.json: claudeAiOauth.accessToken', () => {
    expect(loginFilePresent('claude', '.credentials.json', { claudeAiOauth: { accessToken: 'a' } })).toBe(true);
    expect(loginFilePresent('claude', '.credentials.json', {})).toBe(false);
    expect(loginFilePresent('claude', '.credentials.json', { claudeAiOauth: { accessToken: '' } })).toBe(false);
  });

  it('antigravity antigravity-oauth-token: flat or wrapped OAuth token', () => {
    expect(loginFilePresent('antigravity', 'antigravity-oauth-token', { access_token: 'ya29.x', refresh_token: '1//r' })).toBe(true);
    expect(loginFilePresent('antigravity', 'antigravity-oauth-token', { token: { access_token: 'ya29.x' } })).toBe(true);
    expect(loginFilePresent('antigravity', 'antigravity-oauth-token', { token: { refresh_token: '1//r' } })).toBe(true);
    expect(loginFilePresent('antigravity', 'antigravity-oauth-token', {})).toBe(false);
    expect(loginFilePresent('antigravity', 'antigravity-oauth-token', { access_token: '' })).toBe(false);
    expect(loginFilePresent('antigravity', 'other.json', { access_token: 'ya29.x' })).toBe(false);
  });

  it('unknown pair is false (T-guard)', () => {
    expect(lookupHubCredentialFile('nope', 'auth.json')).toBeNull();
    expect(loginFilePresent('nope', 'auth.json', { tokens: { access_token: 'x' } })).toBe(false);
    expect(loginFilePresent('codex', 'nope.json', { tokens: { access_token: 'x' } })).toBe(false);
  });
});
