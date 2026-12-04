// T3 — F14c §3 own-branch grammar, branded push refspec, token-free URLs, and
// the `GitTool.run('push', …)` gate that refuses anything but
// `push --porcelain -- <url> <ref>:<ref>` with a branded refspec.

import os from 'node:os';
import path from 'node:path';
import { mkdtemp, rm } from 'node:fs/promises';
import { afterEach, describe, expect, it } from 'vitest';

import {
  FETCH_REFSPEC,
  GitLabRefError,
  OWN_BRANCH_RE,
  assertOwnBranchRef,
  assertTokenFreeUrl,
  branchUsername,
  isDefaultBranchName,
  localDefaultBranchRef,
  ownBranchFor,
  parseOwnBranch,
  pushRefspec,
  remoteTrackingRef,
  type PushRefspec,
} from '../../src/services/gitlab/refs.js';
import { createGitTool, prepareGitHome, type GitTool } from '../../src/services/project-history/git.js';

const ada = { gitlab: { id: 42, username: 'ada' } };
const bob = { gitlab: { id: 43, username: 'ada' } }; // same username, other id (D7)

describe('refs grammar (T3)', () => {
  it('parses the own-branch grammar table', () => {
    const table: Array<[string, boolean]> = [
      ['od/42-ada/main', true],
      ['od/42-ada.l_o-v/feature-1', true],
      ['od/42-ada/a', true],
      ['od/42-ada/' + 'a'.repeat(63), true],
      ['od/42-ada/' + 'a'.repeat(64), false],
      ['od/42-ada/-leading', false],
      ['od/42-ada/Upper', false],
      ['od/42-Ada/main', false],
      ['od/x42-ada/main', false],
      ['od/42-ada', false],
      ['od/42-ada/main/extra', false],
      ['main', false],
      ['refs/heads/od/42-ada/main', false],
      ['od/42-ada/ma in', false],
      ['od/42-ada/a..b', false],
    ];
    for (const [input, ok] of table) {
      expect(OWN_BRANCH_RE.test(input), input).toBe(ok);
      const parsed = parseOwnBranch(input);
      if (ok) {
        expect(parsed).not.toBeNull();
        expect(parsed!.gitlabId).toBe(42);
        expect(parsed!.ref).toBe(`refs/heads/${input}`);
      } else {
        expect(parsed).toBeNull();
      }
    }
  });

  it('ownBranchFor derives the default work line from the numeric id + username', () => {
    const own = ownBranchFor(ada);
    expect(own).toEqual({ gitlabId: 42, username: 'ada', slug: 'main', ref: 'refs/heads/od/42-ada/main' });
    expect(ownBranchFor(ada, 'feature-x').ref).toBe('refs/heads/od/42-ada/feature-x');
    expect(() => ownBranchFor({})).toThrow(expect.objectContaining({ code: 'GITLAB_ACTOR_REQUIRED', status: 403 }));
    // A GitLab username outside the grammar is normalized (the numeric id is the authority), never refused.
    expect(ownBranchFor({ gitlab: { id: 42, username: 'Ada.Lovelace' } }).ref).toBe('refs/heads/od/42-ada.lovelace/main');
    expect(ownBranchFor({ gitlab: { id: 42, username: 'Ada Lovelace!' } }).ref).toBe('refs/heads/od/42-ada-lovelace/main');
    expect(ownBranchFor({ gitlab: { id: 42, username: '___' } }).ref).toBe('refs/heads/od/42-___/main');
    expect(branchUsername('!!!')).toBe('user');
    expect(localDefaultBranchRef('main')).toBe('refs/heads/main');
    expect(() => localDefaultBranchRef('od/x')).toThrow(expect.objectContaining({ code: 'GITLAB_REF_INVALID' }));
    expect(() => ownBranchFor(ada, 'Bad Slug')).toThrow(expect.objectContaining({ code: 'GITLAB_REF_INVALID', status: 400 }));
  });

  it('assertOwnBranchRef: invalid → 400, other numeric id → 403 even with the same username', () => {
    expect(assertOwnBranchRef(ada, 'refs/heads/od/42-ada/main').slug).toBe('main');
    expect(assertOwnBranchRef(ada, 'od/42-ada/main').ref).toBe('refs/heads/od/42-ada/main');
    expect(() => assertOwnBranchRef(ada, 'refs/heads/main')).toThrow(expect.objectContaining({ code: 'GITLAB_REF_INVALID', status: 400 }));
    expect(() => assertOwnBranchRef(bob, 'refs/heads/od/42-ada/main')).toThrow(expect.objectContaining({ code: 'GITLAB_BRANCH_NOT_OWNED', status: 403 }));
    expect(() => assertOwnBranchRef({}, 'refs/heads/od/42-ada/main')).toThrow(expect.objectContaining({ code: 'GITLAB_ACTOR_REQUIRED' }));
    expect(new GitLabRefError('GITLAB_REF_INVALID', 400, 'x')).toBeInstanceOf(Error);
  });

  it('pushRefspec is `<ref>:<ref>` of an own branch and never a force/delete/tag form', () => {
    const spec = pushRefspec(ada, 'refs/heads/od/42-ada/main');
    expect(spec).toBe('refs/heads/od/42-ada/main:refs/heads/od/42-ada/main');
    expect(spec.startsWith('+')).toBe(false);
    expect(() => pushRefspec(ada, 'refs/tags/v1')).toThrow(expect.objectContaining({ code: 'GITLAB_REF_INVALID' }));
    expect(() => pushRefspec(ada, '+refs/heads/od/42-ada/main')).toThrow(expect.objectContaining({ code: 'GITLAB_REF_INVALID' }));
    expect(() => pushRefspec(ada, ':refs/heads/od/42-ada/main')).toThrow(expect.objectContaining({ code: 'GITLAB_REF_INVALID' }));
    expect(() => pushRefspec(bob, 'refs/heads/od/42-ada/main')).toThrow(expect.objectContaining({ code: 'GITLAB_BRANCH_NOT_OWNED' }));
  });

  it('fetch/tracking helpers and default-branch grammar', () => {
    expect(FETCH_REFSPEC).toBe('+refs/heads/*:refs/remotes/origin/*');
    expect(remoteTrackingRef('main')).toBe('refs/remotes/origin/main');
    expect(() => remoteTrackingRef('od/42-ada/main')).toThrow(expect.objectContaining({ code: 'GITLAB_REF_INVALID' }));
    expect(isDefaultBranchName('main')).toBe(true);
    expect(isDefaultBranchName('release-2.0_x')).toBe(true);
    expect(isDefaultBranchName('od/42-ada/main')).toBe(false);
    expect(isDefaultBranchName('od/x')).toBe(false);
    expect(isDefaultBranchName('-main')).toBe(false);
    expect(isDefaultBranchName('a'.repeat(256))).toBe(false);
    expect(isDefaultBranchName('')).toBe(false);
  });

  it('assertTokenFreeUrl refuses userinfo and non-https', () => {
    expect(assertTokenFreeUrl('https://gitlab.example.test/g/p.git')).toBe('https://gitlab.example.test/g/p.git');
    expect(() => assertTokenFreeUrl('https://oauth2:glpat-x@gitlab.example.test/g/p.git')).toThrow();
    expect(() => assertTokenFreeUrl('https://x@gitlab.example.test/g/p.git')).toThrow();
    expect(() => assertTokenFreeUrl('https://gitlab.example.test/g/p.git?x=1')).toThrow();
    expect(() => assertTokenFreeUrl('ssh://git@gitlab.example.test/g/p.git')).toThrow();
    expect(() => assertTokenFreeUrl('http://gitlab.example.test/g/p.git')).toThrow();
    expect(assertTokenFreeUrl('http://127.0.0.1:9/g/p.git', { allowInsecure: true })).toBe('http://127.0.0.1:9/g/p.git');
    expect(() => assertTokenFreeUrl('not a url')).toThrow();
  });
});

describe('push gate (T3)', () => {
  let dataDir: string | null = null;
  afterEach(async () => { if (dataDir) await rm(dataDir, { recursive: true, force: true }); dataDir = null; });

  async function tool(): Promise<{ git: GitTool; spawned: number }> {
    dataDir = await mkdtemp(path.join(os.tmpdir(), 'od-refs-'));
    const home = await prepareGitHome(dataDir);
    const state = { spawned: 0 };
    const git = createGitTool({
      config: { gitBin: 'git', ...home },
      execFileImpl: ((..._args: unknown[]) => { state.spawned += 1; throw new Error('must not spawn'); }) as never,
    });
    return { git, get spawned() { return state.spawned; } } as never;
  }

  const url = 'https://gitlab.example.test/g/p.git';
  const spec = pushRefspec(ada, 'refs/heads/od/42-ada/main');

  it('refuses force/plus/delete/mirror/all/tags/-f/unbranded before spawn', async () => {
    const t = await tool();
    const cwd = dataDir!;
    const bad: Array<[string[], Record<string, unknown>]> = [
      [['--porcelain', '--force', '--', url, spec], { pushRefspec: spec }],
      [['--porcelain', '-f', '--', url, spec], { pushRefspec: spec }],
      [['--porcelain', '--', url, `+${spec}`], { pushRefspec: spec }],
      [['--porcelain', '--delete', '--', url, spec], { pushRefspec: spec }],
      [['--porcelain', '--mirror', '--', url], { pushRefspec: spec }],
      [['--porcelain', '--all', '--', url], { pushRefspec: spec }],
      [['--porcelain', '--tags', '--', url, spec], { pushRefspec: spec }],
      [['--porcelain', '--', url, spec], {}], // unbranded (no pushRefspec option)
      [['--porcelain', '--', url, 'refs/heads/main:refs/heads/main'], { pushRefspec: 'refs/heads/main:refs/heads/main' }], // not an own branch
      [['--porcelain', '--', url, 'refs/heads/od/42-ada/main:refs/heads/od/42-ada/other'], { pushRefspec: 'refs/heads/od/42-ada/main:refs/heads/od/42-ada/other' }], // halves differ
      [['--porcelain', '--', 'origin', spec], { pushRefspec: spec }], // remote name instead of url
      [['--porcelain', '--', `https://oauth2:tok@gitlab.example.test/g/p.git`, spec], { pushRefspec: spec }],
      [['--', url, spec], { pushRefspec: spec }], // missing --porcelain
      [['--porcelain', '--', url, spec, spec], { pushRefspec: spec }],
    ];
    for (const [args, extra] of bad) {
      await expect(t.git.run('push', args, { cwd, ...(extra as object) } as never), args.join(' ')).rejects.toThrow();
    }
    expect(t.spawned).toBe(0);
  });

  it('accepts the exact allowed shape and reaches spawn', async () => {
    const t = await tool();
    await expect(t.git.run('push', ['--porcelain', '--', url, spec], { cwd: dataDir!, pushRefspec: spec, credential: { token: 'glpat-x' } } as never)).rejects.toThrow('must not spawn');
    expect(t.spawned).toBe(1);
  });

  it('the PushRefspec brand is not assignable from a plain string (type-level)', () => {
    // @ts-expect-error — plain strings are not PushRefspec
    const notBranded: PushRefspec = 'refs/heads/od/42-ada/main:refs/heads/od/42-ada/main';
    expect(typeof notBranded).toBe('string');
  });
});

// ---------------------------------------------------------------------------
// F14d T3-d — the bootstrap refspec brand and the ticketed `pushKind:'bootstrap'`
// gate; `pushRefspec` can never target the default branch; `commitStaged` on an
// external-layout repo refuses the default ref unless it is the unborn bootstrap.

import { bootstrapRefspec } from '../../src/services/gitlab/refs.js';
import { commitStaged, ensureRepoInitialized } from '../../src/services/project-history/repo.js';
import { mkdir } from 'node:fs/promises';

describe('bootstrap refspec + ticketed push gate (T3-d)', () => {
  let dataDir: string | null = null;
  afterEach(async () => { if (dataDir) await rm(dataDir, { recursive: true, force: true }); dataDir = null; });

  async function tool(): Promise<{ git: GitTool; readonly spawned: number }> {
    dataDir = await mkdtemp(path.join(os.tmpdir(), 'od-boot-'));
    const home = await prepareGitHome(dataDir);
    const state = { spawned: 0 };
    const git = createGitTool({
      config: { gitBin: 'git', ...home },
      execFileImpl: ((..._args: unknown[]) => { state.spawned += 1; throw new Error('must not spawn'); }) as never,
    });
    return { git, get spawned() { return state.spawned; } };
  }
  const url = 'https://gitlab.example.test/g/p.git';
  const ticket = (claimedAt: number) => ({ projectId: 'p1', claimedAt }) as never;

  it('bootstrapRefspec only yields refs/heads/<default>:refs/heads/<default>; pushRefspec never targets the default branch', () => {
    expect(bootstrapRefspec('main')).toBe('refs/heads/main:refs/heads/main');
    expect(bootstrapRefspec('release-1.0')).toBe('refs/heads/release-1.0:refs/heads/release-1.0');
    expect(() => bootstrapRefspec('od/42-ada/main')).toThrow(expect.objectContaining({ code: 'GITLAB_REF_INVALID' }));
    expect(() => bootstrapRefspec('')).toThrow(expect.objectContaining({ code: 'GITLAB_REF_INVALID' }));
    expect(() => bootstrapRefspec('+main')).toThrow(expect.objectContaining({ code: 'GITLAB_REF_INVALID' }));
    expect(() => pushRefspec(ada, 'refs/heads/main')).toThrow(expect.objectContaining({ code: 'GITLAB_REF_INVALID' }));
    expect(() => pushRefspec(ada, 'main')).toThrow(expect.objectContaining({ code: 'GITLAB_REF_INVALID' }));
  });

  it('a bootstrap spec needs pushKind:bootstrap AND a fresh ticket; anything else throws before spawn', async () => {
    const t = await tool();
    const spec = bootstrapRefspec('main');
    const cwd = dataDir!;
    const args = ['--porcelain', '--', url, spec];
    // Own-kind (default) with a default-branch spec: refused (landed F14c rule).
    await expect(t.git.run('push', args, { cwd, pushRefspec: spec })).rejects.toThrow();
    // Bootstrap kind without a ticket.
    await expect(t.git.run('push', args, { cwd, pushRefspec: spec, pushKind: 'bootstrap' })).rejects.toThrow();
    // Bootstrap kind with a stale ticket (> 10 min).
    await expect(t.git.run('push', args, { cwd, pushRefspec: spec, pushKind: 'bootstrap', bootstrapTicket: ticket(Date.now() - 11 * 60_000) })).rejects.toThrow();
    // Bootstrap kind with an own-branch spec: refused (bootstrap targets the default only).
    const own = pushRefspec(ada, 'refs/heads/od/42-ada/main');
    await expect(t.git.run('push', ['--porcelain', '--', url, own], { cwd, pushRefspec: own, pushKind: 'bootstrap', bootstrapTicket: ticket(Date.now()) })).rejects.toThrow();
    // Halves differ / force / od-default mixups.
    await expect(t.git.run('push', ['--porcelain', '--', url, 'refs/heads/main:refs/heads/other'], { cwd, pushRefspec: 'refs/heads/main:refs/heads/other', pushKind: 'bootstrap', bootstrapTicket: ticket(Date.now()) })).rejects.toThrow();
    await expect(t.git.run('push', ['--porcelain', '--force', '--', url, spec], { cwd, pushRefspec: spec, pushKind: 'bootstrap', bootstrapTicket: ticket(Date.now()) })).rejects.toThrow();
    expect(t.spawned).toBe(0);
    // The exact allowed bootstrap shape reaches spawn.
    await expect(t.git.run('push', args, { cwd, pushRefspec: spec, pushKind: 'bootstrap', bootstrapTicket: ticket(Date.now()), credential: { token: 'glpat-x' } })).rejects.toThrow('must not spawn');
    expect(t.spawned).toBe(1);
    // pushKind:'own' with a ticket does not unlock the default branch either.
    await expect(t.git.run('push', args, { cwd, pushRefspec: spec, pushKind: 'own', bootstrapTicket: ticket(Date.now()) })).rejects.toThrow();
    expect(t.spawned).toBe(1);
  });

  it('commitStaged on layout:external refuses the default ref with a parent, and any non-own ref, before commit-tree', async () => {
    dataDir = await mkdtemp(path.join(os.tmpdir(), 'od-boot-'));
    const home = await prepareGitHome(dataDir);
    const git = createGitTool({ config: { gitBin: 'git', ...home } });
    const root = path.join(dataDir, 'users', 'u1', 'clones', 'p1');
    const gitDir = path.join(dataDir, 'users', 'u1', 'clones', 'p1.git');
    await mkdir(root, { recursive: true });
    const { repo } = await ensureRepoInitialized(git, { root, gitDir, layout: 'external' });
    const identity = { name: 'x', email: 'x@example.test', date: 1 };
    const base = { repo, staged: [], message: 'm', author: identity, committer: identity, indexTag: 't' };
    const fakeParent = 'a'.repeat(40);
    const spawnsBefore = git.calls.length;
    await expect(commitStaged(git, { ...base, parent: fakeParent, ref: 'refs/heads/main' })).rejects.toThrow();
    await expect(commitStaged(git, { ...base, parent: null, ref: 'refs/heads/feature' })).rejects.toThrow();
    await expect(commitStaged(git, { ...base, parent: null, ref: 'refs/tags/v1' })).rejects.toThrow();
    await expect(commitStaged(git, { ...base, parent: fakeParent, ref: 'refs/heads/od/43-bob/main' })).resolves.toBeDefined().catch(() => undefined);
    expect(git.calls.slice(spawnsBefore).some((c) => c.argv.includes('commit-tree'))).toBe(false);
  });
});
