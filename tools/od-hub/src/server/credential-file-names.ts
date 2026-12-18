/**
 * F15 L4 — the fixed `(agent, fileKey)` allowlist for user login files. The
 * hub never learns an on-disk path: the daemon derives it from its own copy of
 * this table (`apps/daemon/src/services/login-files.ts`). Parity between the
 * two tables is asserted over the wire in e2e.
 */
export const CREDENTIAL_FILE_AGENTS = ['codex', 'claude', 'cursor-agent', 'antigravity'] as const;
export type CredentialFileAgent = (typeof CREDENTIAL_FILE_AGENTS)[number];
export type CredentialFileMethod = 'oauth_file' | 'config';
export type CredentialFileUpdatedBy = 'control' | 'run';
export type CredentialFileDisabledReason = 'owner_blocked' | 'owner_deleted' | 'unavailable';

export const CREDENTIAL_FILE_TABLE: ReadonlyArray<{ agent: CredentialFileAgent; fileKey: string; method: CredentialFileMethod }> = [
  { agent: 'codex', fileKey: 'auth.json', method: 'oauth_file' },
  { agent: 'claude', fileKey: '.credentials.json', method: 'oauth_file' },
  { agent: 'cursor-agent', fileKey: 'auth.json', method: 'oauth_file' },
  { agent: 'antigravity', fileKey: 'antigravity-oauth-token', method: 'oauth_file' },
];

/** Plaintext size cap (bytes, UTF-8). */
export const CREDENTIAL_FILE_MAX_BYTES = 65536;
/** Raw request body cap for the credential-file routes (G6): value + JSON envelope. */
export const CREDENTIAL_FILE_BODY_LIMIT = 96 * 1024;
/** Rows per user (G6). */
export const CREDENTIAL_FILE_MAX_ROWS = 8;

export const FILE_KEY_PATTERN = /^[A-Za-z0-9._-]{1,64}$/;

export function isCredentialFileAgent(raw: string): raw is CredentialFileAgent {
  return (CREDENTIAL_FILE_AGENTS as readonly string[]).includes(raw);
}

/** Grammar + table membership; returns the table row (with its canonical method) or null. */
export function lookupCredentialFile(agent: string, fileKey: string): { agent: CredentialFileAgent; fileKey: string; method: CredentialFileMethod } | null {
  if (!isCredentialFileAgent(agent)) return null;
  if (!FILE_KEY_PATTERN.test(fileKey) || fileKey === '.' || fileKey === '..' || fileKey.includes('/')) return null;
  return CREDENTIAL_FILE_TABLE.find((r) => r.agent === agent && r.fileKey === fileKey) ?? null;
}

/**
 * Value gate shared by PUT and write-back: a non-empty string, at most
 * CREDENTIAL_FILE_MAX_BYTES UTF-8 bytes, that `JSON.parse`s. The parsed value
 * is discarded (the hub never interprets a login).
 */
export type CredentialFileValueError = 'invalid_credential_file_value' | 'login_file_too_large' | 'login_file_not_json';
export function checkCredentialFileValue(v: unknown): { ok: true; bytes: number } | { ok: false; error: CredentialFileValueError } {
  if (typeof v !== 'string' || v.length === 0) return { ok: false, error: 'invalid_credential_file_value' };
  const bytes = Buffer.byteLength(v, 'utf8');
  if (bytes > CREDENTIAL_FILE_MAX_BYTES) return { ok: false, error: 'login_file_too_large' };
  try {
    JSON.parse(v);
  } catch {
    return { ok: false, error: 'login_file_not_json' };
  }
  return { ok: true, bytes };
}

/** GCM AAD context (G1): binds an envelope to its owner and pair. */
export function credentialFileContext(userId: string, agent: string, fileKey: string): Buffer {
  return Buffer.from(`ucf:${userId}:${agent}:${fileKey}`, 'utf8');
}
