// #27 G3 — the single-user read credential source (spec §4): the token comes
// from the user's own `glab` login or git credential helper on EVERY call
// (never cached, never written), and an unconfigured or logged-out source is
// GITLAB_READ_NOT_CONFIGURED. Real child processes against stub binaries.

import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import type { GitLabReadLocalConfig } from '@open-design/contracts';

import { createLocalGitLabReadCredentialSource } from '../../../src/services/gitlab/agent-read/local-credential.js';

const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function stubDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'od-g3-cred-'));
  dirs.push(dir);
  return dir;
}

/** A `glab` on PATH that logs its argv and prints the token in `$dir/token` (empty → no login). */
async function stubGlab(token: string): Promise<{ dir: string; calls: () => Promise<string[]> }> {
  const dir = await stubDir();
  await writeFile(path.join(dir, 'token'), token);
  const script = `#!/bin/sh\necho "$*" >> "${dir}/calls"\ncat "${dir}/token"\n`;
  await writeFile(path.join(dir, 'glab'), script);
  await chmod(path.join(dir, 'glab'), 0o755);
  return { dir, calls: async () => (await readFile(path.join(dir, 'calls'), 'utf8').catch(() => '')).split('\n').filter(Boolean) };
}

/** A `git` that answers `credential fill` from `$dir/reply`, logging argv, stdin and the prompt env. */
async function stubGit(reply: string, exitCode = 0): Promise<{ bin: string; dir: string; log: () => Promise<string> }> {
  const dir = await stubDir();
  await writeFile(path.join(dir, 'reply'), reply);
  const script = `#!/bin/sh\n{ echo "ARGV $*"; echo "PROMPT=$GIT_TERMINAL_PROMPT"; cat; echo "--"; } >> "${dir}/log"\ncat "${dir}/reply"\nexit ${exitCode}\n`;
  await writeFile(path.join(dir, 'git'), script);
  await chmod(path.join(dir, 'git'), 0o755);
  return { bin: path.join(dir, 'git'), dir, log: async () => readFile(path.join(dir, 'log'), 'utf8').catch(() => '') };
}

const glabConfig: GitLabReadLocalConfig = { url: 'https://gitlab.example.test', source: 'glab' };
const op = { operation: 'read' as const, verb: 'resolve' as const };

describe('LocalGitLabReadCredentialSource', () => {
  it('glab: execs glab for the configured host on every call (no cache) and hands the token to fn only', async () => {
    const glab = await stubGlab('glpat-local-SECRET-1\n');
    const source = createLocalGitLabReadCredentialSource({ config: () => glabConfig, env: () => ({ PATH: `${glab.dir}:${process.env.PATH}`, HOME: glab.dir }) });
    const seen: string[] = [];
    await source.withGitLabToken(null, op, async (lease) => { seen.push(lease.token); });
    await source.withGitLabToken(null, op, async (lease) => { seen.push(lease.token); });
    expect(seen).toEqual(['glpat-local-SECRET-1', 'glpat-local-SECRET-1']);
    // S3: one argv word per flag value, so a host can never be read as another flag.
    expect(await glab.calls()).toEqual(['config get token --host=gitlab.example.test', 'config get token --host=gitlab.example.test']);
    expect(JSON.stringify(source.configured())).not.toContain('SECRET');
  });

  it('glab: an instance on a port is tried as host:port, then as the bare hostname glab may key it by (S3)', async () => {
    const dir = await stubDir();
    await writeFile(path.join(dir, 'glab'), `#!/bin/sh\necho "$*" >> "${dir}/calls"\n[ "$4" = "--host=gitlab.example.test" ] && echo glpat-port-SECRET-4\nexit 0\n`);
    await chmod(path.join(dir, 'glab'), 0o755);
    const source = createLocalGitLabReadCredentialSource({ config: () => ({ url: 'https://gitlab.example.test:8443', source: 'glab' }), env: () => ({ PATH: `${dir}:${process.env.PATH}`, HOME: dir }) });
    const seen: string[] = [];
    await source.withGitLabToken(null, op, async (lease) => { seen.push(lease.token); });
    expect(seen).toEqual(['glpat-port-SECRET-4']);
    expect((await readFile(path.join(dir, 'calls'), 'utf8')).trim().split('\n')).toEqual(['config get token --host=gitlab.example.test:8443', 'config get token --host=gitlab.example.test']);
  });

  it('glab without a login for the host → GITLAB_READ_NOT_CONFIGURED, fn never runs', async () => {
    const glab = await stubGlab('');
    const source = createLocalGitLabReadCredentialSource({ config: () => glabConfig, env: () => ({ PATH: `${glab.dir}:${process.env.PATH}`, HOME: glab.dir }) });
    let ran = false;
    await expect(source.withGitLabToken(null, op, async () => { ran = true; })).rejects.toMatchObject({ code: 'GITLAB_READ_NOT_CONFIGURED', status: 409 });
    expect(ran).toBe(false);
  });

  it('glab missing from PATH → GITLAB_READ_NOT_CONFIGURED', async () => {
    const dir = await stubDir();
    const source = createLocalGitLabReadCredentialSource({ config: () => glabConfig, env: () => ({ PATH: dir, HOME: dir }) });
    await expect(source.withGitLabToken(null, op, async () => {})).rejects.toMatchObject({ code: 'GITLAB_READ_NOT_CONFIGURED' });
  });

  it('git-credential: `git credential fill` with protocol/host on stdin, prompts disabled, every call', async () => {
    const git = await stubGit('protocol=https\nhost=gitlab.example.test:8443\nusername=oauth2\npassword=glpat-helper-SECRET-2\n');
    const source = createLocalGitLabReadCredentialSource({
      config: () => ({ url: 'https://gitlab.example.test:8443/gitlab', source: 'git-credential' }),
      env: () => ({ PATH: process.env.PATH, HOME: git.dir }),
      gitBin: async () => git.bin,
    });
    const seen: string[] = [];
    await source.withGitLabToken(null, op, async (lease) => { seen.push(lease.token); });
    await source.withGitLabToken(null, op, async (lease) => { seen.push(lease.token); });
    expect(seen).toEqual(['glpat-helper-SECRET-2', 'glpat-helper-SECRET-2']);
    const log = await git.log();
    expect(log.match(/ARGV .*credential fill/gu)).toHaveLength(2);
    expect(log).toContain('PROMPT=0');
    expect(log).toContain('protocol=https\nhost=gitlab.example.test:8443\n');
    expect(log).not.toContain('SECRET');
  });

  it('git-credential with no helper answer (git exits non-zero) → GITLAB_READ_NOT_CONFIGURED', async () => {
    const git = await stubGit('', 128);
    const source = createLocalGitLabReadCredentialSource({ config: () => ({ url: 'https://gitlab.example.test', source: 'git-credential' }), env: () => ({ PATH: process.env.PATH, HOME: git.dir }), gitBin: async () => git.bin });
    await expect(source.withGitLabToken(null, op, async () => {})).rejects.toMatchObject({ code: 'GITLAB_READ_NOT_CONFIGURED' });
  });

  it('not configured → GITLAB_READ_NOT_CONFIGURED without spawning anything', async () => {
    const glab = await stubGlab('glpat-x');
    const source = createLocalGitLabReadCredentialSource({ config: () => null, env: () => ({ PATH: `${glab.dir}:${process.env.PATH}`, HOME: glab.dir }) });
    expect(source.configured()).toBeNull();
    await expect(source.withGitLabToken(null, op, async () => {})).rejects.toMatchObject({ code: 'GITLAB_READ_NOT_CONFIGURED' });
    expect(await glab.calls()).toEqual([]);
  });

  it('a token GitLab rejects (401) is not retried and reads as a sign-in problem, scrubbed', async () => {
    const glab = await stubGlab('glpat-expired-SECRET-3');
    const source = createLocalGitLabReadCredentialSource({ config: () => glabConfig, env: () => ({ PATH: `${glab.dir}:${process.env.PATH}`, HOME: glab.dir }) });
    const err = await source.withGitLabToken(null, op, async (_lease, retry) => { throw retry.rejected(); }).catch((e: unknown) => e as { code?: string; message?: string });
    expect(err).toMatchObject({ code: 'GITLAB_READ_NOT_CONFIGURED' });
    expect(String(err.message)).not.toContain('SECRET');
    expect(await glab.calls()).toHaveLength(1);
  });
});
