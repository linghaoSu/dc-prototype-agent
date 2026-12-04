# F15b — Browser upload of agent login files

Lightweight slice (parent F15 §10 leftover “browser upload sheet with client-side predicates”, carved out of mixed phase 2). One synthesis, one implementation, one review. Interactive CLI login (ci-agent P2-9: dedicated container + xterm.js) is a **later** slice; this one only lets a signed-in hub user PUT an already-exported login JSON through Account & keys.

Anchors verified at `ca7d3037fa`; paths are `apps/web/src/` unless stated. Parent: `docs/deployment/self-hosted-hub/slices/F15-user-credential-files.md` (phase 1 landed `afdbd801aa` / spec `b2c41bb705`; D8 CLI-only ingest; §6 “No paste/upload widget”; §10 phase 2 mixed leftover). Landed bases: F15 hub `user_credential_files` + daemon PUT/DELETE `/api/user/credential-files/:agent/:fileKey` (`apps/daemon/src/routes/user-settings.ts`), CLI `od auth push`, web LoginsTable list/recheck/remove, contracts `HUB_CREDENTIAL_FILE_TABLE`. User decision of 2026-09-18: **both** browser upload and interactive login later; **upload first**.

This slice overturns F15 §6 “no paste/upload widget” and D8 “CLI-only ingest”. It keeps D8’s remainder (Re-check is an honest refetch, not verify), D4 (no filesystem path or `/tmp` in copy), L2/L4/L8, and the hub PUT grammar.

---

## 1. Goal & invariants

A multi-user hub user who cannot SSH the daemon host, and who does not have `od` + a control key on their laptop, can still add Codex / OpenCode / Claude login files from Settings → Account & keys. The browser PUTs the same JSON the CLI already PUTs. Nothing about run-time materialize (`OD_LOGIN_FILES`), verify probes, scope bindings, Copilot, or single-user mode changes.

| # | Invariant | Enforced by | Red spec |
|---|---|---|---|
| **U1 Same PUT as CLI** | The web client calls existing `PUT /api/user/credential-files/:agent/:fileKey` with `{ value, method }` where `method` is always the table method (same body as `cli.ts` `od auth push`). No new endpoint, no new hub route, no new CLI verb. | `providers/user-account.ts` `putUserCredentialFile`; daemon `routes/user-settings.ts` unchanged | T-put |
| **U2 Table pairs only** | The sheet’s agent/fileKey select is `HUB_CREDENTIAL_FILE_TABLE` (4 rows). The client cannot invent a pair; `lookupHubCredentialFile` refuses unknown before fetch. | contracts table; sheet state | T-sheet-a, T-guard |
| **U3 Value lives only until PUT** | Login JSON exists in the web client only inside `LoginFileSheet`, between paste/file-read and a successful PUT (or dismiss). After PUT / cancel / unmount the field is cleared. DOM, React state outside the sheet, SSE, logs, and `HubCredentialFileMeta` never hold plaintext. | `LoginFileSheet` (new); SecretSheet is **not** reused | T-noleak |
| **U4 Client warn ≠ server gate** | Client-side `present` (contracts, duplicated from daemon `LOGIN_FILE_TABLE.present`) is a **warning**. Save stays enabled for valid JSON ≤ 64 KiB. Hub/daemon PUT still does not require `present` (F15 G10). A failing-present file still stores; a later strict run may surface `LOGIN_FILE_INVALID`. | `loginFilePresent` in contracts; sheet warning copy | T-present |
| **U5 Size and JSON** | Client refuses: empty, non-JSON, UTF-8 byte length > `LOGIN_FILE_MAX_BYTES` (65536). Byte length is `new TextEncoder().encode(value).length`, matching daemon `Buffer.byteLength(value, 'utf8')` — not `value.length`. Daemon already 413/400 on the same; the sheet must not send those bodies. File input is `accept=".json,application/json"`; `.jsonc` is refused as non-JSON (F15 D6). | sheet parse; existing daemon gate | T-sheet-b |
| **U6 Multi-user only** | Logins block (and therefore Add / sheet) remains `multiUser && data`. Local mode: no block, no PUT from UI (F15 L8). | `AccountSection.tsx` existing gate | T-local |
| **U7 D4 copy** | New copy never names a filesystem path, `~/.config`, `XDG_*`, `/tmp`, or `CODEX_HOME`. File input is unlabeled as a path; empty state no longer *requires* `od auth push`. CLI command stays as a secondary hint. | i18n keys; W-vocab | T-copy |
| **U8 Replace is explicit** | Uploading a pair that already exists is a replace, not a silent overwrite: the sheet shows “Replace existing · ••••{tail}” and the confirm label is Replace. Same PUT (hub upsert). | sheet state | T-sheet-c |
| **U9 Dual-track already closed** | HTTP + `od auth push` already exist. This slice is the missing UI on the same PUT. No new `od` subcommand. | AGENTS.md capability line (edit wording only) | — |
| **U10 CSRF / cookie** | Web PUT uses the existing `request()` helper (`fetch` + cookie + Origin, no extra CSRF header), same class as `putUserSecret`. | `user-account.ts` | T-put |

---

## 2. Files

**New (web)** — `components/settings/account/LoginFileSheet.tsx` + `.module.css` (Dialog chrome copied from `SecretSheet.tsx`; grammar is login JSON, not secret 1–4096), `runtime/account/login-file-sheet-state.ts` (pure: parse, byte length, present warn, replace vs add).
**Edited (web)** — `components/settings/account/LoginsTable.tsx` (`onAdd`, empty-state Add CTA, keep CLI hint as secondary), `AccountSection.tsx` (Add button on Logins block head; sheet state beside SecretSheet; `putCredentialFile`), `providers/user-account.ts` (`putUserCredentialFile`; drop “ingestion is CLI-only”), `runtime/account/use-user-account.ts` (`putCredentialFile` mirroring `putSecret`: pending key `agent/fileKey`, merge meta, refetch, never store value), `i18n/types.ts` + 19 locales, `tests/components/account/LoginsTable.test.tsx` (extend), `tests/account/login-file-sheet-state.test.ts` (new).
**Contracts** — `packages/contracts/src/api/user-settings.ts`: `loginFilePresent(agent, fileKey, json): boolean` duplicating daemon `LOGIN_FILE_TABLE.present` (no `subjectPath`; no Node). Tests in `packages/contracts/tests/` (or existing user-settings test file).
**Docs** — this file; parent F15 §6/§10/D8 one-line pointer; `CURRENT-STATE.md` §2 F15b row on landing; F15 memory note.

**Nothing changes** under `apps/daemon/src/routes/user-settings.ts` (PUT grammar already), `cli.ts` `od auth push`, hub `user-credential-files-service.ts`, `OD_LOGIN_FILES`, run-credentials, execution-isolation, SecretSheet.tsx (still secret-only). `services/login-files.ts` keeps path literals (G9); its `present` lambdas become one-line calls to contracts `loginFilePresent` (mechanical, D7).

---

## 3. Contracts — `loginFilePresent`

Move the **shape** of daemon `LOGIN_FILE_TABLE.present` into `packages/contracts/src/api/user-settings.ts` so web and daemon share one predicate. Daemon `login-files.ts` **calls** the contracts helper from each table row (or replaces the inline lambdas with `present: (json) => loginFilePresent(agent, fileKey, json)`). Path literals stay in the daemon module (F15 G9).

```ts
/** Shape-only. Hub PUT does not require this (F15 G10). */
export function loginFilePresent(agent: string, fileKey: string, json: unknown): boolean
```

| pair | true when |
|---|---|
| `codex` / `auth.json` | record AND (`tokens.access_token` nonempty string OR `OPENAI_API_KEY` nonempty string) |
| `opencode` / `auth.json` | nonempty object, every value `{ type: 'oauth' \| 'api' }` |
| `opencode` / `opencode.json` | any object (`config`; never counts for strict) |
| `claude` / `.credentials.json` | `claudeAiOauth.accessToken` nonempty string |
| unknown pair | `false` |

Unknown pair is not selectable in the sheet (U2). Contracts tests: each true fixture, each false fixture (`{}`, array, missing token, opencode entry without `type`). Daemon `login-files.test.ts` present cases keep passing after the lambda swap.

---

## 4. Provider & store

`providers/user-account.ts`:

```ts
export function putUserCredentialFile(
  agent: string,
  fileKey: string,
  value: string,
): Promise<UserCredentialFilePutResponse> {
  const row = lookupHubCredentialFile(agent, fileKey);
  if (!row) {
    return Promise.reject(new UserAccountError(400, 'VALIDATION_FAILED', 'unknown login file', { hubError: 'unknown_login_file' }));
  }
  return request<UserCredentialFilePutResponse>(
    `${USER_CREDENTIAL_FILES_PATH}/${encodeURIComponent(agent)}/${encodeURIComponent(fileKey)}`,
    { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ value, method: row.method }) },
  );
}
```

`UserAccountError` is `(status, code, message, details?)`. Delete the “ingestion is CLI-only” comment. Module header: the two requests that carry a value are `putUserSecret` and `putUserCredentialFile`; both send and forget.

`use-user-account.ts` `putCredentialFile(agent, fileKey, value)`:

1. pending add `agent/fileKey`
2. `putUserCredentialFile` (always `{value, method: table method}`)
3. merge returned meta into `credentialFiles` (or refetch settings)
4. never assign `value` onto store state
5. pending delete in `finally`

Mirrors `putSecret` (`:227-250`). Sheet maps `UserAccountError.details.hubError`: daemon 400s are `VALIDATION_FAILED` with `login_file_too_large` / `login_file_not_json` / `unknown_login_file` / `invalid_credential_file_method`; quota is 409 `CONFLICT` `credential_file_quota`. There is no login-file 429.

---

## 5. Web — “Add login”

### 5.1 Entry

`AccountSection.tsx` Logins block head gains an Add button, same size/variant as Secrets Add, `data-testid="account-logins-add"`, disabled when `!data || mutationsDisabled`. Click → `setLoginSheet({ agent: null, fileKey: null })` (**open-idle**). The default pair is **not** chosen here; `login-file-sheet-state.defaultLoginPair(table, existing files)` computes it when the sheet mounts.

`LoginsTable`:

- New optional `onAdd?: () => void`. When present, empty state primary CTA is Add (`settings.loginAdd`, `data-testid="account-logins-empty-add"` — distinct from the head button). The CLI command + copy remain as a **secondary** hint (`settings.loginPushHint` reworded: “Or from a machine where the agent is already signed in:”). Secondary command is `od auth push opencode` (D5).
- Rows unchanged: Recheck, Remove. No per-row Replace; replace happens by adding the same pair (U8).

Local mode: block still unmounted → no Add.

### 5.2 `LoginFileSheet` states

Do **not** reuse `SecretSheet`. Copy Dialog / `createPortal` / `saving` lock / paste-replaces. Value is a `<textarea>` (JSON), not a password `Input`. Optional hidden `<input type="file" accept=".json,application/json">` reads via `file.text()` into the same field (not `FileReader`); the filename is not shown as a path (U7) — only “Loaded {n} KiB”.

Pure state in `runtime/account/login-file-sheet-state.ts`.

```
A · idle            ┌ Add a login ─────────────────────────────────────────────────────────┐
                    │ Agent   [ Codex — ChatGPT login                          ▾ ]         │   HUB_CREDENTIAL_FILE_TABLE agents
                    │ File    [ auth.json                                      ▾ ]         │   fileKeys for that agent (codex: 1, opencode: 2, claude: 1)
                    │ Paste the JSON the agent wrote after sign-in, or choose a file.      │   no path, no ~/.config
                    │ ┌──────────────────────────────────────────────────────────────────┐ │
                    │ │                                                                  │ │   textarea, paste-replaces
                    │ └──────────────────────────────────────────────────────────────────┘ │
                     │ [Choose file]                                          [Cancel] [Save] │
B · replace         same, title “Replace Codex auth.json”; hint “This replaces the current  │
                    login · ••••a9f2”; Save label = Replace                                 │
C · warn present    amber interpolates `LOGIN_AGENT_LABELS[agent]` (“This file doesn’t      │
                    look like a signed-in Codex — ChatGPT login login…”) Save still enabled │
D · client refuse   Save disabled: empty / not JSON / > 64 KiB / .jsonc. Copy:              │
                    “Not valid JSON” / “Too large (max 64 KiB)” — no byte count of secrets  │
E · saving          controls locked; cannot dismiss (SecretSheet rule)                      │
F · hub error       maps `details.hubError`: quota 409 → “This account already has 8        │
                    logins”; `login_file_too_large` / `login_file_not_json`; unknown pair   │
                    unreachable; network. No 429 copy.                                      │
G · success         sheet unmounts; value cleared; table shows new row (tail, KiB, by you)  │
H · empty+add       empty card: [Add a login] `account-logins-empty-add`; secondary         │
                    `od auth push opencode` copy                                            │
```

Select options are the 4 table rows, grouped by agent label (`LOGIN_AGENT_LABELS`). Default: first missing pair (prefer `opencode/auth.json` if none of that agent exist — OpenCode is the motivating case — else `codex/auth.json`). If every pair exists, default `codex/auth.json` in replace mode.

`method` is not user-editable; it is taken from the table row and sent on PUT.

### 5.3 i18n (`types.ts` first, then 19 locales)

New keys (English source):

- `settings.loginAdd` — “Add”
- `settings.loginAddTitle` — “Add a login”
- `settings.loginReplaceTitle {agent,fileKey}` — “Replace {agent} {fileKey}”
- `settings.loginSheetHint` — “Paste the JSON the agent wrote after sign-in, or choose a file.”
- `settings.loginChooseFile` — “Choose file”
- `settings.loginLoaded {size}` — “Loaded {size}”
- `settings.loginReplaceHint {tail}` — “This replaces the current login · ••••{tail}”
- `settings.loginPresentWarn {agent}` — “This file doesn’t look like a signed-in {agent} login. You can still save it; a run may refuse it.” (`{agent}` is `LOGIN_AGENT_LABELS[agent]`, not the raw id.)
- `settings.loginNotJson` — “Not valid JSON”
- `settings.loginTooLarge` — “Too large (max 64 KiB)”
- `settings.loginQuota` — “This account already has 8 logins”
- `settings.loginSave` — “Save”
- `settings.loginReplace` — “Replace”
- `settings.loginAgent` — “Agent”
- `settings.loginFile` — “File”

No `loginRateLimited` / 429 key.

Reword `settings.loginPushHint` so it is secondary (“Or from a machine where the agent is already signed in:”). Keep `settings.loginsEmptyTitle`. Run-error cards (`LOGIN_MISSING:*`) may keep `od auth push` as one of two actions; adding “Open Account & keys” is already the primary (`open-account-settings`). Do **not** retarget those cards in this slice beyond: the Account page now actually has Add.

No new `teamWork.*` keys; vocabulary guard does not apply. D4: none of the new strings contain `/tmp`, `~`, `XDG`, or `CODEX_HOME`.

---

## 6. CLI

**No new verb.** `od auth push <codex|opencode|claude>` already PUTs the same path. Dual-track (AGENTS.md three-step) is HTTP + CLI already; this slice is the UI. Root `AGENTS.md` capability line for F15 gains: *Account & keys → Logins Add* ↔ `od auth push` ↔ `PUT /api/user/credential-files/:agent/:fileKey`.

---

## 7. Guards, AGENTS.md, docs

**`pnpm guard`** — no new rule. G9 (login file path literals only in `login-files.ts`) stays; contracts `loginFilePresent` has no paths. Web must not import `apps/daemon/src/**` (existing boundary).

**Root `AGENTS.md`** — capability-exposure bullet: Logins Add is the UI for the existing PUT. Daemon data directory contract: no new bullet (upload does not write daemon disk; materialize is still F15 + `OD_LOGIN_FILES`).

**Parent F15** — §6 strike “No paste/upload widget”; point at this file. §10 remove “browser upload sheet with client-side predicates” from the mixed leftover (verify / bindings / Copilot remain). D8: “CLI-only in phase 1; F15b adds browser PUT on the same route. `SecretSheet` still not reused. Re-check remains refetch.”

**`CURRENT-STATE.md`** — on landing, §2 gains F15b; do not use that update to backfill the stale F14c snapshot in the same commit unless the commit is explicitly docs-only for current-state (prefer a one-line pointer).

---

## 8. Red specs (red at `ca7d3037fa`)

| ID | File | Assertion |
|---|---|---|
| **T-present** | `packages/contracts/tests/login-file-present.test.ts` (new) | fixtures: codex tokens.access_token; codex OPENAI_API_KEY; opencode `{anthropic:{type:'oauth'}}`; opencode.json `{}` object; claude `claudeAiOauth.accessToken`; false: `{}` for oauth_file rows, array, opencode `{x:{}}`, unknown pair |
| **T-guard** | same file | `lookupHubCredentialFile('nope', 'auth.json')` is `null`; `loginFilePresent('nope', 'auth.json', {tokens:{access_token:'x'}})` is `false` |
| **T-daemon-present** | `apps/daemon/tests/services/login-files.test.ts` (existing present cases) | still green after lambdas call contracts `loginFilePresent` |
| **T-put** | `apps/web/tests/components/account/LoginsTable.test.tsx` (extend AccountSection fetch mock) | Add → sheet → paste valid opencode auth.json → `PUT /api/user/credential-files/opencode/auth.json` body `{value, method:'oauth_file'}`; fetch mock records body; after resolve, DOM has row `data-agent=opencode` `data-file-key=auth.json` and **does not** contain the access token / JSON keys from the fixture |
| **T-sheet-a** | `apps/web/tests/account/login-file-sheet-state.test.ts` | select options === `HUB_CREDENTIAL_FILE_TABLE`; unknown pair cannot be submitted; method always table method |
| **T-sheet-b** | same | empty / `{` / 65537 UTF-8 bytes / `// jsonc` → Save disabled + matching error id; 65536 valid JSON object → enabled |
| **T-sheet-c** | same | when snapshot already has `codex/auth.json` tail `a9f2`, selecting that pair → mode `replace`, hint includes `••••a9f2` |
| **T-present-warn** | same | `{}` for `codex/auth.json` → `presentWarn:true`, `canSave:true` (valid JSON, under cap) |
| **T-noleak** | `LoginsTable.test.tsx` extend | after success and after cancel, serialized DOM / container text has no fixture token; store snapshot `credentialFiles` items have no `value` |
| **T-local** | existing local-mode case | still no `account-logins-block`; Add not in DOM |
| **T-copy** | `apps/web/tests/account/login-file-copy.test.ts` (small; not vocabulary.test.ts) | new `settings.login*` English strings contain neither `/tmp` nor `CODEX_HOME` nor `XDG_` |
| **T-empty** | `LoginsTable.test.tsx` | empty state shows Add (`account-logins-empty-add`) **and** still exposes `account-logins-command` = `od auth push opencode`; head Add is `account-logins-add` |
| **T-quota** | AccountSection fetch mock | mocked hub 409 `{error:{code:'CONFLICT', details:{hubError:'credential_file_quota'}}}` → `settings.loginQuota`; value still in the field (user can dismiss); not cleared until success. (Only 4 table pairs exist, so the 8-row hub quota is unreachable through the UI; the mock is the red spec.) |

Gates: `pnpm guard`, `pnpm typecheck`, `pnpm --filter @open-design/contracts test`, `pnpm --filter @open-design/web test`, `pnpm --filter @open-design/daemon exec vitest run tests/services/login-files.test.ts` (present cases only; no route change).

Verification, file by file: `pnpm --filter @open-design/contracts exec vitest run tests/login-file-present.test.ts` · `pnpm --filter @open-design/daemon exec vitest run tests/services/login-files.test.ts` · `pnpm --filter @open-design/web exec vitest run tests/account/login-file-sheet-state.test.ts tests/components/account/LoginsTable.test.tsx`.

No new e2e in this slice: the PUT is already covered by `e2e/tests/auth/multi-user-login-files.test.ts` E1 via CLI; UI is web vitest + cookie fetch. Playwright Account sheet is out of scope.

---

## 9. Implementation order

1. Contracts `loginFilePresent` + tests; daemon table lambdas call it; T-present, T-daemon-present.
2. `putUserCredentialFile` + `putCredentialFile` store action; no UI yet.
3. Pure `login-file-sheet-state.ts` + T-sheet-a/b/c, T-present-warn.
4. i18n `types.ts` then 19 locales (T-copy).
5. `LoginFileSheet` + AccountSection Add + LoginsTable empty CTA; T-put, T-noleak, T-empty, T-local, T-quota.
6. Docs: parent F15 pointers, AGENTS.md capability line, this file already committed with the spec.

---

## 10. Out of scope / follow-ups

- **Interactive CLI login** (ci-agent P2-9): spawn Codex/OpenCode/Claude in the user’s F13c isolation subject, websocket + xterm, RW mount of that user’s login dir, then CAS write-back. Separate slice after this one. Codex `login --device-auth` maps cleanly; OpenCode `auth login` is a TTY wizard and does not write `opencode.json`; Claude `setup-token` is paste-a-token (a form may beat a terminal).
- F15 leftover phase 2: verify probe (`od auth files verify`), scope bindings (`CREDENTIAL_SCOPE_MODE`, `BLOCKED_CREDENTIAL_SCOPE`, flat bound/not-bound list per the 2026-09-15 UI note), Copilot secret `COPILOT_GITHUB_TOKEN`.
- Flipping `OD_LOGIN_FILES=on` (still gated on real-CLI acceptance).
- OpenCode env-key fallback (`AGENT_CLI_ENV_KEYS`); Account secrets catalog still has no OpenCode name.
- Drag-and-drop, multi-file zip, editing JSON in place after save, showing the filename as a path.
- Changing hub PUT to require `present` (would break G10 and CLI push of a config-only `opencode.json`).
- Run-error card copy rewrite beyond what Account Add already unblocks.

---

## 11. Decisions

| # | Point | Resolution |
|---|---|---|
| **D1** | Upload vs interactive login first | Upload first (user 2026-09-18). Interactive login needs a login container, PTY, WS, and per-agent argv research (OpenCode P0-4 still open in ci-agent). Upload reuses the landed PUT. |
| **D2** | SecretSheet reuse | **No.** Secret grammar is catalog names + 1–4096 + password field. Login grammar is table pair + JSON ≤ 64 KiB. Copy Dialog chrome only (F15 D8 remainder). |
| **D3** | `present` on PUT | Warn in the sheet, do not gate. Hub/daemon stay G10. Otherwise `opencode.json` (any object) and a slightly off but still useful file would 400, and CLI vs UI would diverge. |
| **D4** | File input vs paste-only | Both. Paste is the no-path primary (D4); Choose file is how a user who exported `auth.json` actually gets bytes in without SSH. The UI never echoes the local path. |
| **D5** | Default pair | First missing pair, preferring `opencode/auth.json` — the motivating online-OpenCode case — else `codex/auth.json`. |
| **D6** | Empty state | Add is primary; `od auth push` remains as secondary so dual-track and existing tests (`account-logins-command`) stay honest. |
| **D7** | PUT grammar unchanged | Hub/daemon PUT already validates table, JSON, 64 KiB, method. Do not loosen or tighten that grammar. The allowed daemon edit is swapping `LOGIN_FILE_TABLE.present` lambdas for contracts `loginFilePresent` (same shape). |
| **R1** | Residual | A user can upload `{}` and hit `LOGIN_FILE_INVALID` on the next strict run. The warn copy is the mitigation; verify probe is the later fix. |
| **R2** | Residual | File input still requires the user to *have* the JSON (export from a machine where they signed in). Users with only a browser and no prior login still need the interactive-login slice. |
