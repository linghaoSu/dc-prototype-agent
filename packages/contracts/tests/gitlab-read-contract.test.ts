// #27 G1 — the read DTO module's invariants: every read error code is a public
// API error code, and the `OD_AGENT_GITLAB_READ` switch never degrades silently.

import { describe, expect, it } from 'vitest';

import { API_ERROR_CODES } from '../src/errors';
import { GITLAB_READ_ERROR_CODES, GITLAB_READ_PATHS, parseAgentGitLabReadMode } from '../src/api/gitlab-read';

describe('gitlab-read contract', () => {
  it('every GITLAB_READ_ERROR_CODES entry is an API error code', () => {
    for (const code of GITLAB_READ_ERROR_CODES) expect(API_ERROR_CODES).toContain(code);
  });

  it('OD_AGENT_GITLAB_READ: unset → on, on/off accepted, anything else throws', () => {
    expect(parseAgentGitLabReadMode(undefined)).toBe('on');
    expect(parseAgentGitLabReadMode('')).toBe('on');
    expect(parseAgentGitLabReadMode(' OFF ')).toBe('off');
    expect(parseAgentGitLabReadMode('on')).toBe('on');
    for (const bad of ['1', 'true', 'yes', 'enforce', 'disabled']) {
      expect(() => parseAgentGitLabReadMode(bad)).toThrow(/OD_AGENT_GITLAB_READ/u);
    }
  });

  it('repo segments are one encoded path segment', () => {
    expect(GITLAB_READ_PATHS.tree('group/sub/proj')).toBe('/api/gitlab/repos/group%2Fsub%2Fproj/tree');
    expect(GITLAB_READ_PATHS.mergeRequest('4217', 3)).toBe('/api/gitlab/repos/4217/merge-requests/3');
  });
});

// #27 G3 — the single-user read credential source (spec §4): configuration is
// a source CHOICE (instance URL + glab | git-credential), never a token.
import { GITLAB_READ_SOURCES, parseGitLabReadLocalConfig } from '../src/api/gitlab-read';

describe('gitlab-read local config (G3)', () => {
  it('accepts an https instance URL (sub-path allowed) and a known source, normalized', () => {
    expect(GITLAB_READ_SOURCES).toEqual(['glab', 'git-credential']);
    expect(parseGitLabReadLocalConfig({ url: 'https://GitLab.Example.test/', source: 'glab' })).toEqual({ ok: true, value: { url: 'https://gitlab.example.test', source: 'glab' } });
    expect(parseGitLabReadLocalConfig({ url: 'https://h.example.test/gitlab/', source: 'git-credential' })).toEqual({ ok: true, value: { url: 'https://h.example.test/gitlab', source: 'git-credential' } });
    expect(parseGitLabReadLocalConfig({ url: 'http://127.0.0.1:8929', source: 'glab' })).toEqual({ ok: true, value: { url: 'http://127.0.0.1:8929', source: 'glab' } });
  });

  it('refuses plain http off loopback, credentials, query, unknown source, and any token field', () => {
    for (const raw of [
      { url: 'http://gitlab.example.test', source: 'glab' },
      { url: 'https://user:pw@gitlab.example.test', source: 'glab' },
      { url: 'https://gitlab.example.test/?x=1', source: 'glab' },
      { url: 'ftp://gitlab.example.test', source: 'glab' },
      { url: 'not a url', source: 'glab' },
      { url: 'https://gitlab.example.test', source: 'pat' },
      { url: 'https://gitlab.example.test', source: 'glab', token: 'glpat-x' },
      null,
      'https://gitlab.example.test',
    ]) {
      expect(parseGitLabReadLocalConfig(raw).ok, JSON.stringify(raw)).toBe(false);
    }
  });

  it('config routes and the local-only error code are part of the contract', () => {
    expect(GITLAB_READ_PATHS.config).toBe('/api/gitlab/read-config');
    expect(GITLAB_READ_PATHS.status).toBe('/api/gitlab/read-status');
    expect(GITLAB_READ_PATHS.configCheck).toBe('/api/gitlab/read-config/check');
    expect(API_ERROR_CODES).toContain('GITLAB_READ_CONFIG_LOCAL_ONLY');
  });
});
