/**
 * In-memory hand-off of a routed copilot / custom-provider secret to the P2
 * provider runtime (P1 ⇄ P2). The runtime interface carries an opaque
 * `secretRef`, never a value: the run seam (or a verify / catalog request)
 * puts the hub-revealed value here, passes the ref to the runtime, and drops
 * it when the run attempt releases (or the request ends).
 *
 * Refs are stable per (credential, secret value): concurrent runs on one
 * credential share an entry (reference-counted), and the Copilot session
 * cache, keyed by ref, keeps its bearer across runs until the secret changes.
 * Nothing here is persisted, logged or enumerable by value; an entry nobody
 * drops still expires after `ttlMs`.
 *
 * `createRoutedProviderSecretStore` adapts the vault to P2's `SecretStore`.
 */
import { createHash } from 'node:crypto';

import type { CredentialKind } from '@open-design/contracts';

export interface VaultEntry {
  credentialId: string;
  kind: CredentialKind;
  settings: Record<string, unknown>;
  value: string;
}

export interface CredentialSecretVault {
  /** Adds one holder and returns the entry's ref. */
  put(entry: VaultEntry): string;
  read(secretRef: string): VaultEntry | null;
  /** Removes one holder; the entry goes when the last holder drops it. */
  drop(secretRef: string): void;
  size(): number;
}

const DEFAULT_TTL_MS = 24 * 60 * 60_000;
const hash = (value: string): string => createHash('sha256').update(value, 'utf8').digest('hex').slice(0, 24);

export function isVaultRef(value: string): boolean {
  return /^vault_[0-9a-f]{24}_[0-9a-f]{24}$/u.test(value);
}

export function createCredentialSecretVault(options: { now?: () => number; ttlMs?: number } = {}): CredentialSecretVault {
  const now = options.now ?? Date.now;
  const ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
  const entries = new Map<string, { entry: VaultEntry; holders: number; expiresAt: number }>();
  const sweep = () => {
    const at = now();
    for (const [ref, item] of entries) if (item.expiresAt <= at) entries.delete(ref);
  };
  return {
    put(entry) {
      sweep();
      const ref = `vault_${hash(entry.credentialId)}_${hash(`${entry.kind}\u0000${JSON.stringify(entry.settings)}\u0000${entry.value}`)}`;
      const existing = entries.get(ref);
      entries.set(ref, {
        entry: { ...entry, settings: { ...entry.settings } },
        holders: (existing?.holders ?? 0) + 1,
        expiresAt: now() + ttlMs,
      });
      return ref;
    },
    read(secretRef) {
      const item = entries.get(secretRef);
      if (!item) return null;
      if (item.expiresAt <= now()) {
        entries.delete(secretRef);
        return null;
      }
      return { ...item.entry, settings: { ...item.entry.settings } };
    },
    drop(secretRef) {
      const item = entries.get(secretRef);
      if (!item) return;
      if (item.holders <= 1) entries.delete(secretRef);
      else item.holders -= 1;
    },
    size() {
      sweep();
      return entries.size;
    },
  };
}
