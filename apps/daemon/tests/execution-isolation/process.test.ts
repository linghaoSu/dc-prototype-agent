// F13c §3 / §11 — the `process` execution-isolation implementation must be
// today's spawn byte-for-byte: same option object, same ownership ternary,
// identity path/env mapping, and `process.kill(-pgid)` semantics lifted from
// runs.ts unchanged.
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  createExecutionIsolation,
  decodeOwnership,
  encodeOwnership,
  type IsolationSpawnOptions,
} from '../../src/services/execution-isolation/index.js';
import type { CommandInvocation } from '@open-design/platform';
import { PROCESS_HANDLE } from '../../src/services/execution-isolation/process.js';
import { sealRunActor } from '../../src/auth/principal.js';
import { __resetUserRuntimeHomesForTests } from '../../src/services/user-runtime-homes.js';
import { GITLAB_CLONE_LIMITS } from '@open-design/contracts';
import { materializeSnapshot } from '../../src/services/gitlab/agent-read/clone.js';
import { localSnapshot } from '../gitlab/agent-read/snapshot-fixture.js';

function fakeChild(pid: number | undefined) {
  const child = new EventEmitter() as EventEmitter & { pid: number | undefined; exitCode: null; signalCode: null; kill: () => boolean };
  child.pid = pid;
  child.exitCode = null;
  child.signalCode = null;
  child.kill = () => true;
  return child;
}

const baseDeps = {
  kind: 'process' as const,
  dataDir: '/data',
  projectsDir: '/data/projects',
  resourceDirs: {
    skills: '/r/skills', designSystems: '/r/ds', craft: '/r/craft', designTemplates: '/r/dt',
    userSkills: '/data/skills', userDesignSystems: '/data/design-systems', userDesignTemplates: '/data/design-templates', projectRoot: '/r',
  },
  odNextRunInputsRoot: '/data/od-next-run-inputs',
  uploadDir: '/data/uploads',
  daemonInstanceId: 'inst',
  db: null,
  env: {},
};

describe('process isolation (single-user unchanged)', () => {
  afterEach(() => vi.restoreAllMocks());

  it('spawn reproduces the historical server.ts option object exactly and the pgid ternary', async () => {
    const spawnImpl = vi.fn(() => fakeChild(4321) as any);
    const isolation = await createExecutionIsolation({ ...baseDeps, spawnImpl: spawnImpl as any });
    const handle = await isolation.prepare({ actor: null, projectId: null, projectDir: null, extraRoots: [], reason: 'run' });
    const env = { PATH: '/bin', OD_RUN: '1' };
    // The real `createCommandInvocation` result carries an explicit
    // `windowsVerbatimArguments: undefined` on POSIX; reproduce that shape
    // (the casts only satisfy exactOptionalPropertyTypes, the runtime object
    // is what the option-identity assertion below pins).
    const invocation = { command: '/usr/bin/claude', args: ['-p', 'hi'], windowsVerbatimArguments: undefined } as unknown as CommandInvocation;
    const result = isolation.spawn(handle, invocation, {
      runId: 'run-1', attempt: 0, env, cwd: '/proj', stdio: ['pipe', 'pipe', 'pipe'],
      windowsVerbatimArguments: undefined,
    } as unknown as IsolationSpawnOptions);
    expect(spawnImpl).toHaveBeenCalledTimes(1);
    const [command, args, options] = spawnImpl.mock.calls[0] as unknown as [string, string[], Record<string, unknown>];
    expect(command).toBe('/usr/bin/claude');
    expect(args).toEqual(['-p', 'hi']);
    // Byte-for-byte the literal that used to live inline at server.ts:15337.
    expect(options).toEqual({
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
      cwd: '/proj',
      shell: false,
      detached: process.platform !== 'win32',
      windowsVerbatimArguments: undefined,
    });
    expect(Object.keys(options)).toEqual(['env', 'stdio', 'cwd', 'shell', 'detached', 'windowsVerbatimArguments']);
    expect(result.subjectEnv).toBe(env);
    expect(result.ownership).toEqual({ kind: 'process', pgid: process.platform !== 'win32' ? 4321 : null });
    expect(encodeOwnership(result.ownership)).toBe(process.platform !== 'win32' ? 4321 : null);
  });

  it('hands a complete long prompt to the isolated process as file stdin before returning', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'od-process-stdin-'));
    try {
      const prompt = '完整提示🙂'.repeat(24_000) + '\nLATEST_REQUEST_SENTINEL';
      let received = '';
      const spawnImpl = vi.fn((_command: string, _args: string[], options: any) => {
        expect(typeof options.stdio[0]).toBe('number');
        received = fs.readFileSync(options.stdio[0], 'utf8');
        return fakeChild(4321) as any;
      });
      const isolation = await createExecutionIsolation({ ...baseDeps, dataDir, spawnImpl: spawnImpl as any });
      const result = isolation.spawn(PROCESS_HANDLE, { command: 'agent', args: [] }, {
        runId: 'long-prompt', attempt: 0, env: {}, cwd: dataDir,
        stdio: ['pipe', 'pipe', 'pipe'], stdinPrompt: prompt,
      });
      expect(Buffer.byteLength(prompt)).toBeGreaterThan(64 * 1024);
      expect(received).toBe(prompt);
      expect(result.promptDeliveredAtSpawn).toBe(true);
      expect(fs.readdirSync(path.join(dataDir, 'runs', 'long-prompt'))).toEqual([]);
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('a pid-less child yields a null pgid (the old ternary)', async () => {
    const isolation = await createExecutionIsolation({ ...baseDeps, spawnImpl: (() => fakeChild(undefined)) as any });
    const r = isolation.spawn(PROCESS_HANDLE, { command: 'x', args: [] }, { runId: 'r', attempt: 0, env: {}, cwd: '/', stdio: ['ignore', 'pipe', 'pipe'] });
    expect(r.ownership).toEqual({ kind: 'process', pgid: null });
  });

  it('prepare is a singleton handle with empty overrides; mapPath/mapEnv are identity; runTmpDir is a per-run dir under os.tmpdir()', async () => {
    const isolation = await createExecutionIsolation(baseDeps);
    const a = await isolation.prepare({ actor: null, projectId: 'p', projectDir: '/x', extraRoots: [], reason: 'run' });
    const b = await isolation.prepare({ actor: null, projectId: null, projectDir: null, extraRoots: [], reason: 'probe' });
    expect(a).toBe(b);
    expect(a).toMatchObject({ kind: 'process', subjectId: 'process', hubUserId: null, projectId: null, cacheScope: '', hostRoots: null });
    expect(a.envOverrides).toEqual({});
    expect(isolation.mapPath(a, '/etc/passwd')).toBe('/etc/passwd');
    const env = { A: '1' };
    expect(isolation.mapEnv(a, env)).toBe(env);
    const tmp = isolation.runTmpDir(a, 'run-1');
    expect(tmp).toEqual({ host: path.join(os.tmpdir(), 'od-run-run-1'), subject: path.join(os.tmpdir(), 'od-run-run-1') });
    await isolation.release(a, 'run-1');
    expect(await isolation.preflight()).toEqual({ warnings: [] });
    expect(await isolation.classifyExecExit({ kind: 'process', pgid: 1 }, { code: 125, signal: null, agentOutputBytes: 0 })).toBeNull();
  });

  it('F14g §5.3: with an actor, prepare hands back a per-user handle whose runTmpDir is users/<hub>/run-tmp/<runId> (0700, per run, removed by release); #27 G2: a no-actor run gets its own os.tmpdir()/od-run-<runId>, removed by release too', async () => {
    __resetUserRuntimeHomesForTests();
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'od-proc-'));
    try {
      const isolation = await createExecutionIsolation({ ...baseDeps, dataDir, projectsDir: path.join(dataDir, 'projects') });
      const alice = sealRunActor({ hubUserId: 'alice', hubUrl: 'h', username: 'alice', origin: 'principal', runtimeKey: 'k' });
      const bob = sealRunActor({ hubUserId: 'bob', hubUrl: 'h', username: 'bob', origin: 'principal', runtimeKey: 'k' });
      const ha = await isolation.prepare({ actor: alice, projectId: 'p', projectDir: '/x', extraRoots: [], reason: 'run' });
      const hb = await isolation.prepare({ actor: bob, projectId: 'p', projectDir: '/x', extraRoots: [], reason: 'run' });
      const none = await isolation.prepare({ actor: null, projectId: 'p', projectDir: '/x', extraRoots: [], reason: 'run' });
      expect(none).toBe(PROCESS_HANDLE);
      expect(ha).toMatchObject({ kind: 'process', subjectId: 'process', hubUserId: 'alice' });
      expect(await isolation.prepare({ actor: alice, projectId: 'q', projectDir: null, extraRoots: [], reason: 'probe' })).toBe(ha);
      const a1 = isolation.runTmpDir(ha, 'run-1');
      const a2 = isolation.runTmpDir(ha, 'run-2');
      const b1 = isolation.runTmpDir(hb, 'run-1');
      expect(a1.host).toBe(path.join(dataDir, 'users', 'alice', 'run-tmp', 'run-1'));
      expect(a1.subject).toBe(a1.host);
      expect(b1.host).toBe(path.join(dataDir, 'users', 'bob', 'run-tmp', 'run-1'));
      expect(new Set([a1.host, a2.host, b1.host]).size).toBe(3);
      expect(fs.statSync(a1.host).isDirectory()).toBe(true);
      if (process.platform !== 'win32') expect(fs.statSync(a1.host).mode & 0o777).toBe(0o700);
      // Idempotent; a symlink planted at the path is refused.
      expect(isolation.runTmpDir(ha, 'run-1').host).toBe(a1.host);
      fs.symlinkSync(os.tmpdir(), path.join(dataDir, 'users', 'alice', 'run-tmp', 'evil'));
      expect(() => isolation.runTmpDir(ha, 'evil')).toThrow(/plain directory/u);
      expect(() => isolation.runTmpDir(ha, '../escape')).toThrow();
      // release removes exactly that run's dir.
      fs.writeFileSync(path.join(a1.host, 'tree.txt'), 'x');
      await isolation.release(ha, 'run-1');
      expect(fs.existsSync(a1.host)).toBe(false);
      expect(fs.existsSync(a2.host)).toBe(true);
      await isolation.release(ha, 'run-1'); // idempotent
      // No-actor handle (single-user): a per-run dir under os.tmpdir(), never
      // os.tmpdir() itself, so a snapshot or scratch tree cannot outlive the run.
      const n1 = isolation.runTmpDir(none, 'run-1');
      const n2 = isolation.runTmpDir(none, 'run-2');
      expect(n1).toEqual({ host: path.join(os.tmpdir(), 'od-run-run-1'), subject: path.join(os.tmpdir(), 'od-run-run-1') });
      expect(n2.host).not.toBe(n1.host);
      if (process.platform !== 'win32') expect(fs.statSync(n1.host).mode & 0o777).toBe(0o700);
      fs.mkdirSync(path.join(n1.host, 'gitlab', 'snap'), { recursive: true });
      fs.writeFileSync(path.join(n1.host, 'gitlab', 'snap', 'a.txt'), 'x');
      fs.chmodSync(path.join(n1.host, 'gitlab', 'snap', 'a.txt'), 0o444);
      await isolation.release(none, 'run-1');
      expect(fs.existsSync(n1.host)).toBe(false);
      expect(fs.existsSync(n2.host)).toBe(true);
      expect(fs.existsSync(os.tmpdir())).toBe(true);
      await isolation.release(none, 'run-2');
      expect(() => isolation.runTmpDir(none, '../escape')).toThrow();
      // A pre-existing dir that is not private to the daemon is refused, never written into.
      if (process.platform !== 'win32') {
        const squat = path.join(os.tmpdir(), `od-run-squat-${process.pid}`);
        fs.mkdirSync(squat, { mode: 0o777 });
        fs.chmodSync(squat, 0o777);
        try {
          expect(() => isolation.runTmpDir(none, `squat-${process.pid}`)).toThrow(/not private/u);
        } finally {
          fs.rmSync(squat, { recursive: true, force: true });
        }
      }
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true });
      __resetUserRuntimeHomesForTests();
    }
  });

  it.skipIf(process.platform === 'win32')('signal/isAlive call process.kill(-pgid) with ESRCH → false and other errors → attempted', async () => {
    const isolation = await createExecutionIsolation(baseDeps);
    const kill = vi.spyOn(process, 'kill').mockImplementation(() => true);
    expect(await isolation.signal({ kind: 'process', pgid: 777 }, 'SIGTERM')).toBe(true);
    expect(kill).toHaveBeenCalledWith(-777, 'SIGTERM');
    expect(await isolation.isAlive({ kind: 'process', pgid: 777 })).toBe(true);
    expect(kill).toHaveBeenCalledWith(-777, 0);
    kill.mockImplementation(() => { throw Object.assign(new Error('gone'), { code: 'ESRCH' }); });
    expect(await isolation.signal({ kind: 'process', pgid: 777 }, 'SIGTERM')).toBe(false);
    expect(await isolation.isAlive({ kind: 'process', pgid: 777 })).toBe(false);
    expect(await isolation.waitForExit({ kind: 'process', pgid: 777 }, 50)).toBe(true);
    kill.mockImplementation(() => { throw Object.assign(new Error('nope'), { code: 'EPERM' }); });
    expect(await isolation.signal({ kind: 'process', pgid: 777 }, 'SIGKILL')).toBe(true);
    expect(await isolation.signal({ kind: 'process', pgid: null }, 'SIGKILL')).toBe(false);
  });

  it('ownership tokens round-trip and a Kubernetes token never decodes to a host pgid', () => {
    expect(decodeOwnership(12, 'process')).toEqual({ kind: 'process', pgid: 12 });
    expect(decodeOwnership(null, 'process')).toBeNull();
    const token = encodeOwnership({ kind: 'kubernetes', podUid: 'pod-1', subjectId: 'od-user-a', runId: 'r1', attempt: 2, pidFile: '/x' });
    expect(token).toBe('od-pod:od-user-a:pod-1:r1:2');
    expect(decodeOwnership(token, 'kubernetes')).toMatchObject({ kind: 'kubernetes', podUid: 'pod-1', subjectId: 'od-user-a', runId: 'r1', attempt: 2 });
    expect(decodeOwnership('garbage', 'kubernetes')).toBeNull();
    expect(decodeOwnership(1.5, 'process')).toBeNull();
    expect(decodeOwnership(12, 'kubernetes')).toBeNull();
    expect(decodeOwnership(token, 'process')).toBeNull();
    expect(decodeOwnership('od-exec:od-user-a:r1:2', 'kubernetes')).toBeNull();
  });

  it('#27 G2: a GitLab snapshot lands in the run scratch dir (per user with an actor, os.tmpdir()/od-run-<id> without) and release removes it', async () => {
    __resetUserRuntimeHomesForTests();
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'od-proc-g2-'));
    try {
      const isolation = await createExecutionIsolation({ ...baseDeps, dataDir, projectsDir: path.join(dataDir, 'projects') });
      const alice = sealRunActor({ hubUserId: 'alice', hubUrl: 'h', username: 'alice', origin: 'principal', runtimeKey: 'k' });
      for (const actor of [alice, null]) {
        const handle = await isolation.prepare({ actor, projectId: 'p', projectDir: '/x', extraRoots: [], reason: 'run' });
        const runId = `g2-${actor ? 'actor' : 'none'}-${process.pid}`;
        const scratch = isolation.runTmpDir(handle, runId);
        expect(scratch.host).toBe(actor ? path.join(dataDir, 'users', 'alice', 'run-tmp', runId) : path.join(os.tmpdir(), `od-run-${runId}`));
        const fixture = await localSnapshot();
        const made = await materializeSnapshot({ git: fixture.git, fetched: fixture.fetched, sha: fixture.sha, repositoryId: 7, subdir: null, scratch, limits: GITLAB_CLONE_LIMITS });
        expect(made.subjectPath).toBe(path.join(scratch.subject, 'gitlab', `7-${fixture.sha.slice(0, 12)}`));
        expect(fs.readFileSync(path.join(made.hostPath, 'src', 'App.tsx'), 'utf8')).toBe('export {};\n');
        expect(fs.existsSync(path.join(made.hostPath, '.git'))).toBe(false);
        expect(fs.existsSync(fixture.fetched.gitDir)).toBe(false);
        await isolation.release(handle, runId);
        expect(fs.existsSync(scratch.host)).toBe(false);
        fs.rmSync(fixture.root, { recursive: true, force: true });
      }
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true });
      __resetUserRuntimeHomesForTests();
    }
  });
});
