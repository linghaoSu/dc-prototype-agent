# F11c + F11d — Per-run credential injection (`strict` / `fallback`)

Base: candidate 1 (isolation-first) with grafts from candidates 2 and 3 as agreed by all three judges. Anchors verified against `apps/daemon/src` @ 83ad2c7140 (worktree HEAD e8c888ada6 matches on every anchor line quoted below).

---

## 1. Invariants (each has a red spec in §12)

| # | Invariant |
|---|---|
| **C1 Single seam** | The only code that turns an agent id into credential-bearing env for a child process is `services/run-credentials.ts`. Every other call of `agentCliEnvForAgent(` outside the allowlist `{app-config.ts, services/run-credentials.ts, cli.ts, tests/**}` must be wrapped on the same line by `stripCredentialEnv(`. Guard rule is purely syntactic — **no marker comments**. |
| **C2 Strict = hub only** | With `OD_MULTI_USER=1`, a `CREDENTIAL_ENV_NAMES` key is present in the resolved `agentCliEnv` iff its value came from `POST /api/v1/me/secrets/reveal` authorized by THIS run's `actor.runtimeKey`. The actor key is only the Native Hub bearer and is never projected as an agent credential. App-config, `process.env` and other users' values are stripped **before** merge, and a post-condition assertion re-checks after merge. |
| **C3 Keys never rest** | Reveal results live only in the `startChatRun` closure (`configuredAgentEnv`, `spawnedAgentEnv`) and the child env. Never on `run.*`, `durableRunState`, `statusBody`, SSE payloads, logs, caches (settings cache holds names+tails only; reveal is never cached). |
| **C4 Fail closed** | Strict: hub 0/5xx/timeout ⇒ `HUB_UNAVAILABLE`; hub 401/403 ⇒ `RUNTIME_KEY_REJECTED`; required name absent ⇒ `SECRET_MISSING:<name>`; `actor === null` ⇒ `RUN_ACTOR_REQUIRED`. None consult app-config. |
| **C5 Actor pinned per run** | `run.actor` is set once at the `internalRunCreation.start` choke point; the same actor serves the initial attempt, every same-run retry, and (by inheritance) continuation/repair children. Idempotent replay by another user ⇒ `RUN_ACTOR_MISMATCH`. |
| **C6 Single-user unchanged** | `!multiUser` and not logged into a hub ⇒ env byte-identical to today (§13). |

---

## 2. `RunCredentialSource`

### 2.1 Module `apps/daemon/src/services/run-credentials.ts` (new)

Imports: `RunActor` from `../auth/principal.js`; `HubClient`, `isHubUnavailable` from `../auth/hub-client.js`; `agentCliEnvForAgent`, `credentialEnvNamesForAgent`, `stripCredentialEnv`, `AGENT_CLI_ENV_KEYS` from `../app-config.js`; `CREDENTIAL_ENV_NAMES` from `@open-design/contracts`; `ensureUserRuntimeHomes` from `./user-runtime-homes.js`; `createHash` from `node:crypto`. No Express, no db.

```ts
export type RunCredentialPurpose = 'run' | 'routine' | 'media' | 'memory' | 'sync';   // == hub REVEAL_PURPOSE_KINDS
export type RunCredentialPolicy  = 'strict' | 'fallback' | 'local';
export type CredentialSourceKind = 'hub' | 'local' | 'hub+local' | 'none';
export type CredentialOrigin     = Record<string /* ENV name */, 'hub' | 'local'>;

export interface RunCredentialContext {
  runId?: string;
  purpose: RunCredentialPurpose;
  /** F11d SECRET_INVALID retry: names whose hub value the provider rejected; take the local value this time. */
  forceLocalNames?: readonly string[];
}

export interface RunCredentialResolution {
  agentCliEnv: Record<string, string>;      // drop-in for configuredAgentEnv; bypasses validateAgentCliEnv
  agentModels?: AppConfigPrefs['agentModels'];
  source: CredentialSourceKind;
  origin: CredentialOrigin;                 // names only
  hubNames: string[]; localNames: string[]; unavailable: string[];
  /** names for which app-config held a value that a hub value overrode (fallback only) — SECRET_INVALID retry gate */
  localFallbackAvailable: ReadonlySet<string>;
  fallbackReason?: 'hub_unavailable' | 'hub_auth_rejected';
  hubReachable: boolean | null;             // null = hub not consulted
  homes?: { CLAUDE_CONFIG_DIR: string; CODEX_HOME: string; OPENCODE_TEST_HOME: string; HOME: string };
}

export class RunCredentialError extends Error {
  readonly code: 'HUB_UNAVAILABLE' | 'RUNTIME_KEY_REJECTED' | 'SECRET_MISSING' | 'RUN_ACTOR_REQUIRED' | 'BYOK_PROFILE_UNKNOWN';
  readonly names: readonly string[];        // never values
  readonly retryable: boolean;              // HUB_UNAVAILABLE only
  /** literal run.errorCode: `SECRET_MISSING:<names[0]>` for SECRET_MISSING, bare code otherwise */
  get runErrorCode(): string;
}

export interface RunCredentialSource {
  readonly policy: RunCredentialPolicy;
  resolve(actor: RunActor | null, agentId: string, ctx: RunCredentialContext): Promise<RunCredentialResolution>;
  resolveByok(actor: RunActor | null, profileId: string, ctx: RunCredentialContext): Promise<ByokChatProviderConfig>;
  revealOne(actor: RunActor | null, name: string, ctx: RunCredentialContext): Promise<string | null>;   // F13a seam; strict semantics, null in local
  forgetUser(hubUserId: string): void;      // drops the settings cache entry
}

/** Names-only projection for events/logs. Asserted in tests to contain no value. */
export function credentialSourceEventFields(r: RunCredentialResolution): {
  source; hubNames; localNames; unavailable; origin; fallbackReason?; hub_reachable;
};
```

### 2.2 Required-name table (`app-config.ts`, exported next to `AGENT_CLI_AUTH_ENV_KEYS` :245)

`credentialEnvNamesForAgent(agentId) = AGENT_CLI_ENV_KEYS.get(agentId) ∩ CREDENTIAL_ENV_NAMES`, with any-of sets:

| agent | any-of set | primary (reported in `SECRET_MISSING:`) |
|---|---|---|
| claude | `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN` | `ANTHROPIC_API_KEY` |
| codex | `CODEX_API_KEY`, `OPENAI_API_KEY` | `CODEX_API_KEY` |
| others | ∅ (CLI authenticates from its per-user home) | — |

`stripCredentialEnv(env)`: returns a copy with every `CREDENTIAL_ENV_NAMES` key deleted.

### 2.3 `LocalAppConfigCredentialSource` — `createLocalCredentialSource({ readAppConfig, dataDir })`, policy `'local'`

Today's behaviour verbatim: `agentCliEnv = agentCliEnvForAgent(appConfig.agentCliEnv, agentId)` (server.ts:12457), `agentModels = appConfig.agentModels`, `source: localNames.length ? 'local' : 'none'`, `origin[name]='local'` for present credential names, `hubReachable: null`, no `homes`. Also exposes `hasAny(agentId, names)`.

### 2.4 `HubCredentialSource` — `createHubCredentialSource({ policy: 'strict'|'fallback', hub: HubSecretsClient, local, dataDir, daemonInstanceId, now, settingsCacheMs = 60_000, timeoutMs })`

`timeoutMs`: **5 000 strict, 2 000 fallback** (a slow-but-up hub must not add 5 s to every local run).

`resolve(actor, agentId, ctx)`:

1. `actor === null` → strict: throw `RUN_ACTOR_REQUIRED`; fallback: return `local.resolve(...)`.
2. `base = local.resolve(agentId)`. Build `nonSecretBase` = `base.agentCliEnv` minus every `CREDENTIAL_ENV_NAMES` key. Fallback keeps the stripped credential values aside as `localSecrets`.
3. `settings = settingsFor(actor)`: `GET /api/v1/me/settings` with `Bearer actor.runtimeKey`. Cache `Map<hubUserId, {doc, at}>`, TTL 60 s, positive-only, insertion-order LRU cap 256 (pattern of `auth/resolve-principal.ts:128-150`). Cached doc = `settings`, `secrets[].{name,tail}`, `catalog` — never a value. Strict: unavailable → `HUB_UNAVAILABLE` unless a fresh cache entry exists; 401/403 → `RUNTIME_KEY_REJECTED`. Fallback: mark `hubDown`, reason as above.
4. `wanted = credentialEnvNamesForAgent(agentId) − ctx.forceLocalNames`, **intersected with `settings.secrets[].name`** (skips the round-trip when the user set nothing; makes `unavailable` deterministic). If non-empty: `POST /api/v1/me/secrets/reveal` `{ names: wanted, purpose: { kind: ctx.purpose, runId: ctx.runId, daemonInstanceId, agentId } }`. Never cached. Only `values` and `unavailable` are read (`reasons` ignored).
   - strict: 0/5xx → `HUB_UNAVAILABLE`; 401/403 → `RUNTIME_KEY_REJECTED`; no value for any member of an any-of set → `SECRET_MISSING` names `[primary]`.
   - fallback: per name: in `forceLocalNames` → local; `values[name]` → hub (`hubNames`, `origin='hub'`, and if `localSecrets[name]` exists add to `localFallbackAvailable`); else local (`localNames`). Hub 0/5xx → all local, `fallbackReason:'hub_unavailable'`; 401/403 → all local, `fallbackReason:'hub_auth_rejected'`.
5. Merge: `env = { ...nonSecretBase, ...routingEndpointsFrom(settings.agentEnv[agentId]), ...secrets }`. Routing endpoints are the supported `*_BASE_URL` values; binary and model-routing fields remain non-secret runtime configuration.
6. Strict only: `homes = ensureUserRuntimeHomes(dataDir, actor.hubUserId)` (§8) and `env.CLAUDE_CONFIG_DIR/CODEX_HOME/OPENCODE_TEST_HOME/HOME` are **overwritten** with them.
7. `agentModels`: strict → `settings.agentModels ?? {}`; fallback → per agent `settings.agentModels?.[agentId] ?? appConfig.agentModels?.[agentId]`.
8. `source`: strict `'hub'`; fallback `hubNames && localNames ? 'hub+local' : hubNames ? 'hub' : localNames ? 'local' : 'none'`.
10. Post-condition (always on): strict ⇒ `∀ name ∈ CREDENTIAL_ENV_NAMES: env[name] === undefined || hubNames.includes(name)`; violation throws `Error('run-credentials invariant C2 violated')` (programming error, never a fallback).

`resolveByok` — §6. `revealOne` — strict: single-name reveal with the same error mapping; fallback/local: `null`. `forgetUser` — deletes the settings cache entry.

### 2.5 Construction (server.ts)

After `db` exists (~:3426) so `daemonInstanceId = readAppConfigSync(RUNTIME_DATA_DIR).installationId ?? \`${os.hostname()}:${process.pid}\``, placed next to `internalRunCreation` (:8429):

```ts
const localCredentialSource = createLocalCredentialSource({ readAppConfig, dataDir: RUNTIME_DATA_DIR });
const runCredentials: RunCredentialSource = multiUser
  ? createHubCredentialSource({ policy: 'strict', hub: principalAuth!.hub, local: localCredentialSource, dataDir: RUNTIME_DATA_DIR, daemonInstanceId })
  : createLocalModeCredentialSource({ local: localCredentialSource, hubFor: (apiUrl) => createHubClient(apiUrl), readImplicitActor, dataDir: RUNTIME_DATA_DIR, daemonInstanceId });
```

`createLocalModeCredentialSource`: `readImplicitActor()` null → delegate to `local` (`policy:'local'`); non-null → per-`actor.hubUrl` memoised `createHubCredentialSource({ policy:'fallback', ... })`. Its `policy` getter reports `'fallback'` when an actor is present, `'local'` otherwise.

### 2.6 Error codes in contracts (`packages/contracts/src/errors.ts` `API_ERROR_CODES`, :229 region)

Add: `RUN_ACTOR_REQUIRED`, `RUNTIME_KEY_REQUIRED`, `RUNTIME_KEY_REJECTED`, `RUN_ACTOR_MISMATCH`, `SECRET_MISSING`, `SECRET_INVALID`, `BYOK_CLIENT_KEY_REFUSED`, `BYOK_PROFILE_UNKNOWN`. (`HUB_UNAVAILABLE` exists.) The `:<name>` suffix rides on `run.errorCode` as a literal string (`SECRET_MISSING:ANTHROPIC_API_KEY`) and in SSE `details.name`; the enum stays closed.

Classifier (`run-failure-classification.ts`, auth branch ~:1003, prefix-match after `normalizeCode`):

| code | category / detail / user_action | retryable | evidence |
|---|---|---|---|
| `HUB_UNAVAILABLE` | `upstream_unavailable` / `hub_unavailable` (new `TrackingRunFailureDetail`) / `retry` | true | structured_code |
| `SECRET_MISSING:*` | `auth` / `missing_api_key` / `configure_secret` (new `TrackingRunFailureUserAction`) | false | structured_code |
| `SECRET_INVALID:*` | `auth` / `invalid_api_key` / `configure_secret` | false | structured_code |
| `RUNTIME_KEY_REJECTED`, `RUNTIME_KEY_REQUIRED`, `RUN_ACTOR_REQUIRED` | `auth` / `auth_required` / `login` | false | structured_code |

`shared-enums.ts:292` and `:525` grow accordingly. `cli.ts` `od run info` gets a one-line hint per code (`SECRET_MISSING:X` → "set X in your hub account settings"; `HUB_UNAVAILABLE` → "hub unreachable; retry or check `od auth whoami`"). **Web copy / i18n / P5 rows are F12b.**

---

## 3. `run.actor` lifecycle

### 3.1 Type (`auth/principal.ts:66`)

```ts
export type RunActor = {
  hubUserId: string; hubUrl: string; username: string;
  origin: 'principal' | 'local-implicit';   // §9: SECRET_INVALID fallback only for 'local-implicit'
  readonly runtimeKey: string;              // non-enumerable, frozen, dropped by JSON.stringify
};
export function sealRunActor(input): RunActor;   // defineProperty(runtimeKey,{enumerable:false}); freeze; toJSON → {hubUserId, username, origin}
export function actorFromPrincipal(p: Principal, opts: { linkUrl: (hubUrl: string) => string }): RunActor | null;
   // user && runtimeKey !== null → sealRunActor({..., origin:'principal'}); else null
```

### 3.2 Fields on `ChatRun` (`runtimes/chat-run-records.ts:159`)

`actor?: RunActor | null` (in-memory, sealed); `actorUserId?: string | null` (the only persisted field); `credentialSource?: CredentialSourceKind`; `credentialOrigin?: CredentialOrigin`; `credentialInvalidNames?: string[]`; `credentialForceLocal?: string[]`; `credentialInvalidRetryUsed?: boolean`. None hold values.

### 3.3 Creation = the choke point

`InternalRunCreationService.start(run, analytics, starter, actor: RunActor | null)` — **required 4th param** (services/internal-run-service.ts:106-110; impl :192-199). Body:

```ts
if (deps.requireActor && actor === null) throw new RunActorRequiredError();       // BEFORE analyticsLifecycle.install and runs.start
if (run.actor && actor && run.actor.hubUserId !== actor.hubUserId) throw new RunActorMismatchError();
if (actor !== null) run.actor = actor;   // first start sets; HTTP resume of the same user refreshes a rotated odr_
run.actor ??= null; run.actorUserId = run.actor?.hubUserId ?? null;
```

`deps.requireActor = multiUser` (server.ts:8429). `run_created` analytics reads `run.actorUserId`.

Route derivation: `RegisterRunRoutesDeps.runActorForRequest(req)` (threaded at server.ts:17891) = `multiUser ? actorFromPrincipal(requestPrincipal(req), {linkUrl}) : readImplicitActor()`. In `handleRunCreate` (routes/runs.ts, before `internalRuns.prepare` :2773/:2875/:3833), multiUser null ⇒ `principal.kind==='user' && runtimeKey===null` → 403 `RUNTIME_KEY_REQUIRED`; `kind==='service'` → 403 `RUN_ACTOR_REQUIRED`. After `preparedRun`: `preparedRun.run.actorUserId && actor?.hubUserId !== preparedRun.run.actorUserId` → 403 `RUN_ACTOR_MISMATCH`. `start` calls at :3110 and :3972 pass `actor`.

### 3.4 Inheritance table

| path | anchor | actor passed | note |
|---|---|---|---|
| Same-run retry (`spawnRetryAttempt` :13361, `scheduleRetryRestart` :13384) | `startChatRun(body, run)` same object | `run.actor` unchanged | `prepareRestart` (runtimes/runs.ts:1231) must NOT reset `actor`/`actorUserId` |
| Design-repair child (`prepareDesignRepair` :13827-13858 → `startPendingContinuation` :13788) | `internalRunCreation.start(child, …, run.actor)` | inherit | plus `child.actor = run.actor` at :13850 as belt-and-braces |
| OD Next continuation (:17682-17684 → :13788) | same call | inherit | `nextRun.actor = run.actor` next to `strategyTask` |
| Orbit (:17838) | `backgroundRunActor()` = `multiUser ? null : readImplicitActor()` | strict trips `RUN_ACTOR_REQUIRED` → handler reports `status:'failed'` (designed pre-F13b) |
| Routine (:18259) | same | strict: existing `discard()` :18284 path; **and** routine scheduling is skipped in multiUser with one `routine_skipped {reason:'actor_required'}` event instead of failed-run history |
| HTTP resume / reuse (routes/runs.ts:2853, 2878) | new request's actor | refreshed if same `hubUserId`; else 403 mismatch |
| Hydrated durable run | `actor === null`, `actorUserId` set | startable only via HTTP reuse (re-derives actor) |

### 3.5 Persistence stripping

- `durableRunState` (runtimes/runs.ts:535): add `actorUserId` only. `hydrateDurableRun` (:782) restores `actorUserId`, `actor = null`.
- `statusBody` (runs.ts:1384) + contracts `ChatRunStatusResponse`: `actorUserId?: string|null`, `credentialSource?: CredentialSourceKind|null`, `credentialOrigin?: CredentialOrigin|null`.
- `withoutSensitiveRunInput` (routes/runs.ts:789): `delete sanitized.actor; delete sanitized.actorUserId; delete sanitized.runtimeKey;` — server-derived only. `meta.actor` is never read by `create()`.

### 3.6 Tool-token principal (server.ts:3196; auth/principal.ts:113-120)

```ts
let runActorLookup: (runId: string) => RunActor | null = () => null;   // rebound after `design` exists: (id) => design.runs.get(id)?.actor ?? null
const runActorForRun = (runId: string) => runActorLookup(runId);
```

`ServicePrincipal` gains `readonly actor?: RunActor | null` (non-enumerable; omitted by `toWirePrincipal`). `principalForToolGrant` returns `{ kind:'service', via:'tool-token', runId, projectId, actor: runActorForRun(grant.runId) }`. **Deliberate deviation** from the F10c TODO ("return the actor's UserPrincipal"): a UserPrincipal requires `controlKey`; deriving an identity key from an empty value would collide every tool child into one directory partition and produce an invalid Native Hub bearer. F13a reads `principal.actor` with `purpose:'media'`. `project-request-authority.ts:126-137` unaffected.

---

## 4. Seam edits (`apps/daemon/src/server.ts` unless noted)

**A. Construction (:3185-3197).** After `pendingLogins`: `runActorLookup`/`runActorForRun`, `readImplicitActor` (§9), `backgroundRunActor`, `runActorForRequest`. Also `agentRuntimeEnvStripsCredentials = multiUser` (module-level `let`, see B). `runCredentials` per §2.5.

**B. `createAgentRuntimeEnv` (:1808-1839).** Module-level `let agentRuntimeEnvStripsCredentials = false;` (assigned in `startServer` at :3184 — **not** an import-time env read, so tests that set env after import still work). Strip loop deletes daemon-only and credential keys. Covers all call sites (:14039, :14882, companion/diagnostics).

**C. THE seam (:12452-12460) — hoisted to right after `def` is fixed and BYOK validated (:11603-11615)**, because the prompt-side read at :10987 runs first:

```ts
let creds: RunCredentialResolution;
try {
  creds = run.pendingCredentialResolutionForceLocal   // never a value; just names (see J)
    ? await runCredentials.resolve(run.actor ?? null, def.id, { runId: run.id, purpose: 'run', forceLocalNames: run.credentialForceLocal })
    : await runCredentials.resolve(run.actor ?? null, def.id, { runId: run.id, purpose: 'run' });
} catch (error) {
  if (error instanceof RunCredentialError) {
    cleanupOdNextRunInputProjection(); revokeToolToken('credential_unavailable');
    run.credentialSource = 'none';
    return failRun(error.runErrorCode, error.message);          // :11495 → design.runs.fail → error+end SSE; names only
  }
  throw error;                                                  // do NOT swallow programming errors into {}
}
run.credentialSource = creds.source; run.credentialOrigin = creds.origin;
if (runCredentials.policy !== 'local' || run.actor) {
  design.runs.emit(run, 'diagnostic', { type: 'credential_source', policy: runCredentials.policy, ...credentialSourceEventFields(creds), actorUserId: run.actorUserId ?? null });
}
```

Then :12452-12460 becomes `const configuredAgentEnv = creds.agentCliEnv;` and `appConfigForRun = { ...appConfig, agentModels: creds.agentModels ?? appConfig.agentModels }` (the `readAppConfig` try stays for non-model fields). The 9 downstream consumers (:12465, :12516, :14010, :14042, :14120, :14217, :14346, :14878, :15048) are untouched. Emission gate: **before landing, run `grep -rn "diagnostic" apps/daemon/tests e2e/tests | grep -i "length\|toHaveLength"`** (14 hits today); the gate above keeps not-logged-in local runs frame-identical regardless.

**D. Prompt-side read (:10987).** `ensureDetectedRuntimeVersions(agentId, stripCredentialEnv(creds.agentCliEnv))` (version probing needs `*_BIN` only). `composeDaemonSystemPrompt` (:10285) gains a `configuredAgentEnv` param; call at :12004 passes it.

**E. Design-repair digest (:12508-12512).** Replace `configuredAgentEnv` with `configuredAgentEnv: stripCredentialEnv(configuredAgentEnv), credentialNames: [...creds.hubNames, ...creds.localNames].sort(), actorUserId: run.actorUserId ?? null`, and `provider: byokProvider ? { protocol, baseUrl, apiVersion, profileId } : null` (no key). Otherwise a SECRET_INVALID same-run swap or a hub-side rotation makes the repair child fail `DESIGN_GENERATION_AUTHORITY_CONFLICT` (:12513); with `actorUserId` in, a repair claimed under another actor still conflicts.

**G. Capabilities cache (`runtimes/capabilities.ts:3`, `detection.ts:146-160, 419-424, 727`, `opencode-permissions.ts:15`).** `capabilityCacheKey(agentId, configuredEnv) = \`${agentId}:${sha256(JSON.stringify(sortedEntries(stripCredentialEnv(configuredEnv))))}\``; `agentCapabilities: Map<string, RuntimeCapabilityMap>` keyed by it; `agentCapabilitiesFor(agentId, configuredEnv?)` returns the exact entry or the most recent for the agent. Add `configuredEnv` (stripped, sorted) to `runtimeVersionProbeContext.scope` (:419). Isolation subject key is F13c.

**H. Resume identity (`agent-session-resume.ts:191-260`, `db.ts:588-599, 2545-2590`).** New column `agent_sessions.actor_user_id TEXT` (ALTER pattern). `upsertAgentSession` input `actorUserId` — 4 call sites (:13596, :13718, :14454, :14482) pass `run.actorUserId ?? null`. `resolveAgentResumeContext` (:12557) gets `currentActorUserId`; `evaluateResumeInvalidation` returns `'actor_changed'` (new `ResumeInvalidationReason`) **before** `model_changed`. `null`/`null` compares equal — single-user unchanged. (Rejected: smuggling the user into the `model` column.)

**I. `start()` 4th param + callers + guard.** Callers: :13788 `run.actor`; :17838 `backgroundRunActor()`; :18259 `backgroundRunActor()`; routes/runs.ts:3110, :3972 `actor`. `scripts/guard.ts` `checkRunStartChokePoint` (:1488-1513): message updated to the 4-arg form; arity enforced by the required interface param (typecheck). New guard check `credential env readers` (C1): outside the allowlist, every line containing `agentCliEnvForAgent(` must also contain `stripCredentialEnv(`. Grandfathered readers are wrapped or routed through the credential source.

**J. F11d SECRET_INVALID retry hook (`finishWithRetryDecision` :13494-13660).** Insert after the post-tool-resume block (:13577-13632) and **before** `decideSafeRunRetry` (:13634), because run-retry-policy.ts:171-219 files `auth` as `non_retryable_category`:

```ts
const secretInvalid = allowRetry && runCredentials.policy === 'fallback' && result === 'failed'
  && failure?.failure_category === 'auth'
  && run.actor?.origin === 'local-implicit'                 // never downgrade a real principal to the machine owner's key
  && run.credentialInvalidRetryUsed !== true
  && creds.hubNames.length > 0
  && !sideEffects.toolCallSeen && !sideEffects.artifactWriteSeen
  && creds.hubNames.some(n => creds.localFallbackAvailable.has(n));
if (secretInvalid) {
  run.credentialInvalidRetryUsed = true; run.credentialForceLocal = [...creds.hubNames]; run.credentialInvalidNames = [...creds.hubNames];
  for (const n of creds.hubNames) design.runs.emit(run, 'diagnostic', { type: 'credential_secret_invalid', name: n, code: `SECRET_INVALID:${n}`, action: 'local-fallback', actorUserId: run.actorUserId ?? null });
  run.retryOriginalFailure ??= failure ?? undefined; run.retryAttemptCount = (run.retryAttemptCount ?? 0) + 1; run.retryStrategy = 'secret_invalid_local_fallback';
  design.runs.emit(run, 'run_retry_attempted', { ...retryAnalyticsBase({ retryAttemptIndex: run.retryAttemptCount, retryMaxAttempts: 1, retryStrategy: 'secret_invalid_local_fallback' }, failure, errorCode), retry_reason: 'secret_invalid', retry_delay_ms: 0 });
  scheduleRetryRestart(0); return true;
}
```

`isDesignRepair` forces `allowRetry=false` (:13502) so repair children never swap keys. Strict never enters (`policy !== 'fallback'`). If the retry also fails auth, normal terminal path; when `credentialOrigin[primary]==='hub'` rewrite `run.errorCode` to `SECRET_INVALID:<primary>`. `retry_reason` union (run-retry-policy.ts:88) and `TrackingRunRetryReason` gain `'secret_invalid'`.

**L. Eviction.** `registry.evict` / `resolver.invalidateSession` (:3614 `onIdentityInvalidated`) also call `runCredentials.forgetUser(hubUserId)`. In-flight runs keep their spawned env (design §6 step 5).

---

## 5. Hub client additions (`auth/hub-client.ts:17-23`, impl :63-93)

```ts
settings(runtimeKey: string, timeoutMs: number): Promise<HubHttpResult>;          // GET  /api/v1/me/settings
reveal(runtimeKey: string, body: RevealBody, timeoutMs: number): Promise<HubHttpResult>;  // POST /api/v1/me/secrets/reveal, content-type: application/json
```

Same `call()` (:38-61): never throws on status, `redirect:'error'`, no-store. Key is an argument, never a field. Docblock :1-3 → "the only module that calls hub auth and per-user settings/secret endpoints". `HubSecretsClient = Pick<HubClient, 'settings' | 'reveal'>`.

---

## 6. BYOK server-side

**Multi-user (strict):**
1. routes/runs.ts before `meta` (:2135) and second route (:3722): `requestBody.byokProvider?.apiKey` non-empty → 400 `BYOK_CLIENT_KEY_REFUSED`.
2. `agentId==='byok-opencode'` or `byokProfileId` present ⇒ `byokProfileId` must match `BYOK_PROFILE_ID_PATTERN = /^[a-z0-9-]{1,32}$/` (`packages/contracts/src/api/user-settings.ts`, asserted equal to hub `SECRET_ID_PATTERN.source` in the F11ab parity test) else 400 `VALIDATION_FAILED`. `executionMeta.byokProfileRef = { id }` replaces `byokProvider`; `hasCompleteByokOpenCodeConfig` (:884-889) skipped when a ref is set.
3. server.ts:11603 before `buildOpenCodeByokProviderConfig`: `byokProvider = chatBody.byokProfileRef ? await runCredentials.resolveByok(run.actor, id, {runId, purpose:'run'}) : chatBody.byokProvider`. `resolveByok`: `settings.byokProfiles.find(p=>p.id===id)` else `BYOK_PROFILE_UNKNOWN`; reveal `BYOK_API_KEY:<id>` (missing ⇒ `SECRET_MISSING:BYOK_API_KEY:<id>` unless `requiresApiKey===false`); `mapHubProtocol` rejects unmapped protocols with `BYOK_PROFILE_UNKNOWN`; `baseUrl/apiVersion/model` from the profile, never the request. Resolved object stays closure-local; memory extraction (:15272-15280) reads it unchanged.
4. routes/chat.ts: helper `resolveProxyCredential(req, body)` — multiUser: `body.apiKey` → 400 `BYOK_CLIENT_KEY_REFUSED`; `byokProfileId` required → `resolveByok(actorFromPrincipal(requestPrincipal(req)), id, {purpose:'run'})`; route ignores `body.baseUrl/apiVersion`, checks protocol matches the route (mismatch 400). `HUB_UNAVAILABLE` → 503 `{details:{retryable:true}}`; `SECRET_MISSING` → 424 `{details:{name}}`. Apply to the 5 stream routes (:1065, :1111, :1263, :1427, :1474), `/api/provider/models` (:254), `/api/test/connection` provider mode (:329). `validateExternalApiBaseUrl` still runs.
5. Contracts: `ChatRequestBody.byokProfileId?: string`; `ProxyStreamRequest.byokProfileId?: string`, `apiKey` optional with doc "refused on multi-user daemons".

**Local mode:** client `byokProvider.apiKey` path byte-identical. If `byokProfileId` is sent and an implicit actor exists, `resolveByok` fallback semantics (hub value else 400 `BYOK_PROVIDER_REQUIRED`). Client-path removal is F12b+1.

---

## 7. Secondary injection points

1. **`agent-companion-setup.ts:207-224`** — `configuredEnv = stripCredentialEnv(agentCliEnvForAgent(...))`; base env via `stripDaemonOnlyEnv` (move `DAEMON_ONLY_ENV_KEYS` + strip loop into `runtimes/env.ts`, server.ts re-exports). dsh has no credential names; per-user companion homes are F13c.
2. **`memory-llm.ts:951-985` `callLocalCli`** — replace :965-970 with `options.credentials.resolve(options.actor ?? null, def.id, { purpose:'memory', runId: options.runId })`; `RunCredentialError` → log names-only, return `null`. `pickProvider` (:433-560): `if (options.multiUser)` skip memory-config `apiKey`, `envKeyFor`, media-config sources → only `chatProvider` (the run's resolved BYOK) or the local-CLI path. Callers: server.ts:15283 adds `actor: run.actor ?? null, runId, credentials: runCredentials, multiUser`; routes/memory.ts:598 passes `actorFromPrincipal(requestPrincipal(req))`. Full `MEDIA_API_KEY:*` is F13a.
3. **`routes/static-resource.ts:450-480` GET /api/agents** — multiUser: `agentCliEnv = mapValues(config.agentCliEnv, stripCredentialEnv)` (also SSE branch). **Strip, do not reveal** (no reveals for `--version` probes). Per-user sign-in state is F12b.
4. **`routes/chat.ts:374-440` connection test, agent mode** — multiUser: `restoredEnv = (await deps.credentials.resolve(actorFromPrincipal(requestPrincipal(req)), body.agentId, {purpose:'run'})).agentCliEnv` instead of `restoreMaskedCredentials`; skip `pinEndpointsForRestoredCredentials`. `RegisterChatRoutesDeps` (:72) gains `credentials`. Local unchanged.
5. **`spawnedAgentEnv` consumers** (:14671, :16153, :16770-16778, :16845-16851, :17145, :17181) — paths/flags only; covered by the redaction test.
6. **`PUT /api/app-config`** (routes/media.ts:767+): multiUser rejects `CLAUDE_CONFIG_DIR` and `CODEX_HOME` with 400 `USE_USER_SETTINGS` so a shared config dir cannot be reintroduced through settings.

---

## 8. Per-user CLI homes (`services/user-runtime-homes.ts`, new, strict only)

```ts
export function userRuntimeHomes(dataDir, hubUserId): { root; CLAUDE_CONFIG_DIR; CODEX_HOME; OPENCODE_TEST_HOME; HOME }
  // root = join(dataDir,'users',hubUserId); claude/, codex/, opencode-home/, home/
export function ensureUserRuntimeHomes(dataDir, hubUserId): typeof homes   // mkdirSync recursive mode 0o700; chmod 0o700 root if pre-existing looser; once-per-process Set
```

- `hubUserId` MUST match `/^[A-Za-z0-9_-]{1,128}$/` else `RunCredentialError('RUN_ACTOR_REQUIRED')` (path traversal guard).
- `dataDir` is passed in from `RUNTIME_DATA_DIR`; never re-read from `process.env` (AGENTS.md data-directory contract; AGENTS.md list gains "`users/<hubUserId>/` agent runtime homes" — no concrete example paths).
- Injected in §2.4 step 7, overriding app-config `CLAUDE_CONFIG_DIR`/`CODEX_HOME` and pre-empting `runtimes/env.ts:180-183` (CODEX_HOME default) and :151-156 (shared `OPENCODE_TEST_HOME`) because configured env wins in `spawnEnvForAgent` (:111-117).
- `HOME` is per user so CLI state is not shared; F13c moves this into the container.
- FS errors throw plain `Error` (run fails `AGENT_EXECUTION_FAILED`). No TTL/cleanup (F13c). Local mode: no homes.

---

## 9. Local fallback policy (F11d)

**Implicit actor.** Local fallback may reuse the signed-in Native Hub principal
already resolved by the daemon. It never derives workspace identity or Hub
authorization from provider state. `readImplicitActor()` seals that
principal into the run actor and memoises only non-secret identity metadata;
sign-out makes it `null` on the next run without restart.

**Resolution** — §2.4 fallback branch: hub value overrides app-config per name; hub `not_set`/`unavailable` ⇒ app-config; hub 0/5xx ⇒ all local + `fallbackReason:'hub_unavailable'`; 401/403 ⇒ all local + `'hub_auth_rejected'`. Timeout 2 s. Hub failures never fail the run; one `console.warn('[credentials] hub unreachable; using local app-config (names: …)')` throttled 60 s. Nothing is written to app-config. `od settings migrate-to-hub` is **F12a**.

**Not logged in** — `readImplicitActor() === null` ⇒ `LocalAppConfigCredentialSource`: byte-identical env, `agentModels` from app-config, no hub calls, no `users/`, no `credential_source` event (gate in §4 C).

**Same-run SECRET_INVALID retry** — §4 J. Conditions: fallback policy, `failure_category==='auth'`, `actor.origin==='local-implicit'`, ≥1 hub-origin name with a local value available, no tool call / artifact write, once per run. Same `runId`, same actor, delay 0; `credential_secret_invalid` diagnostic and `run_retry_attempted{retry_reason:'secret_invalid'}` precede the restart; digest (§4 E) stays stable so a later OD Next repair still matches.

---

## 10. e2e fake-hub extension (`e2e/lib/collab-hub-core/`)

- `store.ts`: `userSecrets: Map<memberId, Map<name, value>>`, `userSettings: Map<memberId, UserSettingsDoc>`, `secretsUnavailable: boolean`; `identities` resolve `odr_` → member (`isRuntimeKey` :198 → `identityForRuntimeKey`).
- `hub.ts` before `// --- daemon-facing API ---` (:388): `GET /api/v1/me/settings` (odc_/odr_) → `{settings, revision, secrets:[{name,tail}], catalog}`; `PUT/DELETE /api/v1/me/secrets/:name` (odc_ only; name ∉ pattern → 400 `invalid_secret_name`); `POST /api/v1/me/secrets/reveal` (odc_ → 403 `runtime_key_required`; `secretsUnavailable` → 503; body validation per F11ab §2.5 incl. required `daemonInstanceId`; → `{values, unavailable, reasons}`). `requestLog` entries gain `revealNames`, `purpose`, `authorizationKeyTail`.
- Control plane: `POST /__e2e/secrets/set {memberId,name,value}`, `POST /__e2e/secrets/unavailable {on}`, `POST /__e2e/settings/put {memberId, settings}`. `e2e/lib/playwright/fake-collab-hub.ts`: `setSecret`, `setSecretsUnavailable`, `putSettings`, `revealsFor(memberId)`.
- `conformance.ts`: add F11ab §2 status-code cases so the fake stays honest against real od-hub.
- **Mock CLI env recording:** `mocks/mock-agent.mjs` gains `OD_MOCKS_ENV_DUMP_DIR`: write `<dir>/<agent>-<pid>-<Date.now()>.json` with the supported credential and home environment keys before rendering; optional `OD_MOCKS_FAIL_AUTH_IF_KEY=<value>` emits the recorded "invalid api key" auth-failure frame when `ANTHROPIC_API_KEY` equals it. Document both in `mocks/README.md` env table.

---

## 11. Red specs (all red on 83ad2c7140)

### Daemon vitest (`apps/daemon/tests/`)

| file | assertions |
|---|---|
| `services/run-credentials.test.ts` | strict happy: env has hub values only; `hubNames` correct; `homes` under `<dataDir>/users/<id>/…` mode 0700. strict + app-config `ANTHROPIC_API_KEY=local` → absent (C2 assertion fires if forced). hub 503 → `HUB_UNAVAILABLE`, no local value. hub 401 → `RUNTIME_KEY_REJECTED`. `not_set` → `SECRET_MISSING` names `['ANTHROPIC_API_KEY']`, `runErrorCode==='SECRET_MISSING:ANTHROPIC_API_KEY'`. only `ANTHROPIC_AUTH_TOKEN` set → ok. actor null strict → `RUN_ACTOR_REQUIRED`. hubUserId `../x` → refused, no mkdir. settings cached 60 s (1 GET / N resolves), reveal N POSTs; reveal skipped when name ∉ `secrets[]`. reveal body has `daemonInstanceId, runId, agentId, purpose.kind`. `credentialSourceEventFields` and cache Map contain no value. fallback: hub overrides local; `not_set` → local + `localNames`; 503 → all local + `'hub_unavailable'`; 401 → `'hub_auth_rejected'`; `forceLocalNames` honoured; `localFallbackAvailable` populated; timeout 2 s vs 5 s. `resolveByok` happy / unknown / missing / `requiresApiKey:false` / unmapped protocol. |
| `auth/run-actor.test.ts` | `sealRunActor`: `JSON.stringify`/`Object.keys` lack `runtimeKey`, frozen. bearer user → null. `start(run,a,s,actor)` sets `actor`/`actorUserId` before `starter`; `requireActor` + null throws before `runs.start` and `analyticsLifecycle.install`; same-user restart refreshes `runtimeKey`; other user → mismatch. `durableRunState` has `actorUserId`, serialized JSON lacks fixture key. `statusBody` has `actorUserId`, `credentialSource`, `credentialOrigin` only. `prepareRestart` preserves `actor`. `hydrateDurableRun` → `actor===null`, `actorUserId` set. `// @ts-expect-error` on a 3-arg `start`. |
| `agent-session-resume.test.ts` (extend) | `'actor_changed'` for `uA`→`uB`; null/null unchanged; `PRAGMA table_info` has `actor_user_id`; upsert round-trips. |
| `runtimes/capabilities-scope.test.ts` | two `CLAUDE_CONFIG_DIR`s → two entries; credential value change → same key; `agentCapabilitiesFor(agentId)` returns latest; opencode-permissions path uses composite key. |
| `routes/runs-multi-user-byok.test.ts` | `apiKey` → 400 `BYOK_CLIENT_KEY_REFUSED`; missing/bad `byokProfileId` → 400; `executionMeta.byokProfileRef` reaches `startChatRun` without `apiKey`; service → 403 `RUN_ACTOR_REQUIRED`; bearer → 403 `RUNTIME_KEY_REQUIRED`; `uB` replays `uA`'s `clientRequestId` → 403 `RUN_ACTOR_MISMATCH`; body `actor` field dropped; local client path unchanged. |
| `routes/chat-proxy-multi-user.test.ts` | 5 streams + `/api/provider/models` + connection test refuse `apiKey`, accept `byokProfileId`, use profile `baseUrl` (fake upstream records host), protocol mismatch 400, 503/424 mapping; connection-test agent mode never calls `restoreMaskedCredentials` (spy). |
| `memory-llm-multi-user.test.ts` | strict + media/memory-config/env keys → `pickProvider` skips them; `callLocalCli` uses `credentials.resolve(…{purpose:'memory'})`. |
| `static-resource-agents-multi-user.test.ts` | detection env has no `CREDENTIAL_ENV_NAMES` value; zero reveals. |
| `run-failure-classification.test.ts` (extend) | table in §2.6 (prefix match). `run-retry-policy.test.ts`: `auth` still `non_retryable_category`. |
| `log-redaction-credentials.test.ts` | mock-claude exits 1 echoing fixture key on stderr → `console.*`, run events, `send('error')`, api-failure journal contain no value; `createAgentRuntimeEnv` strict strips credential keys; static: every `console.*` in run-credentials.ts / hub-client.ts / user-runtime-homes.ts passes through `redactSecrets` or names/tails. |
| `server-design-digest.test.ts` | digest identical across a `forceLocalNames` retry; differs when `actorUserId` differs. |
| `routes/app-config-multi-user.test.ts` | `PUT /api/app-config` with `CLAUDE_CONFIG_DIR` → 400 `USE_USER_SETTINGS`. |

### Contracts (`packages/contracts/tests/`)
New codes present; `BYOK_PROFILE_ID_PATTERN.source === SECRET_ID_PATTERN.source`; `ChatRunStatusResponse` new fields typecheck; enum additions (`hub_unavailable`, `configure_secret`, `secret_invalid`).

### Guard (`e2e/tests/scripts/guard-f11c-boundaries.test.ts`)
`credential env readers` flags a synthetic unwrapped `agentCliEnvForAgent(`; `run start choke point` still flags `.runs.start(`; `pnpm guard` green.

### e2e strict (`e2e/tests/auth/multi-user-credentials.test.ts`)
Env: `multiUserDaemonEnv(hub, webPort, { PATH: mocks/bin overlay, OD_MOCKS_TRACE, OD_MOCKS_NO_DELAY:'1', OD_MOCKS_ENV_DUMP_DIR, ANTHROPIC_API_KEY:'sk-DAEMON', OD_MULTI_USER_ALLOW_PROCESS_KEYS:'1' })`; app-config `agentCliEnv.claude.ANTHROPIC_API_KEY='sk-LOCAL'`.
1. `browserLogin(A/B)`; `setSecret(A,'ANTHROPIC_API_KEY','sk-A')`, `(B,…,'sk-B')`; each `POST /api/chat {agentId:'claude'}` → dumps: A `sk-A`, B `sk-B`, neither `sk-LOCAL`/`sk-DAEMON`; `CLAUDE_CONFIG_DIR` contains `/users/<uA>/claude`, `CODEX_HOME`, `HOME` siblings, dirs mode 0700.
2. Hub log: one reveal per run, A's key tail, `purpose.kind==='run'`, `runId` matches.
3. `GET /api/runs/:id` → `actorUserId===uA`, `credentialSource==='hub'`, body has no `odr_`.
4. `setSecretsUnavailable(true)` → `errorCode==='HUB_UNAVAILABLE'`, `failureDetail==='hub_unavailable'`, retryable, no dump written.
5. Secret deleted → `errorCode==='SECRET_MISSING:ANTHROPIC_API_KEY'`, `failureAction==='configure_secret'`.
6. Trace `outcome:failed` transient → second dump same key, no `DESIGN_GENERATION_AUTHORITY_CONFLICT`, `actorUserId` unchanged.
7. B's cookie + A's `clientRequestId` → 403 `RUN_ACTOR_MISMATCH`; `Bearer B.controlKey` → 403 `RUNTIME_KEY_REQUIRED`.
8. Tool child: `OD_TOOL_TOKEN` guarded endpoint passes, principal `service` (unchanged).
9. Same team conversation A then B → `agent_sessions.actor_user_id` differs; B's `native_session_recovery.isResuming===false`, `invalidationReason==='actor_changed'`.
10. Routine scheduled in multiUser → `routine_skipped {reason:'actor_required'}`, no failed run.

### e2e fallback (`e2e/tests/auth/local-hub-fallback.test.ts`, no `OD_MULTI_USER`)
Explicit Native Hub account from `hub.issueKeyPair(A)`; app-config `sk-LOCAL`.
1. Hub `sk-HUB` → dump `sk-HUB`, event `credential_source.source ∈ {'hub','hub+local'}`, `origin.ANTHROPIC_API_KEY==='hub'`.
2. Secret deleted → `sk-LOCAL`, `source:'local'`, `localNames` includes name.
3. `setSecretsUnavailable(true)` → `sk-LOCAL`, `fallbackReason:'hub_unavailable'`, run succeeds.
4. Hub `sk-BAD` + `OD_MOCKS_FAIL_AUTH_IF_KEY=sk-BAD` → events `credential_secret_invalid{name}`, `run_retry_attempted{retry_reason:'secret_invalid'}`, second dump `sk-LOCAL`, single runId, one hub reveal, final `end.status==='success'`.
5. No Native Hub account configured → `sk-LOCAL`, zero hub requests, **no** `credential_source` event; `e2e/tests/dialog/*` and daemon suites green unedited.

Run: `pnpm guard && pnpm typecheck && pnpm --filter @open-design/contracts test && pnpm --filter @open-design/daemon test && (cd e2e && pnpm test tests/auth tests/collab/hub-conformance.test.ts tests/scripts)`.

---

## 12. Single-user-unchanged proof (`!multiUser`, no Native Hub account)

| surface | before | after |
|---|---|---|
| `configuredAgentEnv` | `agentCliEnvForAgent(appConfig.agentCliEnv, def.id)` | `LocalAppConfigCredentialSource.resolve` → same call, same object shape (deep-equal test) |
| `createAgentRuntimeEnv` strip | `DAEMON_ONLY_ENV_KEYS` | flag false → identical predicate |
| spawn env homes | none | none (`homes` undefined) |
| hub HTTP | none | none |
| run events | — | none added (emission gated on `policy!=='local' || run.actor`) |
| `statusBody` | — | `actorUserId:null`, `credentialSource:'local'|'none'` (additive optional fields) |
| resume identity | model | model + `null`/`null` actor → same decision |
| capabilities/probe cache | keyed by agent / plaintext key | internal key shape only |
| digest | raw env | credential-free env + names — same run stays self-consistent |
| BYOK | client `apiKey` | unchanged |
| Orbit/routines | app-config | `readImplicitActor()===null` → app-config |

---

## 13. Out of scope

`od settings migrate-to-hub` and `/api/user/*` settings surface (F12a); web P5 copy, i18n keys, Settings badges, `credentialSource` overlay in `maskAppConfigCredentials` (F12b); `MEDIA_API_KEY:*` reveal and tool-child media authorization via `principal.actor` (F13a); routine owner binding (F13b); process/container isolation, `/proc` co-tenant reads, home cleanup/TTL, companion per-user homes, isolation-subject cache key (F13c); client BYOK path removal (F12b+1).

## 14. Open questions

1. **Hub `ByokProfile.protocol` (`'anthropic'|'openai'|'openai-responses'`) vs `ByokChatProtocol`** — `mapHubProtocol` refuses unmapped values with `BYOK_PROFILE_UNKNOWN`; widening the hub type is a hub decision.
2. **`retryAttemptCount` consumption by the SECRET_INVALID retry** — costs one later transient retry (`attempt_limit_reached`); accept, or add a separate counter that `finalizeRetryTelemetry` (:13413-13470) learns about.
4. **`daemonInstanceId`** — `installationId` vs a boot-time `randomUUID()`; it is a reconstruction claim, not authorization (F11ab §2.5), so either is acceptable; recommend `installationId` for stable audit grouping.

Diff estimate: ~2.3k LOC (candidate 1 minus marker-comment guard, plus classifier rows, `origin`, `HOME`, `USE_USER_SETTINGS`, routine gate). Slice doc target: `docs/deployment/self-hosted-hub/slices/F11cd-run-credentials.md`; AGENTS.md "Starting a physical Run" gains the 4th-param note.
