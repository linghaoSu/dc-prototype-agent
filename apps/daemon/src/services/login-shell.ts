import { execFile, type ExecFileOptions } from 'node:child_process';
import fs from 'node:fs';

export interface BufferedCommandResult {
  ok: boolean;
  code: string | number | null | undefined;
  stdout: string;
  stderr: string;
  error: Error | null;
}

export function execFileBuffered(
  command: string,
  args: readonly string[],
  opts: ExecFileOptions = {},
): Promise<BufferedCommandResult> {
  return new Promise((resolve) => {
    execFile(command, [...args], { timeout: 120_000, maxBuffer: 1024 * 1024, ...opts }, (error, stdout, stderr) => {
      resolve({
        ok: !error,
        code: error && 'code' in error ? error.code : undefined,
        stdout: String(stdout ?? '').trim(),
        stderr: String(stderr ?? '').trim(),
        error,
      });
    });
  });
}

function quotePosixShellArg(value: string | null | undefined): string {
  const text = String(value ?? '');
  return `'${text.replace(/'/g, `'\\''`)}'`;
}

function buildGhShellCommand(args: readonly string[]): string {
  return ['gh', ...args].map(quotePosixShellArg).join(' ');
}

function buildCommandShellCommand(command: string, args: readonly string[]): string {
  return [command, ...args].map(quotePosixShellArg).join(' ');
}

function buildLoginShellCommand(innerCommand: string): string {
  // Use a non-login shell and re-export PATH so test fakes and agent wrappers
  // remain visible; login shells often reset PATH from profile scripts.
  return `export PATH=${quotePosixShellArg(process.env.PATH)}; ${innerCommand}`;
}

const DEFAULT_LOGIN_SHELL = '/bin/zsh';
const POSIX_SHELL = '/bin/sh';

/**
 * The shell the wrappers below run under: the user's `$SHELL` when set, else
 * `/bin/zsh` where it exists (the macOS default), else `/bin/sh` — the one
 * POSIX shell every image has. A Linux container with `SHELL` unset and no
 * zsh used to make every wrapped command fail with ENOENT before it ran.
 */
export function resolveLoginShell(
  env: NodeJS.ProcessEnv = process.env,
  shellExists: (candidate: string) => boolean = (candidate) => fs.existsSync(candidate),
): string {
  const configured = env.SHELL?.trim();
  if (configured) return configured;
  return shellExists(DEFAULT_LOGIN_SHELL) ? DEFAULT_LOGIN_SHELL : POSIX_SHELL;
}

export interface LoginShellOptions {
  /** Test seam for `resolveLoginShell`'s existence check. */
  shellExists?: (candidate: string) => boolean;
}

export function execGhBuffered(
  args: readonly string[],
  opts: ExecFileOptions = {},
  shellOptions: LoginShellOptions = {},
): Promise<BufferedCommandResult> {
  if (process.platform === 'win32') return execFileBuffered('gh', args, opts);
  const shell = resolveLoginShell(process.env, shellOptions.shellExists);
  return execFileBuffered(shell, ['-c', buildLoginShellCommand(buildGhShellCommand(args))], {
    env: process.env,
    ...opts,
  });
}

export function execCommandViaLoginShell(
  command: string,
  args: readonly string[],
  opts: ExecFileOptions = {},
  shellOptions: LoginShellOptions = {},
): Promise<BufferedCommandResult> {
  if (process.platform === 'win32') return execFileBuffered(command, args, opts);
  const shell = resolveLoginShell(process.env, shellOptions.shellExists);
  return execFileBuffered(shell, ['-c', buildLoginShellCommand(buildCommandShellCommand(command, args))], {
    env: process.env,
    ...opts,
  });
}
