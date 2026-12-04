# F14b — hub GitLab token lease + workspace settings

Tournament slice (F14 initiative `../f14-gitlab-native-projects.md` §2.2, §3.1, §4.1, §5.8, §6, §7 row F14b; invariant G5; decisions D2/D3/D5/D10; red-spec theme T5). Synthesis of `design-trust-path.md` (base, 8.4) and `design-minimal-hub.md` (six grafts) per `judge.md`. Baseline `feat/selfhosted-hub` @ `155c50ddbb`. Depends on F14a (landed: `oauth_grants.scope`, `/me.gitlab`, `requireGitLabScope` 428 gate in `apps/daemon/src/auth/gitlab-scope.ts`, migration `0010_gitlab_scope.sql`). **This slice's migration is `0011`.**

Vocabulary: "reveal" = the existing `POST /api/v1/me/secrets/reveal`; "lease" = one reveal of the pseudo-secret `GITLAB_ACCESS_TOKEN`; "policy" = workspace merge policy. Hub + daemon passthrough + web + CLI + fake hub land in one PR. No git operation, no clone, no daemon token holder — that is F14c.

---

## 1. Goal & invariants

The hub hands a daemon acting for user U that user's GitLab OAuth access token through the *existing*, audited, `odr_`-only reveal path, widened by exactly one enum member (`kind:'gitlab'`) and one fixed name. Refresh stays hub-only under the existing per-user lock; a stolen runtime key gains nothing beyond the token it could already obtain indirectly, and its use is bounded, attributable and revocable. Workspace owners/admins set a per-team publishing policy that F14d will enforce.

| # | Invariant | Enforced where | Red spec |
|---|---|---|---|
| **L1 One path, unchanged gates** | `GITLAB_ACCESS_TOKEN` is served only by the reveal route. `runtimeKeyOr403` (`http.ts:600`; `odc_` → 403 + `reveal_denied{control_key}`), `daemonInstanceId` required, 4 KiB body — all unchanged. | `secret-names.ts`, `user-secrets-service.ts` | T5-a |
| **L2 Purpose is a claim, not authorization** | `operation/projectId/ref` are recorded in the `secret_read` row, never consulted to decide whether the token is returned. Authorization is GitLab's; narrowing is the daemon's (F14c). | `reveal()` | T5-b |
| **L3 Scope is consulted for leases** | The hub returns `unavailable/scope_insufficient` when the current grant lacks the required GitLab scopes. A lease cannot hand a read-only token to a write path; the client must complete the current reauthorization flow. | `gitlab-token-lease.ts` | T5-c |
| **L4 Never exportable into agent env** | `GITLAB_ACCESS_TOKEN` joins `FIXED_SECRET_NAMES` but **never** `CREDENTIAL_ENV_NAMES` (that set feeds `run-credentials.ts:423` `localSecrets`, `app-config.ts:269` hub reveal names and `od config set-credential`). New pure export `HUB_ONLY_REVEAL_NAMES = ['GITLAB_ACCESS_TOKEN']`; guard "gitlab token never in agent env". | `packages/contracts`, `scripts/guard.ts` | T5-m, T5-n |
| **L5 One refresh under lock, then revoke** | `rejectedTokenTail === tailOf(current)` → one `handleRejectedToken` (`auth-service.ts:522`) under `refreshLocks`; GitLab rejects the refresh → `revokeUserSession` (`:582`) → 401. No second retry anywhere; no daemon-side refresh (D3). | `auth-service.ts` | T5-e |
| **L6 Bounded abuse** | Per-user: 60 leases/60 s sliding + burst 10/2 s; forced refreshes 5/5 min. Exceeded → **429** always (never a token the caller already reported rejected). Limits are overridable in number only, never disabled. Denials audit once per user per minute. | `gitlab-lease-limiter.ts` | T5-g |
| **L7 Value-free audit** | `secret_read.details` carries a 4-char tail, `operation`, `projectId`, `ref`, `expiresAt`, `refreshed`, `rejectedTail` — never the token, never the refresh token. | `reveal()` | T5-b |
| **L8 TTL is GitLab's** | `expiresAt` = `oauth_grants.access_expires_at` on the wire (~2 h). No hub clamp; the daemon caches nothing beyond one closure (F14c enforces). | route | T5-b |
| **S1 Policy writes are owner/admin or operator, CAS, audited** | PUT is `odc_`-only, role ∈ {owner, admin} ∪ `HUB_ADMIN_USERS`; member → 403 `workspace_forbidden`; stale `revision` → 409; every write audits `workspace_settings_put` in-transaction. | `workspace-settings-service.ts` | T5-i |
| **S2 Personal namespace is fixed** | `u<gitlabId>` workspaces answer `direct_merge`, `revision:0`, store nothing; PUT → 409 `personal_workspace_fixed_policy`. | service | T5-i |
| **S3 Hub is not a REST proxy** | The only hub-proxied GitLab call remains `listGroups` (+ `getGroupMember`), floor-clamped ≥ 30, cached 30 s. | `directory-service.ts` | T5-j |

Residual risk (accept; add to `docs/deployment/multi-user.md`): a stolen Native
Hub user runtime credential can lease that user's full-`api` token until the
credential is revoked. Compensating controls: per-lease `secret_read` with
`keyId/operation/projectId/ref`, rate + refresh budgets, account key revocation
cutting the trail, and F14c runtime-key rotation on
`destroy(user,'revoked')`.

---

## 2. Data model & migration `0011_workspace_settings.sql`

```sql
-- od-hub schema v11 (F14b): per-workspace publishing policy. No row = requires_approval for team
-- workspaces; personal workspaces never have a row (direct_merge implied, PUT refused).
CREATE TABLE IF NOT EXISTS workspace_settings (
  workspace_id       TEXT PRIMARY KEY REFERENCES workspaces(id),
  merge_policy       TEXT NOT NULL CHECK (merge_policy IN ('direct_merge','requires_approval')),
  required_approvals INTEGER NOT NULL DEFAULT 1 CHECK (required_approvals BETWEEN 1 AND 10),
  revision           INTEGER NOT NULL CHECK (revision >= 1),
  updated_by         TEXT NOT NULL REFERENCES users(id),
  updated_at         TEXT NOT NULL
);
```

- No `ON DELETE CASCADE`: `workspaces` rows are never hard-deleted (matches `0010` style).
- Enum is `direct_merge | requires_approval` (brief's names; the initiative's `direct` is superseded and accepted only as a CLI input alias).
- **Deliberately not added**: a lease table (limiter is in-memory; `secret_read` rows are the durable lease record), `oauth_grants.last_forced_refresh_at` (lock serialises), `comments.ref` (F14e).
- Store (`store.ts`, `sqlite-store.ts`, `memory-store.ts`): `WorkspaceSettingsRow { workspaceId; mergePolicy; requiredApprovals; revision; updatedBy; updatedAt }`, `getWorkspaceSettings(id)`, `putWorkspaceSettings(input, expectedRevision, now, effects)` → `{kind:'ok',row} | {kind:'conflict',revision}`. CAS copied from `putUserSettings` (`sqlite-store.ts:1313`): `expectedRevision 0` = INSERT rev 1 (conflict if row exists); `n>0` = `UPDATE … WHERE revision=n` → `n+1`; `effects(row)` (audit + outbox) commits in the same `immediate()` transaction; nothing written on conflict.
- `README.md` schema table gains v11; `dev-seed.ts` untouched.

---

## 3. Token lease

### 3.1 Grammar (`tools/od-hub/src/server/secret-names.ts`)

- `FIXED_SECRET_NAMES = ['ANTHROPIC_API_KEY','ANTHROPIC_AUTH_TOKEN','CODEX_API_KEY','GITLAB_ACCESS_TOKEN','OPENAI_API_KEY']` (sorted invariant tested). `REVEAL_PURPOSE_KINDS += 'gitlab'`. `GITLAB_OPERATIONS = ['clone','fetch','push','publish','approve','merge','resolve','tag','pages','api']`.
- `RevealPurpose` gains `operation?`, `projectId?`, `ref?`, `rejectedTokenTail?`. `parseRevealBody` (all failures `400 invalid_request`, unknown keys dropped):
  - `kind==='gitlab'` requires `operation ∈ GITLAB_OPERATIONS`; the four fields under any other kind → invalid (kind-scoped so the audit filter stays clean).
  - `projectId`: `/^[A-Za-z0-9._-]{1,128}$/` (OD project id, not GitLab numeric id).
  - `ref`: `/^[\x21-\x7e]{1,256}$/`, no `..`, no leading `-`; stored verbatim in audit, never interpreted.
  - `rejectedTokenTail`: `/^[A-Za-z0-9_-]{4}$/` exactly.
  - `kind:'gitlab'` ⇔ `GITLAB_ACCESS_TOKEN ∈ names`; either without the other → invalid. Names may otherwise mix user secrets with the pseudo-name.
- `PUT/DELETE /api/v1/me/secrets/GITLAB_ACCESS_TOKEN` → `400 reserved_secret_name` (checked after `isSecretName`, before body read; body drained). The catalog on `/me/settings` may list the name; the value can never be stored.

### 3.2 Resolution (`user-secrets-service.ts` → new `gitlab-token-lease.ts`)

`UserSecretsService.reveal` (`:143`) keeps its contract (exactly one `secret_read` row per 200, after per-name soft failures, before `json()`). It gains an injected `leases: GitLabTokenLeaseService | null`; for `GITLAB_ACCESS_TOKEN` it calls `leases.lease(principal, purpose)` instead of `store.getUserSecrets`. The lease service is the **only** module that calls `AuthService.ensureGitLabAccess` / `handleRejectedToken` on behalf of a reveal.

```
lease(principal, purpose) →
  { kind:'ok', token, expiresAt, tail, refreshed: false|'expiry'|'forced', rejectedTail?: 'matched'|'stale' }
| { kind:'unavailable', reason:'no_grant' | 'scope_insufficient' }
| throws GitLabSessionRevokedError (→401) | GitLabUnavailableError (→503) | LeaseRateLimited (→429)
```

| Grant state (`store.getOAuthGrant`) | Result |
|---|---|
| no row (dev-seed) | `unavailable`, `reasons.GITLAB_ACCESS_TOKEN='no_grant'`, status 200, one `secret_read` row. Never 401 — not a revoked session. |
| row, `scopeSufficient(grant.scope)===false` | `unavailable`, reason `scope_insufficient`, 200 (L3). Daemon maps to `GITLAB_SCOPE_UPGRADE_REQUIRED` 428. One rule for every operation — no per-op scope matrix. |
| row fresh (`accessExpiresAt − 30 s > now`) | `ensureGitLabAccess` decrypts; `expiresAt = grant.accessExpiresAt`; `refreshed:false`. |
| row stale | `ensureGitLabAccess` → `lockedRefresh(force:false)` (`:512`); concurrent leases share the in-flight promise (`:529`); `refreshed:'expiry'`. |
| `rejectedTokenTail === tailOf(current)` and forced budget OK | `handleRejectedToken(user, current)` → `lockedRefresh({force:true, unless:current})`; if another lease already rotated, no GitLab call. `refreshed:'forced'`, `rejectedTail:'matched'`. |
| `rejectedTokenTail === tailOf(current)` and forced budget exceeded | **429 `rate_limited`** with `Retry-After` (judge T1: never return a token the caller has just reported rejected — that would turn a throttle into a false `GITLAB_SESSION_REVOKED` teardown). |
| `rejectedTokenTail !== tailOf(current)` | **No refresh**; return current token; `rejectedTail:'stale'`. Closes "spam tails to burn refresh tokens": a 4-char tail is unknown without holding the token. |
| refresh rejected by GitLab (`isRefreshRejected`, `:568`) | `revokeUserSession` (all keys revoked, grant deleted, `session_revoked{trigger:'lease'}`) → **401** (same mapping as `gitlabAccessOr401`, `http.ts:543`). Daemon's existing `onUserInvalidated` path fires. |
| GitLab unreachable | `GitLabUnavailableError` → **503**; keys and grant intact; log line only. |
| cipher cannot open the grant (key rotated) | already `revokeUserSession` + revoked error (`:506`) → 401. Deliberate asymmetry with `user_secrets` (soft `unavailable`): a grant that cannot be decrypted has lost its refresh token too. Documented in the route comment. |

State machine (per user, under `refreshLocks`):

```
FRESH ─(tail==current)─▶ FORCED_REFRESH ─ok─▶ FRESH(new tail)   ─rejected─▶ REVOKED (401 forever)
FRESH ─(tail!=current)─▶ FRESH (no call, 'stale')
FRESH ─(expiry)─▶ REFRESH ─ok─▶ FRESH ; ─rejected─▶ REVOKED ; ─unreachable─▶ FRESH (503)
```

F14c gets exactly one re-reveal: GitLab 401 → reveal with tail → GitLab 401 again → `GITLAB_SESSION_REVOKED` without a third reveal (fake hub asserts ≤ 2 leases per operation).

### 3.3 Response shape

`RevealResult.expiresAt?: Record<string,string>` — present only when `GITLAB_ACCESS_TOKEN` was revealed; **absent** (not `null`) otherwise so F11 clients parse unchanged. Value is the grant's `accessExpiresAt` ISO string. The daemon uses it only to refuse to *start* a long operation with < 60 s left and lease first — never to hold.

### 3.4 Rate limit (`tools/od-hub/src/server/gitlab-lease-limiter.ts`, new, pure, injected `now()`)

- Predicate `purpose.kind==='gitlab'`; key `principal.user.id` (not key id — two runtime keys for U share one budget; not IP).
- `GITLAB_LEASE_LIMIT_PER_MIN = 60` (sliding 60 s), `GITLAB_LEASE_BURST = 10` per `GITLAB_LEASE_BURST_WINDOW_MS = 2000`, `GITLAB_FORCED_REFRESH_LIMIT = 5` per 5 min. Env `HUB_GITLAB_LEASE_RATE=<perMin>,<burst>,<forcedPer5Min>` overrides numbers (each ≥ 1); **`0` or absent field is rejected at config parse — the limiter can never be off** (judge M2).
- `take(userId, { forced })` → `{ ok:true } | { ok:false, retryAfterSec, firstDenial }`. `firstDenial` is true once per user per 60 s and gates the single `reveal_denied{reason:'rate_limited', keyId, retryAfterSec}` audit row (judge graft 5; L6).
- Ordering in the route: `runtimeKeyOr403` → `parseRevealBody` → limiter → store/GitLab. A bad body is 400, not 429. Exceeded → **429 `{ error:'rate_limited', retryAfterSec }`** + `Retry-After` header.
- In-memory, per process; restart resets (safe direction). No SQLite column.

### 3.5 Audit rows

`secret_read.details` for a lease (same action; no new action):

```
{ names:['GITLAB_ACCESS_TOKEN'], tails:{ GITLAB_ACCESS_TOKEN:<4> }, unavailable:[], reasons:{},
  purpose:'gitlab', operation, projectId?, ref?, daemonInstanceId, keyId,
  expiresAt, refreshed: false|'expiry'|'forced', rejectedTail?: 'matched'|'stale' }
```

Test asserts `JSON.stringify(details)` contains no 8+-char substring of the access or refresh token. `session_revoked` gains `details.trigger:'lease'` when triggered from a lease. `reveal_denied` gains `reason:'rate_limited'`. F13d console filter list (`http.ts:300`) unchanged (`secret_read`, `reveal_denied` already listed). README "Audit actions" bullets updated.

### 3.6 What a stolen `odr_` can / cannot do

Can: lease U's token with any enum `operation` and any `projectId/ref` claim; use it for ~2 h as U on GitLab; re-lease within budget. Cannot: refresh (refresh token never leaves the hub); lease for V; exceed 60/min, 10/2 s, 5 forced/5 min; revoke or extend anything (`odc_` needed); escape audit (every lease row carries `keyId`, so `DELETE /me/keys/:id` cuts it and names the key); make the hub call GitLab REST for it (D5).

---

## 4. Workspace settings API + merge policy

### 4.1 Service (`workspace-settings-service.ts`, new)

- `effectiveSettings(workspace, row)`: personal (`workspace.gitlabKind==='personal'`, `directory-service.ts:35`) → `{ mergePolicy:'direct_merge', requiredApprovals:0, revision:0, source:'personal' }`; team no row → `{ 'requires_approval', 1, 0, source:'default' }`; row → row + `source:'stored'`.
- `validatePut(body)`: `mergePolicy` ∈ enum (`400 invalid_merge_policy`); `requiredApprovals` integer 1..10, required for `requires_approval`, must be absent or 0 for `direct_merge` (stored as 1, reported as 0) (`400 invalid_required_approvals`); `revision` safe integer ≥ 0 (`400 invalid_revision`).
- Authorization predicate `canEdit`: an **active member** whose role ∈ {owner, admin} (`roleForAccessLevel`, GitLab 50/40) **or** an active member listed in `config.adminUserIds` (`HUB_ADMIN_USERS`). The operator override is intentional (F13d surface; a team whose Owner left GitLab must not be locked) but it is scoped to `canEdit` only: it widens what an active member may do, it never substitutes for membership. A hub operator who is not an active member of the workspace is 403 `workspace_forbidden` on GET and PUT alike; `viaHubAdmin:true` in the audit row marks a write by an active member who passed `manage` only through the override.
- Audit `workspace_settings_put`: `{ actorUserId, workspaceId, target: workspaceId, details:{ mergePolicy, requiredApprovals, revision, previous:{mergePolicy,requiredApprovals}|null, viaHubAdmin:boolean } }`, applied inside the CAS transaction.
- Outbox event `workspace-settings-changed { workspaceId, revision }` on topic `directory`, same transaction (judge graft 4). Because the relay writes every `directory` row under the SSE event name `workspace-directory-changed`, the frame is a second `type` variant of that event: `packages/contracts/src/sse/collab.ts` carries `WorkspaceSettingsChangedSsePayload` and the daemon's `parseHubWorkspaceDirectoryEvent` accepts `{ type:'workspace-settings-changed', workspaceId, revision, at? }` and routes it to the optional `onWorkspaceSettingsEvent` hook (no `invalid-payload` drop, no directory refresh). F14d daemons invalidate on it; nothing consumes the value now.

### 4.2 Shared gate (`http.ts`)

Extract `workspaceMemberOr403(ctx, { manage })` as the shared Native Hub workspace mutation gate: `WORKSPACE_ID_PATTERN` → 404 `workspace_not_found`; `gitlabAccessOr401`; `directory.ensureFresh` (revoked → 401; GitLab 5xx / transport failure → 503 `gitlab_unavailable`); `getWorkspace` + active `getMembership` else 403 `workspace_forbidden` — **for every caller, hub operators included**. `manage:true` adds the `canEdit` predicate; failure is the same 403 code (a member learns nothing). The direct `/members` route and workspace settings route both use it. Path param wins over `X-Workspace-Id`; mismatch → 400.

### 4.3 Routes

| Route | Key | Gate | Answer |
|---|---|---|---|
| `GET /api/v1/workspaces/:id/settings` | `odc_` or `odr_` | `workspaceMemberOr403(ctx,{manage:false})` | `200 { mergePolicy, requiredApprovals, revision, updatedAt, updatedBy, source, canEdit }` |
| `PUT /api/v1/workspaces/:id/settings` | **`odc_` only** (`controlKeyOr403`, drain body) | `workspaceMemberOr403(ctx,{manage:true})` | `200 { revision, updatedAt }`; `409 { error:'resource_version_conflict', revision }`; `409 personal_workspace_fixed_policy`; `403 workspace_forbidden`; `400 …` |

Body drain rules follow `PUT /me/settings` (`http.ts:851`). GitLab is contacted only through `ensureFresh` (GitLab down → 503, acceptable).

---

## 5. Groups API — `GET /api/v1/me/gitlab/groups`

- Auth `odc_` or `odr_`; `gitlabAccessOr401`; `null` token (dev-seed) → `200 { items:[], personal }`.
- Query `minAccessLevel` **clamped to `max(30, config.gitlabMinAccessLevel)`** (no enumeration below Developer), `page` (≥1), `perPage` (≤100, default 100), `refresh=1` bypasses cache.
- New `directory.listEligibleGroups(user, token, { minAccessLevel })` factors the `listGroups` + per-group `getGroupMember` loop out of `desiredFromGitLab` (`directory-service.ts:144`) so both call one helper, honouring `workspaceGroupMode`.
- Answer: `{ personal: { workspaceId: personalWorkspaceId(user), fullPath: user.gitlabUsername, mergePolicy:'direct_merge' }, items: [{ id, fullPath, fullName, accessLevel, workspaceId: groupWorkspaceId(id), mergePolicy, requiredApprovals }], page, perPage, total }`, items sorted by `fullPath`; `mergePolicy` and `requiredApprovals` folded from `effectiveSettings` so the F14d picker (and `od auth gitlab groups`) is one call (judge graft 3).
- Cache per `(userId, minAccessLevel)`, **30 s** (`HUB_GITLAB_GROUPS_CACHE_MS`), ids/names only, invalidated by `directory.invalidate(userId)` (`directory-service.ts:87`, exists) and `session_revoked`.
- 401 mid-list → one `handleRejectedToken` via the existing `desiredWithRetry` pattern (`:140`), then 401. `GitLabUnavailableError` → 503. No audit row (non-secret read, like `/workspaces`).

---

## 6. Daemon passthrough

`apps/daemon/src/routes/workspace-settings.ts` (new; modelled on `routes/user-settings.ts` `withHubTarget` + `mapHubFailure`), registered in `server.ts` next to `registerUserSettingsRoutes`.

| Daemon route | Hub call | Gate | Notes |
|---|---|---|---|
| `GET /api/workspaces/:id/settings` | `hub.workspaceSettings(controlKey,id)` | `userPrincipalOr403` only — **no** scope gate, so an owner with an insufficient grant can still see the section before reauthorization | local mode → `404 NOT_AVAILABLE_IN_LOCAL_MODE` |
| `PUT /api/workspaces/:id/settings` | `hub.workspaceSettingsPut(controlKey,id,body)` | `userPrincipalOr403` + `requireGitLabScope` (428 with `reconsentPath`) | hub 409/403/409 → `WORKSPACE_SETTINGS_CONFLICT`, `WORKSPACE_MANAGE_REQUIRED`, `WORKSPACE_PERSONAL_FIXED_POLICY` |
| `GET /api/gitlab/groups` | `hub.gitlabGroups(controlKey,query)` | `userPrincipalOr403` + `requireGitLabScope` | never a token on either hop |

- `auth/hub-client.ts` gains the three methods; `HubRevealBody.purpose` gains the F14b fields **as types only** — no daemon caller uses `kind:'gitlab'` here (`token-lease.ts` is F14c). Hub 401 → cookie cleared (existing I7 path).
- `packages/contracts/src/api/workspace-settings.ts` (new): `WorkspaceMergePolicy`, `WorkspaceSettingsResponse`, `WorkspaceSettingsPutRequest`, `GitLabGroupsResponse`, `WORKSPACE_SETTINGS_PATH(id)`, `GITLAB_GROUPS_PATH`. `src/errors.ts`: the three codes above plus `GITLAB_LEASE_RATE_LIMITED` 429 (declared now for F14c/fake-hub agreement). `src/api/user-settings.ts`: `HUB_ONLY_REVEAL_NAMES`.
- `single-user-unchanged.test.ts` route inventory grows by 3; `/api/auth/me` stays byte-identical.

---

## 7. Web — Settings → Workspace

- `components/settings/workspace/WorkspaceSection.tsx` + `.module.css` + `MergePolicyControl.tsx`. `SettingsDialog.tsx`'s section union already had `'workspace'`; the Workspace **nav item** (removed earlier to keep the 8-item nav) is brought back on **multi-user daemons only**, with `settings.workspaceNavHint` ("Publishing policy") as its hint. The dialog renders ONE `SettingsWorkspaceSection` under that id: the policy block is nested inside it (`multiUser` prop) above the permission-gated console link, so a member without `canViewWorkspaceSettings` sees the policy block alone and an owner sees both in one section; the server `canEdit` decides the control state (personal → fixed copy, no control).
- Store `runtime/account/use-workspace-settings.ts`: `idle|loading|ready|saving|conflict|forbidden|needsConsent|unavailable|unreachable` per workspaceId, F12b `use-gitlab-access.ts` shape. `unavailable` (404: single-user daemon) is terminal; `unreachable` (status 0 / 5xx) re-fetches once stale like `ready`; `forbidden` re-fetches only when the workspace or the auth session identity changes. `providers/daemon.ts`: `fetchWorkspaceSettings`, `putWorkspaceSettings`, `fetchGitLabGroups`; 428 → `GitLabScopeRequiredError`.
- Control per §5.8: radio `Publishes directly` / `Needs [n] approval(s)` (stepper 1–10). Disabled with hint when `canEdit:false` (server truth, not re-derived from `canManageMembers`). Save → PUT with loaded `revision`; 409 → refetch + `AccountBanner variant="warning"` "Someone else changed this — review and save again" (no silent overwrite); 428 → reuse `GitLabAccessBlock` consent banner inline.
- Primitives from `@open-design/components` (`Button`, `StatusPill`, `AccountBanner`); CSS Module, no new global classes.
- Vocabulary (F14 §5.0): GitLab noun allowed only in the hint "Applied to projects created in this team on {gitlabHost}"; no `merge` in copy.
- i18n (`types.ts` first, then all 19 locales): `settings.workspace`, `settings.workspaceNavHint`, `settings.mergePolicyTitle`, `settings.mergePolicyDirect`, `settings.mergePolicyApproval`, `settings.mergePolicyApprovalsLabel`, `settings.mergePolicyReadOnly`, `settings.mergePolicyPersonal`, `settings.mergePolicyConflict`, `settings.mergePolicySaved`.
- Group picker UI (J1) is **not** built here; only the data route exists.

---

## 8. CLI (`apps/daemon/src/cli.ts`)

```
od workspace merge-policy get [<workspaceId>] [--json]
od workspace merge-policy set <direct_merge|requires_approval> [<workspaceId>] [--approvals <n>] [--force] [--json]
od auth gitlab groups [--min-access-level <n>] [--json]
```

- `runWorkspace` (`cli.ts:~7979`) gains area `merge-policy`; `<workspaceId>` defaults to the active workspace so the CLI matches the UI. Input aliases `direct` / `requires-approval` normalised.
- `set` = GET → PUT with fetched revision; 409 → exit 6 printing the live revision, unless `--force` retries once.
- `runAuth` gitlab block gains `groups` → `GET /api/gitlab/groups`; human output "Platform Design · publishes directly" / "· needs 1 approval". Human output never prints ids beyond `workspaceId`; vocabulary regex applies.
- Exit codes as `od auth gitlab status`: 0 ok, 1 forbidden, 2 local mode/usage, 3 scope consent needed (prints reconsent hint), 4 key rejected, 5 hub unavailable, 6 revision conflict. `--json` on every verb. Help text updated.

---

## 9. Fake hub parity (`e2e/lib/collab-hub-core`)

- `hub.ts` reveal handler: `REVEAL_PURPOSE_KINDS += 'gitlab'`; local `parseRevealBody` mirrors §3.1. `GITLAB_ACCESS_TOKEN` → `store.gitlabTokens.get(memberId)` (default `glpat-fake-<memberId>-<gen>`), `expiresAt` = now + 2 h; matching `rejectedTokenTail` bumps `<gen>` once; non-matching → current, `'stale'`; knobs `hardRejectGitLab(memberId)` → 401 + member keys revoked, `gitlabUnavailable` → 503, `setLeaseRateLimit(perMin, burst, forced)` with the same default numbers → 429. Legacy scope (`ClientIdentity.gitlab.scopeSufficient:false`) → `scope_insufficient`; no `gitlab` identity → `no_grant`. `PUT/DELETE` of the name → 400 `reserved_secret_name`. `requestLog.purpose` (`types.ts:176`) widened; `FakeHubControls.leasesFor(memberId)` returns purpose/operation/tail — never token values (asserted).
- `GET/PUT /api/v1/workspaces/:id/settings`: in-memory CAS map, role predicate from `ClientIdentity.role` or `options.adminMemberIds`, personal `u*` fixed, `odc_`-only PUT, outbox event.
- `GET /api/v1/me/gitlab/groups`: from `ClientIdentity.gitlab.groups[]` with floor clamp, `mergePolicy` folded, `personal` first.
- `conformance.ts` steps `http.reveal.gitlab.shape`, `http.reveal.gitlab.reserved-name`, `http.workspaces.settings.cas`, `http.me.gitlab.groups.floor` — run against fake **and** real hub via `conformance-cli.ts` so drift surfaces before F14c builds on the fake.

---

## 10. Red specs (write first; all red on baseline)

| Id | Layer | File | Asserts |
|---|---|---|---|
| T5-a | hub | `tools/od-hub/tests/gitlab-token-lease.test.ts` | `odc_` reveal → 403 `runtime_key_required` + `reveal_denied{control_key}`; missing `daemonInstanceId` → 400; `kind:'gitlab'` without/with bad `operation`, name under `kind:'run'`, `kind:'gitlab'` without the name → 400; `PUT/DELETE /me/secrets/GITLAB_ACCESS_TOKEN` → 400 `reserved_secret_name` |
| T5-b | hub | same | happy lease: token = fake GitLab's current access token, `expiresAt` = grant expiry, `unavailable:[]`; exactly one `secret_read` with `purpose:'gitlab', operation, projectId, ref, tails.<4>, refreshed:false`; details JSON contains no 8-char substring of access/refresh token; mixed names (user secret + pseudo-name) work; `expiresAt` key absent for a user-secret-only reveal |
| T5-c | hub | same | dev-seed → 200 `unavailable` `no_grant`; insufficient grant → `scope_insufficient`; both record one `secret_read` and revoke nothing |
| T5-d | hub | same | expired grant: 10 concurrent leases → exactly one `/oauth/token` call, all get the new token, `refreshed:'expiry'` |
| T5-e | hub | same | matching tail → one forced refresh, new token, `refreshed:'forced'`, `rejectedTail:'matched'`, ≤1 `/oauth/token` under 5 concurrent; stale tail → no call, `'stale'`; forced refresh rejected → 401, `revokeAllUserKeys`, `session_revoked{trigger:'lease'}`, both keys then 401 on `/me` |
| T5-f | hub | same | GitLab unreachable during refresh → 503, keys intact, no `session_revoked`; cipher swapped → 401 + revoke (asymmetry) |
| T5-g | hub | `tools/od-hub/tests/gitlab-lease-limiter.test.ts` (pure table) + HTTP in T5-a file | virtual clock: 61st lease/60 s → 429 + `Retry-After` + one `reveal_denied{rate_limited}`; 200 further denials add no rows; 11 in 2 s → 429; V unaffected; 6th forced refresh/5 min → **429**, no token, no `/oauth/token`; `kind:'run'` reveals unaffected; config `HUB_GITLAB_LEASE_RATE=0,…` rejected at startup |
| T5-h | hub | `tools/od-hub/tests/secret-names.test.ts` (extend) | catalog sorted; `parseRevealBody` table for the four fields; fields under non-gitlab kind → 400 |
| T5-i | hub | `tools/od-hub/tests/workspace-settings.test.ts` | team no row → GET `requires_approval/1/rev 0/source default/canEdit` per role; owner PUT `direct_merge` rev 0 → 200 rev 1 + audit `previous:null` + outbox `workspace-settings-changed`; admin PUT rev 1 → rev 2; member PUT → 403, no change; stale rev → 409 live revision; `odr_` PUT → 403 `control_key_required`; personal → GET fixed, PUT 409; `HUB_ADMIN_USERS` non-member → 403 on GET and PUT; `HUB_ADMIN_USERS` active plain member → GET `canEdit:true`, PUT 200 `viaHubAdmin:true`; GitLab 5xx during `ensureFresh` → 503 on GET and PUT; `requiredApprovals` 0/11/with `direct_merge` → 400; direct `/members` uses the same `workspaceMemberOr403` authority gate; sqlite 0011 applies on a 0010 snapshot |
| T5-j | hub | `tools/od-hub/tests/gitlab-groups.test.ts` | Maintainer g1 / Reporter g2 / Developer g3 → items `[g1,g3]`, `mergePolicy` folded, `personal` first; `minAccessLevel=10` clamped to 30 (fake records query); `odr_` allowed; dev-seed → `[]`; second call in 30 s → no GitLab call; `refresh=1` re-fetches; GitLab 401 → one forced refresh then success; insufficient scope requires reauthorization |
| T5-k | daemon | `apps/daemon/tests/routes/workspace-settings.test.ts` | local mode 404 ×3; service principal 403; insufficient scope → GET 200, PUT/groups 428 with `reconsentPath`; hub 409/403/409 → new codes; hub 401 → cookie cleared; bodies never carry `runtimeKey`; inventory +3 |
| T5-l | e2e | `e2e/tests/collab/workspace-settings-fake-hub.test.ts` | cookie owner sets policy via daemon → fake row + audit; member `canEdit:false`; `od workspace merge-policy set … --json` exit 0, then 6 on stale revision; `od auth gitlab groups --json` shape; conformance steps green vs fake and real hub |
| T5-m | e2e | `e2e/tests/collab/hub-secret-catalog-parity.test.ts` (edit) | `catalog.fixed = CREDENTIAL_ENV_NAMES ∪ HUB_ONLY_REVEAL_NAMES`; `GITLAB_ACCESS_TOKEN ∉ CREDENTIAL_ENV_NAMES` |
| T5-n | guard | `e2e/tests/scripts/guard.test.ts` | `GITLAB_ACCESS_TOKEN` literal in a file importing `agentCliEnvForAgent` or `stripCredentialEnv` fails "gitlab token never in agent env" |
| T5-w | web | `apps/web/tests/components/settings/WorkspaceSection.test.tsx` | owner: enabled radios, save PUTs loaded revision; member: disabled + hint; 409 → banner + refetch; 428 → consent block; personal → fixed copy; local mode renders nothing; i18n keys present in 19 locales |

Gates before ready: `pnpm guard`, `pnpm typecheck`, `pnpm --filter @open-design/od-hub test`, `--filter @open-design/daemon test`, `--filter @open-design/web test`, e2e collab set.

---

## 11. Implementation order

1. Contracts: `HUB_ONLY_REVEAL_NAMES`, `workspace-settings.ts`, error codes; guard line; parity test edit (T5-m, T5-n red → green).
2. Hub grammar: `secret-names.ts` + `reserved_secret_name` route branch (T5-a, T5-h).
3. Hub limiter (pure) + config parse (T5-g table).
4. Hub lease service + `reveal()` branch + route error mapping + audit details (T5-b…f, T5-g HTTP).
5. Migration 0011 + store + `workspace-settings-service.ts` + `workspaceMemberOr403` extraction + routes + outbox (T5-i).
6. Hub groups route + `listEligibleGroups` + cache (T5-j). README updates.
7. Fake hub parity + conformance steps (§9).
8. Daemon hub-client + passthrough routes (T5-k).
9. CLI verbs (T5-l).
10. Web section + i18n (T5-w).
11. `docs/deployment/multi-user.md` residual-risk paragraph; F14a doc footnote pointing at L3 (A2 amendment).

---

## 12. Out of scope (F14c+)

`withGitLabToken`, daemon `token-lease.ts`, askpass, any `git` argv, clones, `RunActor.gitlab`; J1 group picker UI; daemon consumption of `mergePolicy` (F14d); mirroring policy into GitLab project settings (F14d scaffold); `comments.ref` (F14e); persistent lease table; hub GitLab REST proxy beyond `listGroups` (D5); webhooks (D10); daemon runtime-key rotation on revoke (F14c).

---

## 13. Decisions

| # | Decision | Basis |
|---|---|---|
| B1 | Hub consults scope for `kind:'gitlab'` leases only (`scope_insufficient`); explicit amendment to F14a A2. | judge: 428 must not be a daemon-only fiction; legacy grants unchanged elsewhere |
| B2 | `rejectedTokenTail` compared to `tailOf(current)` before any refresh; stale → no call. | turns "anyone with `odr_` can spin `/oauth/token`" into "current-token holder, once" |
| B3 | Forced-refresh budget exceeded → 429, never a token already reported rejected. | judge T1 (false session teardown under flapping GitLab) |
| B4 | Three in-memory limits (60/min, 10/2 s, 5 forced/5 min); numbers overridable, never disabled; denial audit once/user/min via `firstDenial`. | judge M2, M3, graft 5; audit log must not be the DoS target |
| B5 | `GITLAB_ACCESS_TOKEN` ∈ `FIXED_SECRET_NAMES`, ∉ `CREDENTIAL_ENV_NAMES`; `HUB_ONLY_REVEAL_NAMES` split + guard. | judge M1 (fatal in minimal-hub): that set exports into agent env |
| B6 | `expiresAt` on the wire, absent for user secrets, no hub TTL clamp. | D20/maintainer F12; closure-only lifetime is F14c's job |
| B7 | Enum `direct_merge|requires_approval`, `required_approvals` 1..10, personal fixed with no row, no CASCADE. | brief's names; bounded count keeps D8 counting total; workspaces never hard-deleted |
| B8 | PUT `odc_`-only, owner/admin ∪ `HUB_ADMIN_USERS`; shared `workspaceMemberOr403` also gates direct group-member writes. | every hub mutation is control-key; F13d operator surface; judge graft 2 |
| B9 | Outbox `workspace-settings-changed` in the PUT transaction; `mergePolicy` folded into groups items. | judge grafts 3–4: F14d picker is one call, daemons can invalidate |
| B10 | Groups: `odr_` allowed, floor clamp ≥ 30, 30 s cache, invalidated via existing `directory.invalidate`. | D5 (only proxy kept); no enumeration below Developer |
| B11 | Daemon GET settings has no scope gate; PUT and groups do. | an owner with insufficient scope sees the setting before reauthorization; the first GitLab action asks |
| B12 | CLI `<workspaceId>` optional, defaults to active workspace; `set` exits 6 on conflict unless `--force`. | matches UI; judge correction |
| B13 | `reserved_secret_name` on PUT/DELETE of the pseudo-name. | judge graft 1: no dead stored value |
