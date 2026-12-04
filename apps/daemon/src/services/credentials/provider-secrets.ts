/**
 * P2's `SecretStore` backed by P1 (credential scopes).
 *
 * Long-lived provider secrets live only in the hub's encrypted credential
 * rows. The provider runtime reads them through vault refs that the run seam
 * (or a verify / catalog request) puts after a hub reveal: a `copilot`
 * credential yields its GitHub token, a `custom-provider` credential yields
 * `{method, endpoint, apiKey}` from its settings plus its secret.
 *
 * `put` lands in an in-memory staging store: the device flow and the custom
 * "save" mint a staging ref there, and the route that called them turns it
 * into a hub credential and deletes the staging entry. Nothing is written to
 * disk.
 */
import { createMemorySecretStore, type SecretStore } from '../providers/secret-store.js';
import { serializeCustomSecret } from '../providers/custom.js';
import { isVaultRef, type CredentialSecretVault } from './secret-vault.js';

export interface RoutedProviderSecretStore extends SecretStore {
  /** Device-flow / custom-save output awaiting adoption into a hub credential. */
  readonly staging: SecretStore;
}

export function createRoutedProviderSecretStore(vault: CredentialSecretVault, staging: SecretStore = createMemorySecretStore()): RoutedProviderSecretStore {
  return {
    staging,
    put: (input) => staging.put(input),
    async get(secretRef) {
      if (!isVaultRef(secretRef)) return staging.get(secretRef);
      const entry = vault.read(secretRef);
      if (!entry) return null;
      if (entry.kind === 'copilot') return { kind: 'copilot-github-token', owner: null, value: entry.value, createdAt: 0 };
      if (entry.kind === 'custom-provider') {
        const { method, endpoint } = entry.settings;
        if (typeof method !== 'string' || typeof endpoint !== 'string') return null;
        return { kind: 'custom-provider', owner: null, value: serializeCustomSecret({ method: method as never, endpoint, apiKey: entry.value }), createdAt: 0 };
      }
      return null;
    },
    async delete(secretRef) {
      if (!isVaultRef(secretRef)) await staging.delete(secretRef);
    },
  };
}
