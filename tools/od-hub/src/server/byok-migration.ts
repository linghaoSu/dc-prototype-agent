/**
 * BYOK → custom-provider migration (`specs/current/run-preferences.md` §BYOK).
 *
 * A user's hub BYOK profiles (`user_settings.byokProfiles[]` + the
 * `BYOK_API_KEY:<id>` secret) become `custom-provider` credentials they own.
 * Lazy and idempotent: it runs for one user when that user's credential list
 * is read, and a profile whose credential already exists (marked by
 * `settings.migratedFrom = 'byok:<profileId>'`) is never copied again. There is
 * no hub-wide user enumeration, and nothing changes for a user who never opens
 * their credentials.
 *
 * Nothing is bound. A system binding would make one person's key pay for every
 * user's runs, so the owner binds the credential themselves. The old profile and
 * its secret stay (read-only for the new UI) until that first binding, when
 * `retireMigratedByokProfile` removes them and stamps `settings.byokRetiredAt`.
 *
 * Protocol map: anthropic → anthropic-messages, openai → openai-chat,
 * openai-responses → openai-responses. Profiles without an API key (Ollama-style
 * `requiresApiKey: false`) are not migrated: a custom provider needs a key.
 */
import type { HubStore } from './store.js';
import type { AuditBase } from './user-secrets-service.js';
import type { TokenCipher } from './token-cipher.js';
import type { CredentialsService } from './credentials-service.js';

export const BYOK_MIGRATED_FROM_PREFIX = 'byok:';

const METHOD_BY_PROTOCOL: Record<string, 'anthropic-messages' | 'openai-chat' | 'openai-responses'> = {
  anthropic: 'anthropic-messages',
  openai: 'openai-chat',
  'openai-responses': 'openai-responses',
};

interface ByokProfileRow {
  id: string;
  label: string;
  protocol: string;
  baseUrl: string;
  model: string;
  apiVersion?: string;
  requiresApiKey: boolean;
}

export interface ByokMigrationDeps {
  store: HubStore;
  cipher: TokenCipher;
  credentials: CredentialsService;
  log: (line: string) => void;
}

function parseProfiles(settingsJson: string | undefined): { doc: Record<string, unknown>; profiles: ByokProfileRow[] } {
  let doc: Record<string, unknown> = {};
  try { doc = settingsJson ? (JSON.parse(settingsJson) as Record<string, unknown>) : {}; } catch { doc = {}; }
  const raw = Array.isArray(doc.byokProfiles) ? doc.byokProfiles : [];
  const profiles = raw.filter((p): p is ByokProfileRow => Boolean(p) && typeof p === 'object'
    && typeof (p as ByokProfileRow).id === 'string' && typeof (p as ByokProfileRow).baseUrl === 'string');
  return { doc, profiles };
}

function migratedFromOf(settingsJson: string | null | undefined): string | null {
  try {
    const settings = settingsJson ? (JSON.parse(settingsJson) as Record<string, unknown>) : {};
    return typeof settings.migratedFrom === 'string' ? settings.migratedFrom : null;
  } catch {
    return null;
  }
}

export function createByokMigration(deps: ByokMigrationDeps) {
  // One migration per user at a time (two concurrent list calls must not both create).
  const inFlight = new Map<string, Promise<number>>();

  async function migrateUser(userId: string, audit: AuditBase): Promise<number> {
    const settingsRow = await deps.store.getUserSettings(userId);
    const { profiles } = parseProfiles(settingsRow?.settingsJson);
    if (profiles.length === 0) return 0;
    const done = new Set((await deps.store.listCredentials(userId)).map((c) => migratedFromOf(c.settingsJson)).filter((v): v is string => v !== null));
    let created = 0;
    for (const profile of profiles) {
      const marker = `${BYOK_MIGRATED_FROM_PREFIX}${profile.id}`;
      const method = METHOD_BY_PROTOCOL[profile.protocol];
      if (done.has(marker) || !method || profile.requiresApiKey === false) continue;
      const [row] = await deps.store.getUserSecrets(userId, [`BYOK_API_KEY:${profile.id}`]);
      if (!row) continue;
      let secret: string;
      try { secret = deps.cipher.decrypt(row.valueEnc, row.keyId); } catch { continue; }
      try {
        await deps.credentials.create(userId, {
          name: (profile.label || profile.id).slice(0, 80),
          kind: 'custom-provider',
          agents: [],
          envName: null,
          settings: {
            method,
            endpoint: profile.baseUrl,
            migratedFrom: marker,
            ...(profile.model ? { byokModel: profile.model } : {}),
            ...(profile.apiVersion ? { apiVersion: profile.apiVersion } : {}),
          },
          secret,
        }, audit);
        created += 1;
      } catch (error) {
        deps.log(`byok migration skipped a profile for user ${userId}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    return created;
  }

  return {
    /** Idempotent; failures never block the caller (the profile simply stays a profile). */
    async migrateUser(userId: string, audit: AuditBase): Promise<number> {
      const running = inFlight.get(userId);
      if (running) return running;
      const task = migrateUser(userId, audit).catch((error: unknown) => {
        deps.log(`byok migration failed for user ${userId}: ${error instanceof Error ? error.message : String(error)}`);
        return 0;
      }).finally(() => inFlight.delete(userId));
      inFlight.set(userId, task);
      return task;
    },

    /**
     * First binding of a migrated credential: drop the source profile (and its
     * default pointer and secret) and stamp the credential, so nothing reads the
     * old BYOK copy again. A settings CAS conflict is retried once; a second one
     * leaves the profile for the next binding.
     */
    async retireProfile(userId: string, credentialId: string, settings: Record<string, unknown>, audit: AuditBase): Promise<void> {
      const marker = typeof settings.migratedFrom === 'string' ? settings.migratedFrom : '';
      if (!marker.startsWith(BYOK_MIGRATED_FROM_PREFIX) || typeof settings.byokRetiredAt === 'string') return;
      const profileId = marker.slice(BYOK_MIGRATED_FROM_PREFIX.length);
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const row = await deps.store.getUserSettings(userId);
        if (!row) break;
        const { doc, profiles } = parseProfiles(row.settingsJson);
        if (!profiles.some((p) => p.id === profileId)) break;
        const next = { ...doc, byokProfiles: profiles.filter((p) => p.id !== profileId) } as Record<string, unknown>;
        if (next.defaultByokProfileId === profileId) delete next.defaultByokProfileId;
        const outcome = await deps.store.putUserSettings(userId, JSON.stringify(next), row.revision, new Date(), () => ({
          audit: [{ ...audit, workspaceId: null, actorMemberId: null, action: 'settings_put', target: null, details: { byokProfileRetired: profileId, credentialId } }],
        }));
        if (outcome.kind === 'ok') break;
      }
      await deps.store.deleteUserSecret(userId, `BYOK_API_KEY:${profileId}`, (meta) => ({
        audit: [{ ...audit, workspaceId: null, actorMemberId: null, action: 'secret_delete', target: meta.name, details: { name: meta.name, tail: meta.tail, byokProfileRetired: profileId } }],
      }));
      await deps.credentials.update(userId, credentialId, { settings: { ...settings, byokRetiredAt: new Date().toISOString() } }, audit);
    },
  };
}

export type ByokMigration = ReturnType<typeof createByokMigration>;
