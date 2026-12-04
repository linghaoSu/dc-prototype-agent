/**
 * Per-user agent runtime homes (F11c §8, strict policy only).
 *
 * On a multi-user daemon every agent CLI writes its own state (`~/.claude.json`,
 * `~/.codex/`) under a directory
 * owned by the run actor, never under the daemon's HOME. The homes live under
 * the daemon data root passed in by the caller (`RUNTIME_DATA_DIR`, per the
 * AGENTS.md data-directory contract) — this module never reads
 * `process.env.OD_DATA_DIR` and never invents a second data root.
 *
 * `hubUserId` is a path segment, so it is validated against a strict grammar
 * before any filesystem call; a refused id surfaces as `RUN_ACTOR_REQUIRED`
 * (the actor is not usable), never as a partially created directory.
 *
 * Local (single-user) mode never calls this module. Cleanup / TTL is F13c.
 */
import { chmodSync, mkdirSync, statSync } from 'node:fs';
import path from 'node:path';

import { RunCredentialError } from './run-credentials-error.js';

export const HUB_USER_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

export interface UserRuntimeHomes {
  root: string;
  CLAUDE_CONFIG_DIR: string;
  CODEX_HOME: string;
  HOME: string;
}

export function isValidHubUserId(hubUserId: string): boolean {
  return typeof hubUserId === 'string' && HUB_USER_ID_PATTERN.test(hubUserId);
}

function assertHubUserId(hubUserId: string): void {
  if (!isValidHubUserId(hubUserId)) {
    throw new RunCredentialError('RUN_ACTOR_REQUIRED', 'run actor hubUserId is not a valid path segment', []);
  }
}

/** Pure path derivation: `<dataDir>/users/<hubUserId>/{claude,codex,home}`. */
export function userRuntimeHomes(dataDir: string, hubUserId: string): UserRuntimeHomes {
  assertHubUserId(hubUserId);
  const root = path.join(dataDir, 'users', hubUserId);
  return {
    root,
    CLAUDE_CONFIG_DIR: path.join(root, 'claude'),
    CODEX_HOME: path.join(root, 'codex'),
    HOME: path.join(root, 'home'),
  };
}

const ensured = new Set<string>();

/**
 * Create the homes (mode 0o700, recursive) once per process per user. A
 * pre-existing root with looser permissions is tightened. Filesystem errors
 * throw plain `Error`s (the run fails `AGENT_EXECUTION_FAILED`).
 */
export function ensureUserRuntimeHomes(dataDir: string, hubUserId: string): UserRuntimeHomes {
  const homes = userRuntimeHomes(dataDir, hubUserId);
  if (ensured.has(homes.root)) return homes;
  let rootExisted = false;
  try {
    rootExisted = statSync(homes.root).isDirectory();
  } catch {
    rootExisted = false;
  }
  for (const dir of [homes.root, homes.CLAUDE_CONFIG_DIR, homes.CODEX_HOME, homes.HOME]) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  if (rootExisted && process.platform !== 'win32') {
    const mode = statSync(homes.root).mode & 0o777;
    if (mode !== 0o700) chmodSync(homes.root, 0o700);
  }
  ensured.add(homes.root);
  return homes;
}

/**
 * Forget one user's once-per-process mark so the next `ensureUserRuntimeHomes`
 * recreates the trees. Called after an operator `purge` deleted them (F13c §5).
 */
export function forgetUserRuntimeHomes(dataDir: string, hubUserId: string): void {
  if (!isValidHubUserId(hubUserId)) return;
  ensured.delete(path.join(dataDir, 'users', hubUserId));
}

/** Test seam: forget the once-per-process set. */
export function __resetUserRuntimeHomesForTests(): void {
  ensured.clear();
}
