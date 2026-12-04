/**
 * Minimal secret store for provider secrets (P2), keyed by an opaque
 * `secretRef`.
 *
 * P1 owns the credential entity and the hub's encrypted secret storage; this
 * interface is the seam P2 reads through until that lands. A `secretRef`
 * minted here is what P1 stores on the credential row, so swapping the
 * implementation for the hub-backed one changes no caller.
 *
 * What is stored:
 * - `copilot-github-token`: the GitHub OAuth token from the device flow.
 * - `custom-provider`: `{ method, endpoint, apiKey }` as JSON.
 *
 * Values are never logged and never returned over HTTP. The file store keeps
 * one 0600 file per ref under a daemon-owned directory the caller derives from
 * `RUNTIME_DATA_DIR`; with a 32-byte key it encrypts with AES-256-GCM, the AAD
 * binding the blob to its own ref (a file copied under another ref fails).
 */
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { chmod, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

export type ProviderSecretKind = 'copilot-github-token' | 'custom-provider';

export interface StoredProviderSecret {
  kind: ProviderSecretKind;
  /** hubUserId of the person who created it; `null` on a single-user daemon. */
  owner: string | null;
  value: string;
  createdAt: number;
}

export interface SecretStore {
  put(input: { kind: ProviderSecretKind; owner: string | null; value: string }): Promise<string>;
  get(secretRef: string): Promise<StoredProviderSecret | null>;
  delete(secretRef: string): Promise<void>;
}

export const SECRET_REF_PATTERN = /^prs_[A-Za-z0-9_-]{32}$/u;

export function isSecretRef(value: unknown): value is string {
  return typeof value === 'string' && SECRET_REF_PATTERN.test(value);
}

export function mintSecretRef(): string {
  return `prs_${randomBytes(24).toString('base64url')}`;
}

/** sha256 prefix used for change detection only; not comparable across kinds. */
export function secretFingerprint(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex').slice(0, 16);
}

export function createMemorySecretStore(now: () => number = Date.now): SecretStore {
  const entries = new Map<string, StoredProviderSecret>();
  return {
    async put(input) {
      const ref = mintSecretRef();
      entries.set(ref, { ...input, createdAt: now() });
      return ref;
    },
    async get(ref) {
      if (!isSecretRef(ref)) return null;
      const entry = entries.get(ref);
      return entry ? { ...entry } : null;
    },
    async delete(ref) {
      entries.delete(ref);
    },
  };
}

const IV_BYTES = 12;
const TAG_BYTES = 16;

interface FileEnvelope {
  v: 1;
  kind: ProviderSecretKind;
  owner: string | null;
  createdAt: number;
  /** `aes-256-gcm:<keyId>` or `plain` (single-user, no key configured). */
  enc: string;
  data: string;
}

export interface FileSecretStoreOptions {
  /** Daemon-owned directory derived from RUNTIME_DATA_DIR by the caller. */
  dir: string;
  /** 32-byte key. Required unless `allowPlaintext` (single-user daemons only). */
  key?: Buffer | undefined;
  allowPlaintext?: boolean;
  now?: () => number;
}

export function createFileSecretStore(options: FileSecretStoreOptions): SecretStore {
  const { dir } = options;
  const now = options.now ?? Date.now;
  if (options.key && options.key.length !== 32) throw new Error('provider secret key must be 32 bytes');
  if (!options.key && !options.allowPlaintext) throw new Error('provider secret store needs an encryption key');
  const keyId = options.key ? `k_${createHash('sha256').update(options.key).digest('hex').slice(0, 12)}` : null;
  const fileFor = (ref: string): string => {
    if (!isSecretRef(ref)) throw new Error('invalid secret ref');
    return path.join(dir, `${ref}.json`);
  };
  const seal = (ref: string, plaintext: string): Pick<FileEnvelope, 'enc' | 'data'> => {
    if (!options.key) return { enc: 'plain', data: Buffer.from(plaintext, 'utf8').toString('base64') };
    const iv = randomBytes(IV_BYTES);
    const cipher = createCipheriv('aes-256-gcm', options.key, iv);
    cipher.setAAD(Buffer.from(`${keyId}:${ref}`, 'utf8'));
    const body = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
    return { enc: `aes-256-gcm:${keyId}`, data: Buffer.concat([iv, cipher.getAuthTag(), body]).toString('base64') };
  };
  const open = (ref: string, envelope: FileEnvelope): string => {
    const blob = Buffer.from(envelope.data, 'base64');
    if (envelope.enc === 'plain') {
      if (options.key) throw new Error('plaintext provider secret refused: store is keyed');
      return blob.toString('utf8');
    }
    if (!options.key || envelope.enc !== `aes-256-gcm:${keyId}` || blob.length < IV_BYTES + TAG_BYTES) {
      throw new Error('provider secret encrypted with an unknown key');
    }
    const decipher = createDecipheriv('aes-256-gcm', options.key, blob.subarray(0, IV_BYTES));
    decipher.setAAD(Buffer.from(`${keyId}:${ref}`, 'utf8'));
    decipher.setAuthTag(blob.subarray(IV_BYTES, IV_BYTES + TAG_BYTES));
    return Buffer.concat([decipher.update(blob.subarray(IV_BYTES + TAG_BYTES)), decipher.final()]).toString('utf8');
  };
  return {
    async put(input) {
      const ref = mintSecretRef();
      await mkdir(dir, { recursive: true, mode: 0o700 });
      await chmod(dir, 0o700).catch(() => undefined);
      const envelope: FileEnvelope = { v: 1, kind: input.kind, owner: input.owner, createdAt: now(), ...seal(ref, input.value) };
      const file = fileFor(ref);
      const tmp = `${file}.${randomBytes(6).toString('hex')}.tmp`;
      await writeFile(tmp, JSON.stringify(envelope), { mode: 0o600, flag: 'wx' });
      await rename(tmp, file);
      return ref;
    },
    async get(ref) {
      if (!isSecretRef(ref)) return null;
      let raw: string;
      try {
        raw = await readFile(fileFor(ref), 'utf8');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
        throw error;
      }
      const envelope = JSON.parse(raw) as FileEnvelope;
      if (envelope.v !== 1) throw new Error('unsupported provider secret envelope');
      return { kind: envelope.kind, owner: envelope.owner, createdAt: envelope.createdAt, value: open(ref, envelope) };
    },
    async delete(ref) {
      if (!isSecretRef(ref)) return;
      await rm(fileFor(ref), { force: true });
    },
  };
}
