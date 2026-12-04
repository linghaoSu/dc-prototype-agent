# F10b — Hub browser login for daemons (final design)

Base: `tools/od-hub` on `feat/selfhosted-hub` (HEAD 98157434fa). Paths are relative to the repository root.

Winner: candidate 1 (mint-at-exchange, recorded sibling linkage, exact-origin allowlist). Grafts applied: C2's `startGitLabAuthorization` + `sealOauthCookie`/`openOauthCookie` extraction and the `store.test.ts` migration-count bump; C3's `daemon-redirect.ts` unit module + startup/refusal log lines, `controlKeyOr403` helper, `.env.example`/deploy-test sync, deploy README bullet, optional `redirect_uri` on exchange, optional `device_label` with server-enforced `browser:` prefix, and atomic `session_issued` via `SideEffects`.

---

## 1. Invariants

I1. **Two PKCE pairs, never conflated.**
- Pair A (hub↔GitLab, existing): `stateA`/`verifierA` minted by the hub (`mintSecret` from `oauth-secrets.ts`), sent to GitLab as `state` + `pkceChallenge(verifierA)`, live only in the sealed cookie fields `state`/`verifier`, consumed only by `auth.completeBrowserLogin`. Never written to the DB.
- Pair B (daemon↔hub, new): `verifierB`/`stateB` minted by the daemon. Hub receives only `code_challenge = S256(verifierB)` and `stateB`; carries them in the cookie as `daemon.challenge`/`daemon.state`; persists only `daemon.challenge` as `browser_sessions.code_challenge`; echoes `stateB` byte-exact in the final redirect; verifies `secretEquals(pkceChallenge(code_verifier), code_challenge)` at exchange (`http.ts:240`).
- `pkceChallenge` has exactly two call sites with different inputs: `verifierA` at authorize, `code_verifier` at exchange.

I2. **No bearer at rest, ever.** Keys are minted at exchange, not at callback. `browser_sessions` holds `code_hash` (sha256), the Pair-B challenge, and (after exchange) key *ids*. It never holds the plaintext code, any key secret, a sealed key envelope, `verifierA`, `stateA`, or `stateB`.

I3. **A stolen code alone mints nothing.** Exchange requires `code_verifier` (256-bit, daemon memory only). Codes are single-use: `consumed_at` is set atomically on first touch regardless of outcome (burn-on-first-touch), so a wrong verifier burns the code and a later correct verifier gets 410.

I4. **5-minute expiry**: `expires_at = created_at + 300_000 ms`, fixed constant, not env-configurable.

I5. **Exact-origin allowlist.** `redirect_uri.origin` (per `new URL().origin`) must equal an entry in `HUB_ALLOWED_DAEMON_REDIRECTS`. No wildcards (host, label, or port), no substring/prefix logic. `https` required except loopback hosts (`localhost`, `127.0.0.1`, `[::1]`). Checked at authorize AND re-checked at callback. On refusal: `error.html`, never a `Location` header, never `Set-Cookie`, never a redirect carrying `?error=`.

I6. **Cookie flows are discriminated.** Sealed cookies carry an explicit supported kind (`daemon`, `console` or `reconsent`). Missing or unknown kinds fail closed as `oauth_state_invalid`; this pre-launch service does not carry obsolete browser-flow branches.

I7. **`/api/*` authenticates by `Authorization: Bearer` only** (`http.ts:1165-1168`); cookies are never consulted. This is the CSRF invariant for `DELETE /me/keys/:id`. Add a comment naming it at that line.

I8. **Key-kind gates.** `/api/v1/me/keys*` require `principal.apiKey.kind === 'control'`; `odr_` bearers get 403 `control_key_required` via the shared `controlKeyOr403(ctx)` helper. Exchange always mints exactly one `control` + one `runtime` via `store.issueApiKey` (`store.ts:513`), which enforces the `odc_`/`odr_` prefix.

I9. **Sibling revocation is recorded, not inferred.** `DELETE /me/keys/:id` revokes the key and, when a `browser_sessions` row references it as `control_key_id` or `runtime_key_id`, its sibling — in one transaction. Device-flow pairs have no linkage column and revoke singly (documented follow-up).

I10. **No existence oracle.** Unknown code, expired code, and PKCE mismatch all return 400 `invalid_grant`. Only `already_consumed` returns 410 `code_consumed` (required by §9). Foreign or unknown key ids on DELETE return 404 `key_not_found` indistinguishably.

I11. **Audit `details` never contain secrets** (no key secrets, no plaintext code, no hashes of the code, no verifiers). `session_issued` is committed in the same transaction as `attachBrowserSessionKeys`.

I12. **`/me/keys*` do not call `gitlabAccessOr401`** — a user must be able to list/revoke their keys while GitLab is down.

---

## 2. Flows

### 2.1 Daemon login (both PKCE pairs)

```
Daemon (F10c)                    Browser                     Hub                                      GitLab
-------------                    -------                     ---                                      ------
mint verifierB, stateB
challengeB = S256(verifierB)
store {verifierB,stateB} in
  daemon-side session cookie
302 -> hub /console/oauth/authorize
  ?redirect_uri=<D>/api/auth/callback
  &state=stateB&code_challenge=challengeB
  [&code_challenge_method=S256][&device_label=<id>]
                                 GET authorize ---------->  validate redirect_uri origin ∈ allowlist,
                                                            stateB, challengeB, device_label
                                                            mint stateA, verifierA           (Pair A)
                                                            seal cookie {kind:'daemon', state:stateA,
                                                              verifier:verifierA, at,
                                                              daemon:{redirectUri, state:stateB,
                                                                      challenge:challengeB, deviceLabel}}
                                 <-- 302 + Set-Cookie od_hub_oauth
                                     Location: GitLab /oauth/authorize
                                       ?state=stateA&code_challenge=S256(verifierA)
                                       &redirect_uri=<hub>/console/oauth/callback
                                 GET GitLab authorize -------------------------------------------->  user consents
                                 <-- 302 <hub>/console/oauth/callback?code=codeGL&state=stateA
                                 GET callback (cookie) ->  open cookie; TTL; stateA == cookie.state (secretEquals)
                                                            completeBrowserLogin({code:codeGL, redirectUri,
                                                              codeVerifier: verifierA})  ------------>  token, user
                                                            upsert user; ensureFresh (best-effort)
                                                            kind==='daemon':
                                                              re-check redirect origin ∈ allowlist
                                                              code = mintSecret()
                                                              createBrowserSession({codeHash:sha256(code),
                                                                codeChallenge:challengeB, userId, redirectUri,
                                                                deviceLabel, expiresAt: now+300s})
                                                              NO KEYS MINTED
                                 <-- 302 Location: <D>/api/auth/callback?code=<code>&state=<stateB>
                                     Set-Cookie: od_hub_oauth=; Max-Age=0
GET /api/auth/callback?code&state <--
verify state == stateB (daemon cookie)
POST hub /api/v1/auth/browser/exchange
  {code, code_verifier: verifierB,
   redirect_uri: <D>/api/auth/callback}  ------------------>  consumeBrowserSession(sha256(code)) [atomic burn]
                                                            outcome not_found/expired -> 400 invalid_grant
                                                            outcome already_consumed  -> 410 code_consumed
                                                            redirect_uri (if sent) != row.redirectUri -> 400 invalid_grant
                                                            secretEquals(pkceChallenge(code_verifier), row.codeChallenge)
                                                              mismatch -> audit session_exchange_rejected, 400 invalid_grant
                                                            issueApiKey(control) + issueApiKey(runtime)
                                                            attachBrowserSessionKeys + audit session_issued (one txn)
<-- 200 {controlKey, runtimeKey, apiUrl, linkUrl, user}
```

### 2.2 `/me/keys`

```
Client (odc_ bearer) --GET /api/v1/me/keys--> controlKeyOr403 -> store.listUserKeys(userId, now)
                                              -> project to wire (no keyHash), current = id === principal.apiKey.id
                     <-- 200 {keys:[...]}
Client (odc_ bearer) --DELETE /api/v1/me/keys/:id--> controlKeyOr403 -> id shape check
                                              -> store.revokeApiKeyById(userId, id, now, effects)
                                                 (revokes row + browser_sessions sibling; one key_revoked audit per row)
                     <-- 204   (empty result -> 404 key_not_found)
```

---

## 3. Wire contract (exact)

### 3.1 `GET /console/oauth/authorize`

Query: `redirect_uri` (required), `state` (required), `code_challenge` (required), `code_challenge_method` (optional, must be `S256`), `device_label` (optional). Auth: none. Response on failure is always `error.html` via `htmlError` with the status/code below, no `Location`, no `Set-Cookie`.

Validation order:
1. `!auth.enabled` → 501 `not_supported`.
2. `redirect_uri`: length ≤ 1024; parses via `new URL`; `protocol` ∈ {`http:`,`https:`}; no `username`/`password`; no `hash`; no `search` (query rejected — the daemon's own nonce is `state`); `pathname` non-empty and without `..` segments → else 400 `invalid_request`.
3. `isAllowedDaemonRedirect(config.allowedDaemonRedirects, url)` false (including empty allowlist) → 403 `redirect_not_allowed`. Log `[od-hub] daemon redirect refused: origin=<origin>`.
4. `state`: `/^[\x21-\x7e]{1,256}$/` (printable ASCII, no spaces) → else 400 `invalid_state`.
5. `code_challenge`: `SECRET_PATTERN` (`/^[A-Za-z0-9_-]{43}$/`, `oauth-secrets.ts`); `code_challenge_method` if present must equal `S256` → else 400 `invalid_code_challenge`.
6. `device_label` (optional): trim, collapse whitespace, strip control chars; result must be 1–64 chars → else 400 `invalid_request`. Stored on the cookie as `daemon.deviceLabel` (string|null).

Success: `startGitLabAuthorization(ctx, { kind:'daemon', daemon:{ redirectUri: url.href, state, challenge: code_challenge, deviceLabel } })` → 302 to `auth.browserAuthorizationUrl({ redirectUri: \`${consoleOrigin}/console/oauth/callback\`, state: stateA, codeChallenge: pkceChallenge(verifierA) })` with headers `set-cookie: od_hub_oauth=<sealed>; Path=/console/oauth; HttpOnly; SameSite=Lax; Max-Age=600[; Secure]` and `cache-control: no-store`.

### 3.2 `GET /console/oauth/callback` (extended)

Lines `http.ts:990-1010` unchanged in behavior (cookie missing → 400 `oauth_state_missing`; undecodable → 400 `oauth_state_invalid`; TTL → 400 `oauth_state_expired`; upstream `?error` → 403 `gitlab_<error>`; state mismatch/no code → 400 `oauth_state_mismatch`; `completeBrowserLogin` failure → 403 `gitlab_<code>`). All clear the cookie. `session` is now `OAuthCookiePayload` from `openOauthCookie`.

After user upsert and the best-effort `directory.ensureFresh` block, the
`daemon` branch calls `finishDaemonLogin(ctx, session, user, clear)`:
  1. Re-run redirect checks 2–3 from §3.1 on `session.daemon.redirectUri` → 403 `redirect_not_allowed` (cookie cleared).
  2. `deviceLabel = \`browser:${session.daemon.deviceLabel ?? new URL(redirectUri).host}\`` (host includes port; total ≤ 72 chars).
  3. `{ code } = await auth.issueBrowserSession(user, { redirectUri, codeChallenge: session.daemon.challenge, deviceLabel })`.
  4. `location = new URL(redirectUri); location.searchParams.set('code', code); location.searchParams.set('state', session.daemon.state)`.
  5. `302` with headers `location`, `set-cookie: <clear>`, `cache-control: no-store`, `referrer-policy: no-referrer`. Empty body.
  No keys minted. No audit here.

### 3.3 `POST /api/v1/auth/browser/exchange`

Auth: none. Body via `readJsonBody` (`http.ts:164`): `{ code: string, code_verifier: string, redirect_uri?: string }`.

- Body not an object / invalid JSON → existing `invalid_json`/400 behavior of `readJsonBody`.
- `code` fails `SECRET_PATTERN`, or `code_verifier` fails `CODE_VERIFIER_PATTERN = /^[A-Za-z0-9._~-]{43,128}$/`, or `redirect_uri` present and not a string ≤ 1024 → 400 `{error:'invalid_request'}`.
- `outcome = await auth.exchangeBrowserSession({ code, codeVerifier, redirectUri, apiUrl: requestOrigin(req), ip: clientIp(req), userAgent })`:
  - `{kind:'invalid_grant'}` → 400 `{error:'invalid_grant'}` (covers not_found, expired, redirect_uri mismatch, pkce mismatch).
  - `{kind:'consumed'}` → 410 `{error:'code_consumed'}`.
  - `{kind:'success', result}` → 200 `result`:
    ```json
    { "controlKey": "odc_…", "runtimeKey": "odr_…", "apiUrl": "https://hub…", "linkUrl": "https://…",
      "user": { "id": "…", "email": "…", "name": "…", "image": "…|null", "plan": "team" } }
    ```
    Identical to `LoginResult` (`auth-service.ts:225-233`). `json()` already emits `cache-control: no-store`. No cookies set.

### 3.4 `GET /api/v1/me/keys`

Auth: Bearer, control only (`controlKeyOr403` → 403 `{error:'control_key_required'}`). No GitLab call.

200:
```json
{ "keys": [ { "id": "key_0123456789abcdef", "kind": "control", "deviceLabel": "browser:localhost:17456", "createdAt": "…", "lastSeenAt": "…|null", "expiresAt": "…|null", "current": true } ] }
```
Live rows only (not revoked, not expired at `now`), newest first. Explicit field pick via `toKeyWire(row, currentId)`; `keyHash` never serialized. Wrapping object `{keys}` — §3.4 of the design doc is updated accordingly.

### 3.5 `DELETE /api/v1/me/keys/:id`

Auth: Bearer, control only → 403 `control_key_required`.
- `id` must match `/^key_[0-9a-f]{16}$/` (`ids.ts:30`) → else 404 `{error:'key_not_found'}`.
- `revoked = await auth.revokeOwnKey(principal.user.id, id, { ip, userAgent })`; `revoked.length === 0` → 404 `key_not_found`.
- Else 204, empty body. Self-revoke allowed (next request 401). Sibling revoked per I9.

### 3.6 Error codes

Add to `ERROR_COPY` (`http.ts:252`) — HTML-rendered:
| code | status | title | message |
|---|---|---|---|
| `redirect_not_allowed` | 403 | Application not allowed | This OpenDesign instance is not registered with the hub. An operator must add its origin to HUB_ALLOWED_DAEMON_REDIRECTS. |
| `invalid_request` | 400 | Sign-in request is malformed | The application that sent you here supplied an invalid request. Go back to the application and try again. |
| `invalid_state` | 400 | Sign-in request is malformed | (same message) |
| `invalid_code_challenge` | 400 | Sign-in request is malformed | (same message) |

JSON-only codes: `invalid_request` (400), `invalid_grant` (400), `code_consumed` (410), `control_key_required` (403), `key_not_found` (404).

### 3.7 Audit actions

| action | actorUserId | target | details |
|---|---|---|---|
| `session_issued` | user.id | controlKeyId | `{controlKeyId, runtimeKeyId, deviceLabel, redirectOrigin}` |
| `session_exchange_rejected` | row.userId | null | `{reason: 'pkce_mismatch' \| 'redirect_mismatch', redirectOrigin}` |
| `key_revoked` | caller user.id | key id | `{id, kind, by:'self', sibling: boolean}` |

`ip`/`userAgent` from the daemon's exchange request (or the DELETE request).

---

## 4. Migration `migrations/0007_browser_sessions.sql`

Scoped to this slice only; `user_secrets`/`user_settings` move to `0008` in F11a (doc §3.1 updated: file renamed, numbering deviation stated).

```sql
-- od-hub schema v7: one-time delivery of browser-login key pairs to a daemon (F10b).
-- `code_hash` is sha256 of the ?code= handed to the daemon; the plaintext is never stored.
-- `code_challenge` is the daemon's S256 PKCE challenge (pair B), so the code is bound to a
-- verifier the hub sees only at exchange. Keys are minted AT EXCHANGE, so the key id columns
-- are NULL until `consumed_at` is set by a successful exchange.
CREATE TABLE IF NOT EXISTS browser_sessions (
  code_hash       TEXT PRIMARY KEY,
  code_challenge  TEXT NOT NULL,
  user_id         TEXT NOT NULL REFERENCES users(id),
  redirect_uri    TEXT NOT NULL,
  device_label    TEXT NOT NULL,
  control_key_id  TEXT REFERENCES api_keys(id),
  runtime_key_id  TEXT REFERENCES api_keys(id),
  created_at      TEXT NOT NULL,
  expires_at      TEXT NOT NULL,
  consumed_at     TEXT,
  consumed_result TEXT CHECK (consumed_result IN ('exchanged', 'pkce_mismatch', 'redirect_mismatch', 'expired'))
);
CREATE INDEX IF NOT EXISTS browser_sessions_expires ON browser_sessions (expires_at);
CREATE INDEX IF NOT EXISTS browser_sessions_control_key ON browser_sessions (control_key_id);
CREATE INDEX IF NOT EXISTS browser_sessions_runtime_key ON browser_sessions (runtime_key_id);
CREATE INDEX IF NOT EXISTS api_keys_user_live ON api_keys (user_id, revoked_at);
```

`applyMigrations` (`sqlite-store.ts`) picks it up by directory scan; no loader change.

---

## 5. HubStore methods (`store.ts`, interface at `:493`; implement in `memory-store.ts` and `sqlite-store.ts`)

```ts
export interface BrowserSessionRow {
  codeHash: string;
  codeChallenge: string;
  userId: string;
  redirectUri: string;
  deviceLabel: string;
  controlKeyId: string | null;
  runtimeKeyId: string | null;
  createdAt: string;
  expiresAt: string;
  consumedAt: string | null;
  consumedResult: 'exchanged' | 'pkce_mismatch' | 'redirect_mismatch' | 'expired' | null;
}

export type ConsumeBrowserSessionOutcome =
  | { kind: 'consumed'; row: BrowserSessionRow }   // row as read; consumed_at now set, consumed_result still null
  | { kind: 'not_found' }
  | { kind: 'expired' }                            // row also marked consumed_at + consumed_result='expired'
  | { kind: 'already_consumed' };

export type CreateBrowserSessionInput = Omit<BrowserSessionRow, 'controlKeyId' | 'runtimeKeyId' | 'consumedAt' | 'consumedResult'>;

// ---- browser login (F10b) ----------------------------------------------------
createBrowserSession(row: CreateBrowserSessionInput): Promise<void>;
/** Atomic single-shot: sets consumed_at iff unset. Expired rows are also marked consumed (result 'expired'). */
consumeBrowserSession(codeHash: string, now: Date): Promise<ConsumeBrowserSessionOutcome>;
/** Records the outcome of a consumed row. For 'exchanged', `keys` is required and `effects` (session_issued audit) commits in the same transaction. */
finishBrowserSession(codeHash: string, result: { kind: 'exchanged'; controlKeyId: string; runtimeKeyId: string; effects: SideEffects } | { kind: 'pkce_mismatch' | 'redirect_mismatch'; effects?: SideEffects }): Promise<void>;
/** Deletes rows with expires_at < olderThan. Returns count. */
purgeBrowserSessions(olderThan: Date): Promise<number>;

// ---- key self-service (F10b) --------------------------------------------------
/** Live (revoked_at IS NULL and (expires_at IS NULL or > now)) keys of one user, newest first. */
listUserKeys(userId: string, now: Date): Promise<ApiKeyRow[]>;
/**
 * Revoke `keyId` when owned by `userId` and live; also revokes the browser-session sibling
 * (the other key id on any browser_sessions row referencing keyId). `effects(row, sibling)` is
 * evaluated per revoked row and committed in the same transaction. Returns revoked rows
 * (empty = unknown, foreign, or already revoked).
 */
revokeApiKeyById(userId: string, keyId: string, now: Date, effects: (row: ApiKeyRow, sibling: boolean) => SideEffects): Promise<ApiKeyRow[]>;
```

Implementation notes:
- sqlite `consumeBrowserSession`: inside `db.transaction`: `SELECT * WHERE code_hash=?`; none → `not_found`; `consumed_at` set → `already_consumed`; `expires_at <= now` → `UPDATE SET consumed_at=?, consumed_result='expired'` and return `expired`; else `UPDATE SET consumed_at=? WHERE code_hash=? AND consumed_at IS NULL`, assert `changes===1`, return `consumed`. Commit the state transition and `applyEffects` in one transaction.
- sqlite `finishBrowserSession('exchanged')`: `UPDATE browser_sessions SET control_key_id=?, runtime_key_id=?, consumed_result='exchanged' WHERE code_hash=?` + `applyEffects`, one transaction.
- sqlite `revokeApiKeyById`: `SELECT * FROM api_keys WHERE id=? AND user_id=? AND revoked_at IS NULL`; sibling via `SELECT control_key_id, runtime_key_id FROM browser_sessions WHERE control_key_id=? OR runtime_key_id=?`; `UPDATE api_keys SET revoked_at=? WHERE id IN (...) AND revoked_at IS NULL`; effects per row; one transaction.
- memory-store: `browserSessions = new Map<string, BrowserSessionRow>()`; key lookups iterate the existing `apiKeys` map (keyed by hash) — linear scan is fine.
- `createBrowserSession` callers (auth-service) call `purgeBrowserSessions(now - 3_600_000)` opportunistically afterwards (never-exchanged rows only, see §8).
- Existing `issueApiKey` (`:513`), `revokeApiKey(secret)` (`:514`), `revokeAllUserKeys`, `appendAudit` (`:549`) untouched.

---

## 6. Server changes

### 6.1 `src/server/daemon-redirect.ts` (new, pure)
```ts
export function parseAllowedDaemonRedirects(raw: string | undefined): string[];
// split on ','; trim; drop empties; each: new URL(e) must succeed, url.origin === e.replace(/\/$/, '') (rejects path/query/hash/userinfo),
// protocol 'https:' OR (protocol 'http:' AND hostname ∈ {'localhost','127.0.0.1','[::1]'}) else throw
// Error(`HUB_ALLOWED_DAEMON_REDIRECTS: invalid entry "${e}" (expected scheme://host[:port]; http only for loopback hosts)`).
// dedupe; return normalized origins.
export function isAllowedDaemonRedirect(allowed: readonly string[], redirectUri: string): { ok: true; url: URL } | { ok: false; reason: 'malformed' | 'not_allowed' };
// malformed: length>1024, URL parse fails, protocol not http/https, username||password, hash, search, pathname '' or containing '..' segment.
// not_allowed: allowed.includes(url.origin) === false.
```

### 6.2 `src/server/config.ts`
- `HubConfig` (`:11`): add `allowedDaemonRedirects: string[]`.
- `parseHubConfig`: `allowedDaemonRedirects: parseAllowedDaemonRedirects(env.HUB_ALLOWED_DAEMON_REDIRECTS)` (throws at boot on a bad entry).
- In `src/index.ts` startup (where other config is logged), log once: `[od-hub] daemon browser login disabled: HUB_ALLOWED_DAEMON_REDIRECTS is empty` or `[od-hub] daemon browser login enabled for N origin(s)`.

### 6.3 `src/server/auth-service.ts`
- Constants: `export const BROWSER_CODE_TTL_MS = 300_000; export const CODE_VERIFIER_PATTERN = /^[A-Za-z0-9._~-]{43,128}$/;`
- `async issueBrowserSession(user: UserRow, daemon: { redirectUri: string; codeChallenge: string; deviceLabel: string }): Promise<{ code: string; expiresAt: string }>` — `code = mintSecret()`; `store.createBrowserSession({ codeHash: hashApiKey(code), codeChallenge, userId: user.id, redirectUri, deviceLabel, createdAt, expiresAt: now+BROWSER_CODE_TTL_MS })`; `store.purgeBrowserSessions(now - 3_600_000)`; return.
- `export type BrowserExchangeOutcome = { kind: 'invalid_grant' } | { kind: 'consumed' } | { kind: 'success'; result: LoginResult };`
- `async exchangeBrowserSession(input: { code: string; codeVerifier: string; redirectUri?: string; apiUrl: string; ip: string | null; userAgent: string | null }): Promise<BrowserExchangeOutcome>`:
  1. `outcome = store.consumeBrowserSession(hashApiKey(code), now)`; `not_found`/`expired` → `invalid_grant`; `already_consumed` → `consumed`.
  2. `row = outcome.row`; `redirectOrigin = new URL(row.redirectUri).origin`.
  3. If `input.redirectUri !== undefined && input.redirectUri !== row.redirectUri` → `finishBrowserSession(hash, { kind:'redirect_mismatch', effects: { audit:[session_exchange_rejected {reason:'redirect_mismatch', redirectOrigin}] } })`; return `invalid_grant`.
  4. If `!secretEquals(pkceChallenge(codeVerifier), row.codeChallenge)` → same with `reason:'pkce_mismatch'`; return `invalid_grant`. `secretEquals`, `mintSecret` and `pkceChallenge` live in the shared `oauth-secrets.ts` module.
  5. `expiresAt = now + config.controlKeyTtlMs`; `control = store.issueApiKey({userId: row.userId, kind:'control', profile:null, deviceLabel: row.deviceLabel, expiresAt})`; `runtime = …'runtime'…`.
  6. `finishBrowserSession(hash, { kind:'exchanged', controlKeyId, runtimeKeyId, effects: { audit:[{ actorUserId: row.userId, action:'session_issued', target: control.apiKey.id, ip, userAgent, details:{ controlKeyId, runtimeKeyId, deviceLabel: row.deviceLabel, redirectOrigin } }] } })`.
  7. `user = await store.getUser(row.userId)`; build `LoginResult` exactly as `:225-233`.
- `async revokeOwnKey(userId: string, keyId: string, request: { ip: string | null; userAgent: string | null }): Promise<ApiKeyRow[]>` → `store.revokeApiKeyById(userId, keyId, now, (row, sibling) => ({ audit:[{ actorUserId: userId, action:'key_revoked', target: row.id, ip, userAgent, details:{ id: row.id, kind: row.kind, by:'self', sibling } }] }))`.
- `completeBrowserLogin` remains responsible only for the GitLab code exchange and user upsert; no API keys are minted there. The daemon branch mints them at `exchangeBrowserSession`.

### 6.4 `src/server/http.ts`
- Imports: `isAllowedDaemonRedirect`, `CODE_VERIFIER_PATTERN`.
- `ERROR_COPY` (`:252`): four entries from §3.6.
- Near `:288`:
  ```ts
  type OAuthCookiePayload =
    | { kind: 'daemon'; state: string; verifier: string; at: number; daemon: { redirectUri: string; state: string; challenge: string; deviceLabel: string | null } }
    | { kind: 'console'; state: string; verifier: string; at: number }
    | { kind: 'reconsent'; state: string; verifier: string; at: number; reconsent: { userId: string; redirectUri: string } };
  function sealOauthCookie(payload: OAuthCookiePayload): string  // cipher.encrypt(JSON.stringify(payload)).toString('base64url')
  function openOauthCookie(sealed: string): OAuthCookiePayload | null  // decrypt + shape-check a supported explicit kind; null on any failure
  function startGitLabAuthorization(ctx, payload: Omit<OAuthCookiePayload,'state'|'verifier'|'at'>): void
  // = body of :976-986: origin, stateA=mintSecret(), verifierA=mintSecret(), seal {...payload, state, verifier, at}, browserAuthorizationUrl, 302 + set-cookie + no-store
  ```
- Register `route('GET', '/console/oauth/authorize', false, …)` per §3.1.
- The callback opens the cookie, rejects unsupported shapes as `oauth_state_invalid`, completes GitLab login, then dispatches only to the explicit supported kind. The daemon branch calls `finishDaemonLogin`.
- `controlKeyOr403(ctx): boolean` next to `gitlabAccessOr401` (`:378`).
- `route('POST', '/api/v1/auth/browser/exchange', false, …)` after `/api/v1/auth/revoke` (`:489`) per §3.3.
- `route('GET', '/api/v1/me/keys', true, …)` and `route('DELETE', '/api/v1/me/keys/:id', true, …)` after `/api/v1/me` (`:497`) per §3.4–3.5, with `toKeyWire(row: ApiKeyRow, currentId: string)`.
- `:1165-1168`: add comment `// CSRF invariant: /api/* authenticates by Bearer only; cookies are never consulted.`

### 6.5 `deploy/od-hub/.env.example`, `deploy/od-hub/README.md`, `deploy/tests/od-hub-deploy.test.ts`
- `.env.example`: add
  ```
  # Origins (scheme://host[:port], comma-separated, exact match, no wildcards) that a daemon may
  # name in /console/oauth/authorize redirect_uri. Empty disables daemon browser login (403).
  # https required except loopback hosts (localhost, 127.0.0.1, [::1]).
  HUB_ALLOWED_DAEMON_REDIRECTS=
  ```
- `od-hub-deploy.test.ts:30` `HUB_SERVER_ENV`: append `'HUB_ALLOWED_DAEMON_REDIRECTS'`.
- `deploy/od-hub/README.md` "GitLab OAuth application" section: add bullet "Authorization code + PKCE — daemon browser login (`/console/oauth/authorize`) reuses the SAME GitLab redirect URI (`<HUB_CONSOLE_URL>/console/oauth/callback`); no new GitLab application registration is needed. Set `HUB_ALLOWED_DAEMON_REDIRECTS` to the daemon origins." Plus a short "Sessions and keys" ops note covering the Native Hub account UI/API and audit actions `session_issued`/`session_exchange_rejected`/`key_revoked`.

### 6.6 `README.md` (tools/od-hub)
- Server endpoints table (`:76+`): add rows for `GET /console/oauth/authorize`, `GET /console/oauth/callback` (extended note), `POST /api/v1/auth/browser/exchange`, `GET /api/v1/me/keys`, `DELETE /api/v1/me/keys/:id`.
- Console pages (`:235`): note the authorize entry.
- Account contract: key listing and revocation remain Native Hub HTTP surfaces.
- Environment variables table (`:383`): `| \`HUB_ALLOWED_DAEMON_REDIRECTS\` | comma-separated exact origins a daemon may use as \`redirect_uri\` on \`/console/oauth/authorize\`; https except loopback; empty disables daemon browser login |`.

### 6.7 `docs/deployment/self-hosted-hub/multi-user-design.md`
- §3.1: rename to `0007_browser_sessions.sql` (user_secrets/user_settings → `0008`, F11a); replace `browser_sessions` DDL with §4 above; note `code_hash`, `code_challenge`, nullable key ids.
- §3.4: `/console/oauth/callback` row → "写 browser_sessions（不签发 key）→ 302"; move `session_issued` to the exchange row; exchange response = `LoginResult`; `/me/keys` → `{keys:[…]}`; add F10c contract: compare `stateB` from its own cookie, keep `verifierB` server-side, send `redirect_uri` on exchange (the hub compares `new URL(x).href` against the normalised value stored at authorize, so any equivalent spelling is accepted), treat 410 as restart-login, never retry. Exchange mints both keys and then records them in one `finishBrowserSession`; if that write fails both freshly minted keys are revoked before the error surfaces, so a half-finished exchange never leaves live unlinked keys.
- §9 F10b row unchanged.

---

## 7. CLI changes

### `src/cli/keys.ts` (new; model on `admin.ts`)
```ts
export async function handleKeys(argv: string[], ctx: ShimContext, fetchImpl?: FetchLike): Promise<CliResult>
```
- `keys list [--json|--format json]` → `hubRequest<{keys: KeyWire[]}>(ctx, 'keys list', '/api/v1/me/keys', { workspaceId: null })`. Text: one line per key `<id>  <kind>  <deviceLabel|->  created=<createdAt>  lastSeen=<lastSeenAt|->[  current]`. `--json` prints body verbatim.
- `keys revoke <id>`: missing id → `ShimError.local('keys revoke', 'usage: keys revoke <key id>')`; id not `/^key_[0-9a-f]{16}$/` → same local error, no request. Else `hubRequest(ctx, 'keys revoke', \`/api/v1/me/keys/${encodeURIComponent(id)}\`, { method:'DELETE', workspaceId:null })`; print `revoked ${id}\n`. 404/403 surface via existing `ShimError.http` mapping. Does not touch the profile file.
- Other subcommand → `fail(ShimError.notSupported(scope))`.

### `src/cli/shim.ts`
Import `handleKeys`; add `case 'keys': return handleKeys(rest, ctx, deps.fetch);` between `'admin'` (`:204`) and `'resource'` (`:205`). No `VALUE_FLAGS` change.

---

## 8. Red specs (write first; run `pnpm --filter @open-design/tools-od-hub test`, `pnpm --filter @open-design/tools-od-hub typecheck`, `pnpm guard`, `pnpm typecheck`)

### `tests/store.test.ts` (describe.each parity, `:20`)
- `:259` → `[1, 2, 3, 4, 5, 6, 7]`; `:262` arrayContaining adds `'browser_sessions'`; `:276` → `{ n: 7 }`; `PRAGMA table_info(browser_sessions)` names include `code_hash, code_challenge, control_key_id, runtime_key_id, consumed_at, consumed_result`.
- consume: create → first `consumeBrowserSession` `{kind:'consumed', row}` with `row.controlKeyId === null`; second → `already_consumed`; unknown → `not_found`; `now > expiresAt` → `expired`, then `already_consumed`; re-read shows `consumedResult==='expired'`.
- `finishBrowserSession('exchanged')` persists ids and commits the audit (`listAudit` contains `session_issued`); `finishBrowserSession('pkce_mismatch')` sets `consumedResult`.
- `purgeBrowserSessions` removes only **never-exchanged** rows with `expiresAt < cutoff`; exchanged rows are kept for the life of their keys because they are the only record of the pair (I9). Parity test: login → purge at +2h → `revokeApiKeyById` still returns both keys. (Post-merge review: the original 'all rows' wording silently broke sibling revocation ~65 min after every login.)
- `listUserKeys` excludes revoked, expired, other users; newest first.
- `revokeApiKeyById`: foreign user → `[]` and key still authenticates; own → `[row]`; browser-paired → 2 rows, effects called twice with `sibling` true once; second call → `[]`.

### `tests/daemon-redirect.test.ts` (new, pure)
- parse: `'https://a.test, https://a.test/'` → `['https://a.test']`; `'https://a.test/path'`, `'https://u:p@a.test'`, `'http://10.0.0.5:17456'`, `'ftp://a.test'` throw; `'http://localhost:17456'`, `'http://127.0.0.1:1'`, `'http://[::1]:9'` accepted; `undefined`/`''` → `[]`.
- match: exact origin ok; `https://a.test:444`, `http://a.test`, `https://a.test.evil`, `https://evil/a.test`, `https://a.test@evil/cb` → `not_allowed`/`malformed`; `#f`, `?x=1`, `..` in path, userinfo → `malformed`; default-port `https://a.test:443/cb` origin equals `https://a.test`.

### `tests/browser-login.test.ts` (new; `startGitLabHub` from `tests/helpers/gitlab-hub.ts` with `env: { HUB_ALLOWED_DAEMON_REDIRECTS: 'https://daemon.example.test,http://127.0.0.1:17456', HUB_CONSOLE_URL: 'https://hub.example.test' }`)
Helper `startDaemonLogin({ redirectUri, stateB, verifierB, deviceLabel? })` drives authorize → fake GitLab → callback carrying the cookie by hand.
1. authorize: 302 to fake GitLab; Location `code_challenge !== pkceChallenge(verifierB)`, `state !== stateB`, contains neither `daemon.example.test` nor `stateB`; `set-cookie` matches `/^od_hub_oauth=[A-Za-z0-9_-]+; Path=\/console\/oauth; HttpOnly; SameSite=Lax; Max-Age=600; Secure$/`.
2. callback: 302; `new URL(location).origin + pathname === redirectUri`; `searchParams.get('state') === stateB` with `stateB` containing `+/=~`; `code` matches `SECRET_PATTERN`; only `code` and `state` params; `set-cookie` has `Max-Age=0`; `store.listUserKeys(uid, now)` empty.
3. exchange success (with `redirect_uri` in body): 200; `controlKey` `/^odc_/`, `runtimeKey` `/^odr_/`, `user.id`, `apiUrl`; `GET /api/v1/me` with controlKey → 200; audit has exactly one `session_issued` with `details.redirectOrigin === 'https://daemon.example.test'`, `details.deviceLabel === 'browser:daemon.example.test'`, and `JSON.stringify(details)` contains neither key secret nor `code`.
3b. with `device_label=inst-01` → `deviceLabel === 'browser:inst-01'`; `device_label` of 65 chars → 400 `invalid_request`.
4. replay: same POST → 410 `code_consumed`; key count unchanged; both keys still authenticate.
5. wrong verifier: fresh login; POST `verifierB + 'x'` → 400 `invalid_grant`; then correct → 410 `code_consumed`; `listUserKeys` empty; audit `session_exchange_rejected` with `reason:'pkce_mismatch'`.
5b. `redirect_uri` mismatch in body → 400 `invalid_grant`; audit `reason:'redirect_mismatch'`; correct retry → 410.
6. expiry: `fx.clock.now += 300_001` between callback and exchange → 400 `invalid_grant`; no keys.
7. shape: `code_verifier` 42 chars, `code` 42 chars, `code_verifier` with `+` → 400 `invalid_request`; non-JSON body → 400; unknown 43-char code → 400 `invalid_grant`.
8. allowlist (parametrized): `https://evil.example.test/cb`, `https://daemon.example.test.evil/cb`, `https://evil.test/daemon.example.test`, `https://daemon.example.test@evil.test/cb`, `https://daemon.example.test:444/cb`, `http://daemon.example.test/cb` → 403 HTML containing `redirect_not_allowed`; `https://daemon.example.test/cb#f`, `…/cb?x=1`, `https://daemon.example.test/a/../cb` → 400 `invalid_request`; all: no `location`, no `set-cookie`, `fx.gitlab.requests` unchanged. `http://127.0.0.1:17456/api/auth/callback` accepted. Hub started with empty allowlist → 403.
9. authorize params: `code_challenge` 42 chars or with `+/` → 400 `invalid_code_challenge`; `code_challenge_method=plain` → 400 `invalid_code_challenge`; missing `state`, `state` with a space → 400 `invalid_state`.
10. unsupported-cookie shape: hand-seal `{state,verifier,token,at}` without an explicit supported `kind`; callback returns `oauth_state_invalid`, creates no browser session and mints no key.
11. allowlist shrink: hand-seal a `daemon` cookie for an origin, start hub without that origin → callback 403 `redirect_not_allowed`, no `browser_sessions` row, no keys.
12. GitLab `access_denied` on a daemon cookie → 403 `gitlab_access_denied`, no `browser_sessions` row.

### `tests/auth.test.ts` additions
- `GET /api/v1/me/keys` with odc_ (from `loginViaHttp`) → 200 `{keys}` length 2, `current:true` exactly once, body text has no `keyHash` and matches neither `/odc_/` nor `/odr_/` nor `/[0-9a-f]{64}/`; with odr_ → 403 `control_key_required`.
- Browser-issued pair: `DELETE /me/keys/<runtimeId>` → 204; both control and runtime now 401; two `key_revoked` audits with `by:'self'`, one with `sibling:true`. Device-flow pair: DELETE one → 204, the other still 200 (documented asymmetry).
- DELETE again → 404 `key_not_found`; DELETE another user's id → 404 and that key still works; DELETE `not-a-key` → 404; DELETE with `Cookie:` only and no `Authorization` → 401 `invalid_api_key`.
- DELETE own current control key → 204, next `GET /me/keys` → 401.

### `tests/cli-shim.test.ts` additions (or `tests/keys-cli.test.ts`)
- `keys list --json` round-trips `{keys}`; text mode contains ids and `current`, no `odc_`/`odr_`; request is `GET /api/v1/me/keys` with Bearer.
- `keys revoke key_0123456789abcdef` → `DELETE /api/v1/me/keys/key_0123456789abcdef`, 204 → stdout `revoked key_…`; `keys revoke` / `keys revoke bad` → local error, `fetch` never called; 404 → stderr contains `key_not_found`; `keys foo` → notSupported.

### `tests/audit-export.test.ts`
- `GET /api/v1/admin/audit?action=session_issued` returns the row for a workspace admin (no server change; pins the new action through the filter).

### `deploy/tests/od-hub-deploy.test.ts`
- `HUB_SERVER_ENV` includes `HUB_ALLOWED_DAEMON_REDIRECTS` → `.env.example` and README table tests go red until both are edited.

---

## 9. Out of scope

- F10c daemon side (`/api/auth/login|callback`, principal layer, `od auth`/`od keys`).
- `user_secrets`/`user_settings` tables, `/me/settings|secrets`, TokenCipher multi-key (F11a).
- Wildcard allowlist entries (`localhost:*`, `*.domain`) and any insecure-http escape hatch.
- `api_keys.pair_id` for device-flow sibling revocation (proposed for `0008`; list under PR "Adjacent issues").
- Changing device-flow `deviceLabel` from raw user-agent to `cli:<profile>`.
- Rate limiting on authorize/exchange (recommend reverse-proxy limit in deploy README).
- Per-flow cookie names (the supported OAuth flows share `od_hub_oauth`; last-writer-wins within one browser is accepted).
- Background sweeper for `browser_sessions` beyond the opportunistic purge.

## 10. Open questions

1. `secretEquals`, `mintSecret` and `pkceChallenge` live in `oauth-secrets.ts` and are imported by `http.ts` and `auth-service.ts`.
2. Should `finishBrowserSession('pkce_mismatch')` be given an `ip`/`userAgent` hint for the rejected audit? Design says yes (from the exchange request); confirm no privacy concern since it is the daemon's address, not the user's.
3. Whether F10c should treat 400 `invalid_grant` after a successful callback as "restart login" (yes) or surface a distinct UX for the expired case — the hub deliberately does not distinguish; F10c owns the copy.
