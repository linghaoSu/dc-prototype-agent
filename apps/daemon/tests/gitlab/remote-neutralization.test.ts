// T2-c / T2-d(seam half) / T2-g / T2-h — F14c §2: every remote argv carries the
// neutralization set, the CA bundle maps to `http.sslCAInfo` only, a credential
// on a non-remote verb throws before spawn, stderr is scrubbed and `cause`
// dropped, the credential askpass prints the token only from env, and a
// credentialed fetch never touches `credential.helper=store`.

import { execFile, execFileSync } from 'node:child_process';
import { chmod, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import {
  ASKPASS_CREDENTIAL_WINDOWS,
  GIT_ENV_ALLOWLIST,
  GitCommandError,
  mintOwnBranchCreateTicket,
  REMOTE_SUBCOMMANDS,
  createGitTool,
  prepareGitHome,
  remoteNeutralizationArgs,
  resolveCaBundle,
  type GitTool,
} from '../../src/services/project-history/git.js';
import { pushRefspec } from '../../src/services/gitlab/refs.js';
import { startFakeGitLabServer, type FakeGitLabServer } from './fake-gitlab-server.js';

const T = 'glpat-fake-mem-a-0001-SECRET-TAIL-abcdefgh';

function gitAvailable(): boolean {
  try { execFileSync('git', ['--version'], { stdio: 'ignore' }); return true; } catch { return false; }
}

function pairs(argv: string[]): string[] {
  const out: string[] = [];
  let i = 0;
  while (argv[i] === '-c') { out.push(argv[i + 1]!); i += 2; }
  return out;
}

const I2 = [
  'protocol.allow=never', 'protocol.https.allow=always', 'http.followRedirects=initial', 'credential.helper=',
  'push.default=nothing', 'fetch.prune=true', 'submodule.recurse=false', 'http.proxy=', 'http.sslVerify=true',
  'http.extraHeader=', 'core.askPass=', 'core.sshCommand=',
];

describe.skipIf(!gitAvailable())('remote neutralization (T2-c)', () => {
  let dataDir = '';
  const spawned: Array<{ argv: string[]; env: Record<string, string> }> = [];
  afterEach(async () => { if (dataDir) await rm(dataDir, { recursive: true, force: true }); dataDir = ''; spawned.length = 0; });

  async function tool(env: NodeJS.ProcessEnv = {}): Promise<{ git: GitTool; warnings: string[] }> {
    dataDir = await mkdtemp(path.join(os.tmpdir(), 'od-neut-'));
    const warnings: string[] = [];
    const home = await prepareGitHome(dataDir, { env, warn: (m) => warnings.push(m) });
    const git = createGitTool({
      config: { gitBin: 'git', ...home },
      execFileImpl: ((file: string, argv: string[], options: { env: Record<string, string> }, cb: (...a: unknown[]) => void) => {
        spawned.push({ argv: [...argv], env: { ...options.env } });
        return execFile(file, argv, options as never, cb as never);
      }) as never,
    });
    return { git, warnings };
  }

  it('own creation accepts only one minted fixed-absent ticket, while ordinary push still refuses every force flag', async () => {
    const { git } = await tool();
    await git.run('init', ['-q', '--', '.'], { cwd: dataDir });
    const ref = 'refs/heads/od/42-alice/association', spec = pushRefspec({ gitlab: { id: 42, username: 'alice' } }, ref);
    const url = 'https://127.0.0.1:9/team/repository.git';
    const ticket = mintOwnBranchCreateTicket(spec);
    const opts = { cwd: dataDir, credential: { token: T }, pushKind: 'own-create' as const, ownCreateTicket: ticket, pushRefspec: spec };
    const argv = ['--porcelain', `--force-with-lease=${ref}:`, '--', url, spec];
    const before = spawned.length;
    await expect(git.run('push', argv, { ...opts, ownCreateTicket: { ref, mintedAt: Date.now() } })).rejects.toThrow('unused server ticket');
    for (const bad of [
      ['--porcelain', `--force-with-lease=${ref}:${'a'.repeat(40)}`, '--', url, spec],
      ['--porcelain', '--force-with-lease', '--', url, spec],
      ['--porcelain', '--force', '--', url, spec],
      ['--porcelain', `--force-with-lease=${ref}:`, '--force', '--', url, spec],
      ['--porcelain', '--force-with-lease=refs/heads/main:', '--', url, spec],
      ['--porcelain', `--force-with-lease=${ref}:`, '--', url, `${ref}:refs/heads/main`],
    ]) await expect(git.run('push', bad, opts)).rejects.toThrow();
    await expect(git.run('push', argv, { ...opts, pushKind: 'own' })).rejects.toThrow();
    await expect(git.run('push', argv, { ...opts, pushKind: 'bootstrap' })).rejects.toThrow();
    expect(spawned).toHaveLength(before);
    // The allowed shape reaches the actual execFile boundary. The deliberate
    // closed port makes this independent of a remote fixture's push policy.
    await git.run('push', argv, { ...opts, timeoutMs: 1000 }).catch(() => undefined);
    expect(spawned).toHaveLength(before + 1); expect(spawned.at(-1)!.argv.slice(-6)).toEqual(['push', ...argv]);
    await expect(git.run('push', argv, opts)).rejects.toThrow('unused server ticket');
    expect(spawned).toHaveLength(before + 1);
  });

  it('graph transfer accepts only one resolved commit and a bounded stdin pack before any spawn', async () => {
    const { git } = await tool(); const before = spawned.length;
    await expect(git.run('pack-objects', ['--stdout', '--revs', '--all'], { cwd: dataDir, stdin: `${'a'.repeat(40)}\n` })).rejects.toThrow();
    await expect(git.run('pack-objects', ['--stdout', '--revs'], { cwd: dataDir, stdin: '--all\n' })).rejects.toThrow();
    await expect(git.run('unpack-objects', ['-r'], { cwd: dataDir, stdin: Buffer.from('not a pack') })).rejects.toThrow();
    await expect(git.run('unpack-objects', ['-r', '--strict'], { cwd: dataDir, stdin: Buffer.from('PACK') })).rejects.toThrow();
    expect(spawned).toHaveLength(before);
  });

  it('every remote argv carries the I2 pairs and never sslVerify=false', async () => {
    const { git } = await tool();
    const cwd = dataDir;
    await git.run('init', ['-q', '--', '.'], { cwd });
    const url = 'https://127.0.0.1:9/x/y.git';
    for (const sub of ['ls-remote', 'fetch', 'remote'] as const) {
      const args = sub === 'remote' ? ['add', 'origin', url] : ['--', url];
      await git.run(sub, args, { cwd, okExitCodes: [0, 128], timeoutMs: 15_000, ...(sub === 'remote' ? {} : { credential: { token: T } }) }).catch(() => undefined);
      const rec = spawned.at(-1)!;
      const p = pairs(rec.argv);
      for (const pair of I2) expect(p, `${sub} ${pair}`).toContain(pair);
      expect(p.some((x) => x === 'http.sslVerify=false')).toBe(false);
      expect(p.some((x) => x.startsWith('http.sslCAInfo='))).toBe(false);
      expect(p).toContain('http.lowSpeedLimit=1000');
      expect(REMOTE_SUBCOMMANDS.has(sub)).toBe(true);
    }
    // for-each-ref gets the set too; log does not.
    await git.run('for-each-ref', ['refs/heads/'], { cwd });
    expect(pairs(spawned.at(-1)!.argv)).toContain('protocol.allow=never');
    await git.run('rev-parse', ['--absolute-git-dir'], { cwd });
    expect(pairs(spawned.at(-1)!.argv)).not.toContain('protocol.allow=never');
    for (const rec of spawned) for (const key of Object.keys(rec.env)) expect(GIT_ENV_ALLOWLIST.has(key), key).toBe(true);
  });

  it('CA bundle: absolute existing file → sslCAInfo; relative/missing → warning + absent', async () => {
    const caFile = path.join(os.tmpdir(), `od-ca-${process.pid}.pem`);
    await writeFile(caFile, '-----BEGIN CERTIFICATE-----\n');
    try {
      const good = await tool({ OD_GITLAB_CA_BUNDLE: caFile });
      expect(good.git.config.caBundle).toBe(caFile);
      expect(remoteNeutralizationArgs(good.git.config)).toContain(`http.sslCAInfo=${caFile}`);
      expect(good.warnings).toEqual([]);
      await rm(dataDir, { recursive: true, force: true });
      const rel = await tool({ OD_GITLAB_CA_BUNDLE: 'relative/ca.pem' });
      expect(rel.git.config.caBundle).toBeNull();
      expect(rel.warnings.length).toBe(1);
      expect(remoteNeutralizationArgs(rel.git.config).some((a) => a.startsWith('http.sslCAInfo'))).toBe(false);
      const warnings: string[] = [];
      expect(await resolveCaBundle({ OD_GITLAB_CA_BUNDLE: path.join(os.tmpdir(), 'nope-missing.pem') }, (m) => warnings.push(m))).toBeNull();
      expect(warnings.length).toBe(1);
    } finally {
      await rm(caFile, { force: true });
    }
  });

  it('credential on a non-remote verb, GIT_DIR/OD_GIT_CREDENTIAL via opts.env, throw pre-spawn', async () => {
    const { git } = await tool();
    const cwd = dataDir;
    await expect(git.run('log', ['-1'], { cwd, credential: { token: T } })).rejects.toThrow(/credential/u);
    await expect(git.run('log', ['-1'], { cwd, env: { GIT_DIR: '/x' } })).rejects.toThrow(/GIT_DIR/u);
    await expect(git.run('log', ['-1'], { cwd, env: { OD_GIT_CREDENTIAL: T } })).rejects.toThrow(/OD_GIT_CREDENTIAL/u);
    await expect(git.run('fetch', ['--', 'https://x/y.git'], { cwd, env: { GIT_WORK_TREE: cwd } })).rejects.toThrow(/GIT_WORK_TREE/u);
    expect(spawned.length).toBe(0);
  });

  it('credential env only on remote verbs; call record redacted; gitDir sets GIT_DIR/GIT_WORK_TREE', async () => {
    const { git } = await tool();
    const root = path.join(dataDir, 'wt');
    const gitDir = path.join(dataDir, 'wt.git');
    await execFileSync('mkdir', ['-p', root]);
    await git.run('init', ['-q', '--separate-git-dir', gitDir, '--', '.'], { cwd: root });
    await rm(path.join(root, '.git'), { force: true });
    await git.run('ls-remote', ['--', 'https://127.0.0.1:9/x/y.git'], { cwd: root, gitDir, credential: { token: T }, okExitCodes: [0, 128], timeoutMs: 15_000 }).catch(() => undefined);
    const raw = spawned.at(-1)!;
    expect(raw.env.OD_GIT_CREDENTIAL).toBe(T);
    expect(raw.env.GIT_ASKPASS).toBe(git.config.askpassCredential);
    expect(raw.env.GIT_DIR).toBe(gitDir);
    expect(raw.env.GIT_WORK_TREE).toBe(root);
    expect(raw.argv.some((a) => a.includes(T) || a.includes(T.slice(-8)))).toBe(false);
    expect(pairs(raw.argv)).toContain(`safe.directory=${gitDir}`);
    const rec = git.calls.at(-1)!;
    expect(rec.hadCredential).toBe(true);
    expect(rec.env.OD_GIT_CREDENTIAL).toBe(`<redacted:${T.length}>`);
    expect(JSON.stringify(git.calls)).not.toContain(T);
    // non-credentialed call keeps the F13e exit-1 stub
    await git.run('rev-parse', ['--absolute-git-dir'], { cwd: root, gitDir });
    const plain = spawned.at(-1)!;
    expect(plain.env.GIT_ASKPASS).toBe(git.config.askpass);
    expect(plain.env.OD_GIT_CREDENTIAL).toBeUndefined();
    expect(git.calls.at(-1)!.hadCredential).toBe(false);
    for (const key of Object.keys(raw.env)) expect(/^GIT_TRACE|^GIT_CURL_VERBOSE/u.test(key)).toBe(false);
  });
});

describe.skipIf(!gitAvailable())('scrub + askpass + no credential store (T2-d seam, T2-g, T2-h)', () => {
  let dataDir = '';
  let gitlab: FakeGitLabServer | null = null;
  afterEach(async () => { await gitlab?.close(); gitlab = null; if (dataDir) await rm(dataDir, { recursive: true, force: true }); dataDir = ''; });

  it('askpass-credential.* and git-home are 0700; prints token only from env, oauth2 for the username prompt', async () => {
    dataDir = await mkdtemp(path.join(os.tmpdir(), 'od-askpass-'));
    const home = await prepareGitHome(dataDir);
    if (process.platform !== 'win32') {
      expect((await stat(home.gitHome)).mode & 0o777).toBe(0o700);
      expect((await stat(home.askpassCredential)).mode & 0o777).toBe(0o700);
      expect((await stat(home.noCredentials)).mode & 0o777).toBe(0o755);
      const run = (prompt: string, env: Record<string, string>) => execFileSync(home.askpassCredential, [prompt], { encoding: 'utf8', env: { PATH: process.env.PATH ?? '', ...env } });
      expect(run("Username for 'https://gitlab': ", { OD_GIT_CREDENTIAL: T })).toBe('oauth2\n');
      expect(run("Password for 'https://oauth2@gitlab': ", { OD_GIT_CREDENTIAL: T })).toBe(`${T}\n`);
      expect(run("Password for 'https://oauth2@gitlab': ", {})).toBe('\n');
      expect(() => execFileSync(home.noCredentials, ['Password: '], { stdio: 'ignore' })).toThrow();
    }
    // Windows shape (F7): no pipe, string-substitution test.
    expect(ASKPASS_CREDENTIAL_WINDOWS).not.toContain('|');
    expect(ASKPASS_CREDENTIAL_WINDOWS).toContain('%P:sername=%');
    expect(ASKPASS_CREDENTIAL_WINDOWS).toContain('%OD_GIT_CREDENTIAL%');
    // Exit-1 F13e stub is untouched.
    expect(await readFile(home.askpass, 'utf8')).toMatch(/exit/u);
  });

  it('remote failures carry scrubbed stderr and no cause; a credentialed fetch spawns no credential helper and writes no store', async () => {
    dataDir = await mkdtemp(path.join(os.tmpdir(), 'od-scrub-'));
    gitlab = await startFakeGitLabServer({ root: path.join(dataDir, 'gitlab'), validTokens: (t) => t === T });
    await gitlab.createProject({ pathWithNamespace: 'g/p', seed: { 'index.html': '<h1>hi</h1>' } });
    const home = await prepareGitHome(dataDir, { env: { OD_GITLAB_ALLOW_INSECURE_TEST: '1' }, warn: () => {} });
    // Hostile global store: a helper that would persist and a fake `git-credential-store` on PATH.
    const fakeBin = path.join(dataDir, 'bin');
    await execFileSync('mkdir', ['-p', fakeBin]);
    const helperLog = path.join(dataDir, 'helper.log');
    await writeFile(path.join(fakeBin, 'git-credential-store'), `#!/bin/sh\necho "$@" >> ${helperLog}\nexit 0\n`);
    await chmod(path.join(fakeBin, 'git-credential-store'), 0o755);
    const spawned: Array<{ argv: string[]; env: Record<string, string> }> = [];
    const git = createGitTool({
      config: { gitBin: 'git', ...home },
      execFileImpl: ((file: string, argv: string[], options: { env: Record<string, string> }, cb: (...a: unknown[]) => void) => {
        const env = { ...options.env, PATH: `${fakeBin}:${options.env.PATH ?? ''}` };
        spawned.push({ argv: [...argv], env });
        return execFile(file, argv, { ...options, env } as never, cb as never);
      }) as never,
    });
    const root = path.join(dataDir, 'wt');
    const gitDir = path.join(dataDir, 'wt.git');
    await execFileSync('mkdir', ['-p', root]);
    await git.run('init', ['-q', '--separate-git-dir', gitDir, '--', '.'], { cwd: root });
    await rm(path.join(root, '.git'), { force: true });
    const url = `${gitlab.url}/g/p.git`;
    const remote = { cwd: root, gitDir, credential: { token: T }, timeoutMs: 30_000 };
    const r = await git.run('ls-remote', ['--heads', '--', url], { ...remote });
    expect(r.stdout.toString()).toMatch(/refs\/heads\/main/u);
    expect(gitlab.requestLog.at(-1)!.token4).toBe(T.slice(0, 4));
    // Scrub: force an authentication failure through a hostile server echoing the header.
    gitlab.hostileStderrNext();
    let err: unknown = null;
    try {
      await git.run('ls-remote', ['--heads', '--', url], { ...remote });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(GitCommandError);
    const gce = err as GitCommandError;
    expect(gce.cause).toBeUndefined();
    expect(gce.message).not.toContain(T);
    expect(gce.message).not.toContain(T.slice(-8));
    expect(gce.stderr).not.toContain(T);
    expect(JSON.stringify({ ...gce, message: gce.message, stack: gce.stack })).not.toContain(T);
    // T2-h: no helper spawn, no store file.
    await expect(stat(helperLog)).rejects.toThrow();
    await expect(stat(path.join(home.gitHome, '.git-credentials'))).rejects.toThrow();
    for (const s of spawned) {
      expect(s.argv.some((a) => a.includes(T))).toBe(false);
      if (s.argv.includes('ls-remote')) expect(s.argv).toContain('credential.helper=');
    }
    expect(spawned.filter((s) => s.argv.includes('ls-remote')).length).toBe(2);
  });
});
