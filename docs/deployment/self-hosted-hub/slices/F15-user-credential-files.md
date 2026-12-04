# F15 — User-owned agent credential files (`od auth push`)

> **`uid` mode retired 2026-11-13 (Q8).** Supported isolation modes are `process` and `kubernetes`; `OD_EXECUTION_ISOLATION=uid` is refused at multi-user preflight with `ISOLATION_MODE_UNSUPPORTED`, and `uid.ts`, `deploy/uid-pool/` and the uid error codes are gone. Every uid description below is history.

Base: design **P (product/reuse)** — daemon-passthrough transport, `LOGIN_MISSING:<agentId>` card, `credentialFiles[]` on the existing settings snapshot, `method: 'oauth_file' | 'config'`, fake-hub seams, `OD_MOCKS_ROTATE_AUTH`. Grafted from design **S (security)**: AAD context binding (G1), integer `revision` CAS (G2), `O_EXCL|O_NOFOLLOW` tmp + `rename` + parent-component `lstat` + refuse-and-do-not-spawn on tamper (G3), fd-based read-back (G4), write-back on `destroy` (G5), hub limits and quota (G6), `disabled_reason` fail-closed (G7), in-memory keychain export (G8), guard rule for on-disk path literals (G9), structural "present" predicates (G10). The judge's six fatal points are resolved in §12 (D1–D6).

Anchors verified at `abad978721`; paths are `apps/daemon/src/` unless stated. Landed bases: `slices/F11cd-run-credentials.md` (C1–C6), `slices/F11ab-hub-secret-store.md` (S1–S7), `slices/F13c-execution-isolation.md`, `services/run-credentials.ts`, `services/execution-isolation/uid.ts`, `routes/user-settings.ts`, `tools/od-hub/src/server/{token-cipher,user-secrets-service,http}.ts`. Memory intent: `feature-user-credential-files` (fe-agent #82: credential entity, owner-only, fail-closed, rollout flag).

---

## 1. Goal & invariants

On a multi-user daemon (`OD_MULTI_USER=1`, strict credential policy) a user who signed in to Codex (ChatGPT), Claude Code or OpenCode with OAuth on their own machine can run those agents with **their own login** without an operator hand-copying files into `RUNTIME_DATA_DIR/users/<id>/…`. A **login file** is a second per-user hub credential kind next to a **secret**: a small JSON blob the daemon materializes into the run actor's per-user CLI home right before spawn and writes back after the attempt if the CLI refreshed it. Local/single-user mode is byte-identical.

| # | Invariant | Enforced by | Red spec |
|---|---|---|---|
| **L1 Owner-only** | Rows keyed by the authenticated `user_id`; no cross-user route exists; admins see a count only. Reveal needs the owner's own `odr_` actor key. | hub service `userScoped()` pattern, `runtimeKeyOr403` (`http.ts:627`) | H-owner, E5 |
| **L2 Plaintext egress** | Login bytes leave the hub only in a 200 body of `POST /me/credential-files/reveal` to an `odr_` bearer; in the daemon they exist only inside `materializeLoginFiles` / `readBackLoginFiles` and on disk under `users/<id>/{codex,claude,home}`. Never in argv, `--env-file`, SSE, `run.*`, logs, audit `details`, the F13c `od-data` projection, or any exported type. | typecheck (no `value` on meta types), guard G9, `projection.test.ts` deny-list unchanged | D-noleak, D-proj, E5 |
| **L3 Strict stays hub-only** | A login file satisfies C4 only when it came from the hub under **this** actor's `odr_` key in **this** resolve; `fallback`/`local` make zero file calls and never widen. C2 (`run-credentials.ts:569-576`) is untouched: files add no env key. | `run-credentials.ts` strict branch only | D-strict-a..f, E6 |
| **L4 Fixed allowlist, no client paths** | `(agent, fileKey)` pairs are a hard-coded table on hub and daemon; the on-disk path is derived from the table, never from the wire. Unknown pair → 400 before any hub hop. | `services/login-files.ts`, hub `credential-file-names.ts` | H-unknown, R-validate |
| **L5 Tamper ⇒ no spawn** | A symlink or non-regular target/parent under the home root at materialize time is `LOGIN_FILE_TAMPERED`; the run does not start and the target is not written. | G3 | D-tamper-a/b |
| **L6 Write-back is CAS and owner-scoped** | An `odr_` PUT carries `expectedRevision`; mismatch ⇒ 409, copy dropped, hub wins. A hostile subject can at most poison its owner's own row for the same `(agent,fileKey)` — the power it already has via `codex logout`. | hub CAS `UPDATE … WHERE revision = ?` | H-cas, D-wb-c, E4 |
| **L7 Run outcome independent of write-back** | Read-back/write-back run after the terminal frame; failures emit a value-free `login_writeback` diagnostic only. | `server.ts` close hook | D-wb-b, E3 |
| **L8 Local mode byte-identical** | Single-user daemon: no table, no route hit, no `users/` dir; `od auth push` exits 2. | policy gate | E6, CLI-single |

---

## 2. Per-agent file inventory (phase 1: codex, opencode, claude)

`fileKey` is the hub-side name; `subjectPath` is relative to the per-user home root `users/<id>/` (`user-runtime-homes.ts:44-54`). `method:'oauth_file'` rows count toward strict; `'config'` rows are uploaded alongside and never count.

| agent | fileKey | method | local source (`od auth push` reads) | subjectPath (daemon writes) | write-back |
|---|---|---|---|---|---|
| codex | `auth.json` | oauth_file | `$CODEX_HOME/auth.json`, default `~/.codex/auth.json`; Windows `%USERPROFILE%\.codex\auth.json` | `codex/auth.json` (`CODEX_HOME`, `run-credentials.ts:534`) | yes (rotated in place; `tokens.*`, `last_refresh`) |
| opencode | `auth.json` | oauth_file | `${XDG_DATA_HOME:-~/.local/share}/opencode/auth.json`; Windows: **probe at runtime** `%LOCALAPPDATA%\opencode\auth.json` then `%USERPROFILE%\.local\share\opencode\auth.json`, exit 2 if neither | `home/.local/share/opencode/auth.json` (`HOME`, `:537`) | yes |
| opencode | `opencode.json` | config | `${XDG_CONFIG_HOME:-~/.config}/opencode/opencode.json` — **JSON only**; a `.jsonc` → exit 2 with hint "convert to opencode.json (strip comments) and re-push" | `home/.config/opencode/opencode.json` | no (config) |
| claude | `.credentials.json` | oauth_file | Linux/Windows: `${CLAUDE_CONFIG_DIR:-~/.claude}/.credentials.json`; macOS: keychain item `Claude Code-credentials` exported **in memory** only with `--from-keychain` (§5.4) | `claude/.credentials.json` (`CLAUDE_CONFIG_DIR`, `:533`) | yes (`claudeAiOauth.{accessToken,refreshToken,expiresAt}`) |

Structural "present" predicates (G10; values never interpreted or logged): codex — object with string `tokens.access_token` **or** string `OPENAI_API_KEY`; claude — string `claudeAiOauth.accessToken`; opencode `auth.json` — object whose values are objects with `type ∈ {oauth, api}`. A file that fails its predicate is still materialized (the CLI may know better) but does **not** satisfy strict → `LOGIN_FILE_INVALID`.

Strict-mode env pinning (judge §6): next to `env.HOME` at `run-credentials.ts:537`, set `XDG_DATA_HOME=<HOME>/.local/share` and `XDG_CONFIG_HOME=<HOME>/.config` so opencode cannot resolve an inherited desktop `XDG_*`; add both to the F13c `mapEnv` path list so the container rewrite covers them. `OPENCODE_DISABLE_PROJECT_CONFIG=true` (`runtimes/env.ts:289`) already keeps only the global config.

**Copilot — deferred, inventory corrected (D6).** The daemon spawns `copilot` (`runtimes/defs/copilot.ts:7`, npm `@github/copilot`). Verified against GitHub docs (CLI reference → configuration directory) and the local `~/.copilot`: state lives in `~/.copilot` (override `COPILOT_HOME`; older XDG locations are migrated into it at startup); `config.json` is **JSONC with a comment header** (fails `JSON.parse`) holding `trustedFolders`/`firstLaunchAt` and "authentication data" metadata; OAuth tokens and secrets are **keychain-backed**, with on-disk fallbacks named only for MCP (`mcp-oauth-config/`, `mcp-secrets/`). The GitHub login token's non-keychain fallback location is **not documented — probe at runtime, do not guess**. `~/.config/github-copilot/{hosts.json,apps.json}` is the copilot.vim / language-server store and is not read by this CLI. Headless auth is an env var, precedence `COPILOT_GITHUB_TOKEN` > `GH_TOKEN` > `GITHUB_TOKEN`. Phase 2 therefore adds a fixed **secret** `COPILOT_GITHUB_TOKEN` (`AGENT_CLI_ENV_KEYS` copilot set `app-config.ts:223` + `CREDENTIAL_ENV_NAMES`), not a file.

`fileKey` grammar (hub + daemon): `/^[A-Za-z0-9._-]{1,64}$/`, no `/`, not `.`/`..`, **and** in the table. Size cap 64 KiB plaintext (`LOGIN_FILE_MAX_BYTES = 65536`); UTF-8; must `JSON.parse` on CLI, daemon passthrough **and** hub (defence in depth).

Real-CLI acceptance on the deploy host before flipping the rollout flag: `claude -p` with only `.credentials.json` in `CLAUDE_CONFIG_DIR` (open risk: `~/.claude.json` `oauthAccount`/onboarding flags), and `codex exec` with `auth.json` and no `OPENAI_API_KEY`.

---

## 3. Hub (`tools/od-hub`)

### 3.1 Schema — `migrations/0012_user_credential_files.sql`

```sql
CREATE TABLE IF NOT EXISTS user_credential_files (
  user_id         TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  agent           TEXT NOT NULL CHECK (agent IN ('codex','opencode','claude')),
  file_key        TEXT NOT NULL CHECK (length(file_key) BETWEEN 1 AND 64),
  method          TEXT NOT NULL CHECK (method IN ('oauth_file','config')),
  value_enc       BLOB NOT NULL,                       -- <iv12><tag16><ct>
  key_id          TEXT NOT NULL,
  bytes           INTEGER NOT NULL CHECK (bytes BETWEEN 1 AND 65536),
  fingerprint     TEXT NOT NULL CHECK (length(fingerprint) = 64),  -- sha256 hex of plaintext
  revision        INTEGER NOT NULL DEFAULT 1,          -- +1 per accepted PUT; CAS token
  updated_by      TEXT NOT NULL CHECK (updated_by IN ('control','run')),
  disabled_reason TEXT CHECK (disabled_reason IN ('owner_blocked','owner_deleted','unavailable')),
  created_at      TEXT NOT NULL,
  updated_at      TEXT NOT NULL,
  PRIMARY KEY (user_id, agent, file_key)
);
CREATE INDEX IF NOT EXISTS user_credential_files_key_id ON user_credential_files (key_id);
```

Separate table, not `user_secrets.kind='file'`: different PK arity, size cap, `revision`, `updated_by`; `user_secrets` S1–S6 invariants and `FIXED_SECRET_NAMES` parity (`hub-secret-catalog-parity.test.ts`) stay untouched. Wire "tail" = `fingerprint.slice(-4)`.

### 3.2 Cipher binding (G1)

`token-cipher.ts:55-59` today uses AAD = `key_id`. Add optional `context`: `encrypt(plain, context?: Buffer)` / `decrypt(blob, keyId, context?)` with AAD = `key_id || 0x00 || context`. Login files pass `utf8("ucf:" + user_id + ":" + agent + ":" + file_key)`; `user_secrets` passes none → byte-identical, rewrap of secrets unchanged. `secret-rewrap-service.ts:139` gains a second loop over `listUserCredentialFilesByKeyId` passing the context. A row copied between users or pairs fails GCM ⇒ `unavailable` + audit `login_file_unavailable{reason:'auth_failed'}`.

### 3.3 Routes (`http.ts`, beside the `/me/secrets` block `:931-1024`)

| route | key | body → answer | audit |
|---|---|---|---|
| `GET /api/v1/me/settings` | odc_/odr_ | snapshot gains `credentialFiles: CredentialFileMetaWire[]` (explicit field pick) | — |
| `PUT /api/v1/me/credential-files/:agent/:fileKey` | odc_ | `{ value: string(JSON text), method }` → `{ meta, created }`; 409 `credential_file_quota` on 9th row | `login_file_set{agent,fileKey,bytes,fpTail,revision}` |
| `PUT …/:agent/:fileKey` | odr_ | `{ value, purpose:{kind:'run',runId,agentId,daemonInstanceId}, expectedRevision }`; missing `expectedRevision`/`purpose` ⇒ 400; `UPDATE … WHERE revision=?` else `409 login_file_conflict {currentRevision, fpTail}`; sets `updated_by='run'` | `login_file_writeback` / `login_file_conflict` |
| `DELETE …/:agent/:fileKey` | odc_ | 204 idempotent | `login_file_delete` |
| `POST /api/v1/me/credential-files/reveal` | odr_ (`runtimeKeyOr403`) | `{ agent, purpose }` → `{ files: {[fileKey]: {value, fingerprint, revision, method}}, unavailable: string[] }`; `disabled_reason` set ⇒ `409 credential_file_disabled` | exactly one `login_file_read{agent,fileKeys,fpTails,purpose.kind,runId,agentId,daemonInstanceId,keyId}` |

The odr_ PUT is the one deliberate widening of S2 ("runtime keys only read"), fenced to this table, `purpose.kind:'run'`, CAS, audited. `Meta = {agent,fileKey,method,bytes,fingerprintTail,revision,updatedAt,updatedBy,disabledReason}`; foreign or missing rows are 404 alike.

### 3.4 Limits (G6)

Raw body cap 96 KiB for these routes, read fully then reject (matches `http.ts:1010`); `bytes ≤ 65536`; hub `JSON.parse` (result discarded); max 8 rows/user. Per-user buckets on the `GitLabLeaseLimiter` shape (`http.ts:25,519`) as `CredentialFileLimiter`: 30/h odc_ PUT, 120/h odr_ write-back, 300/h reveal; one `login_file_denied{rate_limited}` row per window. `OD_ADMIN_USERS` gets a count in the envelope panel (`http.ts:1911` join), never rows. Owner blocked/deleted ⇒ `disabled_reason` / cascade; no takeover path.

### 3.5 Service — `user-credential-files-service.ts`

```ts
export class UserCredentialFilesService {
  constructor(deps: { store: HubStore; cipher: TokenCipher; now: () => Date; log: (l: string) => void });
  list(userId): Promise<CredentialFileMetaWire[]>;
  put(userId, agent, fileKey, method, value: string, audit,
      opts: { by: 'control' } | { by: 'run'; expectedRevision: number; purpose: RevealPurpose })
    : Promise<(CredentialFileMetaWire & { created: boolean }) | { conflict: true; currentRevision: number; fpTail: string }>;
  delete(userId, agent, fileKey, audit): Promise<boolean>;
  reveal(principal, agent, purpose, audit): Promise<{ files: Record<string, RevealedFile>; unavailable: string[] }>;
}
```
`value` is dead after `encrypt` (mirrors `user-secrets-service.ts:124-133`). Store additions (`store.ts` + `sqlite-store.ts`): `listUserCredentialFiles`, `getUserCredentialFiles(userId, agent)`, `putUserCredentialFile(row, now, expectedRevision|null, effects)` (CAS + audit in one txn like `:1278-1302`), `deleteUserCredentialFile`, `listUserCredentialFilesByKeyId`. `audit-query.ts` allowlist gains the six action names.

---

## 4. CLI — `od auth push | files list | files rm` (user's local machine)

Extend `runAuth` (`cli.ts:1268`); nothing new in `SUBCOMMAND_MAP`.

```
od auth push <codex|opencode|claude> [--from <path>] [--from-keychain] [--dry-run] [--json]
      Upload your LOCAL agent login files to your hub account (used by runs on this daemon).
od auth files list [--json]
od auth files rm <agent> [<fileKey>] [--json]
```

- **Transport (D2):** the **daemon passthrough** `PUT /api/user/credential-files/:agent/:fileKey` with the user's own `odc_` control key, resolved exactly like `od secret set` (`OD_CONTROL_KEY → OD_CONTROL_KEY_FILE → OD_AUTH_PROFILE`, help `cli.ts:1280-1283`, `hubUserBearerNote`). The daemon forwards that key verbatim (`withHubTarget` → `t.hub.credentialFilePut(t.controlKey, …)`, same as `user-settings.ts:242`), validates the pair + JSON-ness before the hub sees bytes, and keeps I7 401→kill-key in one place (`:168-175`). The CLI never learns the hub URL.
- `push` reads the §2 paths (`--from` overrides the oauth file only; config files auto-discovered), refuses >64 KiB / non-JSON / `.jsonc` (exit 2), prints per file `codex · auth.json · ••••a9f2 · 1.8 KiB · created|updated (rev 4)`; `--json` prints meta only. Never prints content, even on error (hub JSON envelopes only). One consent line per push: `This uploads your <agent> login to this daemon's hub; agents you run there act as your account.` `--dry-run` prints sizes + tails.
- **Keychain (D4):** on darwin without `.credentials.json`, `push claude` exits 2 with `Claude Code stores its login in the macOS keychain; run: od auth push claude --from-keychain`. `--from-keychain` runs `execFile('security', ['find-generic-password','-s','Claude Code-credentials','-w'])` (no shell), parses stdout in memory, uploads; nothing is written to disk and no `/tmp` path appears in any copy.
- Exit codes: 2 usage/local-file/single-user (`daemon is single-user; agent logins are read from your home directory`, mirrors `cli.ts:1320-1323`), 4 `PRINCIPAL_REQUIRED`, 5 hub unavailable — via `failHttp` (`cli.ts:11605-11630`) lifted into a shared `hubUserApi(base)`.
- `files list` reads `credentialFiles[]` from `GET /api/user/settings`; `files rm` calls the passthrough DELETE. There is deliberately no `show`/`export`.

---

## 5. Daemon

### 5.1 `services/login-files.ts` (new; pure fs + table; no hub, no Express, no `console.*`)

```ts
export interface LoginFileSpec { agent: 'codex'|'opencode'|'claude'; fileKey: string; method: 'oauth_file'|'config';
  subjectPath: (h: UserRuntimeHomes) => string; present: (json: unknown) => boolean }
export const LOGIN_FILE_TABLE: readonly LoginFileSpec[];                 // the ONLY place the on-disk paths are spelled (G9)
export function loginFileSpecsFor(agentId: string): LoginFileSpec[];    // byok-opencode → opencode
export interface RevealedLoginFile { spec: LoginFileSpec; value: Buffer; fingerprint: string; revision: number }
export interface MaterializedLoginFile { spec: LoginFileSpec; fingerprint: string; revision: number; present: boolean; fpTail: string }
export interface MaterializeOpts { hubUserId: string; runId: string; attempt: number; access: HomeAccess }   // §5.5
export function materializeLoginFiles(homes, files: RevealedLoginFile[], opts): Promise<MaterializedLoginFile[]>;
export function readBackLoginFiles(homes, materialized: MaterializedLoginFile[], opts): Promise<ReadBack[]>;
export function loginFileEventFields(m: MaterializedLoginFile[]): { loginFiles: string[] };  // 'codex/auth.json' names only
```

**Materialize** (G3), per file: `mkdir -p` parents 0700; `lstat` every path component under `homes.root` — any symlink or non-directory ⇒ `LOGIN_FILE_TAMPERED`; `lstat(final)` — exists and (`isSymbolicLink()` or `!isFile()`) ⇒ `LOGIN_FILE_TAMPERED` (refuse, **no spawn**, target untouched; a symlink in the home is evidence of a hostile subject). Skip rule: if the existing file opens with `O_RDONLY|O_NOFOLLOW`, `fstat` says `S_ISREG && size ≤ 65536`, and `sha256 === fingerprint` ⇒ no write. Else open `<dir>/.<fileKey>.<runId>.<attempt>.tmp` with `O_WRONLY|O_CREAT|O_EXCL|O_NOFOLLOW` 0600 → write → `fsync` → `rename(tmp, final)` → `fsync(dir)`. `release` sweeps `.*.tmp` (regular files only) in the table's directories.

**Read-back** (G4, D5 — TOCTOU-safe, decisions on the fd only): `fd = open(path, O_RDONLY|O_NOFOLLOW|O_NONBLOCK)` (ELOOP/ENOENT ⇒ `{missing|tampered}`) → `fstat(fd)`: `S_ISREG`, `nlink === 1`, `size ≤ 65536`, `uid ∈ opts.access.readableOwners` → `read(fd, size+1)` (more than `size` bytes ⇒ reject) → `sha256` → unchanged ⇒ nothing; changed ⇒ `JSON.parse` + `spec.present` must hold (a refresh keeps shape) else `{invalid}` (not uploaded; next run self-heals from the hub). Disappeared ⇒ not uploaded, never deleted on the hub. Returns `{ spec, fingerprint, value? , outcome }`; `value` appears only here and dies in the write-back closure.

### 5.2 Strict-rule change (`run-credentials.ts`, strict branch only; C1–C6 preserved)

`credentialEnvNamesForAgent` (`app-config.ts:266`) is **unchanged**. Inside `resolve()` for `policy === 'strict'` only: step 7 (homes, `:530-538`) moves before step 4's failure check; then `revealLoginFiles(actor, agentId, ctx)` (`HubClient.credentialFilesReveal`, `STRICT_HUB_TIMEOUT_MS` `:138`; unavailable/rejected ⇒ `strictFail` `:401`; hub 409 disabled ⇒ `LOGIN_DISABLED`) → `materializeLoginFiles(homes, files, …)` → the satisfied check replaces `:479-486`:

```ts
const revealable = required.names;
const loginSatisfies = materialized.some((m) => m.spec.method === 'oauth_file' && m.present);
if (revealable.length > 0 && !anyOfSatisfied(revealable, secrets) && !loginSatisfies) {
  if (materialized.some((m) => m.spec.method === 'oauth_file')) throw new RunCredentialError('LOGIN_FILE_INVALID', …, [agentId]);
  if (loginFileSpecsFor(agentId).length > 0) throw new RunCredentialError('LOGIN_MISSING', `no hub secret and no login file for ${agentId}`, [agentId]);
  throw new RunCredentialError('SECRET_MISSING', …existing…, [primary]);
}
```

Reveal once per attempt, never cached. `fallback`/`local`: `loginSatisfies` is constant `false`, zero hub file calls, zero writes (L3/L8). `RunCredentialResolution` gains `loginFiles?: MaterializedLoginFile[]` (no values). `RunCredentialErrorCode` (`run-credentials-error.ts:6`) gains `LOGIN_MISSING | LOGIN_INVALID | LOGIN_FILE_INVALID | LOGIN_FILE_TAMPERED | LOGIN_DISABLED`; contracts `API_ERROR_CODES` (`packages/contracts/src/errors.ts:249` region) gains them with `runErrorCode` `LOGIN_MISSING:<agentId>` etc.; `run-failure-classification.ts` maps them like `SECRET_*` (`auth`, non-retryable). `RunCredentialSource` gains `writeBackLoginFile(actor, file, ctx)` (strict: real; fallback/local: `{kind:'skipped'}`).

### 5.3 `server.ts` seams (no new isolation API — D3)

1. `:12356-12357` call unchanged; the `credential_source` diagnostic (`:12369-12374`) spreads `...loginFileEventFields(creds.loginFiles ?? [])`.
2. **Nothing between resolve and spawn changes.** `resolve` is awaited at `:12356` before `executionIsolation.prepare` is created at `:12633`, so files are on disk before mounts are computed (container rows for `claude/codex/home` are already rw, `container.ts:580-609`) and before the uid chown pass (`uid.ts:341`) runs — which therefore already covers them. `finalizeHomes` is **not built**.
3. `child.on('close', …)` (`:16366`): `void writeBackLoginFiles(run, creds)` — after the terminal frame, wrapped, never affects status:
   ```ts
   for (const r of await readBackLoginFiles(homes, creds.loginFiles, { access }))
     if (r.outcome === 'changed') {
       const res = await runCredentials.writeBackLoginFile(run.actor, r, { runId: run.id, expectedRevision: r.spec.revision });
       design.runs.emit(run, 'diagnostic', { type: 'login_writeback', agent, fileKey, outcome: res.kind }); // ok|conflict|unavailable|deferred|invalid
     }
   ```
   Write-backs are serialized per `(user,agent,fileKey)` with an in-process mutex. `run.credentialPurpose:'routine'` (F13b) also materializes and writes back; `'media'|'memory'|'sync'` never touch files.
4. **Destroy-time write-back (G5):** `ExecutionIsolation.destroy(hubUserId, 'logout'|'idle'|'shutdown')` (`execution-isolation/index.ts:286`) first awaits `loginFiles.flushPending(hubUserId)` — read-back of every materialized meta still recorded for that user — before any tree is touched. Never on a timer while a subject is alive.

Conflict policy: **revision CAS, hub wins on mismatch** — the run's refreshed copy is dropped, the next run materializes the hub's newer row. Lost-refresh cost is one extra `codex login`, never a wrong account.

### 5.4 Passthrough routes (`routes/user-settings.ts`) and hub client

`PUT/DELETE /api/user/credential-files/:agent/:fileKey` through `withHubTarget` (`:152-181`); `loginFileBodyGate` copies `secretBodyGate` (`:216-231`) with `'96kb'`, `JSON.parse(value)`, and the table check (unknown pair → 400 `VALIDATION_FAILED{hubError:'unknown_login_file'}` before any hub call); 2xx calls `invalidateCredentials` once. No verify route in phase 1: **Re-check = client-side** refetch of the snapshot (a real probe is phase 2). Contracts (`packages/contracts/src/api/user-settings.ts`): `HubCredentialFileMeta`, `USER_CREDENTIAL_FILES_PATH`, `UserCredentialFilePutRequest/Response`, `LOGIN_FILE_MAX_BYTES`, `HubUserSettingsSnapshot.credentialFiles`; `api/runs.ts` diagnostic union += `login_writeback`. `auth/hub-client.ts:40-68`: `credentialFilePut(controlKey, …)`, `credentialFileDelete(controlKey, …)`, `credentialFilesReveal(runtimeKey, {agent, purpose}, timeoutMs)`, `credentialFileWriteBack(runtimeKey, agent, fileKey, {value, expectedRevision, purpose}, timeoutMs)` — keys and values are arguments, never fields.

### 5.5 Materialize / write-back per isolation kind (the uid decision — D1)

`HomeAccess` is derived by the daemon from the isolation kind and handed to `login-files.ts`; the module never consults isolation state itself.

| kind | materialize | read-back owner check | write-back timing |
|---|---|---|---|
| `process` | daemon-owned 0600; homes 0700 | `uid === daemonUid` | attempt end + destroy |
| `container` | daemon-owned 0600 on the host; `/home/od/.od-homes/{codex,claude}` and `/home/od` are rw mounts (`container.ts:553-556`); the image's `--user` mapping already matches sibling files | `uid === daemonUid` (host view) | attempt end + destroy |
| `uid` | see below | `uid ∈ {daemonUid, leasedUid}` | attempt end when the user has no other live run, else **deferred** to the next attempt end / destroy |

**uid mode.** After the first `prepare`, `users/<id>/{codex,claude,home}` are chowned to the leased uid, 0700 (`uid.ts:341`), and the daemon is not root (`uid.ts:6-16`); a plain daemon `open` of a 0600 leased-uid file fails `EACCES`, and so does a `rename` into a leased-uid 0700 directory on the second run. The daemon does hold the capability the existing chown path needs (`hostOps.chown` = `lchownSync`, `uid.ts:135-139`; chown-back on purge `:573-575`). Decision, two tiers, both using **existing** `hostOps` only:

- **Tier A (preferred, when `hostOps.hasSetfacl()` is true — already probed at preflight `uid.ts:238`):** on first materialize, while the daemon still owns the directories, set on each table directory `setfacl -m u:<daemonUid>:rwx -d -m u:<daemonUid>:rw-` (new `hostOps.setfaclDaemonRead(dir, daemonUid)` beside `setfacl` `:142`). Ownership then passes to the leased uid unchanged (chown does not strip ACLs), the default ACL survives the CLI's rename-style rewrites, and the daemon can materialize and read back at any time with **no** ownership flip — safe under concurrent runs of the same user. `fstat` owner is `leasedUid`.
- **Tier B (fallback, no `setfacl`; the runbook already warns `ISOLATION_ACL_MISSING`):** materialize on a re-run and read-back at attempt end perform a **single-path ownership swap** through `hostOps.chown` (lchown: a planted symlink is not followed and the following `O_NOFOLLOW` open fails closed): `chown(dir|file, daemonUid)` → operate → `chown(…, leasedUid)`. The swap is executed only when `subjects.get(user).liveRunIds.size === 0` (the same predicate `destroy` uses `uid.ts:539`); otherwise materialize reuses the on-disk file (`login_materialize:'reused_live'`, it is the freshest copy anyway) and write-back is `deferred`. Documented limitation: under Tier B a user with back-to-back overlapping runs sees their refresh written back at the first quiet attempt end or at `destroy`.

Both tiers are red-specced in `apps/daemon/tests/execution-isolation/uid-login-files.test.ts` with `uidProbe` fakes. `od daemon isolation purge <user>` removes the trees as today (`USER_RUNTIME_TREE_NAMES`); nothing new to delete.

---

## 6. Web — Account & keys "Logins"

- `components/settings/account/LoginsTable.tsx` (new, CSS Module) rendered in `AccountSection.tsx` after Secrets, before Devices; rows grouped by agent: `Codex — ChatGPT login · auth.json ••••a9f2 · 1.8 KiB · updated 3 h ago · by you | by a run`, actions `Re-check` (refetch) and `Remove` (`ConfirmDangerDialog`, `danger.kind === 'login'`). `disabledReason` renders a muted "Disabled — owner account blocked" badge. Empty state: `settings.loginsEmptyTitle` + secondary `<code>od auth push opencode</code>`. Phase 1 had no paste/upload widget (`SecretSheet` is not reused). **F15b** adds Account & keys → Logins Add (`LoginFileSheet`) on the same PUT — see `slices/F15b-browser-login-upload.md`.
- `runtime/account/use-user-account.ts`: `UserAccountData.credentialFiles`, `deleteCredentialFile(agent, fileKey)` mirrors `deleteSecret` (`:241-258`), `noteLoginHealth(agent, 'missing'|'invalid'|'disabled')` mirrors `noteSecretHealth` (`:312`).
- Run error cards (`runtime/run-failure-ui.ts`, `ChatPane.tsx` `hubFailureBaseCode` parsing with the agent id in the suffix slot; `isSecretFailure || isLoginFailure`):

| code | title / body (en) | primary action |
|---|---|---|
| `LOGIN_MISSING:codex` | "Codex isn't signed in for this account" / "Add an API key, or push the login from a machine where `codex login` has run: `od auth push codex`." | `open-account-settings` + copy-command |
| `LOGIN_INVALID:<agent>` (CLI auth failure with a file present) | "Your <agent> login has expired" / "Sign in again locally and re-push: `od auth push <agent>`." | same |
| `LOGIN_FILE_INVALID:<agent>` | "Your <agent> login file isn't usable" / "Re-push it from a machine where the agent is signed in." | same |
| `LOGIN_FILE_TAMPERED:<agent>` | "The login location in your workspace was altered; the run was not started" / "Contact your administrator." | none |
| `LOGIN_DISABLED:<agent>` | "This login is disabled on the hub" / "Contact your administrator." | none |
| write-back conflict | never fails the run; Logins row shows "Updated elsewhere — re-check" | — |

Copy never mentions a filesystem path or `/tmp`. `CredentialSourceBadge.tsx` tooltip lists `loginFiles` names. i18n: `chat.runError.title.loginMissing|loginInvalid|loginFileInvalid|loginFileTampered|loginDisabled` + messages, `settings.logins`, `settings.loginsHint`, `settings.loginsEmptyTitle`, `settings.loginPushHint`, `settings.loginRecheck`, `settings.loginRemove`, `settings.loginRemoveConfirm`, `settings.loginRefreshedByRun`, `settings.loginDisabled`, `settings.loginMethod.oauth_file|config` → `apps/web/src/i18n/types.ts` first, then all 19 locales.

---

## 7. Fake hub parity (`e2e/lib/collab-hub-core/hub.ts`)

- `store.userCredentialFiles: Map<memberId, Map<'agent/fileKey', {value, method, fingerprint, revision, updatedBy, updatedAt, disabledReason}>>`.
- Handlers beside `:782`: odc_ PUT (quota 8, 96 KiB body, `JSON.parse`), odr_ PUT (requires `purpose.kind==='run'` + `expectedRevision`; mismatch → 409 `login_file_conflict`), DELETE, `POST /me/credential-files/reveal` (odr_ only; 503 while `store.secretsUnavailable`; 409 when `disabledReason`); `GET /me/settings` snapshot adds `credentialFiles`.
- Seams: `__e2e/credential-files/put` (seed), `__e2e/credential-files/disable`, `credentialFileRevealsFor(memberId)`, `credentialFileWriteBacksFor(memberId)` on the request log (`:1030` style), `store.loginFileConflictNext.add(memberId)`.
- Mock CLI: `mocks/bin/codex` gains `OD_MOCKS_ROTATE_AUTH=1` — rewrites `$CODEX_HOME/auth.json` with a new `last_refresh` before replaying; `OD_MOCKS_ROTATE_AUTH=invalid` writes `{}` (exercises the `invalid` outcome). Row added to `mocks/README.md`.

---

## 8. Red specs

**Hub vitest** (`tools/od-hub/tests/user-credential-files.test.ts`)
- H-rt: odc_ PUT → snapshot meta (no value, `fingerprintTail` = sha256 tail, `revision 1`); odr_ reveal returns identical bytes; exactly one `login_file_read` audit row.
- H-gate: odc_ reveal → 403 + `reveal_denied`; odr_ PUT without `expectedRevision` → 400; odc_ PUT with `purpose` → 400.
- H-owner: user B `list`/`reveal`/`DELETE` of A's pair → 404 / empty, zero rows touched.
- H-limits: 65 537-byte value → 400 `login_file_too_large`; non-JSON → 400; unknown agent/fileKey → 400; 9th row → 409 `credential_file_quota`; 31st odc_ PUT in an hour → 429 + one `login_file_denied` row.
- H-cas: odr_ PUT with stale `expectedRevision` → 409 `{currentRevision, fpTail}` + `login_file_conflict`, row unchanged; matching → `revision+1`, `updated_by='run'`.
- H-aad: `value_enc` copied to another user's row / another pair → reveal lists it under `unavailable`, audit `auth_failed`; `user_secrets` rows decrypt byte-identically before/after the cipher change.
- H-disabled: `disabled_reason` set → reveal 409 `credential_file_disabled`; H-rewrap: key rotation rewraps file rows with context; H-audit: `JSON.stringify` of every audit row lacks the plaintext and `{`.

**Daemon vitest** (`apps/daemon/tests/`)
- D-mat (`services/login-files.test.ts`): 0600 file / 0700 dirs under homes; tmp+rename atomic (`.tmp` absent after); skip rule leaves mtime when fingerprint matches; crafted spec outside `homes.root` refused; module has no `console.*` (static).
- D-tamper-a/b: pre-planted symlink target ⇒ `LOGIN_FILE_TAMPERED`, fake spawner **not** called, link target untouched; symlinked parent (`home/.config` → elsewhere) ⇒ same.
- D-readback: fd path — symlink swapped in after materialize ⇒ `tampered`, `nlink 2` ⇒ rejected, 65 537 bytes ⇒ rejected without reading past cap, shape-breaking rewrite ⇒ `invalid`; returned meta has no `value` except `ReadBack.value`.
- D-strict-a..f (`services/run-credentials.test.ts` extend): strict + no secret + hub file (predicate ok) → resolves, file on disk **before** `resolve()` returns, env lacks `OPENAI_API_KEY`, C2 post-condition passes; no file + codex → `LOGIN_MISSING:codex`; `{}` file → `LOGIN_FILE_INVALID`; hub 409 → `LOGIN_DISABLED`; hub 503 → `HUB_UNAVAILABLE`; secret present + no file → unchanged `hubNames`; `fallback`/`local` → `credentialFilesReveal` spy 0 calls, no `users/` writes; `XDG_DATA_HOME`/`XDG_CONFIG_HOME` pinned under HOME in strict env.
- D-wb-a/b/c (`run-login-writeback.test.ts`, mock codex `OD_MOCKS_ROTATE_AUTH=1`): exactly one hub PUT with rotated bytes and `expectedRevision`; hub 503 during write-back leaves run `completed`, diagnostic `outcome:'unavailable'`; 409 ⇒ `conflict`, copy dropped, next resolve materializes hub bytes; unchanged file ⇒ zero PUTs; `destroy(user,'idle')` flushes a pending change before trees are removed.
- D-uid-a/b (`execution-isolation/uid-login-files.test.ts`, `uidProbe` fakes): Tier A — `setfaclDaemonRead` called once per directory before chown, read-back succeeds with owner `leasedUid`, no `chown` swap; Tier B — `hasSetfacl=false`: swap `chown(file, daemonUid)` → read → `chown(file, leasedUid)` when no live run, `deferred` when one is live; planted symlink under Tier B ⇒ lchown does not follow, outcome `tampered`.
- D-noleak: `credentialSourceEventFields` + `loginFileEventFields` + every emitted SSE frame lack the token substring and any full fingerprint; D-proj: `projection.test.ts` deny-list unchanged, `codex/auth.json` never under `od-data`.
- R-validate (`routes/user-credential-files.test.ts`): unknown pair → 400 before any hub call (spy); non-JSON → 400; 97 KiB → 413; hub 409 forwarded; `invalidateCredentials` once on 2xx; local-mode cross-origin PUT → 403.
- CLI (`cli-auth-push.test.ts`): `CODEX_HOME` fixture → uploads `auth.json`, stdout lacks the token; exit 2 on >64 KiB / non-JSON / `.jsonc` / single-user daemon; exit 4 without a control key; `push opencode` uploads both files, `opencode.json` marked `config`; `push claude` on darwin without `--from-keychain` prints the `--from-keychain` hint, exits 2, stdout contains no `/tmp`; `--from-keychain` uses `execFile('security', …)` (spy) and writes no file; `files list|rm` round-trip.
- `run-failure-classification.test.ts`: all five `LOGIN_*` codes → `auth`, non-retryable.

**e2e** (`e2e/tests/auth/multi-user-login-files.test.ts`, fake hub, `OD_MULTI_USER=1`, mock codex)
- E1 `od auth push codex` → hub row; `GET /api/user/settings` shows `credentialFiles[0].agent==='codex'`.
- E2 run as that user, agent codex, no `CODEX_API_KEY` → `completed`; one reveal with `purpose.kind:'run'` + `runId`; `credential_source` has `loginFiles:['codex/auth.json']`.
- E3 `OD_MOCKS_ROTATE_AUTH=1` → one write-back, fake row `revision 2`, `updatedBy:'run'`; a second run materializes revision 2.
- E4 `loginFileConflictNext` → 409, run still `completed`, diagnostic `outcome:'conflict'`.
- E5 user B runs codex → `LOGIN_MISSING:codex`, zero reveals of A's files, no SSE frame contains the token.
- E6 local mode (`local-hub-fallback.test.ts` extend): zero credential-file requests, no `users/` directory.

**Web vitest** (`apps/web/tests/`): `LoginsTable.test.tsx` (rows, tails, `by a run`, disabled badge, empty-state command + copy, Remove → confirm → DELETE, DOM never contains a value); `AccountSection.test.tsx` (block between Secrets and Devices; none in local mode); `chat-run-error-login.test.tsx` (`LOGIN_MISSING:codex` → title, body contains `od auth push codex` and no path, primary action opens Account settings).

---

## 9. Implementation order

1. Contracts + hub: cipher `context`, migration 0012, service, routes, limiter, rewrap loop, audit names; hub vitest green. Fake hub parity + seams.
2. Daemon `services/login-files.ts` + tests (D-mat, D-tamper, D-readback); guard rule G9 (path literals only in that module; `console.*` forbidden) in `scripts/guard.ts`.
3. `run-credentials.ts` strict change + error codes + classification + hub client; D-strict green.
4. `server.ts` seams (diagnostic, close hook, destroy flush) + uid Tier A/B via `hostOps`; D-wb, D-uid green.
5. Passthrough routes + CLI `push|files`; R-validate, CLI tests.
6. Web Logins table + cards + i18n (types first, 19 locales); web vitest.
7. Mock codex knob, e2e E1–E6; real-CLI acceptance on the deploy host (§2); AGENTS.md "Daemon data directory contract" gains one bullet (login files are daemon-materialized per-user data inside the existing `users/<id>/{codex,claude,home}` trees; never a data root; never in the projection).

Rollout: `OD_LOGIN_FILES=off|on` daemon env (default `off` until the acceptance item passes); `off` keeps the strict branch byte-identical to today.

---

## 10. Out of scope / later phases

- **Phase 2 leftover (after F15b/F15c):** owner-triggered verify probe (`od auth files verify`, spawns `codex login status` in the user's subject, sets `verified_at`); scope bindings project > group > system, `BLOCKED_CREDENTIAL_SCOPE`, "belongs to @owner" use-time hint; `CREDENTIAL_SCOPE_MODE=legacy|shadow|enforce`; **Copilot as a fixed secret `COPILOT_GITHUB_TOKEN`** (§2) with a runtime probe of `~/.copilot` before any file support is considered. Browser upload landed in **F15b** (`slices/F15b-browser-login-upload.md`); Models & providers Test/badge/status integration is **F15c** (`slices/F15c-login-files-in-agent-test.md`). Interactive CLI login (ci-agent P2-9) is a later slice.
- **Phase 3:** Copilot proxy; sharing a login with a workspace (per-credential directories — the table already isolates by `(agent,fileKey)` so a `credentialId` path segment can be inserted later); automatic re-push from the laptop (`od auth watch`).
- Not doing: `user_secrets.kind` column; hub learning subject paths; daemon caching file contents; local-mode (F11d) adoption of hub files; keychain write-back to the laptop; Windows multi-user; non-JSON login formats; defending against root on the daemon host.

---

## 11. Files

**Hub** `tools/od-hub/`: `migrations/0012_user_credential_files.sql`, `src/server/credential-file-names.ts`, `src/server/user-credential-files-service.ts` (new); `token-cipher.ts` (+`context`), `store.ts`, `sqlite-store.ts`, `http.ts`, `secret-rewrap-service.ts`, `audit-query.ts`. **Contracts** `packages/contracts/src/`: `api/user-settings.ts`, `errors.ts`, `api/runs.ts`. **Daemon** `apps/daemon/src/`: `services/login-files.ts` (new); `services/run-credentials.ts`, `services/run-credentials-error.ts`, `services/execution-isolation/{index,uid}.ts` (`HomeAccess`, `setfaclDaemonRead`, destroy flush), `auth/hub-client.ts`, `routes/user-settings.ts`, `server.ts`, `cli.ts`, `run-failure-classification.ts`, `runtimes/env.ts` (XDG in `mapEnv`). **Web** `apps/web/src/`: `components/settings/account/LoginsTable.tsx` + `.module.css` (new), `AccountSection.tsx`, `runtime/account/use-user-account.ts`, `runtime/run-failure-ui.ts`, `components/ChatPane.tsx`, `CredentialSourceBadge.tsx`, `i18n/types.ts` + 19 locales. **Tests/e2e:** listed in §8; `e2e/lib/collab-hub-core/hub.ts`; `mocks/bin/codex`, `mocks/README.md`. **Guard/docs:** `scripts/guard.ts` (G9), `AGENTS.md` (one bullet), this file.

---

## 12. Decisions (judge points)

- **D1 uid-mode read-back (F1).** Resolved with two tiers on existing `hostOps` (§5.5): default ACL granting the daemon uid read/write on the table directories set while the daemon still owns them (Tier A, concurrency-safe, `fstat` owner `leasedUid`), else a single-path `lchown` swap gated on `liveRunIds.size === 0` with `deferred` otherwise (Tier B, documented limitation). No root, no new privileged read primitive, no 0640/group scheme (a shared gid would let the daemon gid read every user's file). Owner check `uid ∈ {daemonUid, leasedUid}` is now executable.
- **D2 Transport (F2).** Daemon passthrough with the user's own `odc_` key; the passthrough already forwards `t.controlKey` (`user-settings.ts:242`, `hubTargetFor` `server.ts:10425`). The "daemon does not have the user's odc_" rationale was false and is dropped; direct-to-hub is rejected because the CLI cannot resolve the hub URL and would duplicate I7.
- **D3 No `finalizeHomes` (F3).** `resolve` (`server.ts:12356`) is awaited before `prepare` (`:12633`); the uid chown pass already covers files materialized inside `resolve`. No isolation API is added.
- **D4 No plaintext hints (F4).** The `> /tmp/claude.json` copy is gone from UI and CLI; `--from-keychain` exports in memory via `execFile('security', …)`; no card or help text names a filesystem path.
- **D5 TOCTOU-safe read-back (F5).** `open(O_RDONLY|O_NOFOLLOW)` → `fstat` (`S_ISREG`, `nlink===1`, `size ≤ 65536`, owner set) → bounded read → decide on the fd; `lstat`-then-read is removed. Materialize also `lstat`s every parent component and refuses symlinks (L5).
- **D6 Copilot inventory (F6).** Verified: `@github/copilot` keeps state in `~/.copilot` (`COPILOT_HOME`), `config.json` is JSONC without a token, tokens are keychain-backed, headless auth is `COPILOT_GITHUB_TOKEN` > `GH_TOKEN` > `GITHUB_TOKEN`; `~/.config/github-copilot/*.json` belongs to copilot.vim/LSP. Copilot files are removed from phase 1; the non-keychain token fallback location is marked **probe at runtime**; phase 2 ships a fixed secret. `opencode.jsonc` handling is removed (JSON only, exit 2 with hint).
- **D7 CAS token.** Integer `revision` (unambiguous on identical re-pushes, cheap 409 body) replaces fingerprint CAS; `updated_by` kept for the "by a run" badge.
- **D8 Ingestion.** CLI-only in phase 1; F15b adds browser PUT on the same route. `SecretSheet` still not reused. `Re-check` remains an honest client-side refetch, not a fake verify.
