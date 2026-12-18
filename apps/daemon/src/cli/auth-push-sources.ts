/**
 * `od auth push` — locate and read the user's LOCAL agent login files (F15 §4).
 *
 * This module runs on the user's own machine, never on the daemon. It is the
 * one place the laptop-side paths are spelled (guard G9 allowlists it next to
 * `services/login-files.ts`, which spells the daemon-side subject paths). It
 * reads bytes into memory, validates size + JSON-ness, and hands them to the
 * caller; it never writes a file, never logs a value, and never prints a
 * filesystem path that could point at a plaintext copy in an error copy
 * shown to the user (D4).
 */
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { HUB_CREDENTIAL_FILE_TABLE, LOGIN_FILE_MAX_BYTES, type HubCredentialFileAgent, type HubCredentialFileMethod } from '@open-design/contracts';

export interface LocalLoginSource {
  agent: HubCredentialFileAgent;
  fileKey: string;
  method: HubCredentialFileMethod;
  /** Candidate absolute paths, first hit wins. Empty for keychain-only sources. */
  candidates: string[];
  /** darwin only: the keychain export the user must opt into with `--from-keychain`. */
  keychain?: { service: string };
}

export interface PushEnv {
  platform: NodeJS.Platform;
  env: NodeJS.ProcessEnv;
  homedir: string;
}

export function defaultPushEnv(): PushEnv {
  return { platform: process.platform, env: process.env, homedir: os.homedir() };
}

export const CLAUDE_KEYCHAIN_SERVICE = 'Claude Code-credentials';

/** §2 "local source" column, per agent. */
export function localLoginSources(agent: HubCredentialFileAgent, p: PushEnv): LocalLoginSource[] {
  const home = p.homedir;
  const win = p.platform === 'win32';
  const xdgConfig = p.env.XDG_CONFIG_HOME?.trim() || path.join(home, '.config');
  const rows = HUB_CREDENTIAL_FILE_TABLE.filter((r) => r.agent === agent);
  return rows.map((row) => {
    if (agent === 'codex') {
      const codexHome = p.env.CODEX_HOME?.trim() || path.join(win ? (p.env.USERPROFILE?.trim() || home) : home, '.codex');
      return { ...row, candidates: [path.join(codexHome, 'auth.json')] };
    }
    if (agent === 'cursor-agent') {
      // Linux/WSL: the CLI's file store. macOS keeps the login in the keychain
      // unless the user ran it with AGENT_CLI_CREDENTIAL_STORE=file, which
      // writes ~/.cursor/auth.json instead (verified against CLI 2026.11.17).
      const candidates = p.platform === 'darwin'
        ? [path.join(home, '.cursor', 'auth.json')]
        : [path.join(xdgConfig, 'cursor', 'auth.json')];
      return { ...row, candidates };
    }
    if (agent === 'antigravity') {
      // Antigravity CLI (`agy`) writes `~/.gemini/antigravity-cli/antigravity-oauth-token`
      // when run with `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1`.
      return { ...row, candidates: [path.join(home, '.gemini', 'antigravity-cli', 'antigravity-oauth-token')] };
    }
    // claude
    const configDir = p.env.CLAUDE_CONFIG_DIR?.trim() || path.join(home, '.claude');
    const spec: LocalLoginSource = { ...row, candidates: [path.join(configDir, '.credentials.json')] };
    if (p.platform === 'darwin') spec.keychain = { service: CLAUDE_KEYCHAIN_SERVICE };
    return spec;
  });
}

export type ReadLocalLoginOutcome =
  | { kind: 'ok'; value: string; bytes: number }
  | { kind: 'missing' }
  | { kind: 'too_large'; bytes: number }
  | { kind: 'not_json' }
  | { kind: 'jsonc_hint' };

/** Read one candidate list into memory; the first existing path decides. */
export async function readLocalLogin(source: LocalLoginSource, override?: string): Promise<ReadLocalLoginOutcome> {
  const candidates = override ? [override] : source.candidates;
  for (const candidate of candidates) {
    let raw: Buffer;
    try {
      raw = await fs.readFile(candidate);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT' || (error as NodeJS.ErrnoException).code === 'ENOTDIR') continue;
      throw error;
    }
    return checkLoginBytes(raw);
  }
  if (!override && source.fileKey === 'opencode.json') {
    // A `.jsonc` sibling is the common reason the JSON file is absent.
    for (const candidate of source.candidates) {
      const jsonc = candidate.replace(/\.json$/, '.jsonc');
      try {
        await fs.access(jsonc);
        return { kind: 'jsonc_hint' };
      } catch {
        // keep looking
      }
    }
  }
  return { kind: 'missing' };
}

export function checkLoginBytes(raw: Buffer | string): ReadLocalLoginOutcome {
  const bytes = Buffer.isBuffer(raw) ? raw.length : Buffer.byteLength(raw, 'utf8');
  if (bytes === 0) return { kind: 'missing' };
  if (bytes > LOGIN_FILE_MAX_BYTES) return { kind: 'too_large', bytes };
  const value = Buffer.isBuffer(raw) ? raw.toString('utf8') : raw;
  try {
    JSON.parse(value);
  } catch {
    return { kind: 'not_json' };
  }
  return { kind: 'ok', value, bytes };
}

export type KeychainExec = (cmd: string, args: string[]) => Promise<{ stdout: string }>;

const defaultKeychainExec: KeychainExec = (cmd, args) => new Promise((resolve, reject) => {
  execFile(cmd, args, { encoding: 'utf8', maxBuffer: 1024 * 1024 }, (error, stdout) => {
    if (error) reject(error);
    else resolve({ stdout: String(stdout) });
  });
});

/**
 * D4/G8: export the Claude Code login from the macOS keychain IN MEMORY via
 * `security find-generic-password -s <service> -w` (no shell, nothing written).
 */
export async function readClaudeKeychain(exec: KeychainExec = defaultKeychainExec): Promise<ReadLocalLoginOutcome> {
  let stdout: string;
  try {
    ({ stdout } = await exec('security', ['find-generic-password', '-s', CLAUDE_KEYCHAIN_SERVICE, '-w']));
  } catch {
    return { kind: 'missing' };
  }
  return checkLoginBytes(stdout.replace(/\r?\n$/, ''));
}

export function formatKiB(bytes: number): string {
  return `${(bytes / 1024).toFixed(1)} KiB`;
}

/** sha256 hex tail, like the hub's `fingerprintTail`. */
export function fingerprintTailOf(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex').slice(-4);
}
