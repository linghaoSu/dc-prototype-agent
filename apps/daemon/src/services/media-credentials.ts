/**
 * `MediaCredentialResolver` — THE seam that turns a media provider id into a
 * usable API key (F13a invariant M1). Mirrors `RunCredentialSource` (F11c) for
 * the eleven media-shaped call sites: image/video/audio renderers, the
 * ElevenLabs voice picker, Tavily research, xAI search, BYOK tool fallbacks
 * and memory extraction.
 *
 * Three policies (`credentials.policy`):
 *   - `local`    — single-user daemon, no hub login: today's cascade verbatim
 *                  (env → shared media-config.json → daemon-home OAuth borrows),
 *                  zero hub HTTP, byte-identical result (M7).
 *   - `strict`   — `OD_MULTI_USER=1`: `apiKey` is non-empty iff the hub revealed
 *                  `MEDIA_API_KEY:<providerId>` for THIS actor; `baseUrl`/`model`
 *                  come from the actor's hub `settings.mediaProviders[id]`. The
 *                  shared file, `OD_*_API_KEY` env and OAuth borrows are never
 *                  consulted (M2) — structurally: the strict resolver is built
 *                  with `local: null` and holds no path to the unscoped reader.
 *   - `fallback` — single-user daemon whose owner is logged into a hub (F11d):
 *                  hub value overrides the local value per provider; hub trouble
 *                  or an absent name degrades to the local value, never throws.
 *
 * The revealed key lives only in the returned frozen credential, which
 * `JSON.stringify` never serialises (M5). Nothing here logs a value; every
 * `console.*` passes through `redactSecrets` and names only provider ids,
 * secret names, origins and codes.
 *
 * No Express, no db, no `process.env`.
 */
import { BYOK_PROFILE_ID_PATTERN } from '@open-design/contracts';

import type { RunActor } from '../auth/principal.js';
import {
  readAliasMap,
  readMaskedConfig,
  readProviderCredentialUnscoped,
  type MaskedConfigResponse,
} from '../media/config.js';
import { MEDIA_PROVIDERS } from '../media/models.js';
import { redactSecrets } from '../redact.js';

import { RunCredentialError, type RunCredentialSource } from './run-credentials.js';

export type MediaCredentialPolicy = 'strict' | 'fallback' | 'local';
export type MediaCredentialOrigin = 'hub' | 'env' | 'stored' | 'external' | 'none';
export type MediaCredentialCaller =
  | 'media:generate'
  | 'media:voices'
  | 'prompt:voices'
  | 'research:tavily'
  | 'xai:search'
  | 'byok-tool:senseaudio'
  | 'byok-tool:aihubmix'
  | 'memory:extract';

export interface MediaCredentialContext {
  /** ⊂ `RunCredentialPurpose` == hub `REVEAL_PURPOSE_KINDS`. */
  purpose: 'media' | 'memory';
  /** Forwarded as hub audit `purpose.agentId`; also on the diagnostic event. */
  caller: MediaCredentialCaller;
  /** Run-driven callers only. */
  runId?: string;
}

export type MediaCredentialFallbackReason = 'hub_unavailable' | 'hub_auth_rejected' | 'hub_not_set';

/**
 * Frozen. `JSON.stringify` / `Object.keys` never expose `apiKey` (same trick as
 * `sealRunActor`, `auth/principal.ts`).
 */
export interface MediaProviderCredential {
  /** `''` when none. */
  readonly apiKey: string;
  /** strict: hub `mediaProviders[id].baseUrl ?? ''`; fallback: hub ?? local; local: shared file. */
  readonly baseUrl: string;
  /** Same precedence as `baseUrl`. */
  readonly model?: string;
  readonly origin: MediaCredentialOrigin;
  /** `MEDIA_API_KEY:<id>` — names only. */
  readonly secretName: string;
  readonly policy: MediaCredentialPolicy;
  /** `null` = hub not consulted. */
  readonly hubReachable: boolean | null;
  readonly fallbackReason?: MediaCredentialFallbackReason;
}

export interface MediaCredentialDescription {
  policy: MediaCredentialPolicy;
  hubReachable: boolean | null;
  providers: Record<string, {
    configured: boolean;
    /** `'hub' | 'env' | 'stored' | 'unset'`; local keeps today's external source strings. */
    source: string;
    /** Local `'stored'` only; ALWAYS `''` for hub origin. */
    apiKeyTail: string;
    baseUrl: string;
    model?: string;
  }>;
  /** Non-secret, from the shared file in every policy. */
  aliases: MaskedConfigResponse['aliases'];
}

export interface MediaCredentialResolver {
  /** Live policy: delegates to `credentials.policy`. */
  readonly policy: MediaCredentialPolicy;
  /** THE seam. Throws `RunCredentialError` in strict; never throws for hub trouble in fallback/local. */
  resolve(actor: RunActor | null, providerId: string, ctx: MediaCredentialContext): Promise<MediaProviderCredential>;
  /** Names-only view for `GET /api/media/config`. Never reveals. Never throws (hub trouble ⇒ `hubReachable:false`). */
  describe(actor: RunActor | null): Promise<MediaCredentialDescription>;
}

export const MEDIA_SECRET_PREFIX = 'MEDIA_API_KEY:';

const KNOWN_PROVIDER_IDS: ReadonlySet<string> = new Set(MEDIA_PROVIDERS.map((p) => p.id));

/**
 * `MEDIA_API_KEY:<providerId>`. Throws `RangeError` unless `providerId` is a
 * registered media provider (every id matches the hub `SECRET_ID_PATTERN`).
 */
export function mediaSecretName(providerId: string): string {
  if (!KNOWN_PROVIDER_IDS.has(providerId) || !BYOK_PROFILE_ID_PATTERN.test(providerId)) {
    throw new RangeError(`unknown media provider id: ${providerId}`);
  }
  return `${MEDIA_SECRET_PREFIX}${providerId}`;
}

/** Names-only projection for the `media_credential_source` diagnostic. */
export function mediaCredentialEventFields(c: MediaProviderCredential, providerId: string): {
  providerId: string;
  origin: MediaCredentialOrigin;
  secretName: string;
  policy: MediaCredentialPolicy;
  hub_reachable: boolean | null;
  fallbackReason?: string;
} {
  return {
    providerId,
    origin: c.origin,
    secretName: c.secretName,
    policy: c.policy,
    hub_reachable: c.hubReachable,
    ...(c.fallbackReason ? { fallbackReason: c.fallbackReason } : {}),
  };
}

/**
 * F13a §4.4(1) — the names-only `media_credential_source` run diagnostic,
 * emitted at every resolver site a run drives (#3 media task, #6 prompt voice
 * list, #10 memory extraction). Value-free by construction: built from
 * `mediaCredentialEventFields` plus the caller/purpose from the ctx and, on a
 * refusal, the `RunCredentialError` code.
 */
export type MediaCredentialDiagnostic = ReturnType<typeof mediaCredentialEventFields> & {
  type: 'media_credential_source';
  caller: MediaCredentialCaller;
  purpose: MediaCredentialContext['purpose'];
  code?: RunCredentialError['code'];
};

/**
 * Wrap a resolver so every `resolve()` a run-driven site performs reports a
 * `media_credential_source` diagnostic through `emit` — success with the
 * credential's origin, refusal with `origin:'none'` plus the error code. The
 * credential itself passes through untouched; `describe()` is not observed.
 * `emit` must never throw into the caller (diagnostics never fail a run).
 */
export function observeMediaCredentials(
  resolver: MediaCredentialResolver,
  emit: (diagnostic: MediaCredentialDiagnostic) => void,
): MediaCredentialResolver {
  const safeEmit = (d: MediaCredentialDiagnostic): void => {
    try {
      emit(d);
    } catch {
      // diagnostics never fail a resolution
    }
  };
  return {
    get policy() {
      return resolver.policy;
    },
    async resolve(actor, providerId, ctx) {
      try {
        const cred = await resolver.resolve(actor, providerId, ctx);
        safeEmit({ type: 'media_credential_source', ...mediaCredentialEventFields(cred, providerId), caller: ctx.caller, purpose: ctx.purpose });
        return cred;
      } catch (err) {
        if (err instanceof RunCredentialError) {
          safeEmit({
            type: 'media_credential_source',
            providerId,
            origin: 'none',
            secretName: err.names[0] ?? `${MEDIA_SECRET_PREFIX}${providerId}`,
            policy: resolver.policy,
            hub_reachable: err.code === 'HUB_UNAVAILABLE' ? false : null,
            caller: ctx.caller,
            purpose: ctx.purpose,
            code: err.code,
          });
        }
        throw err;
      }
    },
    describe: (actor) => resolver.describe(actor),
  };
}

function sealCredential(input: {
  apiKey: string;
  baseUrl: string;
  model?: string | undefined;
  origin: MediaCredentialOrigin;
  secretName: string;
  policy: MediaCredentialPolicy;
  hubReachable: boolean | null;
  fallbackReason?: MediaCredentialFallbackReason | undefined;
}): MediaProviderCredential {
  const visible = {
    baseUrl: input.baseUrl,
    ...(input.model ? { model: input.model } : {}),
    origin: input.origin,
    secretName: input.secretName,
    policy: input.policy,
    hubReachable: input.hubReachable,
    ...(input.fallbackReason ? { fallbackReason: input.fallbackReason } : {}),
  };
  Object.defineProperty(visible, 'apiKey', { value: input.apiKey, enumerable: false, writable: false });
  Object.defineProperty(visible, 'toJSON', { value: () => ({ ...visible }), enumerable: false });
  return Object.freeze(visible) as unknown as MediaProviderCredential;
}

/** Providers that carry no per-user credential at all. */
function credentialsRequired(providerId: string): boolean {
  const def = MEDIA_PROVIDERS.find((p) => p.id === providerId);
  return def?.credentialsRequired !== false;
}

const HUB_WARN_THROTTLE_MS = 60_000;

// ---------------------------------------------------------------------------
// local resolver — today's cascade verbatim
// ---------------------------------------------------------------------------

export function createLocalMediaCredentialResolver(deps: {
  projectRoot: string;
  /** Test seam; production uses the module's own reader (guard rule "media provider config readers" keeps it here). */
  readUnscoped?: typeof readProviderCredentialUnscoped;
  readMasked?: typeof readMaskedConfig;
}): MediaCredentialResolver {
  const readUnscoped = deps.readUnscoped ?? readProviderCredentialUnscoped;
  const readMasked = deps.readMasked ?? readMaskedConfig;
  return {
    policy: 'local',
    async resolve(_actor, providerId) {
      const name = mediaSecretName(providerId);
      if (!credentialsRequired(providerId)) {
        return sealCredential({ apiKey: '', baseUrl: '', origin: 'none', secretName: name, policy: 'local', hubReachable: null });
      }
      const u = await readUnscoped(deps.projectRoot, providerId);
      return sealCredential({
        apiKey: u.apiKey,
        baseUrl: u.baseUrl,
        model: u.model,
        origin: u.source,
        secretName: name,
        policy: 'local',
        hubReachable: null,
      });
    },
    async describe() {
      const masked = await readMasked(deps.projectRoot);
      return { policy: 'local', hubReachable: null, providers: masked.providers, aliases: masked.aliases };
    },
  };
}

// ---------------------------------------------------------------------------
// hub-aware resolver (strict / fallback / local passthrough)
// ---------------------------------------------------------------------------

export function createMediaCredentialResolver(deps: {
  /** The one from `server.ts` (F11c §2.5). */
  credentials: RunCredentialSource;
  /** MUST be `null` when `multiUser` — the strict resolver holds no path to the shared file. */
  local: MediaCredentialResolver | null;
  multiUser: boolean;
  /** Non-secret aliases for `describe()` in strict; defaults to the shared file's alias map under `projectRoot`. */
  readAliases?: () => Promise<MaskedConfigResponse['aliases']>;
  /** Used only for the default `readAliases`. */
  projectRoot?: string;
  now?: () => number;
  warn?: (line: string) => void;
}): MediaCredentialResolver {
  if (deps.multiUser && deps.local !== null) {
    throw new Error('media-credentials: a multi-user resolver must be constructed with local: null (F13a M2)');
  }
  if (!deps.multiUser && deps.local === null) {
    throw new Error('media-credentials: a single-user resolver needs the local cascade');
  }
  const { credentials, local } = deps;
  const now = deps.now ?? Date.now;
  const warn = deps.warn ?? ((line: string) => console.warn(line));
  let lastWarnAt = 0;
  const throttledWarn = (line: string): void => {
    const at = now();
    if (at - lastWarnAt < HUB_WARN_THROTTLE_MS) return;
    lastWarnAt = at;
    warn(redactSecrets(line));
  };
  const emptyAliases = async (): Promise<MaskedConfigResponse['aliases']> => ({ effective: {}, env: {}, stored: {} });
  const projectRootForAliases = deps.projectRoot;
  const readAliases = deps.readAliases ?? (projectRootForAliases ? () => readAliasMap(projectRootForAliases) : emptyAliases);

  function strictFail(kind: 'unavailable' | 'rejected', name: string, what: string): never {
    if (kind === 'rejected') {
      throw new RunCredentialError('RUNTIME_KEY_REJECTED', `hub rejected the actor runtime key while reading ${what}`, [name]);
    }
    throw new RunCredentialError('HUB_UNAVAILABLE', `hub unavailable while reading ${what}`, [name]);
  }

  async function resolve(actor: RunActor | null, providerId: string, ctx: MediaCredentialContext): Promise<MediaProviderCredential> {
    const name = mediaSecretName(providerId);
    const policy = credentials.policy;

    if (!credentialsRequired(providerId)) {
      return sealCredential({ apiKey: '', baseUrl: '', origin: 'none', secretName: name, policy, hubReachable: null });
    }

    if (policy === 'local') {
      if (!local) throw new Error('media-credentials: local policy without a local resolver');
      const u = await local.resolve(null, providerId, ctx);
      return sealCredential({ apiKey: u.apiKey, baseUrl: u.baseUrl, model: u.model, origin: u.origin, secretName: name, policy: 'local', hubReachable: null });
    }

    if (policy === 'strict') {
      if (actor === null) {
        throw new RunCredentialError('RUN_ACTOR_REQUIRED', 'a run or request actor is required to resolve a media provider credential on a multi-user daemon', [name]);
      }
      const s = await credentials.settingsNamesFor(actor);
      if (s.kind === 'none') strictFail('unavailable', name, 'user settings');
      if (s.kind !== 'ok') strictFail(s.kind, name, 'user settings');
      if (!s.secretNames.has(name)) {
        throw new RunCredentialError('SECRET_MISSING', `no hub secret is set for ${name}`, [name]);
      }
      const value = await credentials.revealOne(actor, name, { purpose: ctx.purpose, agentId: ctx.caller, ...(ctx.runId ? { runId: ctx.runId } : {}) });
      if (value === null) {
        throw new RunCredentialError('SECRET_MISSING', `hub could not reveal ${name}`, [name]);
      }
      const hubEntry = s.mediaProviders[providerId];
      const cred = sealCredential({
        apiKey: value,
        baseUrl: hubEntry?.baseUrl ?? '',
        model: hubEntry?.model,
        origin: 'hub',
        secretName: name,
        policy: 'strict',
        hubReachable: true,
      });
      // Post-condition M2: a non-empty key in strict is a hub key.
      if (cred.apiKey.length > 0 && cred.origin !== 'hub') throw new Error('media-credentials invariant M2 violated');
      return cred;
    }

    // fallback
    if (!local) throw new Error('media-credentials: fallback policy without a local resolver');
    const base = await local.resolve(null, providerId, ctx);
    const withReason = (reason: MediaCredentialFallbackReason, hubReachable: boolean): MediaProviderCredential =>
      sealCredential({ apiKey: base.apiKey, baseUrl: base.baseUrl, model: base.model, origin: base.origin, secretName: name, policy: 'fallback', hubReachable, fallbackReason: reason });
    if (actor === null) {
      return sealCredential({ apiKey: base.apiKey, baseUrl: base.baseUrl, model: base.model, origin: base.origin, secretName: name, policy: 'fallback', hubReachable: null });
    }
    const s = await credentials.settingsNamesFor(actor);
    if (s.kind !== 'ok') {
      const reason: MediaCredentialFallbackReason = s.kind === 'rejected' ? 'hub_auth_rejected' : 'hub_unavailable';
      throttledWarn(`[media-credentials] hub unreachable (${reason}); using local media-config for ${providerId}`);
      return withReason(reason, false);
    }
    if (!s.secretNames.has(name)) return withReason('hub_not_set', true);
    const value = await credentials.revealOne(actor, name, { purpose: ctx.purpose, agentId: ctx.caller, ...(ctx.runId ? { runId: ctx.runId } : {}) });
    if (value === null) {
      throttledWarn(`[media-credentials] hub unreachable (hub_unavailable); using local media-config for ${providerId}`);
      return withReason('hub_unavailable', false);
    }
    const hubEntry = s.mediaProviders[providerId];
    return sealCredential({
      apiKey: value,
      baseUrl: hubEntry?.baseUrl || base.baseUrl,
      model: hubEntry?.model ?? base.model,
      origin: 'hub',
      secretName: name,
      policy: 'fallback',
      hubReachable: true,
    });
  }

  async function describe(actor: RunActor | null): Promise<MediaCredentialDescription> {
    const policy = credentials.policy;
    if (policy === 'local') {
      if (!local) throw new Error('media-credentials: local policy without a local resolver');
      return local.describe(null);
    }
    if (policy === 'strict') {
      const providers: MediaCredentialDescription['providers'] = {};
      const s = actor ? await credentials.settingsNamesFor(actor) : { kind: 'none' as const };
      const ok = s.kind === 'ok' ? s : null;
      for (const def of MEDIA_PROVIDERS) {
        const name = `${MEDIA_SECRET_PREFIX}${def.id}`;
        const configured = ok?.secretNames.has(name) === true;
        const hubEntry = ok?.mediaProviders[def.id];
        providers[def.id] = {
          configured,
          source: configured ? 'hub' : 'unset',
          apiKeyTail: '',
          baseUrl: hubEntry?.baseUrl ?? '',
          ...(hubEntry?.model ? { model: hubEntry.model } : {}),
        };
      }
      return { policy: 'strict', hubReachable: ok !== null, providers, aliases: await readAliases() };
    }
    // fallback
    if (!local) throw new Error('media-credentials: fallback policy without a local resolver');
    const base = await local.describe(null);
    const s = actor ? await credentials.settingsNamesFor(actor) : { kind: 'none' as const };
    if (s.kind !== 'ok') {
      return { ...base, policy: 'fallback', hubReachable: actor ? false : null };
    }
    const providers: MediaCredentialDescription['providers'] = { ...base.providers };
    for (const def of MEDIA_PROVIDERS) {
      const name = `${MEDIA_SECRET_PREFIX}${def.id}`;
      const existing = providers[def.id] ?? { configured: false, source: 'unset', apiKeyTail: '', baseUrl: '' };
      const hubEntry = s.mediaProviders[def.id];
      if (s.secretNames.has(name)) {
        providers[def.id] = {
          configured: true,
          source: 'hub',
          apiKeyTail: '',
          baseUrl: hubEntry?.baseUrl || existing.baseUrl,
          ...((hubEntry?.model ?? existing.model) ? { model: hubEntry?.model ?? existing.model! } : {}),
        };
      } else if (hubEntry?.baseUrl || hubEntry?.model) {
        providers[def.id] = {
          ...existing,
          baseUrl: hubEntry.baseUrl || existing.baseUrl,
          ...((hubEntry.model ?? existing.model) ? { model: hubEntry.model ?? existing.model! } : {}),
        };
      }
    }
    return { policy: 'fallback', hubReachable: true, providers, aliases: base.aliases };
  }

  return {
    get policy() {
      return credentials.policy;
    },
    resolve,
    describe,
  };
}
