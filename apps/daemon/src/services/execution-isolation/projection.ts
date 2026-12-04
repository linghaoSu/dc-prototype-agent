/**
 * `OD_DATA_DIR` projection for isolated agent children (F13c §7).
 *
 * In `kubernetes` isolation the child must not see the daemon's
 * `RUNTIME_DATA_DIR` (SQLite, tokens, other users' homes). It receives instead
 * a read-only projection at `users/<hubUserId>/od-data` holding exactly:
 *
 * - `app-config.json` — `{installationId, telemetry}` and nothing else;
 * - `media-config.json` — the daemon's copy with every credential-shaped value
 *   replaced by `od:masked:<tail4>`;
 * - `skills`, `design-systems`, `design-templates` — symlinks to the
 *   user-installed resource roots (subject-side paths for Kubernetes).
 *
 * The directory is rewritten on every `prepare`; files are 0400. The deny-list
 * spec `tests/execution-isolation/projection.test.ts` pins the exact entry set,
 * and the AGENTS.md data-directory contract names this module as the only
 * writer.
 */
import fs from 'node:fs';
import path from 'node:path';

import { CREDENTIAL_ENV_NAMES, maskedCredentialPlaceholder } from '@open-design/contracts';

export const PROJECTION_ENTRIES = Object.freeze([
  'app-config.json',
  'media-config.json',
  'skills',
  'design-systems',
  'design-templates',
] as const);

export interface ProjectionInput {
  /** `RUNTIME_DATA_DIR/users/<hubUserId>/od-data` (host path) */
  targetDir: string;
  /** host `RUNTIME_DATA_DIR/app-config.json` contents, already parsed (or null) */
  appConfig: { installationId?: string | null; telemetry?: unknown } | null;
  /** host `media-config.json` raw JSON text (or null when absent) */
  mediaConfigText: string | null;
  /** link targets AS THE CHILD SEES THEM */
  links: { skills: string; designSystems: string; designTemplates: string };
}

const CREDENTIAL_KEY_RE = /(api[_-]?key|token|secret|password|credential|auth)/i;

function isCredentialKey(key: string): boolean {
  return CREDENTIAL_ENV_NAMES.has(key) || CREDENTIAL_KEY_RE.test(key);
}

/** Deep-mask credential-shaped string values. Pure. */
export function maskCredentialValues(value: unknown, keyHint = ''): unknown {
  if (typeof value === 'string') {
    return isCredentialKey(keyHint) && value.length > 0 ? maskedCredentialPlaceholder(value) : value;
  }
  if (Array.isArray(value)) return value.map((item) => maskCredentialValues(item, keyHint));
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) out[k] = maskCredentialValues(v, k);
    return out;
  }
  return value;
}

export function maskedMediaConfig(text: string | null): string | null {
  if (text === null) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    // An unparseable media config is not projected at all: better a child
    // without media config than one that reads raw bytes we could not mask.
    return null;
  }
  return JSON.stringify(maskCredentialValues(parsed), null, 2);
}

export function projectedAppConfig(appConfig: ProjectionInput['appConfig']): string {
  const out: Record<string, unknown> = {};
  if (typeof appConfig?.installationId === 'string' && appConfig.installationId) out.installationId = appConfig.installationId;
  if (appConfig?.telemetry !== undefined) out.telemetry = appConfig.telemetry;
  return JSON.stringify(out, null, 2);
}

function writeReadOnlyFile(filePath: string, contents: string): void {
  // No-follow: a child-planted symlink at the projection path must never
  // redirect this write. The directory is recreated fresh below, so O_EXCL
  // holds on a clean tree.
  const fd = fs.openSync(filePath, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o400);
  try {
    fs.writeSync(fd, contents, null, 'utf8');
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Rewrite the projection directory from scratch. The previous tree is
 * removed first so a stale or foreign entry can never survive a `prepare`.
 */
/**
 * Remove a projection directory written by `writeOdDataProjection`. The
 * directory is left `0500` on purpose, so a plain `rmSync` fails with
 * `ENOTEMPTY`/`EACCES`; re-open it first, then drop the tree. Used by the
 * rewrite path, by `release`/`destroy` in the impls, and by tests.
 */
export function removeOdDataProjection(targetDir: string): void {
  try {
    if (process.platform !== 'win32' && fs.lstatSync(targetDir).isDirectory()) fs.chmodSync(targetDir, 0o700);
  } catch {
    // rmSync reports the real failure below.
  }
  fs.rmSync(targetDir, { recursive: true, force: true });
}

export function writeOdDataProjection(input: ProjectionInput): void {
  const parent = path.dirname(input.targetDir);
  fs.mkdirSync(parent, { recursive: true, mode: 0o700 });
  const stat = (() => {
    try {
      return fs.lstatSync(input.targetDir);
    } catch {
      return null;
    }
  })();
  if (stat) {
    if (stat.isSymbolicLink()) fs.unlinkSync(input.targetDir);
    else removeOdDataProjection(input.targetDir);
  }
  fs.mkdirSync(input.targetDir, { mode: 0o700 });
  writeReadOnlyFile(path.join(input.targetDir, 'app-config.json'), projectedAppConfig(input.appConfig));
  const media = maskedMediaConfig(input.mediaConfigText);
  if (media !== null) writeReadOnlyFile(path.join(input.targetDir, 'media-config.json'), media);
  fs.symlinkSync(input.links.skills, path.join(input.targetDir, 'skills'));
  fs.symlinkSync(input.links.designSystems, path.join(input.targetDir, 'design-systems'));
  fs.symlinkSync(input.links.designTemplates, path.join(input.targetDir, 'design-templates'));
  // The directory itself is traversable-only for the subject uid (== daemon
  // uid by default); the ro bind mount / uid ownership does the rest.
  if (process.platform !== 'win32') fs.chmodSync(input.targetDir, 0o500);
}
