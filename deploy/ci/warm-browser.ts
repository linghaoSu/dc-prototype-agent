import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Launch the carrier browser once the way the daemon does, so Chromium's first
 * cold start (fontconfig cache, binary pages) is paid before timed tests run.
 * Never fails the job: the tests keep their own startup budget and error.
 */
export async function warmBrowser(executable: string | undefined, timeoutMs = 120_000): Promise<string> {
  if (!executable) return 'browser warm-up skipped: OD_BROWSER_EXECUTABLE_PATH is not set';
  const profile = mkdtempSync(join(tmpdir(), 'design-loom-browser-warmup-'));
  const started = Date.now();
  try {
    const ready = await new Promise<boolean>(resolvePromise => {
      const child = spawn(executable, [
        '--headless=new', '--remote-debugging-port=0', `--user-data-dir=${profile}`,
        '--no-first-run', '--no-default-browser-check', '--disable-background-networking',
        '--disable-component-update', '--disable-default-apps', '--disable-sync', 'about:blank',
      ], { stdio: ['ignore', 'pipe', 'pipe'], detached: process.platform !== 'win32', env: { ...process.env, XDG_CONFIG_HOME: profile, XDG_CACHE_HOME: profile } });
      let output = '';
      let settled = false;
      const finish = (value: boolean) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        child.once('close', () => resolvePromise(value));
        // Chromium forks zygote/renderer helpers that hold its stdio; stop the whole group.
        try {
          if (child.pid && process.platform !== 'win32') process.kill(-child.pid, 'SIGKILL');
          else child.kill('SIGKILL');
        } catch {
          // Already gone.
        }
        if (child.pid === undefined) resolvePromise(value);
      };
      const timer = setTimeout(() => finish(false), timeoutMs);
      const inspect = (chunk: Buffer) => {
        output = `${output}${String(chunk)}`.slice(-16_384);
        if (/DevTools listening on ws:\/\//.test(output)) finish(true);
      };
      child.stdout.on('data', inspect);
      child.stderr.on('data', inspect);
      child.once('error', () => finish(false));
      child.once('exit', () => finish(false));
    });
    const seconds = ((Date.now() - started) / 1000).toFixed(1);
    return ready ? `browser warm-up ready in ${seconds}s` : `browser warm-up did not reach CDP within ${seconds}s`;
  } finally {
    rmSync(profile, { recursive: true, force: true });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  console.log(await warmBrowser(process.env.OD_BROWSER_EXECUTABLE_PATH));
}
