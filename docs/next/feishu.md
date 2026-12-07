# Feishu (Lark) integration — design and operator guide

Status: slice 1 (account linking) implemented on `next`. Slices 2–4 are
designed here only. Background research and the owner's decisions live in the
planning notes for this initiative; this file is the repository's source of
truth for what ships.

Owner decisions that shape every slice:

- Feishu is **not** a login method. GitLab stays the only identity source;
  a Feishu account is something a signed-in user *links*.
- Linking is **by QR code** (owner decision 2026-11-19, modelled on our own
  clawos): the user scans with the Feishu app, Feishu's app-registration flow
  creates a *personal agent app* for that user, and the hub keeps that app's
  credential. No company app has to be created first. Linking against one
  deployment-wide self-built app (企业自建应用, authorization code) is kept as
  an **optional second method**, shown only when `FEISHU_APP_ID` is set.
- Everything Feishu-related lives in the **hub** (`tools/od-hub`): app
  credentials, user tokens, audit. The daemon is a thin authenticated proxy;
  agents never see a Feishu credential.
- If the Feishu email differs from the GitLab email: **warn, never block**
  (only the OAuth method learns an email).
- Later slices read docs, wiki, sheets, base and minutes as the user and send
  bot messages, so permissions are requested **incrementally**.

## 1. Verified platform facts

Checked on 2026-11-19. Sources are labelled: **doc** (official Feishu Open
Platform documentation), **SDK** (official Feishu/Lark SDK or CLI source:
`larksuite/node-sdk` `scene/registration`, `larksuite/oapi-sdk-go`
`scene/registration`, `larksuite/cli` `internal/auth/app_registration.go`),
**probe** (a live call to the endpoint), **clawos** (our own implementation).
Anything else is marked **[unverified]**.

### 1a. QR method — app registration device flow

| Fact | Value | Source |
|---|---|---|
| Public documentation | **none found** on open.feishu.cn; the flow is implemented by every official SDK ("OAuth 2.0 Device Authorization Grant (RFC 8628)") | SDK |
| Begin | `POST https://accounts.feishu.cn/oauth/v1/app/registration`, form `action=begin&archetype=PersonalAgent&auth_method=client_secret&request_user_info=open_id tenant_brand` | SDK, probe |
| Begin response | `device_code`, `user_code`, `verification_uri`, `verification_uri_complete` (`https://open.feishu.cn/page/launcher?user_code=…`), `expires_in` (3600 in the probe; SDK default 600), `interval` (5) | probe, SDK. clawos reads `expire_in`; the hub accepts both |
| `archetype` | only `PersonalAgent` is used anywhere; other values answer `20099 archetype is unsupported`. Other valid values **[unverified]** | SDK, probe |
| `request_user_info` | `open_id` and `tenant_brand` accepted; `union_id`, `name`, `tenant_key` refused (`20103 user info is unsupported`) | probe |
| QR content | `verification_uri_complete` + `from=onboard` | clawos |
| Scan page options | `createOnly=true` (always create a new app), `clientID=cli_…` (update an existing app), `name`, `desc`, `avatar`, `addons` (pre-filled scopes/events, behind a platform gray-scale flag) | SDK README |
| Poll | same URL, `action=poll&device_code=…` every `interval` s | SDK, clawos |
| Poll answers | `authorization_pending` (20094) and `slow_down` (+5 s, the CLI caps at 60 s) keep polling; `expired_token` (CLI also `invalid_grant`) = expired; `access_denied` and anything else = terminal failure | SDK, probe |
| Lark tenants | `user_info.tenant_brand = "lark"` (may arrive with `authorization_pending`) → continue polling on `https://accounts.larksuite.com` | SDK, clawos |
| Success | `client_id`, `client_secret` of the newly created (or chosen) personal agent app, `user_info.open_id`, `user_info.tenant_brand` | SDK, clawos |
| `open_id` scope | relative to the new app (Feishu `open_id`s are per app), so the same person has a different `open_id` in every app **[unverified for this flow, general Feishu model]** | — |
| Default permissions of a PersonalAgent app | a "platform default template" plus bot capability (`addons.preset=false` drops the template, keeping "bot capability only"). The template's scope list **[unverified]** | SDK README |
| Group chats, @-mentions | possible for ordinary bots; whether a PersonalAgent's default template includes the group-message scopes/events **[unverified]** | — |
| Long-connection events | the long-connection doc says it "仅支持企业自建应用"; whether a PersonalAgent counts **[unverified]** (the official CLI's event consumer is built on registered apps) | doc, SDK |
| Messages/cards to the scanner | standard tenant token from `client_id`/`client_secret` + `im/v1/messages`; whether the default template grants `im:message:send_as_bot` **[unverified]** | — |
| User token for the scanner | the official CLI runs a second device flow with the app's credential (`POST accounts.…/oauth/v1/device_authorization`, Basic auth, `scope=… offline_access`, then polls `/open-apis/authen/v2/oauth/token`) — undocumented; whether the scanner can grant docx/wiki/sheets/bitable/minutes read scopes this way, and whether a tenant admin must approve, **[unverified]**. The authorization-code route needs a redirect URL registered in the console, which this app type cannot get by API | SDK (CLI), doc |
| Revocation | **no API found** to delete the app or reset its secret; deleting/resetting is console UI only **[unverified]**. `oauth/v1/revoke` (CLI) revokes user tokens, not apps | SDK |
| Long connections per app | 50 ("每个应用最多建立 50 个连接"); cluster delivery to one random client; 3 s to acknowledge | [long connection doc](https://open.feishu.cn/document/server-docs/event-subscription-guide/event-subscription-configure-/request-url-configuration-case) |
| Personal apps per user/tenant | no limit found **[unverified]** | — |

With one personal app per user, each user's app has its own 50-connection
budget; the hub's cost is one connection *per linked user* if slice 4 listens
for every user — that is the scaling question for slice 4, not a Feishu limit.

### 1b. Optional method — authorization code with the deployment's own app

| Fact | Value | Source |
|---|---|---|
| Authorize URL (browser) | `GET https://accounts.feishu.cn/open-apis/authen/v1/authorize?client_id&response_type=code&redirect_uri&scope&state&code_challenge&code_challenge_method` | [obtain-oauth-code](https://open.feishu.cn/document/common-capabilities/sso/api/obtain-oauth-code) |
| Scope syntax | space-separated, case-sensitive, ≤ 200 per request | same |
| PKCE | `code_challenge_method` = `S256` (recommended) or `plain` | same |
| Authorization code | valid 5 minutes, single use | same + token doc |
| User denies | redirect carries `error=access_denied&state=…` | same |
| Token endpoint (current) | `POST https://accounts.feishu.cn/oauth/v3/token`, `application/x-www-form-urlencoded` (JSON also accepted) | [get-user-access-token-v3](https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/authentication-management/access-token/get-user-access-token-v3) |
| Token endpoint (v2) | `POST https://open.feishu.cn/open-apis/authen/v2/oauth/token` — documented as **historical, not recommended**; same request/response shape | [get-user-access-token](https://open.feishu.cn/document/authentication-management/access-token/get-user-access-token) |
| Code exchange body | `grant_type=authorization_code`, `client_id`, `client_secret`, `code`, `redirect_uri`, `code_verifier` | v3 doc |
| Token response | `code` (0 = ok), `access_token`, `expires_in`, `refresh_token`, `refresh_token_expires_in`, `token_type`, `scope`, or `error`/`error_description` | v3 doc |
| Lifetimes | not fixed — always use the returned values; examples: access 7200 s, refresh 604 800 s (7 days); after 365 days the user must re-authorize | refresh doc |
| `refresh_token` | returned only when the user granted `offline_access`; the app's refresh switch (安全设置) must be on | v3 doc |
| Refresh | same endpoint, `grant_type=refresh_token`; **rotates**: the old refresh token is invalid immediately, the old access token stays valid until it expires | [refresh-user-access-token-v3](https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/authentication-management/access-token/refresh-user-access-token-v3) |
| Permanent refresh errors | 20026 invalid, 20037 expired, 20064 revoked, 20073 already used, 20074 refresh not enabled, 20024 wrong client, 20010/20008/20066 user no longer eligible | refresh doc |
| Transient errors | 20050 (HTTP 500), 20072 (HTTP 503) | refresh doc |
| Identity | `GET https://open.feishu.cn/open-apis/authen/v1/user_info` with the user token. Without extra scope: `name`, `en_name`, `avatar_url`, `open_id`, `union_id`, `tenant_key`. `email` needs `contact:user.email:readonly`; `enterprise_email` needs `contact:user.employee:readonly`; `user_id` needs `contact:user.employee_id:readonly` | [user_info](https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/reference/authen-v1/user_info/get) |
| Email trust | email/mobile are admin-imported and not verified by the user; key on `open_id`/`union_id` | same |
| Revocation | **no revoke endpoint found** for user tokens **[unverified — inferred from absence]** | — |
| Redirect URL | must be registered under 安全设置 → 重定向 URL (≤ 300, no dynamic routes, query/fragment ignored when matching). Plain `http` and `localhost` appear in official samples; private intranet addresses are **[unverified]** but only the browser must reach them | [redirect URL](https://open.feishu.cn/document/uYjL24iN/uYjN3QjL2YzN04iN2cDN) |
| Lark international | authorize on `accounts.larksuite.com`; v2 token on `open.larksuite.com`; the v3 token host on `accounts.larksuite.com` is **[unverified]** | [larksuite obtain-oauth-code](https://open.larksuite.com/document/common-capabilities/sso/api/obtain-oauth-code) |
| PKCE on v3 | the authorize page says PKCE pairs with v2 "for now"; the v2 page says v3 validates PKCE. **[unverified which is current]** — the implementation sends PKCE to v3 and the operator smoke test (§7) confirms it | both pages |


### 1c. Hosts

| Host | Who dials it | For |
|---|---|---|
| `accounts.feishu.cn` | hub | registration begin/poll; OAuth token exchange/refresh |
| `accounts.larksuite.com` | hub | registration polls for Lark tenants |
| `open.feishu.cn` | hub; user's phone (`/page/launcher`) | OpenAPI (identity, later slices) |
| `open.larksuite.com` | hub, later slices for Lark tenants **[not allow-listed yet]** | Lark OpenAPI |
| long-connection WSS host | hub, slice 4 | returned by `POST open.feishu.cn/callback/ws/endpoint`; not fixed **[unverified]** |

## 2. Data model (hub SQLite, migration `0005_feishu_links.sql`)

`feishu_links` — one row per linked hub user.

| Column | Meaning |
|---|---|
| `user_id` | hub user, PRIMARY KEY (one link per user) |
| `method` | `qr_app` (QR, the user's own personal agent app) or `oauth` (deployment app) |
| `tenant_brand` | `feishu` or `lark` |
| `app_id` | `qr_app`: the user's app `client_id`; `oauth`: the deployment app id (a row for another app reads `needs_reauth`) |
| `app_secret_enc` | `qr_app` only: the app's `client_secret`, sealed |
| `open_id` | Feishu user id; `UNIQUE` — one Feishu account links to at most one hub user |
| `union_id`, `tenant_key`, `name`, `avatar_url`, `email` | `oauth` only (the registration flow cannot return them); display only |
| `scope` | `oauth`: scopes granted; `qr_app`: empty |
| `access_token_enc`, `refresh_token_enc`, `access_expires_at`, `refresh_expires_at` | `oauth` only |
| `key_id` | TokenCipher key of every envelope in the row; AAD binds each envelope to `feishu-link/<user_id>/<app-secret\|access\|refresh>` |
| `status`, `reauth_reason` | `linked` / `needs_reauth` (`refresh_rejected`, `refresh_expired`, `key_unavailable`, `app_changed`, `app_secret_rejected`) |
| `revision`, `linked_at`, `updated_at` | CAS counter and timestamps |

QR sessions are **not** stored: the hub keeps at most one pending session per
user in memory (device code, poll host, interval, deadline). A hub restart
drops pending sessions; the user generates a new code.

`feishu_link_states` (OAuth only) — pending authorizations: hashed state,
user, sealed PKCE verifier, requested scope, 10-minute TTL, single use.

**One Feishu account, one hub user.** A link whose `open_id` already belongs
to a *different* hub user is refused (`linked_elsewhere`, audited
`feishu_link_refused`); the existing link is untouched. Because `open_id` is
per app, this reliably catches the OAuth method (one app) but a second QR scan
creates a *new* app with a *new* `open_id`, so two hub users could each link
the same person through two different personal apps; the registration flow
offers no stable cross-app id (`union_id` is refused) to prevent that
**[accepted limitation]**. Linking again as the same user replaces the row
(audited `feishu_relink`).

Key rotation: OAuth tokens are re-sealed on every refresh; a QR app secret is
sealed once. A row whose key is no longer loadable reads `needs_reauth`
(`key_unavailable`). `od-hub admin rewrap` does not cover this table — keep a
retired key in `TOKEN_ENC_KEYS_PREVIOUS` or accept that users link again.

## 3. Flows

### 3a. QR (default)

```
web / od feishu link        daemon                          hub                                   Feishu
  "Link Feishu" ── POST /api/user/feishu/onboard ──> POST /api/v1/me/feishu/onboard
                                                      begin ───────────────────────────────> accounts.feishu.cn registration
                                                      session {device code, deadline} in memory
  <── {id, qrUrl, expiresAt, intervalSec} ──────────
  shows the QR code                                   polls every interval ────────────────> action=poll
  GET …/onboard/:id at the same pace ──────────────>  pending | slow_down (+5 s) | lark → accounts.larksuite.com
  (user scans with the Feishu app, approves)          success: client_id, client_secret, open_id
                                                      seal secret, store row, audit feishu_link
  <── {status: completed} ──────────────────────────
```

- The hub owns the poll loop (one session per user; starting a new one
  cancels the old). Clients only read `status`; the device code and the
  `client_secret` never leave the hub.
- **No silent re-link.** While the user has a link, starting a scan answers
  `409 feishu_already_linked` unless the request says `relink: true` (web:
  only from "Re-authorize"; CLI: `od feishu link --relink`).
- **Whose account.** The scan page gets `name` and `desc` (SDK README options)
  set to `Design Loom · @<gitlab username>`, so the scanner sees which account
  the new app is for.
- **Limits.** A QR code lives at most 10 minutes whatever Feishu offers (it
  offered 3600 s); each user may start 10 sessions per 10 minutes (429
  `rate_limited` with `retryAfterSec`); the OAuth method holds at most 5
  unexpired starts per user. The scan URL Feishu returns must be https on
  `open.feishu.cn` or `open.larksuite.com`, otherwise the start fails.
- **Failures never stop the hub.** If storing the link fails (constraint, busy
  database, audit write), the session ends `failed`/`feishu_error` and only the
  error's class name is logged. A credential arriving together with
  `tenant_brand=lark` is kept (the host switch happens only while waiting).
- **Required before slice 2 ships:** after a successful link, the bot sends the
  scanner a private message "your Feishu account is now linked to Design Loom
  account @user; unlink here", so a scan made by the wrong person is noticed.
  This needs the send-message permission of §7 and lands with notifications.
- `storing`: Feishu approved and the hub is saving the link; it can no
  longer be cancelled, and clients keep polling until it settles.
- Terminal states: `completed`, `expired` (Feishu said so, or the deadline
  passed), `failed` (`denied`, `linked_elsewhere`, `no_open_id`,
  `feishu_error`), `cancelled`. Network errors and 5xx keep polling until the
  deadline. The web card and the CLI offer a new code after `expired`/`failed`.
- **Who scans is who links.** The QR code is a bearer: anyone who scans it
  links *their* Feishu account to the requesting user. The UI and CLI say so;
  the code expires with the session.
- The app Feishu creates belongs to the scanner and stays in their Feishu
  account after unlinking (there is no API to delete it). Unlink deletes the
  sealed secret here; the UI tells the user they can delete the app in Feishu.

`FeishuLinkService.appCredentials(userId)` is the one way hub code obtains a
QR link's credential (slice 2): `{kind:'ok', appId, appSecret, openId,
tenantBrand}` or `not_configured | not_linked | not_app_link | needs_reauth`.

### 3b. Self-built app (optional, `FEISHU_APP_ID`)

```
browser (web, signed in)            daemon                         hub                         Feishu
  "Link Feishu" ── POST /api/user/feishu/link ──> POST /api/v1/me/feishu/link (control key)
                                                   state + PKCE verifier stored, bound to user
  <─────────────── { authorizeUrl } ──────────────
  ── open authorizeUrl ───────────────────────────────────────────────────────────> accounts.feishu.cn consent
  <── 302 redirect_uri?code&state ─────────────────────────────────────────────────
  ── GET /api/user/feishu/callback?code&state ──> POST /api/v1/me/feishu/callback {code,state}
                                                   (same session's key: state.user must match)
                                                   exchange code (+verifier) ───────────────> /oauth/v3/token
                                                   user_info ───────────────────────────────> /authen/v1/user_info
                                                   seal + store, audit feishu_link
  <── 302 /settings?feishu=linked|<error> ───────
```

- **Login-CSRF guard.** The redirect URL is a *daemon* route, so the callback
  carries the browser's own session; the hub refuses a state that was created
  by another hub user (`feishu_state_invalid`). An attacker cannot make a
  victim's browser complete a link into the attacker's account.
- The state is single use: unknown, expired, replayed or foreign states all
  answer the same `feishu_state_invalid`.
- Project-scoped Workbench Settings returns to the originating project after
  OAuth in the same signed-in browser session. The returned project selection
  is subject to the normal Workbench project access checks.
- `od feishu link` (headless) prints the same authorize URL; it must be opened
  in a browser that is signed in to the web app as the same user.

**Refresh.** `FeishuLinkService.userAccessToken(userId, requiredScopes)` is
the only way other hub code obtains a user token. It returns
`{kind:'ok', accessToken, openId, expiresAt}` or a typed refusal:
`not_configured | not_linked | needs_reauth | missing_scope (missing[]) | unavailable`.
A token expiring within 5 minutes is refreshed first, under a per-user
in-process lock (concurrent callers share one request to Feishu) plus a
`revision` CAS on the row. A permanent Feishu error flips the row to
`needs_reauth`, audits `feishu_refresh_failed`, and every later call answers
`needs_reauth` **without** contacting Feishu (no loop). Transient failures
(network, HTTP 5xx, 20050, 20072) answer `unavailable` and leave the row as it
was. A refresh token past its own expiry is treated as permanent without a
request.

**Unlink** deletes the row (both ciphertexts) and audits `feishu_unlink`.
Feishu has no documented revocation endpoint, so the granted token simply
expires (≤ 2 h access, refresh unusable once deleted here); the UI tells the
user they can also remove the app in their Feishu account settings.

## 4. API

Hub (control key `odc_` only — the agent-facing `odr_` key is refused with
403 `control_key_required`; every route acts on the caller's own link):

| Route | Result |
|---|---|
| `GET /api/v1/me/feishu` | `FeishuLinkStatus` (200 even when nothing is available: `configured:false`) |
| `POST /api/v1/me/feishu/onboard` `{relink?}` | `FeishuOnboardSession` (QR); `409 feishu_already_linked` when linked without `relink`; `429 rate_limited` |
| `GET /api/v1/me/feishu/onboard/:id` | `FeishuOnboardSession`; another user's id is 404 |
| `DELETE /api/v1/me/feishu/onboard/:id` | cancel → `FeishuOnboardSession` |
| `POST /api/v1/me/feishu/link` `{scopeGroups?}` | `{authorizeUrl, expiresAt}` (OAuth) |
| `POST /api/v1/me/feishu/callback` `{state, code?, error?}` | `FeishuLinkStatus` (OAuth) |
| `DELETE /api/v1/me/feishu` | `FeishuLinkStatus` (idempotent; allowed even with Feishu turned off) |

Errors: `404 feishu_not_configured`, `404 feishu_onboard_not_found`,
`400 feishu_state_invalid`, `400 feishu_denied`,
`409 feishu_account_linked_elsewhere`, `502 feishu_exchange_failed`,
`503 feishu_unavailable`, `400 invalid_scope_group`.

Daemon (`packages/contracts/src/api/feishu.ts`, same routes for web and CLI):
`GET|DELETE /api/user/feishu`, `POST /api/user/feishu/onboard`,
`GET|DELETE /api/user/feishu/onboard/:id`, `POST /api/user/feishu/link`, and
the browser-only `GET /api/user/feishu/callback` (→ `/settings?feishu=<result>`).

`FeishuLinkStatus`: `configured`, `methods` (`qr`, `oauth`), `linked`,
`method`, `tenantBrand`, `appId` (QR; the app's `client_id`, not a secret),
`status`, `name`, `avatarUrl`, `email`, `gitlabEmail`, `emailMismatch`,
`scopes[]`, `linkedAt`, `reauthReason`. `FeishuOnboardSession`: `id`,
`status`, `qrUrl` (pending only), `expiresAt`, `intervalSec`, `error`. No app
secret, token, device code, authorization code, verifier or state is ever in a
response, log line or audit row.

CLI: `od feishu status|link|unlink [--json]`. `link` prints the QR code in the
terminal (plus its URL) and waits for the result (`--no-wait` returns at
once); `--method oauth` prints the authorization URL instead. Exit codes: 0 ok,
2 usage, 3 not linked / expired, 4 sign in, 5 unavailable, 6 not configured,
7 linking failed. `unlink` needs `--yes` on a non-TTY.

### 4a. Who can call these routes

- **Multi-user daemon (the only deployment):** a browser session or the
  user's own `odc_` control key. An agent run holds only `OD_TOOL_TOKEN`,
  which resolves to a *service* principal; `/api/user/*` refuses it
  (`USER_PRINCIPAL_REQUIRED`), and agent Pods never receive the user's cookie
  or control key. The hub refuses the agent-facing `odr_` key on every Feishu
  route.
- **Single-user (local) daemon:** every loopback request is admitted and acts
  with the machine owner's hub key, and process-isolated agent children run on
  the same host, so an agent could otherwise start a scan (linking whoever
  scans to the owner) or unlink. **Every `/api/user/feishu*` route therefore
  answers `404 NOT_AVAILABLE_IN_LOCAL_MODE` on a single-user daemon** (the
  callback redirects with `not_configured`). Feishu linking exists only on a
  multi-user server. Wider, pre-existing gap (not Feishu-specific, follow-up):
  on a single-user daemon the owner's hub control key is configuration a
  same-host agent child can read, and the other `/api/user/*` routes share the
  loopback admission.

## 5. UI

Settings → Account & keys → **Feishu** card (`FeishuLinkBlock`):

- nothing available → hidden, except one explanatory line for hub operators;
- not linked → "Link Feishu" shows the QR code (rendered as SVG in the page),
  "waiting for you to approve", Cancel; expired/failed → the reason and
  "Generate a new code". With the optional method on, a secondary
  "Authorize in the browser instead".
- linked by QR → "Linked by QR · Feishu/Lark", the app id, "Unlink";
- linked by OAuth → avatar, name, email (mismatch warning, link still works),
  granted permissions in plain words, "Unlink". Select **Authorize group
  notifications** to add group access to an existing link. The CLI equivalent is
  `designloom feishu link --method oauth --group-notifications`; open the
  resulting URL and approve in Feishu.
- needs re-authorization → explanation + "Re-authorize" (a new QR code, or
  the browser flow for OAuth links).

## 6. Security rules

- The QR app secret and OAuth tokens are sealed the moment they arrive and
  are decrypted only inside `FeishuLinkService`; nothing outside the hub
  receives them. Later slices hand the daemon short-lived tokens derived from
  them, never the secret.
- QR sessions: random 128-bit id, bound to the hub user, in hub memory only;
  the device code never leaves the hub. OAuth: hashed single-use state bound
  to the user, PKCE S256, redirect URI from configuration only.
- One Feishu account per hub user (`UNIQUE(open_id)`; see §2 for the QR
  limitation).
- Audit actions: `feishu_link`, `feishu_relink`, `feishu_link_refused`,
  `feishu_unlink`, `feishu_refresh_failed` — ids, method, brand and reason
  codes only.
- Email from Feishu never authorizes anything; it only drives a warning.
- Feishu content read in later slices is untrusted input to agents.

## 7. Permission plan (incremental)

QR method: the personal agent app starts from Feishu's default template
(bot capability + unknown default scopes, §1a). Extra scopes and events can be
pre-filled on the scan page through `addons` (gray-scale feature) or added by
the user in the Feishu console; a later slice asks the user to scan again with
the needed `addons` rather than requesting everything now.

| Slice | Needs | QR method | OAuth method |
|---|---|---|---|
| 1 link | identity | `open_id` from registration | `offline_access`, `contact:user.email:readonly` |
| 2 notify | send notifications | the user's app: `im:message:send_as_bot` (tenant token) **[default template unverified]** | deployment app: `im:message:send_as_bot`. Opt-in `im` group: `im:chat:readonly` (user token) to verify destination group membership. |
| 3 read | docx, wiki, sheets, bitable, minutes as the user | user token via the CLI-style device authorization **[unverified]** | groups `docs` (`docx:document:readonly`, `wiki:wiki:readonly`), `sheets` (`sheets:spreadsheet:readonly`, `drive:drive:readonly`), `base` (`bitable:app:readonly`), `minutes` (`minutes:minutes:readonly`) |
| 4 bot | p2p + group @ messages | the user's app: `im:message.p2p_msg:readonly`, `im:message.group_at_msg:readonly`, `im:chat:readonly`, events over long connection **[unverified for PersonalAgent]** | deployment app, same scopes |

## 8. Operator setup

QR linking needs **no Feishu console work and no Secret**. The hub needs
egress to `accounts.feishu.cn`, `accounts.larksuite.com` and `open.feishu.cn`:
the cluster has no direct internet, so the hub sends Feishu calls through its
own egress gateway (`FEISHU_HTTPS_PROXY=http://design-loom-hub-egress:3128`):
the same gateway code and SOCKS exit as the agent gateway, with an allow-list
of the three Feishu hosts only. The agent gateway (`design-loom-egress`)
allows no Feishu host. GitLab traffic from the hub stays direct.

The cluster's network plugin does **not** enforce NetworkPolicy (measured: an
agent Pod reached the Hub gateway), so isolation does not rest on the network.
The Hub gateway requires `Proxy-Authorization: Basic hub:<token>`; the token
lives in the Secret `design-loom-hub-egress-auth`, mounted only into the Hub
(`FEISHU_PROXY_TOKEN`) and that gateway, compared in constant time, and a
missing/wrong credential gets a bare 407. Without the Secret the gateway
refuses everything (fail closed) and, because `FEISHU_PROXY_AUTH_REQUIRED=1`,
the Hub turns every method off and reports `setupIssue:
egress_credential_missing` instead of timing out. Agent Pod specs carry no
Secret volume or reference (asserted in the daemon's Kubernetes isolation
test), and the daemon Pod does not receive the token, so no daemon route can
return it. The NetworkPolicies stay as defence in depth.

Optional self-built app: create a 企业自建应用; register the redirect URL
`http://<web-origin>/api/user/feishu/callback` (next:
`http://192.0.2.140:31457/api/user/feishu/callback`); enable
`offline_access` and `contact:user.email:readonly`; set 可用范围 and have the
tenant admin publish; create the optional Secret `design-loom-hub-feishu`
(`FEISHU_APP_ID`, `FEISHU_APP_SECRET`); `FEISHU_REDIRECT_URI` is already in
the overlay's hub ConfigMap. Runbook: `deploy/k8s/README-next.md` → "Feishu
account linking".

For shared-app group notifications, enable the app's bot capability and publish
`im:message:send_as_bot` and the user permission `im:chat:readonly`. Add the bot
to each destination group and give it permission to send messages. Each sender
opts in through Settings or the CLI. The Hub uses their Feishu grant to verify
group membership before sending.

Configuration reference (hub env):

| Variable | Default | Meaning |
|---|---|---|
| `FEISHU_ONBOARD` | on | `0` turns QR linking off |
| `FEISHU_APP_ID`, `FEISHU_APP_SECRET` | unset | both or neither; both = optional OAuth method on |
| `FEISHU_REDIRECT_URI` | — | required with the app; must equal the registered URL |
| `FEISHU_ACCOUNTS_URL` | `https://accounts.feishu.cn` | registration, authorize and token host |
| `FEISHU_LARK_ACCOUNTS_URL` | `https://accounts.larksuite.com` | registration polls for Lark tenants |
| `FEISHU_OPEN_URL` | `https://open.feishu.cn` | API host |
| `FEISHU_LARK_OPEN_URL` | `https://open.larksuite.com` | API host for Lark-tenant links (not allow-listed in the egress gateway yet) |
| `FEISHU_HTTPS_PROXY` | unset | credential-free `http://host:port` CONNECT proxy for Feishu calls only |
| `FEISHU_WRITE_DRY_RUN` | off | `1`: every document write is a dry run (nothing sent to Feishu) |
| `FEISHU_WRITE_ALLOWLIST` | empty | extra read-only write allow-list entries, `space[:node],…` (admins add the rest with `od feishu admin allowlist`) |
| `FEISHU_PROXY_TOKEN` | unset | token for the Hub egress gateway (from Secret `design-loom-hub-egress-auth`), ≥ 16 chars |
| `FEISHU_PROXY_AUTH_REQUIRED` | off | `1`: without `FEISHU_PROXY_TOKEN`, Feishu is off with `setupIssue: egress_credential_missing` |
| `FEISHU_EVENT_ENCRYPT_KEY`, `FEISHU_EVENT_VERIFICATION_TOKEN` | unset | Hub-only Secrets for the optional HTTP event callback on the deployment app |

### Group-message intake receiver

The deployment app can send `im.message.receive_v1` events to the Hub at
`POST /api/v1/feishu/events` through the site's approved HTTPS endpoint.
Give the app the permission to receive group messages that mention the bot and
enable the application's encryption policy. The Hub accepts signed and encrypted
text events that mention the deployment bot. It matches the sender's app, tenant
and open identity to a current OAuth link before adding the message to the inbox.
[Feishu event setup](https://open.feishu.cn/document/server-docs/event-subscription-guide/event-subscription-configure-/encrypt-key-encryption-configuration-case)

The Daemon checks the inbox every 30 seconds for senders with a live signed-in
session and groups configured for intake. In Workbench, enable the project
Feishu bot, set its group chat ID, and turn on **Enable Feishu Bot Chat
Intake**. Enable intake on one project per group. The Daemon matches the
message's send time to the current binding and checks fresh workspace
membership and normal project write access as the sender. On a GitLab team
project it creates the draft on the sender's own line. The draft is visible in
the project's requirements list and can be reviewed before writing to Feishu
or generating a prototype.

The sender's Hub control key reads one chat's inbox from
`GET /api/v1/me/feishu/intake?chat_id=…&sent_after=…` and acknowledges a saved
draft with `POST /api/v1/me/feishu/intake/:id/ack`. These requests do not renew
the key. The Hub keeps receipts for 24 hours to deduplicate delivery retries
and clears message text on acknowledgement. The Daemon uses the receipt to
resume an interrupted draft write without creating a second draft.

## 9. What slice 2 builds on

- `FeishuLinkService.appCredentials(userId)` gives the user's own app
  credential; a tenant token from it (`POST open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal`)
  plus `im/v1/messages?receive_id_type=open_id` with the stored `open_id`
  sends to the user. First verify on a real scan which scopes the default
  template grants (§1a).
- The message centre (`messages` + outbox) is the event source; a sink
  delivers to users with a `linked` row and the notification type switched on.
- A tenant-token refusal for a QR app should flip the row to `needs_reauth`
  (`app_secret_rejected`) and raise a message-centre notice.

## 10. Document access (requirement documents)

Feishu documents are the requirement store (owner decision 2026-11-19). The
design — the second scan (user authorization), the trust boundary, the
section writer, confirm/comments/references — is
`specs/current/feishu-requirements.md`. What ships so far:

- Migration `0006_feishu_user_auth.sql`: a QR row keeps the scanner's sealed
  user token in the existing token columns, plus `user_auth_reason` and
  `user_authorized_at`, and `feishu_doc_states` (what the section writer last
  wrote per document, and snapshot records — kept by the hub, never in the
  repo). `union_id` from `user_info` refuses one person on two hub users. A
  daily keep-alive refreshes user tokens so an idle week does not force a scan.
- Hub routes (control key only): `POST /api/v1/me/feishu/authorize`,
  `GET|DELETE …/authorize/:id`, `POST /api/v1/me/feishu/docs/:op`. Audit:
  `feishu_user_authorize`, `feishu_user_reauthorize`, `feishu_user_auth_failed`,
  `feishu_doc_write` (ids and counts only).
- Daemon: `/api/user/feishu/authorize*`, `/api/user/feishu/docs/:op` (CLI
  debug surface only: refused from a browser page); CLI
  `od feishu authorize`, `od feishu doc <op>`; Settings card shows the second
  scan right after linking and the linked person's name.
- No new egress host: document APIs are on `open.feishu.cn`.

### Before first use (writes to Feishu)

Writes are off until an admin allows them (`specs/current/feishu-requirements.md` §3a):

1. In Feishu, create a dedicated test wiki space (or a test folder node in a
   team space) and add the Design Loom users as members.
2. Add it to this environment's write allow-list:
   `od feishu admin allowlist add --space <spaceId> --parent <folderNode>`
   (name a node, not a whole shared space; e.g. the owner's test node:
   `--space sample-space --parent sample-workbench`)
   (hub admin; `HUB_ADMIN_USERS`). Optional: `FEISHU_WRITE_DRY_RUN=1` on the
   hub turns every write into a dry run for a first pass; read-only entries
   can also be configured with `FEISHU_WRITE_ALLOWLIST=space[:node],…`.
3. In each project, a maintainer sets the location under it:
   `od feishu target <projectId> --space <spaceId> --parent <node>`.

Design Loom then writes only documents it created there, never deletes a
document or node, and audits every write (`feishu_doc_write`).
