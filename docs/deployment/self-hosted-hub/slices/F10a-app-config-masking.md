# F10a — Final design: app-config credential masking + web/CLI echo sync

Winner: candidate C (`od:masked:<tail>` strict sentinel, configured-key affordance, `od config secret`) with grafts from A and B as agreed by all three judges. Echo-adoption machinery from C is **dropped** (two judges flagged it as the one place a subtle bug hides and not needed for the F10a invariant); it is listed under Out of scope as a follow-up.

## 1. Invariant

> A credential value stored in `app-config.json` under `agentCliEnv[agent][name]`, `name ∈ CREDENTIAL_ENV_NAMES`, never leaves the daemon over HTTP in plaintext, and a client that echoes back what the daemon sent can never overwrite, clear, or persist anything other than the value the daemon already holds.

Consequences that must hold, each backed by a red spec in §7:

1. `GET /api/app-config` and the `PUT /api/app-config` response body contain no stored credential plaintext.
2. `PUT /api/app-config` whose body is byte-identical to a preceding GET's `config` is a no-op on disk for `agentCliEnv`.
3. A placeholder is never persisted to disk and never reaches a spawned CLI environment, even if a writer bypasses the HTTP route (`writeAppConfig` and `validateAgentCliEnv` both enforce this).
4. Existing semantics stay: whole-map replace of `agentCliEnv`; a credential key **absent** from a present agent object still **clears** it; a plaintext string replaces. No `{clear:true}`, no absent-means-keep (A's semantics change is rejected).
5. `AgentCliEnvPrefs` stays `Record<string, Record<string, string>>`. No type union; all 9 web string consumers, `apps/desktop/src/main/index.ts:418-429` RMW, and `od config set` compile and round-trip untouched.
6. Single-user local mode is unchanged for runs: `routes/runs.ts:1654/2188`, `static-resource.ts:454`, `agent-companion-setup.ts`, `diagnostics-export.ts:41/76` read plaintext via `readAppConfig` and are **not** modified.

## 2. Wire contract

### 2.1 `packages/contracts/src/api/app-config.ts` (additive; already star-exported by `src/index.ts:6`)

```ts
/**
 * Env names whose stored values are credentials. This is the MASKING set: the
 * daemon never returns these in plaintext over HTTP. It is deliberately wider
 * than the daemon's private AGENT_CLI_AUTH_ENV_KEYS (intent inference), which
 * stays in apps/daemon/src/app-config.ts. Drift between the two is guarded by
 * apps/daemon/tests/app-config.test.ts.
 */
export const CREDENTIAL_ENV_NAMES: ReadonlySet<string> = new Set([
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'CODEX_API_KEY',
  'OPENAI_API_KEY',
]);

export function isCredentialEnvName(name: string): boolean;

/**
 * Placeholder the daemon substitutes for a stored credential in every HTTP
 * response. Sending a placeholder back in PUT means "keep what you have".
 * A genuine credential equal to `od:masked:xxxx` is unsupported (accepted risk).
 */
export const MASKED_CREDENTIAL_PREFIX = 'od:masked:';
const MASKED_CREDENTIAL_RE = /^od:masked:[^\s]{0,4}$/;

/** tail = last 4 chars when value.length > 8, else '' (same rule as media/config.ts readMaskedConfig). */
export function maskedCredentialPlaceholder(value: string): string;
/** Strict parse. `od:masked:k9Qzsk-new` → null (treated as a NEW plaintext key, never as keep). */
export function parseMaskedCredentialPlaceholder(value: unknown): { tail: string } | null;

export type CredentialSource = 'app-config'; // F11d adds 'hub' | 'local-fallback'
export type AgentCliCredentialSourcePrefs = Record<string, Record<string, CredentialSource>>;

/** Read-only view of AppConfigPrefs as returned over HTTP. Never a legal PUT shape. */
export type AppConfigReadPrefs = AppConfigPrefs & {
  /** Present only for agent/key pairs that were masked. Ignored (not in ALLOWED_KEYS) if echoed in PUT. */
  credentialSource?: AgentCliCredentialSourcePrefs;
};

/** Pure. Returns the SAME reference when nothing was masked. Skips __proto__/constructor. */
export function maskAgentCliEnv(env: AgentCliEnvPrefs | undefined): {
  agentCliEnv: AgentCliEnvPrefs | undefined;
  credentialSource: AgentCliCredentialSourcePrefs | undefined;
};
/**
 * Pure. For each incoming[agent][name] with isCredentialEnvName(name) and a
 * value that parses as a placeholder: substitute stored[agent][name] if present,
 * else delete the key (drop the agent object if empty). Returns the SAME
 * reference when nothing changed. Skips __proto__/constructor. Non-object input
 * is returned untouched for validateAgentCliEnv to reject.
 */
export function restoreMaskedCredentials(
  incoming: unknown,
  stored: AgentCliEnvPrefs | undefined,
): unknown;

// Changed:
export interface AppConfigResponse {
  /** Credential values in config.agentCliEnv are placeholders (see MASKED_CREDENTIAL_PREFIX). */
  config: AppConfigReadPrefs;
}
export type UpdateAppConfigRequest = Partial<AppConfigPrefs>; // unchanged; credentialSource is NOT a legal key here
```

`AppConfigPrefs` itself is **not** changed (B's risk #6 / all three grafts: `credentialSource` lives on the response type only). `connectionTest.ts:275 AgentTestRequest.agentCliEnv` type unchanged; add docblock: "placeholders accepted; daemon resolves against stored app-config".

### 2.2 HTTP behaviour

`GET /api/app-config` → `200 { config: AppConfigReadPrefs }`

```json
{ "config": {
    "agentId": "claude",
    "agentCliEnv": {
      "claude": { "ANTHROPIC_BASE_URL": "https://proxy", "ANTHROPIC_API_KEY": "od:masked:k9Qz" },
      "codex":  { "OPENAI_API_KEY": "od:masked:" }
    },
    "agentCliEnvIntent": { "claude": { "apiKeyOverride": true } },
    "credentialSource": {
      "claude": { "ANTHROPIC_API_KEY": "app-config" },
      "codex":  { "OPENAI_API_KEY": "app-config" }
    }
} }
```

`PUT /api/app-config` — body `UpdateAppConfigRequest`, unchanged shape. Per credential key in `body.agentCliEnv[agent]`:

| value | action |
|---|---|
| parses as placeholder, stored exists | keep stored plaintext (tail mismatch tolerated, never an error) |
| parses as placeholder, nothing stored | key dropped; no intent inferred |
| other non-empty string | replace (trimmed) — existing |
| `''` / whitespace | clear — existing (`validateAgentCliEnv:286`) |
| key absent from present agent object | clear — existing (whole-map replace) |
| `body.credentialSource` | ignored (not in `ALLOWED_KEYS`) |

Response: `200 { config: AppConfigReadPrefs }` masked identically to GET. Errors unchanged (403 cross-origin, 400 `WORKSPACE_CONTEXT_INCOMPLETE` / `INVALID_APP_CONFIG_VALUE`).

`POST /api/test/connection` (mode `agent`, `routes/chat.ts:399`): `body.agentCliEnv` may carry placeholders; resolved server-side. Two guards added after review: (a) if stored app-config cannot be read the request fails `503 APP_CONFIG_UNAVAILABLE` instead of silently dropping every placeholder and mis-reporting an auth failure; (b) a request that pairs a placeholder with an endpoint override (`ANTHROPIC_BASE_URL` / `OPENAI_BASE_URL` differing from the stored value) is refused `400 MASKED_CREDENTIAL_ENDPOINT_OVERRIDE` — otherwise a caller who does not hold the plaintext could make the daemon post the stored secret to a host of their choosing. Both codes are in `packages/contracts/src/errors.ts`.

`GET /api/agents`, diagnostics export: shape unchanged; leak regression assertions added (§7).

## 3. Daemon changes

### `apps/daemon/src/app-config.ts`

- `:233 AGENT_CLI_AUTH_ENV_KEYS` — stays private. Add comment: masking set is `CREDENTIAL_ENV_NAMES` in contracts; drift test in tests.
- Import `CREDENTIAL_ENV_NAMES, maskAgentCliEnv, restoreMaskedCredentials, parseMaskedCredentialPlaceholder` from `@open-design/contracts`.
- **New** `export function maskAppConfigCredentials(config: AppConfigPrefs): AppConfigReadPrefs` — `const { agentCliEnv, credentialSource } = maskAgentCliEnv(config.agentCliEnv); if (!credentialSource) return config; return { ...config, agentCliEnv, credentialSource };`. Never mutates input (the same object is passed to `orbitService.configure` / `onAppConfigWritten`). Docblock: "The only function allowed to produce an outbound view of AppConfigPrefs. Every `res.json({ config })` must go through it."
- `:272 validateAgentCliEnv` — after `const trimmed = envValue.trim(); if (!trimmed) continue;` add:
  ```ts
  // Belt-and-braces: a placeholder that survived restoreMaskedCredentials
  // (caller bypassed doWrite) must never be persisted or spawned.
  if (CREDENTIAL_ENV_NAMES.has(envKey) && parseMaskedCredentialPlaceholder(trimmed)) continue;
  ```
- `:879 doWrite` — after `const existing = await readAppConfig(dataDir);` and before the `for` loop:
  ```ts
  const resolvedPartial = Object.prototype.hasOwnProperty.call(partial, 'agentCliEnv')
    ? { ...partial, agentCliEnv: restoreMaskedCredentials(partial.agentCliEnv, existing.agentCliEnv) }
    : partial;
  ```
  and use `resolvedPartial` in the loop and in the `hasOwnProperty(partial,'agentCliEnv')` check that follows. This is the single choke point: web PUT, desktop RMW and `od config set` all go through `writeAppConfig` → `doWrite`, under the existing per-dataDir `writeLocks` (`:829-842`), so keep-vs-replace is race-free. `inferAgentCliEnvIntentForExplicitEnvWrite` (`:509`) and `normalizeAgentCliEnvPrefs` (`:405`) then see plaintext — unchanged.
- `ALLOWED_KEYS` (`:141-160`): do **not** add `credentialSource`.

### `apps/daemon/src/routes/media.ts`

- `RegisterMediaRoutesDeps.appConfig` (`:238-242`): add `maskAppConfigCredentials` next to `readAppConfig/writeAppConfig`; destructure at `:~250`. `server.ts` wiring (`:7715/7999`) passes the real function. (Lets `tests/media/*` `functionProxy` harness inject it.)
- `:759` → `res.json({ config: maskAppConfigCredentials(config) });`
- `:805` → `res.json({ config: maskAppConfigCredentials(config) });` `orbitService.configure(config.orbit)` and `onAppConfigWritten?.(config)` at `:803-804` keep the unmasked `config`.

### `apps/daemon/src/routes/chat.ts`

- `:352` `appConfig` is typed `{}` on the `.catch`. Change to `.catch(() => ({} as AppConfigPrefs))` (import type from contracts).
- `:399-402` →
  ```ts
  agentCliEnv:
    body.agentCliEnv && typeof body.agentCliEnv === 'object'
      ? (restoreMaskedCredentials(body.agentCliEnv, appConfig.agentCliEnv) as AgentCliEnvPrefs)
      : undefined,
  ```
  Mandatory (not optional): without it every Settings "Test connection" after reload spawns with the literal sentinel — `validateAgentCliEnv`'s guard would then drop the key, and the test runs unauthenticated and mis-reports.

### Untouched (state explicitly so reviewers do not "fix" them)

`routes/runs.ts:1654/1887/2188`, `routes/static-resource.ts:454`, `routes/telemetry.ts:133`, `diagnostics-export.ts:41/76/314`, `langfuse-bridge.ts`, `agent-companion-setup.ts:209`. Implementer must confirm during the audit that none of `runs.ts` `toJsonRecord(appCfg.agentCliEnv)` results land in an HTTP body (`grep -n "res.json" apps/daemon/src/routes/runs.ts` near those lines); if one does, route it through `maskAppConfigCredentials` and add a test — otherwise record "audited, internal only" in the PR body.

## 4. Web changes

### `apps/web/src/state/config.ts`

- `:1008-1013` delete `AGENT_CLI_SECRET_ENV_KEYS`; `sanitizeAgentCliEnv` (`:1015`) filters with `isCredentialEnvName` from contracts. localStorage never holds credential keys, plaintext or placeholder.
- `AppConfig` type (`apps/web/src/types.ts`): add `credentialSource?: AgentCliCredentialSourcePrefs`. Add `'credentialSource'` to `DAEMON_OWNED_KEYS` (`:1001`) so it is never persisted to localStorage.
- `:1073 mergeDaemonConfig(local, daemonConfig)`: param type `AppConfigReadPrefs | null`; keep `:1097 next.agentCliEnv = daemonConfig.agentCliEnv ?? {}`; add `next.credentialSource = daemonConfig.credentialSource ?? {}`.
- `:1249 fetchDaemonConfig` return type → `Promise<AppConfigReadPrefs | null>`.
- `:1275 syncConfigToDaemon`: keep `agentCliEnv: config.agentCliEnv` wholesale. Add comment above it: "Placeholders round-trip; the daemon restores them. Never sanitize here — stripping would CLEAR stored keys." Do not add a diff-sender.
- `AgentCliEnvConfig` (`types.ts:283`) stays `AgentCliEnvPrefs`.

### `apps/web/src/components/SettingsDialog.tsx`

- `:1200 AGENT_CLI_AUTH_ENV_KEYS` (intent logic) — unchanged. A placeholder is a non-empty string so `updateAgentCliEnvValue` (`:1238`) still sets `apiKeyOverride` — correct, the key is configured. `:1206 AGENT_CLI_BASE_URL_ENV_KEYS` unchanged.
- `:1238 updateAgentCliEnvValue` — unchanged. Clear passes `''` → key deleted → PUT omits → daemon clears (existing semantics).
- `:5434-5456` — for fields with `'secret' in field && field.secret`, render new component `CliEnvSecretField` instead of the raw `<input>`; non-secret fields unchanged.

### New `apps/web/src/components/settings/CliEnvSecretField.tsx` + `CliEnvSecretField.module.css`

Props: `{ value: string; placeholder?: string; onChange(next: string): void; inputTestId?: string }` where `onChange` is wired to `setCfg(c => updateAgentCliEnvValue(c, field.agentId, field.envKey, next))`. Uses `Button` from `@open-design/components`; no global CSS.

States (derived purely from `parseMaskedCredentialPlaceholder(value)` and local `editing`):

1. value parses as placeholder, `!editing` → configured row: `data-testid="cli-env-secret-configured"`, text `t('settings.cliEnvSecretConfigured', { tail })` or `settings.cliEnvSecretConfiguredNoTail` when `tail === ''`; `Button` "Replace" (`settings.cliEnvSecretReplace`) → `editing = true`; `Button` "Clear" (`settings.cliEnvSecretClear`) → `onChange('')`.
2. `editing` → `<input type="password" autoFocus autoComplete="off" spellCheck={false} value={draft}>` (`data-testid="cli-env-secret-input"`), local `draft` state starting `''`; `onChange` sets `draft` and emits `draft.trim() ? draft : previousPlaceholder` — backspacing to empty means "keep what you have", never a clear (plaintext flows into cfg → autosave PUTs → daemon stores; cfg keeps plaintext until next load). The trailing button is **Cancel** (`settings.cliEnvSecretCancel`) while the draft is empty and **Done** (`settings.cliEnvSecretDone`) once it is not; both only leave editing and emit nothing. Cancel is deliberately **not** an undo: autosave flushes ~400 ms after the first keystroke, so re-emitting the old placeholder after that would make the row claim a tail the daemon no longer holds (post-merge review finding; echo adoption in §8 is the proper fix). Clear is the only clear path.
3. value is plaintext that does not parse as placeholder (user typed, or fresh key before reload) → plain password input as today, `value={value}`, no Replace/Clear.
4. value `''` → plain password input as today.

Because the editing input starts empty, the sentinel concatenation path (`od:masked:k9Qzsk-new`) is unreachable from the UI; the strict parser makes it a new plaintext key (not silent keep) if reached by any other client.

i18n: add `settings.cliEnvSecretConfigured` ("Configured · ends in {tail}"), `settings.cliEnvSecretConfiguredNoTail` ("Configured"), `settings.cliEnvSecretReplace` ("Replace"), `settings.cliEnvSecretClear` ("Clear"), `settings.cliEnvSecretCancel` ("Cancel"), `settings.cliEnvSecretDone` ("Done") to `apps/web/src/i18n/types.ts` first, then all 19 locales.

### Unchanged web callers (verified safe)

`SettingsDialog.tsx:2381/:2541`, `agentRefreshOptionsForConfig :1349`, `EntryShell.tsx:3350-3360/:3408-3422`, `App.tsx:2847 refreshAgents`, `App.tsx:354`, `AvatarMenu.tsx:257`, `InlineModelSwitcher.tsx:851/863/1618`, `ChatPane.tsx:1535`, `apps/desktop/src/main/index.ts:418-429`. `EntryShell` `JSON.stringify(agentCliEnv)` cache keys are now stable and no longer contain the secret.

## 5. CLI changes — `apps/daemon/src/cli.ts` `runConfig` (`:10418`, already in `SUBCOMMAND_MAP:430`)

- `:229 CONFIG_STRING_FLAGS` add `'value-file'`.
- Existing verbs: `list`/`get` now print placeholders + `credentialSource` (intentional break, note in PR). `set`/`unset` RMW (`:10501-10527`) spreads placeholders and is now safe; `set agentCliEnv --value-json` with plaintext still writes. Help text (`:10420-10431`) adds: "Credential values are printed as `od:masked:<last4>`; sending a placeholder back leaves the stored secret unchanged."
- New `secret` sub-verb:
  - `od config secret list [--json]` — GET; one row per `credentialSource` entry: `claude  ANTHROPIC_API_KEY  configured  …k9Qz  app-config`. JSON: `{ secrets: [{ agentId, envKey, tail, source }] }`.
  - `od config secret set <agentId> <ENV_KEY> --value-file <path|-> [--json]` — `--json` reports `{agentId, envKey, stored: true, tail, source}` from the masked echo; when the echo lacks the row (daemon normalisation dropped it) it prints `{stored:false, detail}` and exits 1 rather than claiming a source. Rejects positional, `--value` **and** `--value-json`. — value via `readStdinUtf8()` (`:8686`) for `-` or `fs.readFile`; strip one trailing newline. Exit 2 with message if `--value`/positional value given ("secrets are only accepted via --value-file so they never appear in argv or shell history"), if `ENV_KEY ∉ CREDENTIAL_ENV_NAMES` (list allowed), or if the preceding GET fails (never PUT a partial map). Flow: GET → `next.agentCliEnv = { ...cfg.agentCliEnv, [agentId]: { ...cfg.agentCliEnv?.[agentId], [ENV_KEY]: value } }` → PUT whole config. Output `[config] set claude ANTHROPIC_API_KEY (…k9Qz)`; `--json` prints `{ agentId, envKey, tail, source }` from the masked echo. Never prints the value.
  - `od config secret unset <agentId> <ENV_KEY> [--json]` — GET → delete key (drop agent entry if empty, matching `updateAgentCliEnvValue`) → PUT.
- Non-2xx via existing `structuredHttpFailure`.

## 6. Design doc update

`docs/deployment/self-hosted-hub/multi-user-design.md` §4.5 first bullet and §9 F10a row: replace "`{tail}` 占位符 … web 只发变更字段" with: placeholder is the string `od:masked:<tail>` (contracts `MASKED_CREDENTIAL_PREFIX`, strict parse); web sends the whole map, daemon restores placeholders in `doWrite`; absent-key = clear semantics unchanged; `credentialSource` is response-only; `od config secret` is the CLI surface.

## 7. Red specs (write first; each must fail on current branch)

### `packages/contracts/tests/app-config-credentials.test.ts` (new)
- `maskedCredentialPlaceholder('sk-ant-abcdefk9Qz') === 'od:masked:k9Qz'`; `maskedCredentialPlaceholder('12345678') === 'od:masked:'` (length 8 → no tail); `'short'` → `'od:masked:'`.
- `parseMaskedCredentialPlaceholder` returns `{tail:'k9Qz'}` / `{tail:''}`; returns `null` for `''`, `'sk-x'`, `'od:masked:toolong'`, `'od:masked: x'`, `'od:masked:k9Qzsk-new'`, `42`, `undefined`.
- `CREDENTIAL_ENV_NAMES` has exactly the supported names.
- `maskAgentCliEnv({claude:{ANTHROPIC_BASE_URL:'u',ANTHROPIC_API_KEY:'sk-12345678'}})` → API_KEY `'od:masked:5678'`, BASE_URL untouched, `credentialSource.claude.ANTHROPIC_API_KEY === 'app-config'`; input without credentials returns the **same reference** and `credentialSource === undefined`; `undefined` → both undefined.
- `restoreMaskedCredentials`: placeholder → stored substituted; placeholder with no stored → key removed and empty agent object removed; plaintext passes; non-credential key passes; no placeholders → same reference; `__proto__` agent skipped; non-object input returned as-is.
- Round-trip: `restoreMaskedCredentials(maskAgentCliEnv(env).agentCliEnv, env)` deep-equals `env`.

### `apps/daemon/tests/app-config.test.ts` (extend `describe('writeAppConfig')` after `:423`)
- "keeps stored key when PUT carries placeholder": seed `claude.ANTHROPIC_API_KEY='sk-real-1234'`, write `{agentCliEnv:{claude:{ANTHROPIC_BASE_URL:'https://p2',ANTHROPIC_API_KEY:'od:masked:1234'}}}` → file has `sk-real-1234` and `https://p2`.
- "mismatched tail still keeps": placeholder `od:masked:zzzz` → key intact.
- "placeholder with nothing stored is dropped": fresh dir, write `{codex:{OPENAI_BASE_URL:'u',OPENAI_API_KEY:'od:masked:'}}` → no `OPENAI_API_KEY`, `agentCliEnvIntent.codex` undefined, file string does not contain `od:masked`.
- "plaintext replaces; absent clears" (existing-semantics guard).
- "intent inference still fires after restoration": placeholder resolves, no base URL → `apiKeyOverride:true`.
- "validateAgentCliEnv never returns a placeholder": `validateAgentCliEnv({claude:{ANTHROPIC_API_KEY:'od:masked:abcd'}})` → undefined; non-credential key with same string passes through.
- "maskAppConfigCredentials": masks all supported credential names, leaves `ANTHROPIC_BASE_URL`/`CLAUDE_BIN`, adds `credentialSource`, returns same reference when nothing to mask, does not mutate input.
- **Drift guard**: union of every `.auth` set in `AGENT_CLI_AUTH_ENV_KEYS` equals `CREDENTIAL_ENV_NAMES` (export a test-only accessor or compare via `agentCliEnvForAgent` behaviour if the map stays private — simplest: `export const AGENT_CLI_AUTH_ENV_NAMES_FOR_TEST`).

### `apps/daemon/tests/routes/app-config-credentials.test.ts` (new; `startServer({port:0,returnServer:true})` harness as `tests/routes/memory-config.test.ts:47-57`, `OD_DATA_DIR` tmp)
- Seed via PUT: claude `ANTHROPIC_API_KEY='sk-live-claude-1234'` + `ANTHROPIC_BASE_URL`, codex `OPENAI_API_KEY='sk-live-codex-5678'`.
- GET: `JSON.stringify(body)` contains neither plaintext value; `config.agentCliEnv.claude.ANTHROPIC_API_KEY === 'od:masked:1234'`; non-credential keys plaintext; `config.credentialSource.claude.ANTHROPIC_API_KEY === 'app-config'`.
- PUT response contains no plaintext.
- GET → PUT(`body.config`) → on-disk `agentCliEnv` deep-equals before; file does not contain `credentialSource` or `od:masked`.
- PUT with credential key absent → cleared; PUT with new plaintext → replaced.
- GET `/api/agents` and `/api/agents?stream=1` SSE text contain none of the seeded values.
- Diagnostics export bundle contains none of the seeded plaintext values.

### `apps/daemon/tests/connection-test.test.ts` (extend `describe('POST /api/test/connection agent mode')` `:~2480`)
- Stored `sk-live-abcd1234`; request `agentCliEnv.claude.ANTHROPIC_API_KEY='od:masked:1234'` → spawned env (existing capture pattern `:2916-2979`) receives `sk-live-abcd1234`. Request with plaintext overrides stored. Request placeholder with nothing stored → env has no `ANTHROPIC_API_KEY`.

### `apps/daemon/tests/cli-config-secret.test.ts` (new; stub HTTP pattern from `app-config.test.ts:1096-1120` / `cli-files-write.test.ts`)
- `secret set claude ANTHROPIC_API_KEY --value-file -` with stdin `sk-new\n` → PUT body `agentCliEnv.claude.ANTHROPIC_API_KEY === 'sk-new'` and preserves the other claude keys from GET; stdout has `…` tail only, never `sk-new`.
- Positional value / `--value` → exit 2, no HTTP call. `ENV_KEY` not in set → exit 2. GET fails → exit non-zero, no PUT.
- `secret list --json` → `{secrets:[…]}` shape from `credentialSource`. `secret unset` → PUT omits key and drops empty agent.
- `od config list` output contains no plaintext when server returns placeholders.

### `apps/web/tests/state/config.test.ts` (extend)
- `saveConfig` strips credential values from localStorage (extend `:1578-1610` fixture) and never persists `credentialSource`.
- `mergeDaemonConfig` keeps placeholders in state and copies `credentialSource`.
- `syncConfigToDaemon` (`describe :148`): fetch mock captures PUT body; `agentCliEnv.claude.ANTHROPIC_API_KEY === 'od:masked:1234'` sent verbatim (guards a future "fix" that strips on send and clears keys).

### `apps/web/tests/components/SettingsDialog.cli-env-credentials.test.tsx` (new; conventions from `SettingsDialog.execution.test.tsx`)
- initial `agentCliEnv.claude.ANTHROPIC_API_KEY='od:masked:k9Qz'` → `cli-env-secret-configured` rendered with `k9Qz`; no `cli-env-secret-input`; DOM text does not contain a password input value.
- **§9 acceptance**: edit Claude `ANTHROPIC_BASE_URL`, advance 400 ms fake timers → `onPersist` payload `agentCliEnv.claude.ANTHROPIC_API_KEY === 'od:masked:k9Qz'` and `agentCliEnvIntent.claude.apiKeyOverride === true`.
- Replace → type `sk-new` → payload has `sk-new`; Cancel with empty draft → no persist, still configured; Cancel after typing → value restored to placeholder, single net no-op.
- Clear → payload omits the key and `agentCliEnvIntent.claude` is dropped.
- `updateAgentCliEnvValue(cfg,'claude','ANTHROPIC_API_KEY','od:masked:k9Qz')` keeps `apiKeyOverride:true` (extend `SettingsDialog.test.ts`).

### Regression suites to re-run
`apps/daemon/tests/app-config.test.ts`, `connection-test.test.ts`, `origin-validation.test.ts`, `media/analytics-routes.test.ts`, `server-startup-smoke.test.ts`, `server-bootstrap-regression.test.ts`; `apps/web/tests/state/config.test.ts`, all `SettingsDialog*.test.*`; `packaged/app-shell.test.ts` if it asserts on `agentCliEnv`.

Commands: `pnpm guard`; `pnpm typecheck`; `pnpm --filter @open-design/contracts test`; `pnpm --filter @open-design/daemon test`; `pnpm --filter @open-design/web test`; `pnpm --filter @open-design/web typecheck`.

## 8. Out of scope (follow-ups, not this PR)

- Echo adoption (swap plaintext → placeholder in React state right after a successful PUT; `adoptMaskedCredentialEcho` / `reconcileMaskedCredentialEnv`). Plaintext lingering in `cfg` until reload is today's behaviour; land separately with its own autosave-silence tests.
- Multi-user `400 USE_USER_SETTINGS` on credential keys, hub proxying of `agentModels`/BASE_URL, `credentialSource: 'hub' | 'local-fallback'` (F10c / F11d / F12a). `credentialSource` and `restoreMaskedCredentials` are the seams.
- Any change to `AgentCliEnvPrefs`'s type, absent-means-keep semantics, or a `{clear:true}` marker.
- Show/hide toggle for stored keys (browser never holds the plaintext to reveal).
- Masking anything other than `agentCliEnv` credentials (e.g. media config already has `readMaskedConfig`).

## 9. Open questions

1. `runs.ts:1654/2188 toJsonRecord(appCfg.agentCliEnv)` — implementer must confirm during audit whether it reaches a run record served by `/api/runs/:id`. If yes, mask there too and add a test; if no, record the audit in the PR body.
2. Drift guard needs the daemon's auth sets visible to tests; choose between a test-only export (`AGENT_CLI_AUTH_ENV_NAMES_FOR_TEST`) or exporting `AGENT_CLI_AUTH_ENV_KEYS` as readonly. Recommendation: readonly export, since the web's `AGENT_CLI_AUTH_ENV_KEYS` (`SettingsDialog.tsx:1200`) is a third copy that could then be removed in a follow-up.
3. Diagnostics-export leak test depends on how the bundle is exposed (HTTP endpoint vs. exported builder); use whichever the existing `diagnostics-export*` tests already use.
4. Whether `od config get agentCliEnv` printing placeholders needs a `--reveal` escape hatch for local scripting. Recommendation: no — F11 forbids plaintext reads anyway; scripts that need the value read `app-config.json` directly.
