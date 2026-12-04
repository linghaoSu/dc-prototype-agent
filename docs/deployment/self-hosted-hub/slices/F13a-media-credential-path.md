# F13a — Media credential path for the multi-user daemon

Base: candidate 3 (product/parity-first) — picked by the security reviewer and the daemon maintainer — with grafts from candidate 1 (single unscoped reader + guard, xAI gating, audit caller tag, host-identity-provider refusal) and candidate 2 (amend `revealOne` in place, `mediaCredentialFor` helper bound to the run's pinned actor, synchronous 403 before the task row, fake-provider canaries). The product owner's pick (candidate 2) is overruled on two fatal points its own reviewer list did not carry: shared `baseUrl` in strict is a cross-user key-redirect vector, and "no CLI change" leaves `od research search` dead inside a multi-user run. See §13 Decisions.

Anchors verified against `apps/daemon/src` @ `8712fb55b7`. Design context: `multi-user-design.md` §4.6; seams reused from `F11cd-run-credentials.md` (§2 `RunCredentialSource`, §9 fallback policy), `F12a-user-settings-api-cli.md` (`/api/user/*`, `hubTargetFor`), `F12b-web-multi-user-ui.md` (§2.5 `credentialBadgeFor`, §5.1 `CredentialSourceBadge`, §7 P5), `F13c-execution-isolation.md` (projection deny-list).

---

## 1. Goal & invariants

Today `resolveProviderConfig(projectRoot, providerId)` (`media/config.ts:356`) merges `process.env` → shared `media-config.json` → daemon-home OAuth borrows (`~/.codex/auth.json`, `~/.hermes/auth.json`, `xai-tokens.json`) and hands a plaintext `{apiKey, baseUrl, model}` to eleven call sites that do not know who is asking. On a multi-user daemon that is one shared Tavily/OpenAI/ElevenLabs key for every user. F13a makes every media-shaped credential read actor-aware through one seam, keeps local mode byte-identical when not logged in, and makes every media UI feature and `od media` / `od research` command work per user.

| # | Invariant | Red spec |
|---|---|---|
| **M1 Single seam** | The only code that turns a provider id into a usable API key is `services/media-credentials.ts` (`MediaCredentialResolver.resolve`). The disk/env/OAuth reader is renamed `readProviderCredentialUnscoped` and may be imported only by the seam. The exported 2-arg `resolveProviderConfig` is **deleted**, so a stale caller fails `pnpm typecheck`. Guard rule §7. | D1, G1 |
| **M2 Strict = hub only** | With `OD_MULTI_USER=1`, `apiKey` is non-empty iff `POST /me/secrets/reveal` returned `MEDIA_API_KEY:<providerId>` for THIS actor. `baseUrl`/`model` come from the actor's hub `settings.mediaProviders[id]`, never from the shared file. `media-config.json`, `OD_*_API_KEY` env, Codex/Hermes auth files and `xai-tokens.json` are never consulted. Structural: the strict resolver is constructed with `local: null` and holds no reference to the unscoped reader. | D1, E1 |
| **M3 Actor at the type level** | `resolve(actor: RunActor \| null, providerId, ctx)` — `null` is an explicit statement. `generateMedia`, `searchResearch`, `listElevenLabsVoiceOptions`, `BYOKToolContext`, `pickProvider` policy all take a REQUIRED `actor`. Typecheck enforces arity, as F11c did for `start(…, actor)`. | D1 (`@ts-expect-error`) |
| **M4 Fail closed in strict** | `actor === null` → `RUN_ACTOR_REQUIRED`; hub 0/5xx/timeout → `HUB_UNAVAILABLE`; hub 401/403 → `RUNTIME_KEY_REJECTED`; name absent → `SECRET_MISSING` with `names[0] = 'MEDIA_API_KEY:<id>'`; a provider whose only identity is host-local → `MEDIA_PROVIDER_UNAVAILABLE_IN_MULTI_USER`. No fallback to the shared file. | D1, D3, E1 |
| **M5 Keys never rest / never leave** | The revealed key lives only in the `generateMedia` renderer closure (or the request handler's local frame for request-driven sites) → provider `fetch` headers. Never on `run.*`, media task rows, SSE, `console.*`, `providerNote`, `GET /api/media/config`, analytics, or the child env. `MediaProviderCredential.toJSON` drops `apiKey`. | D7, E1.9 |
| **M6 Child never sees a media key** | F13c projection unchanged (masked `media-config.json`). `PUT /api/media/config` with a plaintext `apiKey` is refused in multi-user (`USE_USER_SETTINGS`); `seedProviderIfMissing` is a no-op in multi-user; the child-env strip set gains `MEDIA_PROVIDER_ENV_NAMES`. `od media` / `od research` inside a child are HTTP clients carrying `OD_TOOL_TOKEN`. | D3, D6, D8, E1.3, E3 |
| **M7 Local unchanged** | `!multiUser` and `readImplicitActor() === null` ⇒ same cascade, same bytes, zero hub HTTP, no new run event. Logged in ⇒ F11d fallback: hub value overrides per provider; hub trouble/absent → local value. | D1, E2 |
| **M8 Parity** | Every media feature (generate, voices picker, research, X search, BYOK tool fallbacks, memory extraction, prompt voice list) and `od media generate|wait`, `od research search` work per user in multi-user with a named failure code and a "go fix it" affordance (`add-account-key` → Account & keys, `MEDIA_API_KEY:<id>` pre-filled). | D3, D4, D5, E1.7-8, U1 |

---

## 2. Resolver API (exact signatures)

### 2.1 `apps/daemon/src/media/config.ts` changes

```ts
/** UNSCOPED machine-wide read: env → shared media-config.json → daemon-home OAuth borrows.
 *  Only services/media-credentials.ts may import this (guard: "media provider config readers"). */
export async function readProviderCredentialUnscoped(
  projectRoot: string,
  providerId: string,
): Promise<{ apiKey: string; baseUrl: string; model?: string; source: 'env' | 'stored' | 'external' | 'none' }>;
// = today's resolveProviderConfig body (:356-375) plus `source` (env ? 'env' : entry.apiKey ? 'stored' : external ? 'external' : 'none').
// `export async function resolveProviderConfig` is REMOVED.

/** Names of every process-env key the unscoped reader consults (flat union of ENV_KEYS :71-108). */
export const MEDIA_PROVIDER_ENV_NAMES: ReadonlySet<string>;

export async function readMaskedConfig(projectRoot: string): Promise<MaskedConfigResponse>;  // unchanged body; import restricted to the seam (§7)
export async function writeConfig(projectRoot: string, body: unknown): Promise<MaskedConfigResponse>;   // unchanged; refusal lives at the route
export async function seedProviderIfMissing(projectRoot, providerId, entry): Promise<boolean>;          // unchanged; gate lives at the route
```

`mediaConfigDir` / `OD_MEDIA_CONFIG_DIR` (:146-152) unchanged — still the only override for `media-config.json` and `xai-tokens.json` location (AGENTS.md sanctioned exception). In strict the file may exist (operator-seeded) but is never read for any field.

### 2.2 `apps/daemon/src/services/media-credentials.ts` (new)

Imports only: `RunActor` (`../auth/principal.js`), `RunCredentialSource`, `RunCredentialError` (`./run-credentials.js`), `readProviderCredentialUnscoped`, `readMaskedConfig`, `MaskedConfigResponse` (`../media/config.js`), `MEDIA_PROVIDERS` (`../media/models.js`), `redactSecrets` (`../redact.js`). No Express, no db, no `process.env`.

```ts
export type MediaCredentialPolicy = 'strict' | 'fallback' | 'local';            // mirrors RunCredentialPolicy
export type MediaCredentialOrigin = 'hub' | 'env' | 'stored' | 'external' | 'none';
export type MediaCredentialCaller =
  | 'media:generate' | 'media:voices' | 'prompt:voices' | 'research:tavily' | 'xai:search'
  | 'byok-tool:senseaudio' | 'byok-tool:aihubmix' | 'memory:extract';

export interface MediaCredentialContext {
  purpose: 'media' | 'memory';        // ⊂ RunCredentialPurpose == hub REVEAL_PURPOSE_KINDS
  caller: MediaCredentialCaller;      // → hub audit `purpose.agentId`; → diagnostic event
  runId?: string;                     // run-driven callers only
}

/** Frozen. `JSON.stringify` / `Object.keys` never expose apiKey (same trick as sealRunActor, auth/principal.ts:94-99). */
export interface MediaProviderCredential {
  readonly apiKey: string;            // '' when none
  readonly baseUrl: string;           // strict: hub mediaProviders[id].baseUrl ?? ''; fallback: hub ?? local; local: shared file
  readonly model?: string;            // same precedence as baseUrl
  readonly origin: MediaCredentialOrigin;
  readonly secretName: string;        // 'MEDIA_API_KEY:<id>' — names only
  readonly policy: MediaCredentialPolicy;
  readonly hubReachable: boolean | null;   // null = hub not consulted
  readonly fallbackReason?: 'hub_unavailable' | 'hub_auth_rejected' | 'hub_not_set';
}

export interface MediaCredentialDescription {
  policy: MediaCredentialPolicy;
  hubReachable: boolean | null;
  providers: Record<string, {
    configured: boolean;
    source: 'hub' | 'env' | 'stored' | 'unset' | (string & {});   // local keeps today's external source strings
    apiKeyTail: string;                 // local 'stored' only (config.ts:414 rule); ALWAYS '' for hub origin
    baseUrl: string; model?: string;
  }>;
  aliases: MaskedConfigResponse['aliases'];   // non-secret, from the shared file in every policy
}

export interface MediaCredentialResolver {
  /** Live policy: delegates to credentials.policy (local-mode source reports 'fallback' iff an implicit actor exists). */
  readonly policy: MediaCredentialPolicy;
  /** THE seam. Throws RunCredentialError in strict; never throws for hub trouble in fallback/local. */
  resolve(actor: RunActor | null, providerId: string, ctx: MediaCredentialContext): Promise<MediaProviderCredential>;
  /** Names-only view for GET /api/media/config. Never reveals. Never throws (hub trouble ⇒ hubReachable:false). */
  describe(actor: RunActor | null): Promise<MediaCredentialDescription>;
}

/** `MEDIA_API_KEY:${providerId}`. Throws RangeError unless providerId ∈ MEDIA_PROVIDERS (all 26 ids match /^[a-z0-9-]{1,32}$/, the hub SECRET_ID_PATTERN). */
export function mediaSecretName(providerId: string): string;

/** Names-only projection for the `media_credential_source` diagnostic; unit-asserted value-free. */
export function mediaCredentialEventFields(c: MediaProviderCredential, providerId: string): {
  providerId: string; origin: MediaCredentialOrigin; secretName: string; policy: MediaCredentialPolicy;
  hub_reachable: boolean | null; fallbackReason?: string;
};

export function createLocalMediaCredentialResolver(deps: {
  projectRoot: string;
  readUnscoped: typeof readProviderCredentialUnscoped;
  readMasked: typeof readMaskedConfig;
}): MediaCredentialResolver;                                        // policy 'local'; = today's cascade verbatim

export function createMediaCredentialResolver(deps: {
  credentials: RunCredentialSource;                                 // the one from server.ts (F11c §2.5)
  /** MUST be null when multiUser (factory throws otherwise) — the strict resolver holds no path to the shared file. */
  local: MediaCredentialResolver | null;
  multiUser: boolean;
  now?: () => number;
  warn?: (line: string) => void;                                    // default: throttled console.warn through redactSecrets
}): MediaCredentialResolver;
```

### 2.3 `resolve(actor, providerId, ctx)` algorithm

1. `name = mediaSecretName(providerId)` (RangeError on unknown id — programming error; routes already validate the model → provider).
2. `def = MEDIA_PROVIDERS.find(id)`. If `def.credentialsRequired === false`:
   - `hyperframes` (local HTML→MP4, no identity): return `{apiKey:'', origin:'none', hubReachable:null}` in every policy, zero hub calls.
   - a legacy host-identity provider: strict → throw `RunCredentialError('MEDIA_PROVIDER_UNAVAILABLE_IN_MULTI_USER', 'This media provider uses the daemon host identity and is not available per user on a multi-user daemon', [name])`; fallback/local → `{apiKey:'', origin:'none'}`.
3. `policy = credentials.policy`.
4. **`local`**: `u = await local.resolve(null, providerId, ctx)` → `{...u, secretName:name, policy:'local', hubReachable:null}`. Byte-identical to today (D1 deep-equal).
5. **`strict`**:
   - `actor === null` → throw `RunCredentialError('RUN_ACTOR_REQUIRED', 'a run or request actor is required to resolve a media provider credential on a multi-user daemon', [name])`.
   - `s = await credentials.settingsNamesFor(actor)`; `unavailable` → `HUB_UNAVAILABLE`; `rejected` → `RUNTIME_KEY_REJECTED` (same mapping as `strictFail`, run-credentials.ts:355).
   - `!s.secretNames.has(name)` → throw `SECRET_MISSING` names `[name]` (`runErrorCode === 'SECRET_MISSING:MEDIA_API_KEY:<id>'`), zero reveal calls.
   - `value = await credentials.revealOne(actor, name, { purpose: ctx.purpose, runId: ctx.runId, agentId: ctx.caller })`; `null` → `SECRET_MISSING` (hub `unavailable` for the name).
   - return `{apiKey: value, baseUrl: s.mediaProviders[providerId]?.baseUrl ?? '', model: s.mediaProviders[providerId]?.model, origin:'hub', hubReachable:true}`.
   - Post-condition (always on): `apiKey.length > 0 ⇒ origin === 'hub'`; the resolver has no `local` and never imports the unscoped reader — violation is a construction-time throw, not a runtime branch.
6. **`fallback`** (local daemon, owner logged in; `actor` is the implicit actor from `runActorForRequest`/`run.actor`):
   - `base = await local.resolve(null, …)`.
   - `actor === null` → `base` (genuinely not logged in between calls).
   - `s = settingsNamesFor(actor)`: unavailable/rejected → `base` + `fallbackReason 'hub_unavailable' | 'hub_auth_rejected'`, `hubReachable:false`, one throttled warn (60 s): `[media-credentials] hub unreachable (<reason>); using local media-config for <providerId>`.
   - name ∉ `secretNames` → `base` + `fallbackReason:'hub_not_set'`, `hubReachable:true`.
   - `value = revealOne(...)` (fallback semantics §2.4): `null` → `base` + `'hub_unavailable'`; else `{apiKey: value, baseUrl: hub.baseUrl || base.baseUrl, model: hub.model ?? base.model, origin:'hub', hubReachable:true}`.
   - Timeout is the source's own 2 s (`FALLBACK_HUB_TIMEOUT_MS`). Hub failures never throw here (F11d rule).

### 2.4 `describe(actor)`

- `local`: `readMasked(projectRoot)` → today's shape + `policy:'local'`, `hubReachable:null`.
- `strict`: `s = settingsNamesFor(actor)`; for every `MEDIA_PROVIDERS` id: `configured = s.secretNames.has(name)`, `source: configured ? 'hub' : 'unset'`, `apiKeyTail: ''`, `baseUrl/model` from `s.mediaProviders[id]`. `aliases` from `readAliasMap(projectRoot)` (non-secret; the seam may import it). Hub trouble → every provider `configured:false, source:'unset'`, `hubReachable:false`. Never reads `readStored` or env (spy-asserted).
- `fallback`: `local.describe()` then overlay: hub has name → `source:'hub'`, `configured:true`, `apiKeyTail:''`, `baseUrl: hub || local`. Hub down → local view + `hubReachable:false`.

### 2.5 `RunCredentialSource` changes (`services/run-credentials.ts`)

```ts
export interface RunCredentialContext {
  runId?: string; purpose: RunCredentialPurpose; forceLocalNames?: readonly string[];
  /** F13a: caller tag forwarded as hub `purpose.agentId` so audit rows distinguish surfaces. resolve() keeps passing the agent id. */
  agentId?: string;
}
export type HubMediaProviderSettings = Record<string, { baseUrl?: string; model?: string }>;
export interface RunCredentialSource {
  // ...existing
  /** F13a: names-only settings snapshot (60 s cache). Never throws; never a value. Local source → {kind:'none'}. */
  settingsNamesFor(actor: RunActor | null): Promise<
    | { kind: 'ok'; secretNames: ReadonlySet<string>; secretTails: Readonly<Record<string, string>>; mediaProviders: HubMediaProviderSettings; fromCache: boolean }
    | { kind: 'unavailable' | 'rejected' | 'none' }>;
  revealOne(actor: RunActor | null, name: string, ctx: RunCredentialContext): Promise<string | null>;   // signature unchanged; semantics below
}
```

- `parseSettingsBody` (:216-224) **carries `mediaProviders`**: keep only `{ [id]: { baseUrl?: string; model?: string } }` with string values; drop any other key (the hub already rejects credential-shaped keys there, `tools/od-hub/src/server/user-settings.ts:10`). `CachedSettings.doc` stays names/URLs only.
- `revealOne` (:585-594) is **amended in place** — the only semantic change to existing code in this module:
  ```ts
  async function revealOne(actor, name, ctx) {
    if (actor === null) { if (policy === 'strict') throw new RunCredentialError('RUN_ACTOR_REQUIRED', …, [name]); return null; }
    const settings = await settingsFor(actor);                                  // cached 60 s, names+tails only
    if (settings.kind !== 'ok') { if (policy === 'strict') strictFail(settings, 'user settings'); return null; }
    if (!settings.doc.secretNames.has(name)) return null;                       // skip rule of resolve step 4 (:399)
    const revealed = await reveal(actor, [name], ctx);                          // never cached; ctx.agentId → purpose.agentId
    if (revealed.kind !== 'ok') { if (policy === 'strict') strictFail(revealed, name); throttledWarn(`[credentials] hub unreachable for ${name}; using local value`); return null; }
    const value = revealed.values[name];
    return typeof value === 'string' && value.length > 0 ? value : null;
  }
  ```
  `createLocalCredentialSource.revealOne` (:168) stays `null`; `createLocalModeCredentialSource.revealOne` (:653) already routes through `pick()`. The existing test at `tests/services/run-credentials.test.ts:309-316` stays green (fake hub has no `X`).
- `RunCredentialError.code` union gains `'MEDIA_PROVIDER_UNAVAILABLE_IN_MULTI_USER'`.

### 2.6 Construction (`server.ts`, next to `runCredentials` :8631-8646)

```ts
const localMediaCredentials = multiUser ? null : createLocalMediaCredentialResolver({
  projectRoot: PROJECT_ROOT, readUnscoped: readProviderCredentialUnscoped, readMasked: readMaskedConfig });
const mediaCredentials = createMediaCredentialResolver({ credentials: runCredentials, local: localMediaCredentials, multiUser });

// F13a — the ONE way a route obtains the actor for a media credential. Rebound after `design` exists (like runActorLookup :8626).
const mediaActorForRequest = (req, grant: ToolTokenGrant | null): RunActor | null =>
  grant?.runId ? runActorForRun(grant.runId) : runActorForRequest(req);
```

A tool token whose run has been evicted ⇒ `runActorForRun → null` ⇒ strict refuses `RUN_ACTOR_REQUIRED` (fail closed). A hydrated durable run (`actor === null`, F11cd §3.5) cannot mint tool tokens, so in practice the tool-token lane always has an actor. Reading the actor from the run (not `req.principal.actor`) keeps local mode working without the principal middleware.

### 2.7 Call-site signature changes

| symbol | change |
|---|---|
| `generateMedia(args)` (`media/index.ts:348`) | args gain REQUIRED `actor: RunActor \| null`, `credentialContext: MediaCredentialContext`, `mediaCredentials: MediaCredentialResolver`. `:582-586` → `mediaCredentials.resolve(actor, def.provider, credentialContext)` and the `custom-image` twin, executed **before any provider fetch** and before `ctx` is handed to a renderer. `MediaContext` does NOT carry `actor`/`apiKey`; renderers keep receiving `credentials` as a parameter. `ctx.credentialOrigin: MediaCredentialOrigin` is added (names only) for diagnostics. |
| `listElevenLabsVoiceOptions(projectRoot, options)` (`elevenlabs-voices.ts:97`) | `options` gains REQUIRED `actor`, `credentialContext`, `mediaCredentials`. `voiceCacheKey` (:113) gains `actor?.hubUserId ?? 'local'` alongside the existing sha256 key fingerprint. Throws the `RunCredentialError` unchanged; local "no ElevenLabs API key" message kept. |
| `searchResearch(input)` (`research/index.ts:32`) | `SearchResearchInput` gains REQUIRED `actor`, `credentialContext`, `mediaCredentials`. `:55` → resolver; `RunCredentialError` propagates (route maps it); local `TAVILY_API_KEY_MISSING` (400) kept for `apiKey === ''`. |
| `BYOKToolContext` (`byok-tools.ts:403`) | gains REQUIRED `actor: RunActor \| null`, `mediaCredentials`. |
| `pickProvider(…, policy)` (`memory-llm.ts:434`) | `policy` gains `actor`, `runId`, `mediaCredentials`. |
| `composeDaemonSystemPrompt` params (`server.ts:10535`) | gains `actor` next to `configuredAgentEnv` for the voice lookup (:11070). |
| `RegisterMediaRoutesDeps` (`routes/media.ts:178`), `RegisterXaiRoutesDeps` (`routes/xai.ts:46`) | gain `mediaCredentials`, `mediaActorForRequest`, `multiUser`, `hubTargetFor` (media only, for the baseUrl proxy). |

---

## 3. Per-call-site table

Anchors @ `8712fb55b7`. "Actor source" is the ONLY permitted derivation at that site.

| # | file:line | Kind | Actor source | `ctx` | Strict failure (no actor / no name) |
|---|---|---|---|---|---|
| 1 | `media/index.ts:582` main provider | run/request | `args.actor` | `{purpose:'media', caller:'media:generate', runId?}` | `RunCredentialError` → `task.error` via `mediaTaskErrorFromFailure` (§4) |
| 2 | `media/index.ts:585` `custom-image` | same | same | same | same |
| 3 | `routes/media.ts:444` `handleGenerate` ← `POST /api/tools/media/generate` (:1109) | run-driven (tool token) | `mediaActorForRequest(req, grant)` = run's pinned `actor` | `runId: grant.runId` | pre-flight: `multiUser && actor === null` → sync 403 `RUN_ACTOR_REQUIRED` before `createMediaTask` |
| 4 | `routes/media.ts:444` ← `POST /api/projects/:id/media/generate` (:1064; UI, `od media generate` w/o token) | request-driven | `mediaActorForRequest(req, grantDecision.grant)` → `runActorForRequest(req)` | no `runId` | user principal w/o runtime key → 403 `RUNTIME_KEY_REQUIRED`; service → 403 `RUN_ACTOR_REQUIRED` (sync) |
| 5 | `routes/media.ts:780` `GET /api/media/providers/elevenlabs/voices` → `elevenlabs-voices.ts:103` | request-driven | `runActorForRequest(req)` | `{purpose:'media', caller:'media:voices'}` | `sendMediaCredentialError` (§4); drop the `'no ElevenLabs API key'` string sniff at :788 for `RunCredentialError`, keep it for the local message |
| 6 | `server.ts:11070` prompt voice list in `composeDaemonSystemPrompt` | run-driven | `run.actor` (param) | `{purpose:'media', caller:'prompt:voices', runId}` | catch → existing `audioVoiceOptionsError` path; prompt degrades, run continues |
| 7 | `routes/media.ts:1139` `POST /api/research/search` → `research/index.ts:55` | request-driven **and** new tool-token lane | `mediaActorForRequest(req, optionalToolGrantFromRequest(req, {operation:'research:search'}))` | `{purpose:'media', caller:'research:tavily', runId?}` | `ResearchError` envelope (:1147) with `error.code` from §4 |
| 8 | `routes/xai.ts:268` `POST /api/xai/search` | request-driven | `mediaActorForRequest(req, null)` | `{purpose:'media', caller:'xai:search'}` | `sendMediaCredentialError`; today's 401 kept for local `apiKey === ''` |
| 9 | `byok-tools.ts:639`, `:822` senseaudio; `:986` aihubmix | request-driven (BYOK proxy tool loop, `routes/chat.ts:1898`) | `ctx.actor = requestActor(req)` (`chat.ts:139`) | `{purpose:'media', caller:'byok-tool:senseaudio' \| 'byok-tool:aihubmix'}` | catch `RunCredentialError` → `{ok:false, error: err.runErrorCode}` tool result (never throws into the stream); `ctx.upstreamApiKey` stays first choice |
| 10 | `memory-llm.ts:349`, `:517`, `:597`, `:705` via `pickProvider` | run-driven (`server.ts:15777` `actor: run.actor`) / request-driven (`routes/memory.ts:615`) | `options.actor` (already threaded) → `policy.actor` | `{purpose:'memory', caller:'memory:extract', runId?}` | catch → `null` provider → `recordSkip({reason:'no-provider'})`, names-only warn. The multi-user branch (:442-483) is **rewritten**: after local-CLI and chat-BYOK, try `MEDIA_API_KEY:openai` then `MEDIA_MEMORY_PROVIDER_FALLBACKS` through the resolver; `credentialSource:'hub-media'`. `hasUnsupportedMediaProviderConfig` (:371) → `mediaCredentials.describe(actor)` |
| 11 | `routes/media.ts:750` `GET /api/media/config` | request-driven | `runActorForRequest(req)` → `mediaCredentials.describe(actor)` | — | never fails; `hubReachable:false` in body |
| 12 | `routes/media.ts:761` `PUT /api/media/config` | request-driven | — | — | multi-user: any `providers[id].apiKey` non-empty and not a masked placeholder → 400 `USE_USER_SETTINGS` `{details:{providerId, secretName}}`, file untouched; `baseUrl`/`model` → proxied to hub `PUT /me/settings` `mediaProviders[id]` via `hubTargetFor` (F12a); `aliases` still written locally. Local unchanged |
| 13 | `routes/chat.ts:2480` `seedProviderIfMissing` | BYOK stream side effect | — | — | `if (!ctx.multiUser)` gate — never mirror a per-user BYOK key into the shared file |
| 14 | `routes/xai.ts:114/150/199/221/239` OAuth start/complete/status/cancel/disconnect | request-driven | — | — | `multiUser` → 403 `NOT_AVAILABLE_IN_MULTI_USER` (they read/write the shared `xai-tokens.json`) |
| 15 | `execution-isolation/{container.ts:426, uid.ts:245, projection.ts}` | daemon-internal | n/a | n/a | unchanged (masked projection); allowlisted in guard rule B |
| 16 | `migration/legacy-data-migrator.ts:100` | daemon-internal | — | — | unchanged; allowlisted |
| 17 | `cli.ts:2139` `od media generate` | CLI | with `OD_TOOL_TOKEN` → #3; without → #4 | — | argv unchanged; `printMediaHelp` (:2504) gains the multi-user hint |
| 18 | `cli.ts:1950` `od research search` | CLI | new: sends `authorization: Bearer ${OD_TOOL_TOKEN}` when set (mirror :2139-2146) → #7 tool lane | — | `--json` pass-through of `{error}` for parity with `od media` |

Tool-token registry: add `'/api/research/search'` to `CHAT_TOOL_ENDPOINTS` and `'research:search'` to `CHAT_TOOL_OPERATIONS` (`tool-tokens.ts:25-54`). The route keeps `isLocalSameOrigin` for the cookie lane and adds the grant lane exactly like `:1064-1086`.

---

## 4. Error codes & events

### 4.1 Codes (`packages/contracts/src/errors.ts` `API_ERROR_CODES`)

Reused: `RUN_ACTOR_REQUIRED`, `RUNTIME_KEY_REQUIRED`, `RUNTIME_KEY_REJECTED`, `SECRET_MISSING` (wire literal `SECRET_MISSING:MEDIA_API_KEY:<id>` on `run.errorCode`; `details.name` carries the name; enum stays closed), `HUB_UNAVAILABLE`, `USE_USER_SETTINGS`, `NOT_AVAILABLE_IN_MULTI_USER`.

New (after `BYOK_PROFILE_UNKNOWN` :252, comment block "F13a media credential path"): `MEDIA_PROVIDER_UNAVAILABLE_IN_MULTI_USER` — 403; a provider whose only credential path is a host identity on a multi-user daemon.

**No** `MEDIA_SECRET_MISSING` / `MEDIA_PROVIDER_UNKNOWN`: the F11c `SECRET_MISSING:<name>` grammar already prefix-classifies in `run-failure-classification.ts`, F12b P5 and `secretDisplayLabel` (`kind:'media'`).

### 4.2 HTTP mapping — `sendMediaCredentialError(req, res, err: RunCredentialError)` in `routes/media.ts` (exported for xai; research wraps into `ResearchError`)

| code | status | details | note |
|---|---|---|---|
| `HUB_UNAVAILABLE` | 503 | `{retryable:true}` | |
| `RUNTIME_KEY_REJECTED` | 403 | — | |
| `RUN_ACTOR_REQUIRED` | 403 | — | refined to `RUNTIME_KEY_REQUIRED` when `requestPrincipal(req).kind === 'user'` (bare `odc_` bearer, no runtime key) — same rule as `routes/runs.ts:996-1003` |
| `SECRET_MISSING` | 424 | `{name:'MEDIA_API_KEY:<id>', providerId}` | |
| `MEDIA_PROVIDER_UNAVAILABLE_IN_MULTI_USER` | 403 | `{providerId}` | |
| `USE_USER_SETTINGS` (route-raised) | 400 | `{providerId, secretName}` | |

### 4.3 Media task path

`handleGenerate` pre-flights synchronously (no reveal, no key in the route frame): `mediaSecretName(def.provider)` validity and `multiUser && actor === null` → 403 (§4.2 refinement). Everything else resolves inside `generateMedia` first thing; a `RunCredentialError` there lands on `task.error` through `mediaTaskErrorFromFailure` (`media/task-error.ts:27`), which gains: `if (err instanceof RunCredentialError) { code = err.code; status = statusFor(code); details = { name: err.names[0] } }`. `MediaTaskError` (`media/tasks.ts:14`) gains `details?: { name?: string; providerId?: string }`.

`packages/contracts/src/api/media.ts`: `MEDIA_FAILURE_NEXT_STEPS` (:60) gains `'add-account-key'` ("The key lives in the user's hub account; add it under Account & keys" — distinct from `open-settings` so local copy is untouched). `MEDIA_FAILURE_NEXT_STEP_BY_CODE` (:115) gains `RUN_ACTOR_REQUIRED | RUNTIME_KEY_REQUIRED | RUNTIME_KEY_REJECTED → 'sign-in'`, `HUB_UNAVAILABLE → 'retry-later'`, `MEDIA_PROVIDER_UNAVAILABLE_IN_MULTI_USER → 'switch-model'`. `mediaFailureNextStep(signal)` gains `signal.details?.name`: `code === 'SECRET_MISSING' && name?.startsWith('MEDIA_API_KEY:') → 'add-account-key'` (checked before the code map).

### 4.4 Events (names only; every payload asserted value-free)

1. Run diagnostic `design.runs.emit(run, 'diagnostic', { type:'media_credential_source', ...mediaCredentialEventFields(c, providerId), caller, purpose, actorUserId })` — sites #3 (via `grant.runId`), #6, #10; gate `runCredentials.policy !== 'local' || run.actor` (F11cd §4 C) so not-logged-in local runs stay frame-identical.
2. `MediaTaskSnapshot` (contracts + `media/tasks.ts`) gains `credentialOrigin?: MediaCredentialOrigin`, `actorUserId?: string | null`.
3. `captureMediaGenerationResult` (`routes/media.ts:~506`) gains `credential_origin`, `failure_code`; `media_generation_result` analytics event type (`contracts/src/analytics/events/result-events.ts`) grows both optionals.
4. `formatMediaTaskDiagnostic` (`routes/media.ts:~396`) gains `credentialOrigin` on `queued`/`done`/`failed` lines.
5. Memory records: `credentialSource: 'hub-media'` literal added to the existing union next to `'media-config'`.
6. Hub audit — no hub change: `secret_read` rows carry `purpose.kind ∈ {'media','memory'}`, `runId`, `agentId = ctx.caller`, `daemonInstanceId` (`user-secrets-service.ts:176-183`).
7. Log hygiene: every `console.*` in `media-credentials.ts` passes through `redactSecrets` and interpolates only `providerId | secretName | origin | code`.

---

## 5. Isolation & CLI path

**Container / uid child (F13c).** Projection unchanged: `media-config.json` stays credential-masked (`projection.ts:64`); nothing is added to the projection. `CREDENTIAL_KEY_RE` (:44) already matches `token`, so `accessToken`/`refreshToken` are masked today — add a deny-list assertion, not a regex change. Child env: `createAgentRuntimeEnv` (`server.ts:1875`) strips `credentialNames: new Set([...CREDENTIAL_ENV_NAMES, ...MEDIA_PROVIDER_ENV_NAMES])` when `agentRuntimeEnvStripsCredentials` (strict only; local predicate unchanged). Inside the child `od media generate` posts to `/api/tools/media/generate` with `OD_TOOL_TOKEN`; the daemon resolves the RUN's actor, reveals `MEDIA_API_KEY:<id>` daemon-side and calls the provider from the daemon host. Key path: hub → TLS → daemon renderer frame → provider TLS. The child sees the 202 task id and the bytes. Same for `od media wait` and (new) `od research search`.

**Cross-user.** The tool-token lane binds to the run's pinned `run.actor` (C5); `resolve()`/`describe()` never take a `hubUserId` from the request body. A host-identity-only media provider is refused in strict mode (`MEDIA_PROVIDER_UNAVAILABLE_IN_MULTI_USER`) before any spawn rather than borrowing daemon-home state. xAI Grok in multi-user requires `MEDIA_API_KEY:grok`; OAuth routes are gated (§3 #14).

**CLI parity matrix** (`od media …` / `od research …` — both surfaces hit the same endpoints; the CLI never sees a key in any mode):

| command | local, not logged in | local + explicit Native Hub account | multi-user, inside a run (`OD_TOOL_TOKEN`) | multi-user, operator shell (`Bearer odc_`) |
|---|---|---|---|---|
| `od media generate` | unchanged bytes and messages | hub `MEDIA_API_KEY:<id>` wins, else local; `--json` task snapshot gains `credentialOrigin` | daemon reveals with run actor; failure `{code:'SECRET_MISSING', details.name, nextStep:'add-account-key'}` via `exitWithMediaError` | 403 `RUNTIME_KEY_REQUIRED` + existing hint (`cli.ts:8033`) |
| `od media wait` / `scaffold` | no credential | same | same | same |
| `od research search` | unchanged (no header) | same | **new:** sends the tool bearer; daemon uses run actor | 403 `RUNTIME_KEY_REQUIRED`, `--json` `{error}` |
| `od secret set MEDIA_API_KEY:<id> --value-file -` (F12a) | n/a | sets the hub value | — | sets the hub value |

No `od media config` subcommand is added (no new capability; keys go through `od secret`, base URL/model through `od settings`). `printMediaHelp` gains one line: "Multi-user daemons take provider keys from your hub account: `od secret set MEDIA_API_KEY:<provider> --value-file -`."

**Preflight.** `PROCESS_ENV_HAS_CREDENTIALS` is NOT widened to media env names in this slice (strict never reads them; widening risks breaking existing deployments). Follow-up, see §11.

---

## 6. Web changes (reuse F12b; no new component)

1. **DTO** — move `GET /api/media/config` response type to `packages/contracts/src/api/media.ts` as `MediaProviderConfigResponse` = `MediaCredentialDescription` shape (`policy`, `hubReachable`, `providers[id].{configured, source, apiKeyTail, baseUrl, model?}`, `aliases`). `apps/web/src/state/config.ts:825 PublicMediaProviderConfigEntry` consumes it; `AppConfig.mediaProviders[id]` gains read-only `source` (already flows :966) — no new fetch.
2. **Badge helper** — `apps/web/src/runtime/account/credential-badge.ts` gains a sibling (do not overload `credentialBadgeFor`, whose input is agent-shaped):
   ```ts
   export function mediaCredentialBadgeFor(providerId: string, input: {
     mode: AuthMode | null | undefined; accountStatus: UserAccountStatus;
     secrets: readonly Pick<HubSecretMeta, 'name'>[] | null | undefined;   // useUserAccount (F12b)
     providerSource: string | undefined;                                  // AppConfig.mediaProviders[id].source
     credentialsRequired: boolean;                                        // MEDIA_PROVIDERS[].credentialsRequired !== false
     secretHealth: Readonly<Record<string, 'missing' | 'invalid'>> | undefined;
   }): CredentialBadge | null
   ```
   Precedence: `!credentialsRequired` → `null`; `secretHealth[name] === 'invalid'` → `invalid`; `MEDIA_API_KEY:<id>` ∈ secrets or `providerSource === 'hub'` → `hub`; `hubInPlay` (same predicate as `credential-badge.ts:59-63`) and `providerSource ∈ {'stored', external…}` → `local-fallback`; `providerSource === 'env'` → `process-env`; multi-user and nothing → `missing`; pure local → `null` (card byte-identical).
3. **`MediaProvidersSection`** (`SettingsDialog.tsx:7818`) — per provider card render `<CredentialSourceBadge badge onOpenAccount={(name) => openAccountFor(name)} />` (`components/settings/CredentialSourceBadge.tsx`; `openAccountFor` :1663 already pre-fills `SecretSheet`, which groups `MEDIA_SECRET_PREFIX` at :151 and parses `kind:'media'`). When `isMultiUserDaemon` (:1656): replace the API-key input (`media-provider-secret-field`) with badge + "Manage in Account & keys" button (same treatment as the Local CLI tab :5504); Base URL / Model stay editable and save through `PUT /api/media/config` (daemon proxies to hub `mediaProviders`). `hubReachable === false` in `fallback` → `AccountBanner` warning at the section top.
4. **`syncMediaProvidersToDaemon`** (`state/config.ts:~1292`) — in multi-user never send `apiKey`; on 400 `USE_USER_SETTINGS` show `settings.mediaKeyUseAccount {provider}` instead of the generic failure.
5. **Failure copy hooks** — `nextStep === 'add-account-key'` on a media task error renders "Add {provider} key" → `openAccountFor('MEDIA_API_KEY:<id>')` (new branch beside `open-settings` in the media task consumer); `sign-in` reuses the F12b affordance. Research panel / voice picker / X search: on `error.code === 'SECRET_MISSING'` with `details.name` starting `MEDIA_API_KEY:` show the same one-liner with the deep link; `HUB_UNAVAILABLE` → "Hub unreachable — retry". `useUserAccount.setSecretHealth(name, 'missing')` on `SECRET_MISSING` so the Account & keys row highlights (P5 mechanism).
6. **i18n** (`i18n/types.ts` then 19 locales, mechanical commit): `settings.mediaKeyUseAccount`, `settings.mediaKeyManagedInAccount`, `settings.mediaKeyMissingTip`, `settings.mediaProviderHubUnreachable`, `chat.mediaError.addAccountKey`. Badge labels/tooltips reuse `settings.credential*` keys; `settings.secretName.media` exists.
7. Screenshots for the PR: Media providers card with "From hub · Media key · openai" badge (entry point) and the pre-filled `SecretSheet`.

---

## 7. Guard rule — `media provider config readers` (`scripts/guard.ts`, registered after `credential env readers` :1725)

Purely syntactic, no marker comments, pattern of `credentialEnvReaderViolations` (:1585). Export `mediaProviderConfigReaderViolations(sources): string[]` for the e2e guard spec. Scope `apps/daemon/src/**/*.ts`, `apps/daemon/tests/**` excluded, comment lines (`//`, `*`) skipped.

| clause | allowlist | violation |
|---|---|---|
| A — unscoped reader | `media/config.ts`, `services/media-credentials.ts` | line contains `readProviderCredentialUnscoped` (call or import) — "media keys are read only through services/media-credentials.ts (F13a M1)" |
| B — file literal | A + `services/execution-isolation/{container,uid,projection}.ts`, `migration/legacy-data-migrator.ts` | line contains the literal `media-config.json` |
| C — masked reader | A | line contains `readMaskedConfig(` or imports `readMaskedConfig` (routes and memory-llm go through `describe()`) |
| D — CLI lock | — | `cli.ts` imports from `./media/config.js` (today: none; this pins it) |

Existing rules untouched. Arity/actor presence is enforced by typecheck (M3); the deleted `resolveProviderConfig` export makes a 2-arg call a compile error, so no regex arity clause. AGENTS.md "Boundary constraints" gains one bullet naming the seam and the rule.

---

## 8. Red specs (all red at `8712fb55b7`)

### 8.1 Daemon vitest (`apps/daemon/tests/`)

| id | file | assertions |
|---|---|---|
| D1 | `services/media-credentials.test.ts` (fake `RunCredentialSource` like `memory-llm-multi-user.test.ts:29`; injected `readUnscoped` spy) | strict happy: names `{MEDIA_API_KEY:openai}`, `revealOne` → value; result `origin:'hub'`, `baseUrl` from hub `mediaProviders.openai`; `readUnscoped` never called even with `media-config.json` key + `OPENAI_API_KEY` env set. strict `actor:null` → `RUN_ACTOR_REQUIRED`. name absent → `SECRET_MISSING`, `names[0]==='MEDIA_API_KEY:openai'`, `runErrorCode==='SECRET_MISSING:MEDIA_API_KEY:openai'`, zero reveal calls. hub 503 → `HUB_UNAVAILABLE`; 401 → `RUNTIME_KEY_REJECTED`. host-identity-only provider → `MEDIA_PROVIDER_UNAVAILABLE_IN_MULTI_USER`; `hyperframes` → `origin:'none'`, zero hub calls. revealOne ctx has `purpose:'media'`, `runId`, `agentId===ctx.caller`. `createMediaCredentialResolver({multiUser:true, local: <non-null>})` throws. fallback: hub wins; absent → local + `'hub_not_set'`; 503 → local + `'hub_unavailable'`; 401 → `'hub_auth_rejected'`; `baseUrl` hub → local → ''. local: deep-equals today's cascade for env / stored / codex-auth / hermes / xai-tokens fixtures (port `media/config.test.ts:107-722`). `JSON.stringify(cred)` lacks `apiKey`; `mediaCredentialEventFields` value-free. `describe()` strict: `configured/source:'hub'/apiKeyTail:''`, never `readMasked`; hub down → `hubReachable:false`. `mediaSecretName('nope')` throws; every `MEDIA_PROVIDERS` id passes `BYOK_PROFILE_ID_PATTERN`. `// @ts-expect-error` on `generateMedia` without `actor`, `searchResearch` without `actor`, `BYOKToolContext` without `actor`. |
| D2 | `services/run-credentials.test.ts` (extend :309) | fallback: hub has `MEDIA_API_KEY:img` → value, exactly 1 settings GET + 1 reveal; hub lacks it → `null`, zero reveals; reveal 503 → `null`, no throw, one throttled warn; settings 401 → `null`; strict unchanged; `settingsNamesFor` returns `mediaProviders` with only `{baseUrl, model}` strings (extra keys dropped); local source → `{kind:'none'}`; reveal body `purpose.agentId === ctx.agentId`. |
| D3 | `routes/media-credentials-routes.test.ts` (functionProxy harness of `media/policy-routes.test.ts`) | multi-user: `POST /api/projects/:id/media/generate` as service → 403 `RUN_ACTOR_REQUIRED`, `createMediaTask` not called; as bare `odc_` user → 403 `RUNTIME_KEY_REQUIRED`; as user with runtime key → 202 and resolver spy saw that actor. `POST /api/tools/media/generate` with a token for run actor A → spy saw A although `req.principal.kind==='service'`; run evicted → 403. `GET /api/media/config` → per-provider hub view, shared file with a key → `configured:false`, body contains no tail. `PUT /api/media/config {openai:{apiKey:'sk-x'}}` → 400 `USE_USER_SETTINGS` `details.secretName==='MEDIA_API_KEY:openai'`, file unchanged; `{openai:{baseUrl}}` → `hubTargetFor` PUT with `mediaProviders.openai.baseUrl`. `/api/xai/oauth/*`, `/api/xai/auth/status` → 403 `NOT_AVAILABLE_IN_MULTI_USER`. `/api/research/search` with tool token → resolver called with the run actor, `caller:'research:tavily'`; `SECRET_MISSING` → 424 `error.code`. voices route `SECRET_MISSING` → 424; `HUB_UNAVAILABLE` → 503. Local mode: all routes unchanged (existing `elevenlabs-voices.test.ts`, `research.test.ts` green with the mechanical arg). |
| D4 | `memory-media-provider-fallback.test.ts` + `memory-llm-multi-user.test.ts` (rewrite :79, not delete) | strict + actor A + hub `MEDIA_API_KEY:openai` → `pickProvider` `kind:'openai'`, `credentialSource:'hub-media'`, hub value; hub lacks it → `null`, `reason:'no-provider'`, `readMasked` spy not called; `RunCredentialError` → `null` + names-only warn; single-user unchanged. |
| D5 | `byok-tools.test.ts` (extend) | strict + `upstreamApiKey:''` → resolver with `ctx.actor`; error → `{ok:false, error:'SECRET_MISSING:MEDIA_API_KEY:senseaudio'}` with no value. |
| D6 | `routes/chat-proxy-multi-user.test.ts` (extend) | after a BYOK tool-loop stream in multi-user the shared `media-config.json` has no `senseaudio.apiKey`; local mode still seeds. |
| D7 | `log-redaction-media.test.ts` | fake provider 401 echoing the key → `console.*`, `task.error.message`, run events, `formatMediaTaskDiagnostic`, `GET /api/media/tasks/:id` bodies contain no value; static: no `providerNote` template in `media/index.ts` references `apiKey`; every `console.*` in `media-credentials.ts` passes `redactSecrets` or names only. |
| D8 | `execution-isolation/projection.test.ts` (extend) + `server` env test | `{accessToken, refreshToken, apiKey}` masked, `baseUrl` untouched (lock); `createAgentRuntimeEnv` strict strips `FAL_KEY`/`ELEVENLABS_API_KEY`; local predicate unchanged. |
| D9 | `media/task-error.test.ts` | `mediaTaskErrorFromFailure(RunCredentialError SECRET_MISSING [MEDIA_API_KEY:openai])` → `{status:424, code:'SECRET_MISSING', details.name, nextStep:'add-account-key'}`; `HUB_UNAVAILABLE` → `{503, retryable:true, 'retry-later'}`; `MEDIA_PROVIDER_UNAVAILABLE_IN_MULTI_USER` → `'switch-model'`. |

### 8.2 Contracts (`packages/contracts/tests/`)
`MEDIA_PROVIDER_UNAVAILABLE_IN_MULTI_USER` present; `mediaFailureNextStep({code:'SECRET_MISSING', details:{name:'MEDIA_API_KEY:openai'}}) === 'add-account-key'`; `{code:'SECRET_MISSING', details:{name:'ANTHROPIC_API_KEY'}}` unchanged; `MediaTaskSnapshot.credentialOrigin` / `MediaProviderConfigResponse` typecheck; `'add-account-key'` ∈ `MEDIA_FAILURE_NEXT_STEPS`.

### 8.3 Guard (`e2e/tests/scripts/guard-f13a-boundaries.test.ts`, pattern `guard-f11c-boundaries.test.ts`)
G1: synthetic sources — `routes/foo.ts` calling `readProviderCredentialUnscoped(` → flagged; `routes/foo.ts` with the `media-config.json` literal → flagged; `memory-llm.ts` calling `readMaskedConfig(` → flagged; `cli.ts` importing `./media/config.js` → flagged; both allowlisted files and comment lines → clean; `pnpm guard` green on the branch.

### 8.4 e2e HTTP boundary (`e2e/tests/auth/`, vitest, fake hub `e2e/lib/collab-hub-core`)

**Fake media provider** `e2e/lib/vitest/mock-media-provider.ts` (clone of `mock-openai.ts:22-60`): `POST /v1/images/generations` → 1×1 PNG `b64_json`; `GET /v1/voices` (ElevenLabs shape); `POST /search` (Tavily shape). Records per request `{path, authorizationTail: last 4 chars, xiApiKeyTail}` — never the full value (mirrors the fake hub's `authorizationKeyTail`). Base URL injected per user via `hub.putSettings(member, {mediaProviders:{'custom-image':{baseUrl}, elevenlabs:{baseUrl}, tavily:{baseUrl}}})` — this is what makes hub `mediaProviders` load-bearing. Provider under test for generation: `custom-image` (`renderCustomOpenAIImage`, `media/index.ts:1115`, requires `baseUrl`, sends `Bearer ${apiKey}`).

**E1 `multi-user-media-credentials.test.ts`** — env `multiUserDaemonEnv(hub, webPort, { PATH: mocks/bin overlay, OD_MOCKS_TRACE, OD_MOCKS_NO_DELAY:'1', OD_OPENAI_API_KEY:'sk-DAEMON', OD_MULTI_USER_ALLOW_PROCESS_KEYS:'1', OD_MEDIA_CONFIG_DIR:<scratch> })`; scratch pre-seeded with `{providers:{'custom-image':{apiKey:'sk-SHARED', baseUrl:<fake>}}}`. Fake agent runtime (`createFakeAgentRuntimes(['codex'])`) gains a prompt branch that shells `"$OD_NODE_BIN" "$OD_BIN" media generate --surface image --model custom-image --prompt canary --json` then `od media wait`, and another that shells `od research search --query canary --json`.
1. `browserLogin(A/B)`; `hub.setSecret(A,'MEDIA_API_KEY:custom-image','sk-A')`, `(B,…,'sk-B')`; `putSettings` baseUrl for both. A and B each start a run → provider saw exactly two image requests, tails `sk-A` / `sk-B`; never `sk-SHARED` / `sk-DAEMON`.
2. `hub.revealsFor(A)` has one entry `names:['MEDIA_API_KEY:custom-image']`, `purpose.kind==='media'`, `purpose.runId===run.id`, `purpose.agentId==='media:generate'`.
3. A's run events contain `media_credential_source{origin:'hub', providerId:'custom-image', actorUserId:uA}`; the fake agent's env dump has no `OD_OPENAI_API_KEY`/`sk-`; no `sk-` anywhere in `/api/runs/:id/events`.
4. `hub.setSecret(B, name, null)`; B runs → task `error.code==='SECRET_MISSING'`, `details.name==='MEDIA_API_KEY:custom-image'`, `nextStep==='add-account-key'`; provider request count unchanged.
5. `hub.setSecretsUnavailable(true)` → A's task `HUB_UNAVAILABLE`, `retryable:true`, provider not called.
6. Cookie A `POST /api/projects/:id/media/generate` (UI lane) → tail `sk-A`. `Bearer OD_API_TOKEN` → 403 `RUN_ACTOR_REQUIRED`; `Bearer A.controlKey` → 403 `RUNTIME_KEY_REQUIRED`.
7. Request-driven parity as A: `GET /api/media/providers/elevenlabs/voices` → 200, `xiApiKeyTail` = A's `MEDIA_API_KEY:elevenlabs`; `POST /api/research/search` → 200, Tavily tail = A's `MEDIA_API_KEY:tavily`; `POST /api/xai/search` with no `MEDIA_API_KEY:grok` → 424 `SECRET_MISSING`; `POST /api/xai/oauth/start` → 403 `NOT_AVAILABLE_IN_MULTI_USER`.
8. `od research search` inside A's run (fake-agent branch) → 200 via tool bearer (red: endpoint not in `CHAT_TOOL_ENDPOINTS`); from an operator shell with `Bearer odc_` → exit 4, `error.code==='RUNTIME_KEY_REQUIRED'`.
9. `GET /api/media/config` as A → `providers['custom-image'] = {configured:true, source:'hub', apiKeyTail:''}`, `baseUrl` from hub; as B (secret deleted) → `configured:false`; body has no `sk-`. `PUT /api/media/config {openai:{apiKey:'x'}}` → 400 `USE_USER_SETTINGS`; on-disk scratch file unchanged.
10. BYOK tool-loop stream as A (senseaudio) → scratch `media-config.json` still lacks `senseaudio.apiKey`.
11. `suite.report` daemon log contains no `sk-` value.

**E2 `local-hub-media-fallback.test.ts`** (no `OD_MULTI_USER`; explicit Native Hub account from `hub.issueKeyPair(A)` as in `local-hub-fallback.test.ts`; scratch `custom-image.apiKey='sk-LOCAL'`, baseUrl → fake):
1. Hub `sk-HUB` → provider tail `sk-HUB`; `GET /api/media/config` source `'hub'`; event `media_credential_source{origin:'hub', policy:'fallback'}`.
2. Secret deleted → `sk-LOCAL`, `fallbackReason:'hub_not_set'`, source `'stored'`.
3. `setSecretsUnavailable(true)` → `sk-LOCAL`, task succeeds, `fallbackReason:'hub_unavailable'`.
4. No Native Hub account configured → `sk-LOCAL`, zero hub requests, **no** `media_credential_source` event, `GET /api/media/config` shape as today; `apps/daemon/tests/media/*` and `e2e/tests/dialog/*` green with only the mechanical `actor/credentialContext/mediaCredentials` arg.

**E3** (F13c Docker lane, extend `e2e/tests/isolation/*`): A's container `cat $OD_DATA_DIR/media-config.json` shows only `od:masked:` values; `env` lacks every `MEDIA_PROVIDER_ENV_NAMES` name; `od media generate` inside the container succeeds and the provider saw A's tail.

### 8.5 Web vitest (`apps/web/tests/`) + Playwright
- `runtime/account/credential-badge.test.ts` (extend): `mediaCredentialBadgeFor` matrix from §6.2 incl. pure-local → `null`, `credentialsRequired:false` → `null`.
- `components/SettingsDialog.media-multi-user.test.tsx`: multi-user hides the key input, shows `data-variant="missing"` badge; click opens `SecretSheet` with `MEDIA_API_KEY:openai` pre-filled; save payload has no `apiKey`; 400 `USE_USER_SETTINGS` renders `settings.mediaKeyUseAccount`; local not-logged-in snapshot unchanged.
- `packages/contracts` + web: media task error with `nextStep:'add-account-key'` renders the "Add key" CTA calling `openAccountFor('MEDIA_API_KEY:openai')`.
- **U1** `e2e/ui/multi-user-media-providers.test.ts` (pattern `multi-user-account-keys.test.ts`; `test`/`expect` from `@/playwright/suite`): login A → Settings → Media providers: OpenAI card shows `missing` badge, no key input; click → sheet pre-selected; save → badge `hub`. Screenshot pair for the PR.

Run: `pnpm guard && pnpm typecheck && pnpm --filter @open-design/contracts test && pnpm --filter @open-design/daemon test && pnpm --filter @open-design/web test && (cd e2e && pnpm test tests/auth tests/scripts tests/collab/hub-conformance.test.ts)`.

---

## 9. Implementation order (one PR, commits in this order)

1. **Contracts** — `MEDIA_PROVIDER_UNAVAILABLE_IN_MULTI_USER`, `'add-account-key'`, `mediaFailureNextStep` details branch, `MediaTaskSnapshot`/`MediaTaskError` fields, `MediaProviderConfigResponse`, analytics optionals. Red: 8.2.
2. **`run-credentials.ts`** — `parseSettingsBody` carries `mediaProviders`; `settingsNamesFor`; `revealOne` fallback semantics; `RunCredentialContext.agentId`. Red: D2.
3. **`media/config.ts`** — rename body to `readProviderCredentialUnscoped` (+`source`), export `MEDIA_PROVIDER_ENV_NAMES`, delete `resolveProviderConfig`. Typecheck goes red at all 11 sites — intentional.
4. **`services/media-credentials.ts`** + D1.
5. **Mechanical threading** (separate commit): `generateMedia`, `searchResearch`, `listElevenLabsVoiceOptions`, `BYOKToolContext`, `pickProvider`, `composeDaemonSystemPrompt`; the ~115 `generateMedia(` test call sites and `media/config.test.ts` ported to the new names (`actor:null`, `credentialContext:{purpose:'media', caller:'media:generate'}`, `mediaCredentials: createLocalMediaCredentialResolver(...)`).
6. **Routes** — `mediaActorForRequest`, `sendMediaCredentialError`, pre-flight 403, `GET/PUT /api/media/config`, xAI gating, `seedProviderIfMissing` gate, research tool lane + `cli.ts` bearer, `mediaTaskErrorFromFailure` branch, events, child-env strip set. Red: D3–D9.
7. **Guard rule** + G1 + AGENTS.md bullet.
8. **e2e** — fake media provider, E1, E2, E3.
9. **Web** — DTO consumption, `mediaCredentialBadgeFor`, `MediaProvidersSection`, `syncMediaProvidersToDaemon`, nextStep branch, i18n (mechanical commit), U1.
10. `multi-user-design.md` §9 row F13a → landed pointer to this file; `docs/deployment/self-hosted-hub/` guide paragraph on `MEDIA_API_KEY:<id>`.

---

## 10. Decisions (judge disagreements resolved)

1. **Winner: candidate 3**, with the grafts below. Candidate 2's pick by the product owner is overruled because (a) shared `baseUrl` in strict lets any user `PUT` a logging proxy that receives another user's hub key (security reviewer and daemon maintainer both call it fatal), and (b) "no CLI change" leaves the model's `od research search` shell-out dead in every multi-user run.
2. **Error vocabulary: reuse `RunCredentialError` + `SECRET_MISSING:MEDIA_API_KEY:<id>`** (all three judges). No `MediaCredentialError`, no `MEDIA_SECRET_MISSING`/`MEDIA_PROVIDER_UNKNOWN`. Only the `'add-account-key'` nextStep is new, keyed on `details.name`. One new code: `MEDIA_PROVIDER_UNAVAILABLE_IN_MULTI_USER`.
3. **Where the key is resolved: inside `generateMedia`, first thing** (daemon maintainer, product owner; security reviewer's graft i). `handleGenerate` pre-flights only actor presence and provider validity → synchronous 403/400 before the task row. Hub failures land on `task.error`. Candidate 3's route-frame pre-resolution is dropped.
4. **`revealOne` amended in place + one additive `settingsNamesFor`** (daemon maintainer's graft 6; security reviewer accepts "one small semantic change + one names-only method"). Candidate 1's `settingsSnapshot`/`revealNamed` and deletion of `revealOne` are rejected. `describe()` and per-user `baseUrl` need a names-only accessor, so `settingsNamesFor` is the irreducible addition.
5. **`baseUrl`/`model` in strict come from hub `mediaProviders` only** (candidates 1 & 3; two judges). The daemon carries the block it currently drops; `PUT /api/media/config` proxies them to the hub. Custom-image therefore works in multi-user only after the user sets a base URL — the web change §6.3 is in-PR, not deferred.
6. **No module-level installable singleton, no runtime sentinel** (product owner and daemon maintainer call candidate 1's `installMediaCredentialSource` fatal: pre-install default fails open). Structural replacement for the security reviewer's `MEDIA_CREDENTIAL_UNSCOPED_READ` graft: the strict resolver is built with `local: null` and the factory throws if a multi-user resolver receives a local source, so there is no code path from strict to the unscoped reader.
7. **Guard flags the renamed symbol, the file literal, and `readMaskedConfig`** (security reviewer graft a, product owner) — stronger than candidate 2's same-line `credential` substring and candidate 3's two-name ban. No regex arity clause; deleting the old export makes typecheck the arity gate.
8. **A host-identity-only provider is refused in strict mode** with a named code (security reviewer graft g) rather than silently returning `apiKey:''` or threading an unrelated runtime credential. Hyperframes (no identity) stays allowed.
9. **xAI OAuth routes gated 403 `NOT_AVAILABLE_IN_MULTI_USER`** in this slice (all judges).
10. **`GET /api/media/config` in multi-user returns hub names-only metadata, never a tail** (product owner's graft over candidate 2's blanket `configured:false`; candidate 3's "hub tail belongs to Account & keys" over candidate 1's hub tail).
11. **Defence-in-depth split**: child-env strip set widened to `MEDIA_PROVIDER_ENV_NAMES` (one line, strict-only, cheap red spec) — in. `PROCESS_ENV_HAS_CREDENTIALS` preflight widening — out (may break existing deployments; strict never reads those names). `CREDENTIAL_KEY_RE` extension — no-op (already matches `token`), replaced by a lock test.
12. **`RUNTIME_KEY_REQUIRED` refinement is in** (product owner), via one shared helper — cheap and consistent with `routes/runs.ts:996`.
13. **Hub audit `agentId = ctx.caller`** (security reviewer graft c, daemon maintainer graft 4). The hub treats the field as opaque; F13d's audit view should label it "caller".
14. **Web scope trimmed** to badge + multi-user card + `syncMediaProvidersToDaemon` + `add-account-key` branch + one Playwright spec; i18n and test threading land as mechanical commits (all judges on diff discipline). Per-panel copy for research/voices/xai is code-driven from `error.code` + `details.name`, no bespoke components.

---

## 11. Out of scope (record in the PR "Adjacent issues")

- Per-user OAuth borrows for Grok/OpenAI in multi-user (`~/.codex/auth.json`, `~/.hermes/auth.json`, `xai-tokens.json`) — needs a hub `MEDIA_OAUTH:*` grammar.
- Per-actor identity for legacy host-identity providers; Hyperframes remains identity-free.
- `PROCESS_ENV_HAS_CREDENTIALS` widening to `MEDIA_PROVIDER_ENV_NAMES` (warning-level follow-up).
- `od settings migrate-to-hub` covering media keys (F12a owns migration); `od media config` subcommand (not added).
- Routine-triggered media (F13b owns the routine actor; flows through this resolver once `backgroundRunActor()` is owner-derived).
- Rewrap / audit UI labelling for `purpose:'media'` and the `agentId` "caller" column (F13d).
- Removing the local-mode client-supplied BYOK key path, which is why `seedProviderIfMissing` exists (F12b+1).
- Rotating a revealed key mid-task; long video polls keep the key in the renderer frame for the task lifetime (same residual as F11c).
- Per-provider `credentialSource` in `AppConfigReadPrefs` (agents only); media uses `GET /api/media/config.source`.

## 12. Open questions

1. **Hub `mediaProviders` is per-user only.** An operator cannot pre-set a fleet-wide base URL (e.g. an Azure gateway) in strict. Accept for F13a; a hub-side org default is a later hub decision.
2. **Memory extraction reveal volume.** Strict `pickProvider` may now issue one hub reveal per extraction when the user holds `MEDIA_API_KEY:openai` (names cached 60 s, reveals never cached by design). Acceptable; mirrors the F11c local-CLI path. Revisit if hub audit volume becomes a cost.
3. **`GET /api/media/config` `source` in local-fallback mode** becomes `'hub'` when the hub overrides. `mergeDaemonMediaProviders` (`state/config.ts:~1224`) passes unknown `source` strings through; the implementer must confirm no branch equates `configured && !apiKeyTail` with "env".
4. **`MEDIA_FAILURE_NEXT_STEP_BY_CODE` for `MEDIA_PROVIDER_UNAVAILABLE_IN_MULTI_USER`** — `'switch-model'` assumes another allowed model exists; if the run policy allows only a host-identity provider, `'unsupported'` reads better. Decide when wiring the media policy for runs.
5. **Fake-hub `mediaProviders` validation** — the fake store types the block as `Record<string, Record<string, unknown>>` (`store.ts:66`); align it with the real hub's `{baseUrl?, model?}` validator in `conformance.ts` so the e2e stays honest.

Diff estimate: ~900 LOC daemon (excluding mechanical test threading) + ~250 web + tests.
