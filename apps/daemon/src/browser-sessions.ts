import { spawn, type ChildProcess } from 'node:child_process';
import { terminateProcessGroup } from '@open-design/platform';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const DEFAULT_STARTUP_TIMEOUT_MS = 15_000;
const MAX_STARTUP_TIMEOUT_MS = 600_000;
const SHUTDOWN_GRACE_MS = 2_000;

export interface BrowserSessionView {
  id: string;
  websocketUrl: string;
}

interface BrowserSession extends BrowserSessionView {
  child: ChildProcess;
  profileDir: string;
  closing: boolean;
  closed: boolean;
  childClosed: Promise<void>;
  cleanup: Promise<boolean> | null;
}

/**
 * Budget for a launched browser to print its CDP endpoint. Slow shared CI
 * hosts raise it through OD_BROWSER_STARTUP_TIMEOUT_MS; an unset, malformed or
 * out-of-range value keeps the 15 s default.
 */
export function browserStartupTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.OD_BROWSER_STARTUP_TIMEOUT_MS?.trim();
  if (!raw || !/^[0-9]+$/.test(raw)) return DEFAULT_STARTUP_TIMEOUT_MS;
  const value = Number(raw);
  return value > 0 && value <= MAX_STARTUP_TIMEOUT_MS ? value : DEFAULT_STARTUP_TIMEOUT_MS;
}

function firstExisting(candidates: Array<string | undefined>): string | null {
  return candidates.find((candidate): candidate is string => Boolean(candidate && fs.existsSync(candidate))) ?? null;
}

function executableFromPath(names: string[]): string | null {
  const pathValue = process.env.PATH || process.env.Path || '';
  const extensions = process.platform === 'win32'
    ? (process.env.PATHEXT || '.EXE;.CMD;.BAT').split(';')
    : [''];
  for (const directory of pathValue.split(path.delimiter).filter(Boolean)) {
    for (const name of names) {
      for (const extension of extensions) {
        const candidate = path.join(directory, `${name}${extension}`);
        if (fs.existsSync(candidate)) return candidate;
      }
    }
  }
  return null;
}

export function findBrowserExecutable(): string | null {
  const configured = process.env.OD_BROWSER_EXECUTABLE_PATH;
  if (configured) return fs.existsSync(configured) ? configured : null;
  if (process.platform === 'darwin') {
    return firstExisting([
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
      path.join(os.homedir(), 'Applications/Google Chrome.app/Contents/MacOS/Google Chrome'),
      path.join(os.homedir(), 'Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge'),
    ]);
  }
  if (process.platform === 'win32') {
    const roots = [
      process.env.PROGRAMFILES,
      process.env['PROGRAMFILES(X86)'],
      process.env.LOCALAPPDATA,
    ].filter((value): value is string => Boolean(value));
    return firstExisting(roots.flatMap((root) => [
      path.join(root, 'Google/Chrome/Application/chrome.exe'),
      path.join(root, 'Microsoft/Edge/Application/msedge.exe'),
      path.join(root, 'Chromium/Application/chrome.exe'),
    ]));
  }
  return executableFromPath([
    'google-chrome-stable',
    'google-chrome',
    'microsoft-edge-stable',
    'microsoft-edge',
    'chromium',
    'chromium-browser',
  ]);
}

async function waitForClose(session: BrowserSession, timeoutMs: number): Promise<boolean> {
  if (session.closed) return true;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([session.childClosed, new Promise<void>(resolve => { timer = setTimeout(resolve, timeoutMs); })]);
    return session.closed;
  } finally { clearTimeout(timer); }
}

async function stopBrowser(session: BrowserSession): Promise<void> {
  const child = session.child;
  if (process.platform !== 'win32' && child.pid != null) {
    // The POSIX spawn owns this detached group, including profile-writing children.
    const stopped = await terminateProcessGroup(child.pid, { termGraceMs: SHUTDOWN_GRACE_MS, killGraceMs: SHUTDOWN_GRACE_MS });
    if (stopped.survived) throw new Error('system browser process group did not stop');
  } else if (child.exitCode == null && child.signalCode == null) {
    child.kill('SIGTERM');
    if (!await waitForClose(session, SHUTDOWN_GRACE_MS)) child.kill('SIGKILL');
  }
  if (!await waitForClose(session, SHUTDOWN_GRACE_MS)) throw new Error('system browser did not close');
}

export function createBrowserSessionService(profileRoot: string) {
  if (!path.isAbsolute(profileRoot)) throw new Error('browser profile root must be absolute');
  const sessions = new Map<string, BrowserSession>();

  const close = async (id: string): Promise<boolean> => {
    const session = sessions.get(id);
    if (!session) return false;
    if (!session.cleanup) {
      session.closing = true;
      session.cleanup = (async () => {
        await stopBrowser(session);
        fs.rmSync(session.profileDir, { recursive: true, force: true });
        sessions.delete(id);
        return true;
      })();
    }
    return session.cleanup;
  };

  const create = async (): Promise<BrowserSessionView> => {
    const executablePath = findBrowserExecutable();
    if (!executablePath) {
      throw new Error(
        'No compatible Chrome, Edge, or Chromium executable is available. '
        + 'Install a system browser or set OD_BROWSER_EXECUTABLE_PATH.',
      );
    }
    const id = randomUUID();
    fs.mkdirSync(profileRoot, { recursive: true, mode: 0o700 });
    const profileDir = fs.mkdtempSync(path.join(profileRoot, 'session-'));
    const child = spawn(executablePath, [
      '--headless=new',
      '--remote-debugging-port=0',
      '--remote-allow-origins=*',
      `--user-data-dir=${profileDir}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-background-networking',
      '--disable-component-update',
      '--disable-default-apps',
      '--disable-sync',
      '--metrics-recording-only',
      'about:blank',
    ], {
      stdio: ['ignore', 'pipe', 'pipe'],
      ...(process.platform !== 'win32' ? { detached: true } : {}),
      // Container carriers may have no writable HOME. Chromium's crashpad
      // config and cache belong to this disposable browser profile too.
      ...(process.platform === 'linux' ? {
        env: { ...process.env, XDG_CONFIG_HOME: profileDir, XDG_CACHE_HOME: profileDir },
      } : {}),
    });

    const session: BrowserSession = {
      id, websocketUrl: '', child, profileDir, closing: false, closed: false,
      childClosed: Promise.resolve(), cleanup: null,
    };
    session.childClosed = new Promise<void>(resolve => child.once('close', () => {
      session.closed = true;
      resolve();
    }));
    sessions.set(id, session);
    child.once('exit', () => {
      if (!session.closing) {
        // Keep a failed cleanup in the map and its rejected promise observable
        // through close/shutdownActive, without an unhandled background rejection.
        void close(id).catch(() => undefined);
      }
    });

    let output = '';
    const startupTimeoutMs = browserStartupTimeoutMs();
    const websocketUrl = await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => finish(() => reject(new Error('system browser startup timed out'))), startupTimeoutMs);
      timer.unref?.();
      const finish = (callback: () => void) => {
        clearTimeout(timer);
        child.stdout?.off('data', inspect);
        child.stderr?.off('data', inspect);
        child.off('error', onError);
        child.off('exit', onExit);
        callback();
      };
      const inspect = (chunk: Buffer | string) => {
        output = `${output}${String(chunk)}`.slice(-16_384);
        const match = output.match(/DevTools listening on (ws:\/\/[^\s]+)/);
        const discoveredUrl = match?.[1];
        if (discoveredUrl) finish(() => resolve(discoveredUrl));
      };
      const onError = (error: Error) => finish(() => reject(error));
      const onExit = (code: number | null, signal: NodeJS.Signals | null) => finish(() => reject(
        new Error(`system browser exited before CDP was ready (code ${code}, signal ${signal})\n${output}`),
      ));
      child.stdout?.on('data', inspect);
      child.stderr?.on('data', inspect);
      child.once('error', onError);
      child.once('exit', onExit);
    }).catch(async (error) => {
      await close(id);
      throw error;
    });

    session.websocketUrl = websocketUrl;
    return { id, websocketUrl };
  };

  const shutdownActive = async (): Promise<void> => {
    await Promise.all([...sessions.keys()].map((id) => close(id)));
  };

  return { create, close, shutdownActive };
}

export type BrowserSessionService = ReturnType<typeof createBrowserSessionService>;
