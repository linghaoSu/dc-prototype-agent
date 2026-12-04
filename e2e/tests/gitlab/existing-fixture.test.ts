import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { test, expect } from 'vitest';
import { startFakeGitLab } from '@/collab-hub-core/fake-gitlab';
import { e2eWorkspaceRoot } from '@/tools-dev/runtime';

const MEMBER = { memberId: 'existing-fixture', userId: 4501, username: 'ursula' };
const TOKEN = 'glpat-fixture-existing-1';

test('existing-repository fixture reads real Git objects and preserves provider permission/profile facts', async () => {
  const parent = join(e2eWorkspaceRoot(), '.tmp', 'e2e');
  await mkdir(parent, { recursive: true });
  const root = await mkdtemp(join(parent, 'existing-provider-'));
  const observed: Array<{ method: string; path: string }> = [];
  const fixture = await startFakeGitLab({ root, validTokens: (token) => token === TOKEN ? MEMBER : null, beforeRequest: (request) => { observed.push(request); } });
  let passed = false;
  try {
    fixture.addGroup({ id: 7500, fullPath: 'atlas', members: { 4501: 30 } });
    const compatible = await fixture.createProject({ pathWithNamespace: 'atlas/prototype', groupId: 7500, seed: { 'index.html': '<h1>Remote</h1>', 'assets/site.css': 'body{color:navy}' }, members: [{ memberId: MEMBER.memberId, accessLevel: 40 }] });
    const empty = await fixture.createProject({ pathWithNamespace: 'atlas/empty', groupId: 7500 });
    const personal = await fixture.createProject({ pathWithNamespace: 'ursula/ci-project', creatorUserId: 4501, seed: { 'index.html': 'personal' }, profile: { ci_config_path: 'ci/custom.yml' } });
    const read = async (suffix: string) => {
      const response = await fetch(`${fixture.url}/api/v4/${suffix}`, { headers: { authorization: `Bearer ${TOKEN}` } });
      expect(response.status).toBe(200);
      return response.json();
    };
    expect(await read('groups?min_access_level=30')).toEqual([expect.objectContaining({ id: 7500, full_path: 'atlas' })]);
    const first = await read('projects?min_access_level=40&per_page=1&page=1');
    expect(first).toEqual([expect.objectContaining({ id: compatible.id, namespace: { id: 7500, kind: 'group', full_path: 'atlas' }, merge_method: 'merge', squash_option: 'never', ci_config_path: null })]);
    expect(await read('projects?min_access_level=40&search=CI-PROJECT')).toEqual([expect.objectContaining({ id: personal.id, owner: { id: 4501 }, namespace: { id: 14501, kind: 'user', full_path: 'ursula' }, ci_config_path: 'ci/custom.yml' })]);
    expect(await read(`projects/${empty.id}`)).toMatchObject({ default_branch: null, empty_repo: true });
    expect(await read(`projects/${compatible.id}/members/all/${MEMBER.userId}`)).toEqual({ id: MEMBER.userId, username: MEMBER.username, access_level: 40 });
    const foreignMember = await fetch(`${fixture.url}/api/v4/projects/${compatible.id}/members/all/4502`, { headers: { authorization: `Bearer ${TOKEN}` } });
    expect(foreignMember.status).toBe(404);
    expect(await read(`projects/${compatible.id}/repository/branches/main`)).toMatchObject({ commit: { id: compatible.seedHead } });
    const tree = await read(`projects/${compatible.id}/repository/tree?ref=${compatible.seedHead}`) as Array<{ id: string; path: string }>;
    expect(tree.map((entry) => entry.path)).toEqual(['assets/site.css', 'index.html']);
    const blob = await read(`projects/${compatible.id}/repository/blobs/${tree.find((entry) => entry.path === 'index.html')!.id}`) as { encoding: string; content: string; size: number };
    expect(blob.encoding).toBe('base64');
    expect(Buffer.from(blob.content, 'base64').toString()).toBe('<h1>Remote</h1>');
    expect(blob.size).toBe(Buffer.byteLength('<h1>Remote</h1>'));
    const count = observed.length;
    const basic = `Basic ${Buffer.from(`oauth2:${TOKEN}`).toString('base64')}`;
    const gitRead = await fetch(`${fixture.url}/atlas/prototype.git/info/refs?service=git-upload-pack`, { headers: { authorization: basic } });
    expect(gitRead.status).toBe(200);
    await gitRead.arrayBuffer();
    expect(observed.slice(count)).toEqual([{ method: 'GET', path: '/atlas/prototype.git/info/refs' }]);
    const denied = await fetch(`${fixture.url}/atlas/prototype.git/info/refs?service=git-upload-pack`);
    expect(denied.status).toBe(401);
    expect(observed.length).toBe(count + 1);
    expect(observed.filter((request) => request.path === '/api/v4/projects').length).toBe(2);
    const beforeReceive = observed.length;
    const receive = await fetch(`${fixture.url}/atlas/prototype.git/git-receive-pack`, { method: 'POST', headers: { authorization: basic, 'content-type': 'application/x-git-receive-pack-request' }, body: '0000' });
    expect(receive.status).toBe(200);
    await receive.arrayBuffer();
    expect(observed.slice(beforeReceive)).toEqual([{ method: 'POST', path: '/atlas/prototype.git/git-receive-pack' }]);
    expect(await fixture.headOf('atlas/prototype', 'refs/heads/main')).toBe(compatible.seedHead);

    const advanced = await fixture.commitOnMain('atlas/prototype', { 'later.css': '.external{color:green}' });
    expect(advanced).toMatch(/^[0-9a-f]{40}$/u);
    expect(advanced).not.toBe(compatible.seedHead);
    expect(await fixture.headOf('atlas/prototype', 'refs/heads/main')).toBe(advanced);
    expect(execFileSync('git', ['merge-base', '--is-ancestor', compatible.seedHead!, advanced], { cwd: compatible.bareDir }).byteLength).toBe(0);
    expect(execFileSync('git', ['show', `${advanced}:later.css`], { cwd: compatible.bareDir, encoding: 'utf8' })).toBe('.external{color:green}');
    expect((await readdir(compatible.bareDir)).filter((name) => name.startsWith('.fixture-index-'))).toEqual([]);
    await expect(fixture.commitOnMain('atlas/prototype', { '../outside': 'refused' })).rejects.toThrow('invalid fixture file path');
    expect(await fixture.headOf('atlas/prototype', 'refs/heads/main')).toBe(advanced);
    passed = true;
  } finally {
    await fixture.close();
    if (passed) await rm(root, { recursive: true, force: true });
  }
});
