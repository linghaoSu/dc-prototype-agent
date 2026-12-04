// #27 G1 — the structural half of "read-only" (spec §1.3): the read seam's git
// tool cannot even name a write verb, and the read REST client cannot send
// anything but GET.

import { describe, expect, it } from 'vitest';

import { AGENT_READ_GIT_SUBCOMMANDS, createAgentReadGitTool } from '../../../src/services/gitlab/agent-read/git-tool.js';
import { createGitLabReadApi, createGitLabTransport } from '../../../src/services/gitlab/gitlab-api.js';
import { createGitTool, type GitSubcommand, type GitToolConfig } from '../../../src/services/project-history/git.js';

const config = { gitBin: 'git', gitHome: '/nonexistent', configGlobal: '/nonexistent/config', askpass: '/bin/false', askpassCredential: '/bin/false', noCredentials: true, hooksPath: '/nonexistent/hooks', caBundle: null, allowInsecureRemote: false } as unknown as GitToolConfig;

describe('createGitTool({ subcommands })', () => {
  it('refuses a verb outside GIT_SUBCOMMANDS or an empty list', () => {
    expect(() => createGitTool({ config, subcommands: ['init', 'clone' as GitSubcommand] })).toThrow(/subset of GIT_SUBCOMMANDS/u);
    expect(() => createGitTool({ config, subcommands: ['init', 'config' as GitSubcommand] })).toThrow(/not allowed: config/u);
    expect(() => createGitTool({ config, subcommands: [] })).toThrow(/non-empty/u);
  });

  it('a narrowed instance answers "not allowlisted" for everything else without spawning', async () => {
    let spawned = 0;
    const git = createGitTool({ config, subcommands: ['rev-parse'], execFileImpl: (() => { spawned += 1; throw new Error('spawned'); }) as never });
    for (const verb of ['push', 'tag', 'update-ref', 'fetch', 'pack-objects'] as GitSubcommand[]) {
      await expect(git.run(verb, [], { cwd: '/tmp' } as never)).rejects.toThrow(`git subcommand not allowlisted: ${verb}`);
    }
    expect(spawned).toBe(0);
  });
});

describe('agent read git tool', () => {
  it('is exactly the read verbs of the design', () => {
    expect([...AGENT_READ_GIT_SUBCOMMANDS].sort()).toEqual(['cat-file', 'fetch', 'init', 'ls-remote', 'ls-tree', 'rev-parse']);
  });

  it('refuses to be built with any write verb', () => {
    for (const verb of ['push', 'tag', 'update-ref', 'remote', 'commit-tree', 'unpack-objects'] as GitSubcommand[]) {
      expect(() => createAgentReadGitTool({ config, subcommands: [...AGENT_READ_GIT_SUBCOMMANDS, verb] }), verb).toThrow(/read seam/u);
    }
  });

  it('push / tag / update-ref / remote on the read seam instance are not allowlisted', async () => {
    const git = createAgentReadGitTool({ config, execFileImpl: (() => { throw new Error('spawned'); }) as never });
    for (const verb of ['push', 'tag', 'update-ref', 'remote'] as GitSubcommand[]) {
      await expect(git.run(verb, [], { cwd: '/tmp' } as never)).rejects.toThrow(`git subcommand not allowlisted: ${verb}`);
    }
  });
});

describe('GitLabReadApi is GET-only', () => {
  it('the read transport refuses a non-GET method before any request is sent', async () => {
    const methods: string[] = [];
    const transport = createGitLabTransport({ gitlabUrl: () => 'https://gitlab.example.test', fetchImpl: (async (_url: string, init: RequestInit) => { methods.push(String(init.method)); return new Response('{}'); }) as typeof fetch }, { getOnly: true, defaultTimeoutMs: 1000 });
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
      await expect(transport.call('tok', method, 'projects/1', {})).rejects.toThrow(/only GET/u);
    }
    expect(methods).toEqual([]);
  });

  it('every read client method sends GET', async () => {
    const seen: Array<{ method: string; url: string }> = [];
    const api = createGitLabReadApi({
      gitlabUrl: () => 'https://gitlab.example.test',
      fetchImpl: (async (url: string, init: RequestInit) => {
        seen.push({ method: String(init.method), url: String(url) });
        return new Response(url.toString().includes('/raw') ? 'x' : '[]', { status: 200 });
      }) as typeof fetch,
    });
    await api.project('t', 1);
    await api.searchProjects('t', 'x', 1, 20);
    await api.branch('t', 1, 'main');
    await api.tag('t', 1, 'v1');
    await api.commit('t', 1, 'abc1234');
    await api.branches('t', 1, '', 1, 20);
    await api.tags('t', 1, '', 1, 20);
    await api.tree('t', 1, 'a'.repeat(40), '', false, 1, 100);
    await api.rawFile('t', 1, 'a.txt', 'a'.repeat(40), 10);
    await api.issues('t', 1, {}, 1, 50);
    await api.issue('t', 1, 1);
    await api.issueNotes('t', 1, 1, 1, 100);
    await api.mergeRequestList('t', 1, {}, 1, 50);
    await api.mergeRequestDetail('t', 1, 1);
    await api.mergeRequestNotes('t', 1, 1, 1, 100);
    await api.mergeRequestDiffs('t', 1, 1, 1, 100);
    expect(seen).toHaveLength(16);
    expect(new Set(seen.map((s) => s.method))).toEqual(new Set(['GET']));
    for (const s of seen) expect(s.url.startsWith('https://gitlab.example.test/api/v4/projects')).toBe(true);
  });
});
