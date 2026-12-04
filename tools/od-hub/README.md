# tools/od-hub

Native self-host control plane for Design Loom. It owns GitLab OAuth sessions,
the GitLab-mirrored workspace directory, bearer keys, user settings/secrets,
content-addressed resource versions, collaboration, GitLab group member
management and audit export. GitLab remains the
identity and repository authority;
the existing settings document, membership mirror and CAS stores remain the
single models for those capabilities.

`GET /api/v1/capabilities` is public, uncached discovery of the implemented
protocol. It reports `protocol: "design-loom-hub"`, `schemaVersion: 1`, and native
workspace/invocation headers. The advertised capabilities cover GitLab authority,
user-settings CAS, user secrets, resource CAS, collaboration and review events.

Native consumers use HTTP with the authenticated actor's credentials. There is
no default official endpoint: deployments configure `OD_HUB_URL`, and
multi-user clients establish a user session through Native Hub browser login.
Hub origins must be HTTP(S) origins without credentials, path, query or
fragment; authentication requests never follow redirects.

Send `x-design-loom-workspace-id` for workspace requests and
`x-design-loom-invocation-source` for attribution. A malformed workspace id
yields `invalid_workspace_header`.
Scope selection never grants access: bearer authentication and the existing
GitLab membership/lifecycle gates remain authoritative.

Dependencies: `better-sqlite3` (same pin as `apps/daemon`) for the optional
`--sqlite` store; the HTTP layer is plain `node:http` + `fetch`; token
encryption is `node:crypto` AES-256-GCM. Dev deps mirror `tools/serve`.

## Layout

```
src/index.ts              od-hub CLI entry (`od-hub start`, `od-hub admin rewrap`; node:util parseArgs)
src/admin/rewrap.ts       `od-hub admin rewrap` — offline TOKEN_ENC_KEY rotation of user_secrets (F13d)
src/server/secret-rewrap-service.ts  envelope-only rewrap: decrypt with row key id, encrypt with current, per-row CAS
src/server/audit-query.ts shared audit query grammar (HTTP export + console page) and cursor codec
src/server/http.ts        HTTP + SSE routes (node:http)
src/server/blob-store.ts  content-addressed blob files (<BLOB_DIR>/<aa>/<sha256>, tmp+rename)
src/server/resource-service.ts publish (CAS) / head / manifest / tombstone / catalog / pull receipts
src/server/collab-service.ts members (register/list), comment push/pull, presence heartbeat/list/leave
src/server/workspace-context.ts rich `currentWorkspaceContext` wire incl. a cited copy of buildWorkspacePermissions
src/server/templates.ts   {{var}} / {{#if}} renderer (HTML-escapes every value) over templates/*.html
src/server/public-files.ts content-type by extension + public path normalisation for anonymous snapshot files
templates/                native console placeholder pages (see "Console pages")
src/server/comments.ts    pure comment reconciliation rules (seq, upsert by id, tombstone wins, updatedAt clamp)
src/server/presence-service.ts in-process presence rosters, 30 s lease TTL, lazy sweep
src/server/config.ts      env -> HubConfig (GitLab, TTLs, public URL)
src/server/gitlab.ts      injectable GitLabClient interface + fetch implementation
src/server/auth-service.ts device flow, odc_/odr_ minting, encrypted grants, refresh lock
src/server/directory-service.ts GitLab groups -> workspaces/members mirror + diff events
src/server/event-relay.ts events_outbox -> SSE fan-out (workspace / directory / access)
src/server/digest.ts      event -> sync-digest face mapping (mirrors e2e fake hub)
src/server/token-cipher.ts AES-256-GCM envelope for GitLab tokens and user secrets (current + previous keys; key id bound as AAD)
src/server/secret-names.ts secret-name grammar (fixed catalog, BYOK_/MEDIA_ prefixes) + reveal body parser
src/server/user-settings.ts UserSettingsDoc validation (allowlisted, secret-free, fresh copy)
src/server/user-secrets-service.ts settings snapshot/CAS put, secret seal/reveal, S1-S7 audit
src/server/store.ts       HubStore interface + row types (PLAN §3.2)
src/server/memory-store.ts in-memory HubStore
src/server/sqlite-store.ts better-sqlite3 HubStore + fresh-v2 epoch guard + schema_migrations runner
src/server/dev-seed.ts    `--seed-dev` identity (idempotent)
src/server/ids.ts         key hashing, odc_/odr_ minting, memberId derivation
migrations/               NNNN_*.sql applied in order inside epoch 2, tracked in schema_migrations
src/shared/manifest.ts    native resource manifest entries, digest and exclude matcher
tests/                    native server endpoint, GitLab, member and SSE tests
tests/helpers/fake-gitlab.ts node:http fake GitLab (device flow, authorization-code flow, /user, /groups, group-member writes)
tests/helpers/fake-gitlab-main.ts the same fake as a standalone process (used by the smoke)
scripts/smoke-login.ts    out-of-process Native Hub browser/login smoke
```

## Server endpoints

| Method + path | Auth | Behavior |
|---|---|---|
| `GET /api/v1/capabilities` | no | native protocol/capability discovery; `cache-control: no-store`; no identity |
| `GET /healthz` | no | `{ok, service, listenerEpoch, gitlab, at}` |
| `POST /api/v1/auth/device` | no | `{profile}` -> proxies GitLab `authorize_device` (scope `read_user api write_repository`); returns `{deviceCode, userCode, verificationUri, verificationUriComplete, interval, expiresIn}`. `deviceCode` is hub-minted (256-bit); only its sha256 is stored, and GitLab's own code is stored encrypted and never leaves the server. 501 when GitLab is not configured |
| `POST /api/v1/auth/device/token` | no | `{deviceCode}` -> polls GitLab. `428 {error:"authorization_pending"}`, `429 {error:"slow_down"}`, `400 access_denied|expired_token|invalid_grant|invalid_request`; on success upserts the user, encrypts the GitLab grant, mints `odc_`/`odr_` keys and returns `{controlKey, runtimeKey, apiUrl, linkUrl, user:{id,email,name,image}}` |
| `POST /api/v1/auth/revoke` | Bearer | revokes the presented key only |
| `POST /api/v1/auth/browser/exchange` | no | daemon browser login, step 3 (F10b). `{code, code_verifier, redirect_uri?}` -> the one-time `code` handed to the daemon by `/console/oauth/callback` plus the daemon's own PKCE verifier (RFC 7636 alphabet, 43-128 chars). The code is burned on first touch whatever the outcome; `400 invalid_grant` for unknown, expired, `redirect_uri` mismatch, or verifier mismatch (deliberately one answer), `410 code_consumed` on any later touch, `400 invalid_request` on malformed fields. Success mints exactly one `odc_` + one `odr_` key (`deviceLabel` `browser:<label or daemon host>`) and returns the same `{controlKey, runtimeKey, apiUrl, linkUrl, user}` as the device flow. Audit `session_issued` (ids and origin only) or `session_exchange_rejected{reason}` |
| `GET /api/v1/me` | Bearer | `{user:{id, email, name?, image?}, gitlab?}` for the key owner |
| `GET /api/v1/me/keys` | Bearer (`odc_` only) | `{keys:[{id, kind, deviceLabel, createdAt, lastSeenAt, expiresAt, current}]}` — the caller's live keys, newest first, `current` marks the presented one; `keyHash` and secrets are never serialized. An `odr_` bearer gets `403 control_key_required`. No GitLab call, so it works while GitLab is down |
| `DELETE /api/v1/me/keys/:id` | Bearer (`odc_` only) | revokes one own key; when it was minted by a browser login its sibling (the other half of the pair recorded on `browser_sessions`) is revoked in the same transaction — device-flow pairs have no such linkage and revoke singly. `204`, or `404 key_not_found` for malformed, foreign, unknown, and already-revoked ids alike. Self-revoke is allowed (the next request is 401). Audit `key_revoked{id, kind, by:"self", sibling}` per row. Cookies are never consulted on `/api/*` (CSRF invariant) |
| `GET /api/v1/me/settings` | Bearer (`odc_` or `odr_`) | `{settings, revision, updatedAt, secrets:[{name, tail, createdAt, updatedAt}], catalog:{fixed, prefixes, idPattern}}` — the caller's non-secret settings document (`DEFAULT_USER_SETTINGS`, `revision:0`, `updatedAt:null` before the first PUT), the metadata of every stored secret byte-sorted by name (`tail` = last 4 plaintext chars, `""` for values under 8 chars), and the name catalog. A stored document that no longer validates is served as-is with one log line (never 500). No body limit (GET), no audit, no GitLab call, `cache-control: no-store` |
| `PUT /api/v1/me/settings` | Bearer (`odc_` only) | `{settings: UserSettingsDoc, revision}` (64 KiB). Order: `400 invalid_revision` (missing / not a non-negative safe integer), `400 invalid_settings` or `400 settings_contains_secret` with a dotted `path` (e.g. `agentEnv.claude.ANTHROPIC_API_KEY`, `byokProfiles[0].apiKey`, `$` for the whole doc), `409 resource_version_conflict {revision}` when `revision` is not the stored one (0 = no row yet), else `200 {revision, updatedAt}`. The document is rebuilt from an allowlist (`agentEnv` keys per agent, `agentModels`, `defaultAgentId`, `byokProfiles`, `defaultByokProfileId`, `mediaProviders`); any credential-looking key, `apiKey`/`token`/`secret` property, or URL with userinfo is refused as a secret. Removing a `byokProfiles[]` entry does not delete `BYOK_API_KEY:<id>` (the orphan stays listed). Audit `settings_put{revision, byokProfileIds, agentEnvKeys}` (keys only). `odr_` -> `403 control_key_required`. No GitLab call |
| `POST /api/v1/me/secrets/reveal` | Bearer (`odr_` only) | `{names:[1..32], purpose:{kind:"run"\|"sync"\|"routine"\|"media"\|"memory", daemonInstanceId, runId?, agentId?}}` (4 KiB) -> `200 {values:{name:plaintext}, unavailable:[name], reasons:{name:"not_set"\|"unavailable"}}`; `Object.keys(values) ∪ unavailable` is the deduped, byte-sorted request. A row the cipher cannot open (retired key, tampered blob) is soft: `unavailable` + `reasons[name]="unavailable"` + one audit `secret_unavailable{name, keyId, reason:"unknown_key"\|"auth_failed"\|"malformed", purpose, daemonInstanceId}` + one log line, status stays 200, nothing is revoked. `403 runtime_key_required` for an `odc_` bearer (audit `reveal_denied{reason:"control_key", keyId, kind}`, before the body is read); `400 invalid_request` (shape, purpose), `400 invalid_secret_name {names:[offenders]}` (whole request refused). Exactly one audit `secret_read{names:[revealed], tails, unavailable, reasons, purpose, runId?, daemonInstanceId, agentId?, keyId}` per 200 — also when `values` is empty. Purpose fields are daemon claims recorded for reconstruction, never authorization inputs. This is the ONLY route that ever returns a secret value. No GitLab call — **except** the F14b lease: `names` may include the pseudo-secret `GITLAB_ACCESS_TOKEN` iff `purpose.kind:"gitlab"` (then `operation ∈ clone\|fetch\|push\|publish\|approve\|merge\|resolve\|tag\|pages\|api` is required; `projectId?`, `ref?`, `rejectedTokenTail?` are recorded claims). The hub resolves it through `ensureGitLabAccess` (refresh under the per-user lock, never a daemon-side refresh) and adds `expiresAt:{GITLAB_ACCESS_TOKEN:<grant access_expires_at>}` (key absent for user-secret-only reveals). No grant -> `unavailable` + `reasons:"no_grant"`; legacy (`read_api`) scope -> `"scope_insufficient"` (the one route that consults scope — F14a A2 amendment L3); GitLab rejects the refresh -> `401` (user revoked, `session_revoked{trigger:"lease"}`); GitLab unreachable -> `503 gitlab_unavailable`. `rejectedTokenTail` equal to the current token's tail forces ONE refresh (`rejectedTail:"matched"`); any other tail returns the current token untouched (`"stale"`). Budgets per user (`HUB_GITLAB_LEASE_RATE`, default 60/min sliding, 10 per 2 s, 5 forced refreshes per 5 min): exceeded -> `429 {error:"rate_limited", retryAfterSec}` + `Retry-After`, audited `reveal_denied{reason:"rate_limited"}` once per user per minute |
| `PUT /api/v1/me/secrets/:name` | Bearer (`odc_` only) | `GITLAB_ACCESS_TOKEN` (and `DELETE`) -> `400 reserved_secret_name` (F14b: the lease pseudo-name can never hold a stored value). `{value}` (8 KiB; 1-4096 chars, no control characters, no trimming) -> `200 {name, tail, createdAt, updatedAt, created}`. `name` ∈ the fixed catalog (`ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, `CODEX_API_KEY`, `OPENAI_API_KEY`) or `BYOK_API_KEY:<id>` / `MEDIA_API_KEY:<id>` with `<id>` matching `^[a-z0-9-]{1,32}$` (URL-encode the colon), else `400 invalid_secret_name` (checked before the body is read); `400 invalid_secret_value`. Update keeps `createdAt`. The value is sealed with the token cipher under the current key id; the response and the audit `secret_set{name, tail, created, keyId}` carry the tail only. `odr_` -> `403 control_key_required`. No GitLab call |
| `DELETE /api/v1/me/secrets/:name` | Bearer (`odc_` only) | `204` whether or not a row existed (idempotent); audit `secret_delete{name, tail}` only when one did. `400 invalid_secret_name`; `odr_` -> `403 control_key_required`. No GitLab call |
| `GET /api/v1/me/gitlab/groups?minAccessLevel=<n>&page=<n>&perPage=<1..100>&refresh=1` | Bearer (`odc_` or `odr_`) | F14b §5: `{personal:{workspaceId:"u<gitlabId>", fullPath:<username>, mergePolicy:"direct_merge"}, items:[{id, fullPath, fullName, accessLevel, workspaceId:"g<id>", mergePolicy}], page, perPage, total}` sorted by `fullPath`. `minAccessLevel` is clamped to `max(30, GITLAB_MIN_ACCESS_LEVEL, asked)` — never enumerates below Developer. Per-user cache 30 s (`HUB_GITLAB_GROUPS_CACHE_MS`), `refresh=1` bypasses it. No grant (dev-seed) or an insufficient scope -> `428 {error:"gitlab_scope_upgrade_required"}` without a GitLab call (connect GitLab first). GitLab 401 mid-list -> one forced refresh; rejected -> `401`; outage -> `503`. No audit row. The only GitLab REST the hub proxies (listGroups + getGroupMember) |
| `GET /api/v1/workspaces/:workspaceId/settings` | Bearer (`odc_` or `odr_`) | F14b §4: `{mergePolicy:"direct_merge"\|"requires_approval", requiredApprovals, revision, updatedAt, updatedBy, source:"personal"\|"default"\|"stored", canEdit}`. Personal `u*` workspaces are fixed `direct_merge/0/rev 0`; a team without a row is `requires_approval/1/rev 0`. Gate `workspaceMemberOr403`: malformed id `404 workspace_not_found`; not an active member (and not in `HUB_ADMIN_USERS`) `403 workspace_forbidden`; `X-Workspace-Id` present but different from the path `400 workspace_id_mismatch` |
| `PUT /api/v1/workspaces/:workspaceId/settings` | Bearer (`odc_` only) | `{mergePolicy, requiredApprovals?, revision}` -> `200 {revision, updatedAt}`. Caller must be an active owner/admin or a hub operator (`403 workspace_forbidden`, same code as a non-member); `odr_` -> `403 control_key_required`. `requiredApprovals` 1..10 required under `requires_approval`, absent or `0` under `direct_merge` (`400 invalid_merge_policy\|invalid_required_approvals\|invalid_revision`). CAS: `revision` must equal the stored one (0 = no row) else `409 {error:"resource_version_conflict", revision}`; personal workspace `409 personal_workspace_fixed_policy`. Audit `workspace_settings_put` and outbox `workspace-settings-changed{workspaceId, revision}` (topic `directory`, fanned to every stream of the workspace) commit in the same transaction |
| `GET /api/v1/workspaces` | Bearer | membership directory (`{items: WorkspaceDirectoryItem[]}`): personal `u<gitlabId>` + one `g<groupId>` row per current GitLab group membership at or above `GITLAB_MIN_ACCESS_LEVEL`. GitLab listing cached 60 s per user; revoked memberships disappear on the next authoritative refresh |
| `GET /api/v1/collab/events` | Bearer + `x-design-loom-workspace-id` | SSE: `ready` (5 capabilities, `listenerEpoch/listenerHealth/sourceGap`), immediate `heartbeat`, then every 10 s; `workspace-event`, `workspace-directory-changed`, `access-revoked` frames from the outbox |
| `GET /api/v1/collab/sync-digest` | Bearer + workspace | `{catalogToken, membersToken, contextToken}`; faces move per event exactly like the e2e fake hub |
| `POST /api/v1/open-design/telemetry` | Bearer | 202, body discarded |
| `POST /api/v1/analytics/events` | no | 204, body discarded |
| `/api/v1/message-center/*` | Bearer | empty message lists |
| `POST /api/v1/blobs/missing` | Bearer + workspace | `{sha256:[hex...]}` -> `{missing:[hex...]}` (input order, de-duplicated) |
| `PUT /api/v1/blobs/:sha256` | Bearer + workspace | raw body streamed to disk while hashing; `201 {sha256,size}` when new, `200` when already stored (the body is drained and nothing is written or re-verified), `400 blob_digest_mismatch` when the body does not hash to the path (nothing is kept), `413 payload_too_large` above 512 MiB |
| `GET /api/v1/blobs/:sha256` | Bearer + workspace | `application/octet-stream`; `404 blob_not_found` |
| `POST /api/v1/resources/:kind/:id/versions` | Bearer + workspace | `{manifest:[{path,sha256,size,mode}], expectedVersion?, metadata?, manifestDigest?}`. Validates paths (no `..`, leading `/`, `\`, NUL, duplicates), requires every blob to be stored (`409 blobs_missing`), then in one transaction: CAS against `published_version` (`409 resource_version_conflict`), insert the immutable version, move `published`, write outbox + digest bump + audit. `201 {version, versionId, manifestDigest, entryCount, ownerMemberId}`. `404 resource_not_found` once tombstoned; `403 resource_forbidden` when a plain member publishes over another member's resource (workspace owner/admin may); `409 resource_kind_conflict` when the kind differs from the stored one |
| `GET /api/v1/resources/:id/head?ref=published` | Bearer + workspace | `{version, versionId}`, or `{version:null, versionId:null}` for unknown and unpublished ids; `404 resource_not_found` once tombstoned (the daemon reads that as retracted); any other ref `404 ref_not_found` |
| `GET /api/v1/resources/:id/versions/:versionId/manifest` | Bearer + workspace | one immutable version (`published` accepted as alias); `404 version_not_found` |
| `DELETE /api/v1/resources/:id` | Bearer + workspace | tombstone (`deleted_at`); `{ok:true}` on the first call and idempotently on every later call (no event, no audit row the second time); an id that never existed is `404 resource_not_found`; non-project kinds emit `team-resources-changed{resourceStatus:"retracted"}` on the first call |
| `GET /api/v1/resources/shared` | Bearer + workspace | `{resources:[{id, teamId, kind, ownerMemberId, metadata, createdAt, deletedAt:null, publishedVersion:{id,version}}]}` — live resources of the workspace |
| `GET /api/v1/team-projects` | Bearer + workspace | `{workspaceId, projects:[TeamProjectWire]}`; `publishedVersionId` is read from the referenced resource (null when it has no published ref or is tombstoned) |
| `GET /api/v1/team-projects/:projectId` | Bearer + workspace | one `TeamProjectWire`; `404 team_project_not_found` |
| `PUT /api/v1/team-projects/:projectId` | Bearer + workspace | upsert `{resourceId, displayName?, syncState?, lastSyncedVersionId?, metadata?}`; owner fixed to the first writer (`403 team_project_forbidden` for other plain members); first write emits `team-projects-changed`, later writes `project-metadata-changed` |
| `DELETE /api/v1/team-projects/:projectId` | Bearer + workspace | `{ok:true}`, idempotent: a missing row is also `{ok:true}` with no event, because the daemon's unshare path retries the DELETE after a lost response and expects `{ok:true}`; `403 team_project_forbidden` when the row exists and the caller is neither its owner nor a workspace owner/admin; emits `team-projects-changed` when a row was removed |
| `GET /api/v1/collab/members` | Bearer + workspace | `{members:[{memberId, displayName, role, avatarUrl?}]}` — active members only, sorted owner, admin, member |
| `POST /api/v1/collab/members/register` | Bearer + workspace | `{displayName, role?}` -> `{member}`. Idempotent upsert of the caller's `display_name`; `role` in the body is validated (`400 invalid_role` outside `owner|admin|member`) but otherwise ignored (roles come from the directory mirror). A changed name emits `workspace-members-changed{memberId, memberChange:"updated"}` and moves `membersToken`; an unchanged name is a silent no-op that leaves `membersToken` untouched. `400 display_name_required|invalid_role` |
| `POST /api/v1/workspaces/:workspaceId/members` | Bearer (`odc_` only) | Adds or updates one GitLab username in the backing group immediately at Reporter, Developer or Maintainer access (GitLab levels 20/30/40). The response carries the authoritative member record plus `outcome:"added"|"updated"|"unchanged"`; the request and response DTOs live in `@open-design/contracts`. The Hub leases the current operator's GitLab OAuth `api` token, so GitLab itself requires that operator to be an Owner of the selected group or subgroup. Owner cannot be assigned by this endpoint. The GitLab write completes before the Hub refreshes its directory and emits member-change events, so a failure never creates a Hub-only member. Invalid usernames/roles, unknown users, insufficient GitLab permission, locked workspaces, GitLab outages and an unconfirmed refresh are returned as typed errors. |
| `POST /api/v1/collab/projects/:projectId/comments` | Bearer + workspace | `{comment: NativeHubComment}` -> `{seq}`. One transaction: `seq = latest + 1` for the project, upsert by `id`, `updatedAt` clamped to `now + 5000 ms`, author = payload `memberId` (else the caller), outbox `comment-changed{projectId, seq}`, audit `comment_create|comment_update|comment_delete` (target = id only, never the body; `details` carry `projectId`, `seq`, `authorMemberId`, `pushedByMemberId`). A tombstone (`deleted:true`) is never overwritten by a non-tombstone: such a push answers the tombstone's seq, writes nothing, and emits no event. Unknown projects are accepted (streams are independent of the catalog, as in the reference hub). Comments do not move the sync digest. `400 comment_required|comment_id_required`. **Trust note:** any active member may push a comment whose `memberId` names another member (an edit or status change relayed by a non-author). The hub deliberately does not reject this with a 4xx: the daemon's durable outbox (`apps/daemon/src/collab/native-hub-service.ts` `deferOutboxRecord`) retries every 4xx forever, so a strict author check would wedge the outbox instead of protecting anything. The audit row records both `authorMemberId` and `pushedByMemberId`. |
| `GET /api/v1/collab/projects/:projectId/comments?sinceSeq=N` | Bearer + workspace | `{comments:[... seq > N ascending, tombstones included], latestSeq}`; `latestSeq` is the project's highest seq even when `comments` is empty (0 for an unknown project). `400 invalid_since_seq` |
| `POST /api/v1/collab/projects/:projectId/presence/heartbeat` | Bearer + workspace (mirror only) | `{clientId?, displayName?, filePath?, activity?}` -> `{viewers:[{memberId, displayName, role, avatarUrl, filePath, heartbeatAt, activity?}]}`. Lease keyed by `clientId` (default: the caller's memberId), TTL `PRESENCE_TTL_MS` (30 s). `activity` passes through verbatim and is omitted when absent. Emits `presence-changed{projectId}` on a clientId's first appearance and whenever the lazy sweep evicted an expired lease |
| `GET /api/v1/collab/projects/:projectId/presence` | Bearer + workspace (mirror only) | `{viewers}` after sweeping expired leases (an eviction emits `presence-changed`) |
| `POST /api/v1/collab/projects/:projectId/presence/leave` | Bearer + workspace (mirror only) | `{clientId?}` -> remaining `{viewers}`; without `clientId` every lease of the caller in the project is dropped (legacy leave). Emits `presence-changed` when something was removed |
| `POST /api/v1/team-projects/:projectId/pull-authorization` | Bearer + workspace | `{ref:"published", expectedVersion}` -> pull receipt (schema below). The viewer must be an active member other than the owner and `expectedVersion` must equal the current published version, else `409 authorized_team_project_pull_rejected`. Receipts are persisted (`pull_receipts`) and single-use |
| `GET /console/oauth/authorize` | no (browser) | daemon browser login, step 1 (F10b). Query `redirect_uri` (the daemon's callback), `state` (printable ASCII, 1-256), `code_challenge` (the daemon's S256 challenge, 43 chars), optional `code_challenge_method=S256`, optional `device_label` (1-64 chars after whitespace normalisation). `redirect_uri` must be a clean absolute http(s) URL — no userinfo, query, fragment, or `..` — whose exact origin is listed in `HUB_ALLOWED_DAEMON_REDIRECTS` (`https` except loopback); else `400 invalid_request` / `403 redirect_not_allowed` as `error.html`, with no `Location` and no `Set-Cookie`, so a refused URI can never become a redirect. Bad `state`/`code_challenge` -> `400 invalid_state` / `invalid_code_challenge`. On success the Hub mints its own state + PKCE pair, seals both pairs into the `od_hub_oauth` cookie, and redirects to GitLab; only the Hub's `state` and challenge reach GitLab. |
| `GET /console/oauth/callback` | no (browser) | verifies the cookie + `state`, exchanges the code with the PKCE verifier, upserts the GitLab user, mirrors their groups and re-checks the daemon redirect allowlist. It writes a `browser_sessions` row (sha256 of a fresh 256-bit code + the daemon's challenge, 5-minute expiry), then redirects to `<redirect_uri>?code=<code>&state=<daemon state>`; no keys are minted here. Missing/forged state, GitLab errors and a now-refused redirect render `error.html`; the cookie is cleared either way. |
| `GET /console/device/done?user=<id>[&deeplink=designloom://...]` | no (browser) | renders `device-authorized.html` for a known user (`404` error page otherwise); a `deeplink` outside the `designloom://` scheme is dropped |
| `GET /console/admin/login` | no (browser) | F13d: starts the GitLab authorization-code flow with an `od_hub_oauth` cookie of `kind:"console"` (501 error page without GitLab). The callback branch checks `HUB_ADMIN_USERS`: an operator gets `Set-Cookie: od_hub_console=<sealed {kind:"console", userId, at}>; Path=/console/admin; HttpOnly; SameSite=Lax; Max-Age=28800` + audit `console_login` + `302 /console/admin/audit` (fixed, no returnTo); anyone else gets `403 admin_required` + audit `console_admin_denied` and no cookie |
| `GET /console/admin/audit?since&until&actor&action[,action]&daemon&run&limit=<1..200>&cursor` | Bearer **or** `od_hub_console` cookie (browser) | F13d hub-operator audit page (`admin-audit.html`). Identity: `Authorization: Bearer <odc_>` first (an `odr_` runtime key is `403 control_key_required` + audit `reveal_denied{reason:"runtime_key"}` — that key is exported into agent processes and never unlocks operator visibility), then the console cookie (garbage/foreign-key/expired = absent); neither -> `302 /console/admin/login` (or `401 sign_in_required` error page when GitLab is off); not in `HUB_ADMIN_USERS` -> `403 admin_required`. Visibility is `all`: every user's rows, including null-workspace `secret_read` metadata (names, tails, purpose ids) — never values; the page renders `AuditRow` fields as stored and never touches `user_secrets` or the cipher for row content. Same params as the export (shared parser) plus a default `since = now - 24h` when no filter is given; `limit` 1..200 (default 50); "Older" link carries the cursor. Header panel lists envelope key ids with `current` / `previous (loadable)` / `NOT LOADABLE`, `user_secrets` and `oauth_grants` counts, and the rewrap / safe-to-remove hint. Invalid params render the 400 error page. The cookie is never consulted by any `/api/*` route (I7) |
| `GET /console/*` | no | anything else under `/console/` renders `error.html` (404), never JSON in a browser tab |
| `GET /api/v1/admin/audit?since=<iso>&until=<iso>&actor=<userId>&action=<a>[,<b>]&action=<c>&daemon=<instanceId>&run=<runId>&limit=<1..1000>&cursor=<c>` | Bearer | `{events:[{id, at, actorUserId, actorMemberId, workspaceId, action, target, details}], nextCursor}` oldest first. `odc_` control key only: an `odr_` runtime key is `403 control_key_required` + audit `reveal_denied{reason:"runtime_key", surface}` before anything else. **Hub operators** (`HUB_ADMIN_USERS`) see every row — an operator's `odc_` key exports every user's secret *metadata* (names, tails, purposes; never values). Anyone else must be an active owner/admin of at least one workspace (`403 admin_required`) and sees the workspaces they administer plus their own actions anywhere. `since`/`until` accept any `Date.parse` form; a zone-less `YYYY-MM-DDTHH:MM[:SS]` (what the console's `datetime-local` inputs submit) is read as **UTC**, never host-local. `action` is repeatable and accepts comma lists, each entry `^[a-z_]{1,64}$` (`400 invalid_action`); `until` is exclusive; `daemon`/`run` match `details.daemonInstanceId` / `details.runId`. `limit` defaults to 100; `nextCursor` is an opaque id cursor (`400 invalid_since\|invalid_until\|invalid_limit\|invalid_cursor\|invalid_action`) |
| any other `/api/v1/*` | — | `501 {error:"not_supported"}` (never a bare 404) |

Auth failures return `401 {"error":"invalid_api_key"}` **only** for a missing,
revoked, or expired key, or when GitLab *rejects* the user's refresh token
(HTTP 400/401 such as `invalid_grant`; then every key of that user is revoked
first). When GitLab merely cannot be reached while a token needs refreshing
(timeout, connection error, 5xx) the request answers
`503 {"error":"gitlab_unavailable"}` and keys and grant stay intact, so a
GitLab outage never logs users out. A GitLab `401` on an API call made with a
token the hub still believed valid triggers one locked refresh and a retry
before anything is revoked. A non-member or a removed member asking for a
workspace gets `403 {"error":"workspace_not_authorized"}`; membership loss is
never expressed as 401.

JSON request bodies must be objects: malformed JSON answers
`400 {"error":"invalid_json"}` and bodies over the route limit (64 KiB by
default, 64 MiB for manifests) `413 {"error":"payload_too_large"}`.

### Resource model (PLAN §3.4)

- Blobs are content-addressed files under `BLOB_DIR/<aa>/<sha256>`, written to
  `BLOB_DIR/tmp` while hashing and renamed into place only when the digest
  matched. Blobs are never deleted; versions reference them by digest.
- `manifest` is the sorted list of `{path, sha256, size, mode}`;
  `manifestDigest = 'sha256:' + sha256(concat(path + '\0' + sha256 + '\n'))`
  (identical to `e2e/lib/collab-hub-core/snapshots.ts`);
  `versionId = 'v<version>-<manifestDigest[7:19]>'`. Version rows are immutable.
- The `published` ref is the only ref. `head` reports `{version:null}` before
  the first publish. A publish carrying `expectedVersion` is a compare-and-set
  on `published_version`; the Native Hub client sends the head it observed, so
  two concurrent authors cannot both win. The loser receives typed HTTP 409
  `resource_version_conflict`, and the daemon retries.
- Tombstone gate: after `DELETE`, every resource-scoped call (`head`, manifest,
  blobs-by-version, publish under the same id, pull authorization) answers
  `404 resource_not_found`. Only `DELETE` itself stays idempotent.
- Manifests are rejected when a path is both a file and a directory prefix
  (`a` together with `a/b`): such a tree cannot be materialized, so the version
  must never be published.
- Events: a `project` publish with a catalog row emits
  `project-content-changed{projectId, version}`; other kinds emit
  `team-resources-changed{resourceId, resourceKind, resourceStatus}`; every
  mutation bumps `catalogToken`. Outbox rows, digest bumps, and audit entries
  (`resource_publish`, `resource_remove`, `team_project_create|update|remove`,
  `team_project_pull_authorize`) commit in the mutation's transaction.
- Pull receipt (authorized-team-project-pull.ts:26-41):
  `{schemaVersion:1, workspaceId, resourceTeamId, viewerMemberId, ownerMemberId, projectId, resourceId, ref:"published", version, versionId, manifestDigest, manifestEntryCount, lifecycleState:"active", authorizedAt, expiresAt}`
  with `expiresAt = authorizedAt + 2000 ms`. The HTTP reply additionally carries
  `nonce`; the daemon consumes it without exposing it to the UI.

### Collab model (PLAN §3.2 comments / presence, §4.3)

- Comments live in `comments` + `comment_seq` per (workspace, project). The
  reconciliation rules are pure (`src/server/comments.ts`) and shared by both
  stores; they mirror how the daemon merges a pulled stream
  (`apps/daemon/src/db.ts` `mergeSyncedPreviewComment`: delete wins by id,
  otherwise strictly-newer `updatedAt`) and how it pushes edits and tombstones
  (`native-hub-service.ts`). The stored body is the payload with `projectId`,
  `seq`, `memberId`, `updatedAt`, and `deleted` rewritten to the authoritative
  values, so a pull returns exactly what a receiver merges.
- Presence is process memory, not the store: leases are disposable (the web
  client beats every 10 s), and the endpoints answer from the membership
  mirror without a GitLab refresh so the native client stays far below the daemon's 10 s
  hard timeout (two kills open a 20 s negative cache). A membership removal
  evicts the member from every roster of the workspace and announces each
  touched project. Restarting the hub empties the rosters; the next heartbeat
  rebuilds them.
- Audit rows: `member_register`, `comment_create` / `comment_update` /
  `comment_delete` (target = comment id; details carry projectId, seq,
  authorMemberId and pushedByMemberId, never the text). Presence writes no
  audit.

### GitLab group members (PLAN §3.2)

- "Add team member" writes a direct GitLab group membership. The owner/admin
  selects an existing GitLab username and exactly one of Reporter, Developer
  or Maintainer.
- GitLab is the membership authority. The Hub leases the current operator's
  OAuth `api` token, resolves the username, lets GitLab enforce that operator's
  Owner access on the selected group or subgroup, writes access level 20, 30 or
  40, then refreshes the native workspace directory. `added`, `updated` and
  `unchanged` make retries explicit.
  If GitLab refuses the write, the Hub records no parallel membership. If the
  write succeeds but the immediate directory refresh cannot prove it yet, the
  response is `membership_sync_pending` and the next directory refresh remains
  authoritative.
- The directory refresh uses the normal event fan-out, so open workspace
  streams receive `workspace-directory-changed`, `workspace-context-changed`
  and `workspace-members-changed` as applicable, and the corresponding sync
  digest faces move.
### Audit actions for user settings and secrets (F11a)

| action | actor | target | details |
|---|---|---|---|
| `settings_put` | user (`odc_`) | null | `{revision, byokProfileIds, agentEnvKeys}` |
| `secret_set` | user (`odc_`) | name | `{name, tail, created, keyId}` |
| `secret_delete` | user (`odc_`) | name | `{name, tail}` |
| `secret_read` | user (`odr_`) | apiKey id | `{names, tails, unavailable, reasons, purpose, runId?, daemonInstanceId, agentId?, keyId}` |
| `secret_unavailable` | user (`odr_`) | name | `{name, keyId, reason, purpose, daemonInstanceId}` |
| `reveal_denied` | user | apiKey id | `{reason:"control_key", keyId, kind}` from `/me/secrets/reveal` with an `odc_`; `{reason:"runtime_key", keyId, kind, surface:"/console/admin/audit"\|"/api/v1/admin/audit"}` when an `odr_` runtime key is presented to an operator surface (F13d: `403 control_key_required`) |
| `secrets_rewrapped` (F13d) | null | fromKeyId | `{fromKeyId, toKeyId, count, changed, missing, failed, tailMismatch, batch, source:"cli"}` — one per from key per `od-hub admin rewrap` run; none in `--dry-run` or when nothing was attempted |
| `secret_rewrap_failed` (F13d) | null | name | `{userId, name, fromKeyId, reason:"auth_failed"\|"malformed"\|"unknown_key"\|"reencrypt_verify_failed", source}` — one per row that could not be re-sealed |
| `console_login` (F13d) | user | null | `{ip, userAgent}` — operator opened the admin console via GitLab |
| `console_admin_denied` (F13d) | user | null | `{ip, userAgent}` — GitLab login completed but the user is not in `HUB_ADMIN_USERS` |
| `workspace_settings_put` (F14b) | user (`odc_`) | workspaceId | `{mergePolicy, requiredApprovals, revision, previous:{mergePolicy, requiredApprovals}\|null, viaHubAdmin}` — workspace-scoped (`workspaceId` set) |

F14b additions to existing actions: `secret_read` for a `kind:"gitlab"` lease carries `operation`, `projectId?`, `ref?`, `expiresAt`, `refreshed:false\|"expiry"\|"forced"`, `rejectedTail?:"matched"\|"stale"` — still a 4-char tail, never the token or the refresh token. `reveal_denied` gains `{reason:"rate_limited", keyId, retryAfterSec, daemonInstanceId}` (once per user per minute). `session_revoked` gains `trigger:"access"\|"lease"`.

Rules: `details` never contain a value — tails (last 4 chars, or `""`) only;
`secret_read.names` lists only the names actually returned; the `purpose`
fields (`kind`, `runId`, `daemonInstanceId`, `agentId`) are claims made by the
daemon and recorded verbatim for reconstruction, never verified and never used
to authorize. The F11a rows are user-scoped (`workspaceId: null`), so
`GET /api/v1/admin/audit?action=secret_read` shows a workspace admin only their
own rows; hub operators listed in `HUB_ADMIN_USERS` see every user's rows there
and on `/console/admin/audit` (F13d).

### Key rotation (F13d)

`od-hub admin rewrap --sqlite <path> [--from <keyId>]... [--to current] [--batch N] [--dry-run] [--json]`
re-seals `user_secrets` rows from retired `TOKEN_ENC_KEYS_PREVIOUS` ids to
`TOKEN_ENC_KEY`, offline, in the hub's own env (it needs the key material; there
is deliberately no HTTP rewrap endpoint). Envelope-only: decrypt with the row's
key id, encrypt with the current key, read-back verify, then a per-row CAS on
`(key_id, value_enc)` so a concurrent user `PUT`/`DELETE` is observed as
`changed`/`missing`, never overwritten. `updated_at` and `tail` are untouched.
No bookkeeping table: rows still under the from key are the state, so the
command is idempotent and resumable. Exit `0` = every targeted key is empty and
nothing failed; `3` = rows remain (failed rows, or rows under a key id the
cipher cannot load — reported, never touched); `1` = refused
(`token_enc_key_required`, `from_key_not_loadable`, `from_is_current`,
`to_key_not_current`); `2` = usage. `oauth_grants` are counted per key id but
not rewrapped (they re-seal on token refresh). Full runbook:
`docs/deployment/multi-user.md` "Hub key rotation".

### Console pages (templates/)

The supported native browser surface uses plain HTML files under `templates/`
rendered by `src/server/templates.ts`: `{{name}}` substitutes the variable HTML-escaped
(there is no raw form), `{{#if name}}...{{/if}}` keeps a block for truthy values
and nests, `{{#each list}}...{{/each}}` renders a block once per array item with
the item as the only scope (no index vars, no nested each), unknown variables
render empty. The shipped files are functional
placeholders; designed replacements drop in 1:1 as long as they keep the
filenames and variables below. `templates/` is resolved from the tool root at
runtime (like `migrations/`), so `dist/` needs no copy step.

| File | Variables |
|---|---|
| `device-authorized.html` | `userName`, `userEmail`, `gitlabHost`, `deeplinkUrl` |
| `error.html` | `title`, `message`, `code`, `backUrl` |
| `admin-audit.html` (F13d) | `adminName`, `adminUserId`, `currentKeyId`, `since`, `until`, `actor`, `daemon`, `run`, `actionText`, `limit`, `rowCount`, `olderUrl`, `resetUrl`; lists `keys[{keyId, badge, secrets, grants, notLoadable, hintRewrap, hintRemovable}]`, `actions[{action, checked}]`, `rows[{id, at, action, actorUserId, actorName, workspaceId, target, hasDetails, summary, detailsJson}]` |

Pages are served with `x-content-type-options: nosniff`, `referrer-policy:
no-referrer`, and a `default-src 'none'; style-src 'unsafe-inline'` CSP: a
designed template may inline styles but must not load scripts.

`GET /console/oauth/authorize` is the daemon browser-login entry; it renders no
page of its own (302 to GitLab, or `error.html` with `redirect_not_allowed` /
`invalid_request` / `invalid_state` / `invalid_code_challenge`). The daemon
callback branch of `/console/oauth/callback` likewise ends in a 302, not a page.

### GitLab mapping (PLAN §3.1, §5.2)

| Hub | GitLab |
|---|---|
| `user.id` | `String(user.id)`; email falls back to `public_email`, then `<username>@<gitlab-host>` |
| personal workspace | `u<gitlabId>`, `"<name>'s workspace"`, role `owner` |
| team workspace | `g<groupId>`, `workspaceName = full_name`, `workspaceIconKey = avatar_url`; every visible subgroup is included by default. `GITLAB_WORKSPACE_GROUP_MODE=top-level` restricts the directory to top-level groups, while `in-use-subgroups` includes only subgroups used through Design Loom (recorded in `adopted_groups`) |
| `workspaceMemberId` | `m_<sha256(userId:workspaceId)[:24]>` (stable directory/member identity) |
| role | access_level 50 -> `owner`, 40 -> `admin`, >= `GITLAB_MIN_ACCESS_LEVEL` (20) -> `member`, below -> no row |
| `lifecycleState` | `marked_for_deletion_on` -> `deleting`, `archived` -> `locked`, else `active` |

Directory diffs on refresh emit `workspace-directory-changed`
(`created|updated|membership-added|membership-updated|membership-removed`) to
the user's streams and `workspace-context-changed` +
`workspace-members-changed{memberId, memberChange}` to the workspace. A
removal additionally sends `access-revoked{reason:"workspace_membership_removed"}`
to the removed user's streams of that workspace and closes them. Outbox rows
are written in the same store transaction as the mutation.

## Environment variables

Read by the hub server:

| Variable | Meaning |
|---|---|
| `GITLAB_URL` | GitLab origin, e.g. `https://gitlab.example.com`. Together with the OAuth client configuration this enables Native Hub login and request-bound GitLab operations |
| `GITLAB_OAUTH_CLIENT_ID` | OAuth application id (Device Authorization Grant must be enabled on the application; GitLab 17.2+) |
| `GITLAB_OAUTH_CLIENT_SECRET` | optional; omit for a public (confidential = false) application |
| `GITLAB_PAGES_URL` | optional GitLab Pages origin (e.g. `https://pages.gitlab.example.com`), reported to daemons on `GET /api/v1/me` → `gitlab.pagesUrl`. Unset = daemons ask GitLab per project (F14). OAuth grants require `read_user api write_repository`; an insufficient grant is blocked on GitLab-dependent routes and can be replaced from Account & keys / `od auth gitlab reconsent` |
| `GITLAB_MIN_ACCESS_LEVEL` | minimum access level that yields a workspace row (default `20`, Reporter) |
| `GITLAB_WORKSPACE_GROUP_MODE` | `include-subgroups` (default), `top-level`, or `in-use-subgroups` (top-level groups plus only the subgroups used through OD: picked with "Use an existing group", created as a subgroup, or already holding hub content) |
| `HUB_PUBLIC_URL` | origin written into `config.json.apiUrl`; defaults to the request `Host` (honours `x-forwarded-proto/host`) |
| `TOKEN_ENC_KEY` | base64 of 32 random bytes (`openssl rand -base64 32`); AES-256-GCM key that encrypts GitLab tokens **and user secrets** at rest. Unset = process-lifetime key: every restart forces re-login and makes every stored secret `unavailable` |
| `TOKEN_ENC_KEYS_PREVIOUS` | Comma-separated base64 32-byte keys retired from TOKEN_ENC_KEY that still decrypt existing rows. Rotation only; requires TOKEN_ENC_KEY. New writes always use TOKEN_ENC_KEY; a duplicate of the current key is ignored. Logged at startup as key ids only |
| `HUB_REQUIRE_TOKEN_ENC_KEY` | `1`/`0`. Refuse to start without TOKEN_ENC_KEY. Default `1` when NODE_ENV=production. Set `0` only for throwaway trials |
| `CONTROL_KEY_TTL_DAYS` | sliding lifetime of `odc_`/`odr_` keys (default `30`); every authenticated request extends it |
| `BLOB_DIR` | root of the content-addressed blob store (takes precedence over `--blob-dir`). Configure it explicitly for deployment; its temporary writes and final blobs must be on the same filesystem for atomic rename. Back it up together with the SQLite file; see the [deployment guide](../../docs/deployment/multi-user.md) |
| `OD_HUB_DATA_DIR` | parent directory for hub-owned data when `BLOB_DIR` is not set |
| `OD_HUB_PORT` / `OD_HUB_HOST` | listen defaults (`18790`, `127.0.0.1`) |
| `PRESENCE_TTL_MS` | presence lease lifetime (default `30000`, matching the daemon's local tracker). Lower it only for conformance runs |
| `HUB_CONSOLE_URL` | browser-facing origin used for GitLab OAuth callback URLs (`<origin>/console/oauth/callback`); falls back to `HUB_PUBLIC_URL`, then the request origin. Register it as a redirect URI on the GitLab application and use HTTPS in production (the OAuth cookie is `Secure` then) |
| `HUB_GITLAB_LEASE_RATE` | F14b: `<perMin>,<burst>,<forcedPer5Min>` budgets for `GITLAB_ACCESS_TOKEN` leases per user (default `60,10,5`). Three positive integers; `0` or a missing field refuses to start — the limiter cannot be disabled |
| `HUB_GITLAB_GROUPS_CACHE_MS` | F14b: reuse window for `GET /me/gitlab/groups` per (user, floor) (default `30000`) |
| `HUB_ADMIN_USERS` | comma-separated hub user ids (GitLab users: `String(gitlabId)`; dev seed: `u1`) that are hub operators (F13d). Only they may open `/console/admin/audit` and get `visibility: all` from `GET /api/v1/admin/audit` — every user's audit rows including secret metadata (names, tails, purposes; never values). Empty (default): every admin console surface is `403 admin_required` and HTTP export keeps its workspace-scoped behaviour. Re-read from config on every request; revoke by removing the id and restarting, or by rotating `TOKEN_ENC_KEY` (the console cookie no longer opens). Separate from the daemon's `OD_ADMIN_USERS` |
| `HUB_ALLOWED_DAEMON_REDIRECTS` | comma-separated exact origins (`scheme://host[:port]`, no wildcards, no paths) a daemon may use as `redirect_uri` on `/console/oauth/authorize`; `https` required except loopback hosts (`localhost`, `127.0.0.1`, `[::1]`). Empty (default) disables daemon browser login (`403 redirect_not_allowed`); a malformed entry fails the boot. Logged once at startup as enabled-for-N-origins or disabled |
| `HUB_ALLOW_INSECURE_DAEMON_REDIRECTS` | `1` also accepts plain-http entries in `HUB_ALLOWED_DAEMON_REDIRECTS` whose host is a private IPv4 literal (10/8, 172.16/12, 192.168/16, 169.254/16). Intranet trials without TLS only — the one-time login code crosses that LAN unencrypted; a startup WARNING is printed. Public hosts and DNS names stay https-only |

Native daemon wiring uses `OD_HUB_URL` and the authenticated user's existing
Hub session. It must not borrow one global operator credential for every user.
The daemon's UI/`od` CLI consume the same daemon endpoints; see the current
[self-host delivery document](../../specs/current/design-loom-selfhost-refactor.md)
for integration and deployment acceptance.

## Server flags

```
od-hub start [--port <n>] [--host <addr>] [--sqlite <path>] [--blob-dir <dir>]
             [--seed-dev [--control-key <odc_...>]] [--seed <file.json>]
od-hub admin rewrap --sqlite <path> [--from <keyId>]... [--to current] [--batch <1..1000>] [--dry-run] [--json]
```

| Flag | Meaning |
|---|---|
| `--port` / `OD_HUB_PORT` | listen port (default 18790) |
| `--host` / `OD_HUB_HOST` | bind address (default 127.0.0.1) |
| `--sqlite <path>` | persist to a better-sqlite3 file instead of memory. A missing or empty database is initialized with schema epoch 2; any non-empty database without that marker, or with another epoch, is refused before migrations run |
| `--blob-dir <dir>` | root of the content-addressed blob store. Defaults to `<dir of --sqlite>/blobs` when `--sqlite` is given (the SQLite file and its blobs back up together), else the `BLOB_DIR` env default. `BLOB_DIR`, when set, always wins over the flag |
| `--seed-dev` | create user `u1`, personal workspace `u1`, team workspace `g1`, and one control key. Idempotent: pass it on every start of a `--sqlite` hub. The seeded user holds no GitLab grant: the key authenticates (`/api/v1/me`, `/api/v1/capabilities`), but every GitLab-backed or workspace-scoped route (directory, collab, resources, audit export, review events, groups) answers `428 gitlab_scope_upgrade_required` until the user signs in through GitLab with `api` + `write_repository` |
| `--control-key <key>` | plaintext key for `--seed-dev`; must be `odc_` + at least 8 url-safe chars. Without it a random `odc_` key is minted and printed once on stdout (sha256 only is stored) |
| `--seed <file.json>` | explicit `{users, workspaces}` for the memory store |

There is no default control key: a hub started without `--seed-dev`/`--seed`
rejects every bearer.

`od-hub admin rewrap` (F13d) reads `TOKEN_ENC_KEY` / `TOKEN_ENC_KEYS_PREVIOUS`
from the environment like `start`, opens `--sqlite` directly (safe beside a live
hub: WAL, `busy_timeout`, per-row CAS) and exits `0` done / `3` rows remain /
`1` refused / `2` usage — see "Key rotation (F13d)" above. `--sqlite` must
name an existing file (a missing path is exit `2`; the command never creates a
database), and that file must carry the current epoch-2 marker; rewrap cannot be
used to adopt or convert a retired Hub database. In the Hub image, invoke `node tools/od-hub/dist/index.mjs`
through `kubectl -n design-loom exec statefulset/design-loom-hub --`, followed
by `admin rewrap --sqlite <existing-sqlite-file> [...]`. Use the deployed Hub's
existing SQLite configuration; no key value belongs in argv. From a checkout,
use `pnpm tools-od-hub admin rewrap ...`.

## Local Hub checks

```bash
pnpm --filter @open-design/tools-od-hub build
pnpm tools-od-hub start --port 18790 \
  --seed-dev --control-key odc_dev_local_control_key
curl http://127.0.0.1:18790/api/v1/capabilities
curl -H 'authorization: Bearer odc_dev_local_control_key' \
  http://127.0.0.1:18790/api/v1/me
# Workspace routes need a GitLab grant; the seed key gets
# 428 {"error":"gitlab_scope_upgrade_required"} here.
curl -N -H 'authorization: Bearer odc_dev_local_control_key' \
  -H 'x-design-loom-workspace-id: g1' \
  http://127.0.0.1:18790/api/v1/collab/events
```

The seed uses the throwaway in-memory store and proves the bearer path only;
exercising collaboration needs a hub with GitLab configured and a GitLab login. Production users sign in through
the operator's GitLab OAuth application. The application needs `read_user`,
`api` and `write_repository` for supported GitLab workflows, plus the Hub
console callback URI for browser login. Daemon-managed data paths follow the
root [AGENTS.md](../../AGENTS.md#daemon-data-directory-contract).

## Deployment

Production deployment uses the Kubernetes manifests in `deploy/k8s/` and the
[multi-user deployment guide](../../docs/deployment/multi-user.md).
The [Hub image recipe](../../deploy/od-hub/README.md) packages `dist/`,
`migrations/`, `templates/` and production `better-sqlite3`. The GitLab `main`
[image pipeline](../../deploy/ci/README.md) builds daemon, Hub and agent images
under `registry.example.test/ci`; deployment uses the three digests
from the same successful pipeline. The Hub has one SQLite writer. The current
deployment is a pre-launch hard cut: it starts on the empty `hub-data-v2`
volume, and never opens, upgrades or copies the retired Hub database. The old
image and old volume remain paired only as an offline rollback unit. Current
epoch-2 configuration and backups follow the deployment guide. Pointing a daemon or a
packaged Design Loom at a deployed hub is documented in
[`docs/deployment/self-hosted-hub.md`](../../docs/deployment/self-hosted-hub.md).
`deploy/tests/od-hub-deploy.test.ts` pins the deployment files to this
package's source-level image contract
(`node --test deploy/tests/od-hub-deploy.test.ts`). Image construction belongs
to GitLab CI; Docker Engine and Compose are not service runtime modes.

## Verify

```bash
pnpm --filter @open-design/tools-od-hub typecheck
pnpm --filter @open-design/tools-od-hub test
pnpm --filter @open-design/tools-od-hub build
pnpm --filter @open-design/tools-od-hub smoke
```

The package tests exercise the Native Hub HTTP contract, GitLab authority,
direct member writes, directory refresh, SSE recovery and resources.
