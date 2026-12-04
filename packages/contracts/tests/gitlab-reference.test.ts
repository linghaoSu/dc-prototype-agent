// #27 G1 — `parseGitLabReference` table (specs/current/agent-gitlab-access.md §3.1).
// Pure: no I/O. Every row of the §3.1 table, a sub-path instance, a foreign
// host, the `…` truncation, the `#` / `!` reference syntax and unsafe paths.

import { describe, expect, it } from 'vitest';

import { isSafeGitLabRepositoryPath, parseGitLabReference, type ParsedGitLabReference } from '../src/gitlab/reference';

const ROOT = { gitlabUrl: 'https://gitlab.example.test' };
const SUB = { gitlabUrl: 'https://Gitlab.Example.Test:443/gitlab/' };

type Row = [input: string, expected: ParsedGitLabReference];

const rows: Row[] = [
  ['https://gitlab.example.test/group/sub/proj', { ok: true, repo: { by: 'path', path: 'group/sub/proj' }, target: { kind: 'repository' }, resolvedBy: 'url' }],
  ['https://gitlab.example.test/group/sub/proj.git', { ok: true, repo: { by: 'path', path: 'group/sub/proj' }, target: { kind: 'repository' }, resolvedBy: 'url' }],
  ['https://gitlab.example.test/group/sub/proj/', { ok: true, repo: { by: 'path', path: 'group/sub/proj' }, target: { kind: 'repository' }, resolvedBy: 'url' }],
  ['https://GITLAB.example.test/group/proj?x=1#frag', { ok: true, repo: { by: 'path', path: 'group/proj' }, target: { kind: 'repository' }, resolvedBy: 'url' }],
  ['https://gitlab.example.test/group/proj/-/tree/feature/x/src', { ok: true, repo: { by: 'path', path: 'group/proj' }, target: { kind: 'tree', refAndPath: 'feature/x/src' }, resolvedBy: 'url' }],
  ['https://gitlab.example.test/group/proj/-/tree/main', { ok: true, repo: { by: 'path', path: 'group/proj' }, target: { kind: 'tree', refAndPath: 'main' }, resolvedBy: 'url' }],
  ['https://gitlab.example.test/group/proj/-/blob/main/src/App%20Shell.tsx', { ok: true, repo: { by: 'path', path: 'group/proj' }, target: { kind: 'file', refAndPath: 'main/src/App Shell.tsx' }, resolvedBy: 'url' }],
  ['https://gitlab.example.test/group/proj/-/raw/v1.2.0/README.md', { ok: true, repo: { by: 'path', path: 'group/proj' }, target: { kind: 'file', refAndPath: 'v1.2.0/README.md' }, resolvedBy: 'url' }],
  ['https://gitlab.example.test/group/proj/-/commit/1a2b3c4d', { ok: true, repo: { by: 'path', path: 'group/proj' }, target: { kind: 'commit', sha: '1a2b3c4d' }, resolvedBy: 'url' }],
  ['https://gitlab.example.test/group/proj/-/issues/12', { ok: true, repo: { by: 'path', path: 'group/proj' }, target: { kind: 'issue', iid: 12 }, resolvedBy: 'url' }],
  ['https://gitlab.example.test/group/proj/-/merge_requests/34', { ok: true, repo: { by: 'path', path: 'group/proj' }, target: { kind: 'merge-request', iid: 34 }, resolvedBy: 'url' }],
  ['git@gitlab.example.test:group/proj.git', { ok: true, repo: { by: 'path', path: 'group/proj' }, target: { kind: 'repository' }, resolvedBy: 'url' }],
  ['ssh://git@gitlab.example.test:2222/group/sub/proj.git', { ok: true, repo: { by: 'path', path: 'group/sub/proj' }, target: { kind: 'repository' }, resolvedBy: 'url' }],
  ['group/sub/proj', { ok: true, repo: { by: 'path', path: 'group/sub/proj' }, target: { kind: 'repository' }, resolvedBy: 'path' }],
  ['group/proj#12', { ok: true, repo: { by: 'path', path: 'group/proj' }, target: { kind: 'issue', iid: 12 }, resolvedBy: 'reference-syntax' }],
  ['group/proj!34', { ok: true, repo: { by: 'path', path: 'group/proj' }, target: { kind: 'merge-request', iid: 34 }, resolvedBy: 'reference-syntax' }],
  ['4217', { ok: true, repo: { by: 'id', id: 4217 }, target: { kind: 'repository' }, resolvedBy: 'id' }],
  ['…-engineering/infery-ui', { ok: true, repo: { by: 'suffix', suffix: '-engineering/infery-ui', anchored: false }, target: { kind: 'repository' }, resolvedBy: 'suffix' }],
  ['...-engineering/infery-ui', { ok: true, repo: { by: 'suffix', suffix: '-engineering/infery-ui', anchored: false }, target: { kind: 'repository' }, resolvedBy: 'suffix' }],
  ['…/infery-ui', { ok: true, repo: { by: 'suffix', suffix: 'infery-ui', anchored: true }, target: { kind: 'repository' }, resolvedBy: 'suffix' }],
  ['infery-ui', { ok: true, repo: { by: 'suffix', suffix: 'infery-ui', anchored: true }, target: { kind: 'repository' }, resolvedBy: 'suffix' }],
  ['https://github.com/group/proj', { ok: false, reason: 'host' }],
  ['https://gitlab.example.test.evil.test/group/proj', { ok: false, reason: 'host' }],
  ['git@github.com:group/proj.git', { ok: false, reason: 'host' }],
  ['ftp://gitlab.example.test/group/proj', { ok: false, reason: 'host' }],
  ['', { ok: false, reason: 'invalid' }],
  ['0', { ok: false, reason: 'invalid' }],
  ['group/../proj', { ok: false, reason: 'invalid' }],
  ['group//proj', { ok: false, reason: 'invalid' }],
  ['https://gitlab.example.test/group/proj/-/tree/main/../../etc', { ok: false, reason: 'invalid' }],
  ['https://gitlab.example.test/group/proj/-/blob/main/a%00b', { ok: false, reason: 'invalid' }],
  ['https://gitlab.example.test/group/proj/-/commit/not-a-sha', { ok: false, reason: 'invalid' }],
  ['https://gitlab.example.test/group/proj/-/issues/0', { ok: false, reason: 'invalid' }],
  ['https://user:pw@gitlab.example.test/group/proj', { ok: false, reason: 'invalid' }],
  ['group/proj#x', { ok: false, reason: 'invalid' }],
];

describe('parseGitLabReference (§3.1)', () => {
  it.each(rows)('%s', (input, expected) => {
    expect(parseGitLabReference(input, ROOT)).toEqual(expected);
  });

  it('a GitLab served under a relative root accepts only URLs under that root (case-insensitive host, default port)', () => {
    expect(parseGitLabReference('https://gitlab.example.test/gitlab/group/proj/-/tree/main/src', SUB)).toEqual({
      ok: true, repo: { by: 'path', path: 'group/proj' }, target: { kind: 'tree', refAndPath: 'main/src' }, resolvedBy: 'url',
    });
    expect(parseGitLabReference('https://gitlab.example.test/group/proj', SUB)).toEqual({ ok: false, reason: 'host' });
    expect(parseGitLabReference('https://gitlab.example.test/gitlabx/group/proj', SUB)).toEqual({ ok: false, reason: 'host' });
    // ssh carries no relative root.
    expect(parseGitLabReference('git@gitlab.example.test:group/proj.git', SUB)).toMatchObject({ ok: true, repo: { by: 'path', path: 'group/proj' } });
  });

  it('without a configured instance any URL is a foreign host, bare forms still parse', () => {
    expect(parseGitLabReference('https://gitlab.example.test/group/proj', { gitlabUrl: null })).toEqual({ ok: false, reason: 'host' });
    expect(parseGitLabReference('group/proj', { gitlabUrl: null })).toMatchObject({ ok: true, repo: { by: 'path', path: 'group/proj' } });
  });

  it('refuses over-long input', () => {
    expect(parseGitLabReference(`group/${'a'.repeat(3000)}`, ROOT)).toEqual({ ok: false, reason: 'invalid' });
  });
});

describe('isSafeGitLabRepositoryPath (§3.1 path rule)', () => {
  it.each([
    ['src/App.tsx', true],
    ['a/b c/d.md', true],
    ['', false],
    ['/etc/passwd', false],
    ['a/../b', false],
    ['..', false],
    ['a//b', false],
    ['a\u0000b', false],
    ['x'.repeat(1025), false],
  ])('%j → %s', (input, expected) => {
    expect(isSafeGitLabRepositoryPath(input)).toBe(expected);
  });
});
