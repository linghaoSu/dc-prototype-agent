import { EventEmitter } from 'node:events';
import type { ChildProcess } from 'node:child_process';
import { spawn } from 'node:child_process';
import * as platform from '@open-design/platform';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('node:child_process', () => ({ spawn: vi.fn() }));
import { browserStartupTimeoutMs, createBrowserSessionService } from '../src/browser-sessions.js';

const originalPlatform = process.platform;
const roots: string[] = [];
const ownedChildren: Array<{ child: ChildProcess; closed: Promise<void> }> = [];
const ownedWriterPids = new Set<number>();

afterEach(async () => {
  for (const pid of ownedWriterPids) { try { process.kill(pid, 'SIGKILL'); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error; } }
  ownedWriterPids.clear();
  for (const { child, closed } of ownedChildren.splice(0)) { if (child.exitCode == null && child.signalCode == null) child.kill('SIGKILL'); await closed; }
  vi.restoreAllMocks();
  Object.defineProperty(process, 'platform', { value: originalPlatform });
  vi.unstubAllEnvs();
  vi.resetAllMocks();
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function fakeChild(exitBeforeReady = false): ChildProcess {
  const child = new EventEmitter() as ChildProcess;
  Object.assign(child, { stdout: new PassThrough(), stderr: new PassThrough(), exitCode: null, signalCode: null });
  child.kill = vi.fn(() => {
    Object.assign(child, { exitCode: 0 });
    child.emit('exit', 0, null);
    child.emit('close', 0, null);
    return true;
  }) as ChildProcess['kill'];
  queueMicrotask(() => {
    if (exitBeforeReady) { Object.assign(child, { exitCode: 1 }); child.emit('exit', 1, null); child.emit('close', 1, null); }
    else child.stderr!.emit('data', 'DevTools listening on ws://127.0.0.1:9222/devtools/browser/fixture\n');
  });
  return child;
}

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'design-loom-browser-test-'));
  roots.push(root);
  const executable = path.join(root, 'chromium');
  fs.writeFileSync(executable, 'fixture');
  vi.stubEnv('OD_BROWSER_EXECUTABLE_PATH', executable);
  const profileRoot = path.join(root, 'resolved-runtime', 'browser-sessions');
  return { root, profileRoot };
}

function writerIsAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false; throw error; }
}

/** Real Node parent + profile writer model Chromium's child outliving its root. */
async function browserWithProfileWriter(startupFailure = false) {
  const { profileRoot } = fixture();
  const actual = await vi.importActual<typeof import('node:child_process')>('node:child_process');
  const writer = `const fs=require('node:fs'),path=require('node:path');const root=process.argv[1];
    process.on('SIGTERM',()=>{});fs.mkdirSync(path.join(root,'Default'),{recursive:true});
    fs.writeFileSync(path.join(root,'writer.pid'),String(process.pid));process.send('ready');
    setInterval(()=>{try{fs.appendFileSync(path.join(root,'Default','cache'),'x')}catch{}},10);`;
  const parent = `const {spawn}=require('node:child_process');const root=process.argv[1];
    const writer=spawn(process.execPath,['-e',${JSON.stringify(writer)},'--',root],{stdio:['ignore','inherit','inherit','ipc']});
    writer.once('message',()=>{writer.disconnect();process.stderr.write('profile-writer:'+writer.pid+'\\n');${startupFailure ? "process.exit(1)" : "process.stderr.write('DevTools listening on ws://127.0.0.1:9222/devtools/browser/fixture\\n')"}});
    process.on('SIGTERM',()=>process.exit(0));setInterval(()=>{},1000);`;
  let profileDir = '';
  let observedWriterPid: number | null = null;
  vi.mocked(spawn).mockImplementation((_executable, args, options) => {
    const profile = (args as string[]).find(value => value.startsWith('--user-data-dir='))!.slice('--user-data-dir='.length);
    profileDir = profile;
    const child = actual.spawn(process.execPath, ['-e', parent, '--', profile], options);
    child.stderr!.on('data', chunk => { const match = /profile-writer:(\d+)/u.exec(String(chunk)); if (match) { observedWriterPid = Number(match[1]); ownedWriterPids.add(observedWriterPid); } });
    ownedChildren.push({ child, closed: new Promise<void>(resolve => child.once('close', () => resolve())) });
    return child;
  });
  const service = createBrowserSessionService(profileRoot);
  return { service, profileRoot, async writerPid() {
    const pid = observedWriterPid ?? Number(fs.readFileSync(path.join(profileDir, 'writer.pid'), 'utf8'));ownedWriterPids.add(pid);
    return { pid, dir: profileDir };
  } };
}

describe('browser session profile ownership', () => {

  it.skipIf(originalPlatform === 'win32')('waits for the real profile writer before removing a closed browser profile', async () => {
    const { service, profileRoot, writerPid } = await browserWithProfileWriter();
    const session = await service.create();
    const { pid, dir } = await writerPid();
    const removalWhileWriterAlive: boolean[] = [];
    const originalRemove = fs.rmSync;
    vi.spyOn(fs, 'rmSync').mockImplementation((target, options) => {
      if (String(target) === dir) removalWhileWriterAlive.push(writerIsAlive(pid));
      return originalRemove(target, options);
    });
    await expect(service.close(session.id)).resolves.toBe(true);
    expect(removalWhileWriterAlive).toEqual([false]);
    expect(writerIsAlive(pid)).toBe(false);
    expect(fs.readdirSync(profileRoot)).toEqual([]);
    await expect(service.close(session.id)).resolves.toBe(false);
  });


  it.skipIf(originalPlatform === 'win32')('joins concurrent close and shutdown until the real writer and profile are gone', async () => {
    const { service, profileRoot, writerPid } = await browserWithProfileWriter();
    const session = await service.create();
    const { pid, dir } = await writerPid();
    const remove = vi.spyOn(fs, 'rmSync');
    const first = service.close(session.id);
    const second = service.close(session.id);
    let secondSettled = false;
    void second.then(() => { secondSettled = true; });
    await Promise.resolve();
    expect(secondSettled).toBe(false);
    await expect(Promise.all([first, second, service.shutdownActive()])).resolves.toEqual([true, true, undefined]);
    expect(remove.mock.calls.filter(([target]) => String(target) === dir)).toHaveLength(1);
    expect(writerIsAlive(pid)).toBe(false);
    expect(fs.readdirSync(profileRoot)).toEqual([]);
  });

  it.skipIf(originalPlatform === 'win32')('stops the real writer on startup failure before rejecting create', async () => {
    const { service, profileRoot, writerPid } = await browserWithProfileWriter(true);
    await expect(service.create()).rejects.toThrow('exited before CDP was ready');
    const { pid } = await writerPid();
    expect(writerIsAlive(pid)).toBe(false);
    expect(fs.readdirSync(profileRoot)).toEqual([]);
    await service.shutdownActive();
  });

  it.skipIf(originalPlatform === 'win32')('stops the real writer after a natural root exit before removing its profile', async () => {
    const { service, profileRoot, writerPid } = await browserWithProfileWriter();
    const session = await service.create();
    const { pid } = await writerPid();
    const child = ownedChildren.at(-1)!.child;
    await new Promise<void>(resolve => { child.once('exit', () => resolve()); child.kill('SIGTERM'); });
    await service.shutdownActive();
    expect(writerIsAlive(pid)).toBe(false);
    expect(fs.readdirSync(profileRoot)).toEqual([]);
    await expect(service.close(session.id)).resolves.toBe(false);
  });

  it('keeps a natural-exit cleanup failure observable without retrying deletion', async () => {
    const { profileRoot } = fixture();
    const child = fakeChild();
    vi.mocked(spawn).mockReturnValue(child);
    const service = createBrowserSessionService(profileRoot);
    const session = await service.create();
    const failure = Object.assign(new Error('profile cleanup denied'), { code: 'EACCES' });
    const remove = vi.spyOn(fs, 'rmSync').mockImplementation(() => { throw failure; });
    Object.assign(child, { exitCode: 0 });child.emit('exit', 0, null);child.emit('close', 0, null);
    await expect(service.close(session.id)).rejects.toBe(failure);
    await expect(service.shutdownActive()).rejects.toBe(failure);
    expect(remove).toHaveBeenCalledTimes(1);
    expect(fs.readdirSync(profileRoot)).toHaveLength(1);
  });

  it('keeps the profile when the owned POSIX group is not confirmed stopped', async () => {
    Object.defineProperty(process, 'platform', { value: 'linux' });
    const { profileRoot } = fixture();
    const child = fakeChild();Object.assign(child, { pid: 991 });
    vi.mocked(spawn).mockReturnValue(child);
    const terminate = vi.spyOn(platform, 'terminateProcessGroup').mockResolvedValue({ alreadyStopped: false, forced: true, survived: true });
    const service = createBrowserSessionService(profileRoot);
    const session = await service.create();
    await expect(service.close(session.id)).rejects.toThrow('process group did not stop');
    expect(terminate).toHaveBeenCalledWith(991, { termGraceMs: 2000, killGraceMs: 2000 });
    expect(fs.readdirSync(profileRoot)).toHaveLength(1);
    await expect(service.shutdownActive()).rejects.toThrow('process group did not stop');
    expect(terminate).toHaveBeenCalledTimes(1);
  });


  it('keeps the profile when child closure cannot be confirmed', async () => {
    Object.defineProperty(process, 'platform', { value: 'win32' });
    const { profileRoot } = fixture();
    const child = fakeChild();
    child.kill = vi.fn(() => { Object.assign(child, { exitCode: 0 }); child.emit('exit', 0, null); return true; }) as ChildProcess['kill'];
    vi.mocked(spawn).mockReturnValue(child);
    const service = createBrowserSessionService(profileRoot);
    const session = await service.create();
    await expect(service.close(session.id)).rejects.toThrow('did not close');
    expect(fs.readdirSync(profileRoot)).toHaveLength(1);
    await expect(service.shutdownActive()).rejects.toThrow('did not close');
    expect(child.kill).toHaveBeenCalledTimes(2);
  });

  it('keeps Windows on the existing child-only launch and shutdown path', async () => {
    Object.defineProperty(process, 'platform', { value: 'win32' });
    const { profileRoot } = fixture();
    const child = fakeChild();vi.mocked(spawn).mockReturnValue(child);
    const terminate = vi.spyOn(platform, 'terminateProcessGroup');
    const service = createBrowserSessionService(profileRoot);
    const session = await service.create();
    expect(vi.mocked(spawn).mock.calls[0]![2]).not.toHaveProperty('detached');
    await expect(service.close(session.id)).resolves.toBe(true);
    expect(child.kill).toHaveBeenCalledWith('SIGTERM');
    expect(terminate).not.toHaveBeenCalled();
    expect(fs.readdirSync(profileRoot)).toEqual([]);
  });

  it('requires an explicit absolute profile root', () => {
    expect(() => createBrowserSessionService('')).toThrow('profile root must be absolute');
    expect(() => createBrowserSessionService('relative/browser')).toThrow('profile root must be absolute');
    expect(spawn).not.toHaveBeenCalled();
  });

  it('keeps Linux profile/config/cache inside the supplied root and removes the unique session on close', async () => {
    Object.defineProperty(process, 'platform', { value: 'linux' });
    const { root, profileRoot } = fixture();
    vi.stubEnv('HOME', path.join(root, 'unwritable-home'));
    vi.stubEnv('OD_DATA_DIR', path.join(root, 'ambient-must-not-be-used'));
    vi.mocked(spawn).mockImplementation(() => fakeChild());
    const service = createBrowserSessionService(profileRoot);
    const session = await service.create();
    const [, args, options] = vi.mocked(spawn).mock.calls[0]!;
    const profileDir = options!.env!.XDG_CONFIG_HOME!;
    expect(path.dirname(profileDir)).toBe(profileRoot);
    expect(options!.env!.XDG_CACHE_HOME).toBe(profileDir);
    expect(options!.env!.HOME).toBe(path.join(root, 'unwritable-home'));
    expect(args).toContain(`--user-data-dir=${profileDir}`);
    expect(fs.existsSync(profileDir)).toBe(true);
    expect(fs.existsSync(path.join(root, 'ambient-must-not-be-used'))).toBe(false);
    await expect(service.close(session.id)).resolves.toBe(true);
    expect(fs.readdirSync(profileRoot)).toEqual([]);
  });

  it('cleans the owned profile after a browser exits before CDP is ready', async () => {
    const { profileRoot } = fixture();
    vi.mocked(spawn).mockImplementation(() => fakeChild(true));
    const service = createBrowserSessionService(profileRoot);
    await expect(service.create()).rejects.toThrow('exited before CDP was ready');
    expect(fs.readdirSync(profileRoot)).toEqual([]);
    await service.shutdownActive();
  });
});

describe('browser startup budget', () => {
  it('reads OD_BROWSER_STARTUP_TIMEOUT_MS and keeps the 15 s default for unset or invalid values', () => {
    expect(browserStartupTimeoutMs({})).toBe(15_000);
    expect(browserStartupTimeoutMs({ OD_BROWSER_STARTUP_TIMEOUT_MS: '30000' })).toBe(30_000);
    expect(browserStartupTimeoutMs({ OD_BROWSER_STARTUP_TIMEOUT_MS: ' 45000 ' })).toBe(45_000);
    for (const invalid of ['', '0', '-1', '1.5', '30s', 'NaN', '600001']) {
      expect(browserStartupTimeoutMs({ OD_BROWSER_STARTUP_TIMEOUT_MS: invalid })).toBe(15_000);
    }
  });

  it('waits for the configured budget before reporting the existing startup timeout', async () => {
    Object.defineProperty(process, 'platform', { value: 'win32' });
    const { profileRoot } = fixture();
    vi.stubEnv('OD_BROWSER_STARTUP_TIMEOUT_MS', '30000');
    const child = new EventEmitter() as ChildProcess;
    Object.assign(child, { stdout: new PassThrough(), stderr: new PassThrough(), exitCode: null, signalCode: null });
    child.kill = vi.fn(() => {
      Object.assign(child, { exitCode: 0 });
      child.emit('exit', 0, null);
      child.emit('close', 0, null);
      return true;
    }) as ChildProcess['kill'];
    vi.mocked(spawn).mockReturnValue(child);
    vi.useFakeTimers();
    try {
      const service = createBrowserSessionService(profileRoot);
      let settled = false;
      const created = service.create();
      created.then(() => { settled = true; }, () => { settled = true; });
      await vi.advanceTimersByTimeAsync(20_000);
      expect(settled).toBe(false);
      const rejection = expect(created).rejects.toThrow('system browser startup timed out');
      await vi.advanceTimersByTimeAsync(10_001);
      await rejection;
      expect(fs.readdirSync(profileRoot)).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });
});
