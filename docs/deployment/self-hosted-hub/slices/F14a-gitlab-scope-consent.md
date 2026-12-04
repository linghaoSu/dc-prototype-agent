# F14a — GitLab OAuth scope growth + consent

Lightweight slice (one synthesis, one implementation, one review) of the F14 initiative (`../f14-gitlab-native-projects.md` §7 row F14a, §9.1, invariants G8 and G9). Baseline: `feat/selfhosted-hub` @ `8baed77ac6`. Hub + daemon + web + CLI land in one PR; no F14 feature consumes the wider scope yet — this slice only makes the scope *visible*, *consented* and *derivable*.

## 1. Goal & invariants

Logins ask GitLab for `read_user api write_repository`. The hub tells the daemon per user whether the grant is sufficient; an insufficient grant cannot use GitLab-dependent routes and must be replaced from Account & keys or the CLI. Every GitLab URL the daemon or web ever forms derives from what the hub reports; no `gitlab.com` literal survives in product source.

| # | Invariant | Enforced where | Red spec |
|---|---|---|---|
| **A1 Scope is a grant property, persisted verbatim** | `oauth_grants.scope` holds `GitLabTokenResponse.scope` from the *last* exchange (device, browser, reconsent, refresh). A refresh that returns no `scope` keeps the stored one. | `storeGrant(…, scope)`; migration 0010 | T9-a |
| **A2 Insufficient grants reauthorize** | `/me` reports the current grant so the UI can present consent. GitLab-dependent routes reject an insufficient grant and direct the user to the current reauthorization flow. | hub tests: insufficient grant → status 200, GitLab-dependent route 428 | T9-b |
| **A3 Sufficiency is one pure rule** | `scopeSufficient(scope)` ⇔ the token scopes contain `api` **and** `write_repository` (either directly or because `api` implies `write_repository` per GitLab semantics — we still require both to be *granted*, because that is what the OAuth app asks for and what the audit reads). Implemented once, hub-side, in `auth-service.ts`; the daemon and web trust `scopeSufficient` and never re-derive it from `scope[]`. | `scopeSufficient()` table test | T9-c |
| **A4 Reconsent reuses the browser code flow** | `POST /api/v1/auth/reconsent` returns an `authorizationUrl` on the hub (`/console/oauth/reconsent?…`) that runs the *existing* `/console/oauth/authorize → GitLab → /console/oauth/callback` machinery with a new cookie kind `'reconsent'`. The callback branch stores the grant (scope overwritten), mints **no** keys, and 302s to the daemon's `redirect_uri`. Existing `odc_`/`odr_` keys and the browser session survive. | `finishReconsent`; test asserts keys unchanged, `scope` rewritten | T9-d |
| **A5 Consent is never silent** | The daemon never triggers reconsent on its own; it surfaces `GITLAB_SCOPE_UPGRADE_REQUIRED` (428) and the web/CLI ask the user. Nothing outside F14 changes for a user who declines. | daemon route; web sheet has "Not now" | T9-e |
| **A6 URL derivation is total and hub-sourced** | `gitlabUrls({ gitlabUrl, pagesUrl })` in `packages/contracts/src/gitlab/urls.ts` is the only URL former; daemon/web read `gitlabUrl`/`pagesUrl` from the hub's `/me.gitlab`. The guard forbids the literal `gitlab.com` under `apps/daemon/src`, `apps/web/src`, `packages/contracts/src`, `tools/od-hub/src` (deploy docs, fixtures and tests are allowed). The one existing literal (`analytics/events/design-system-helpers.ts` host classifier) is rewritten to classify by *path shape*, not by a hard-coded SaaS host. | `scripts/guard.ts` "gitlab host literal" | T8 |
| **A7 Local mode is invariant** | Single-user daemons answer `/api/auth/me` byte-identically to today (no `gitlab` key), `GET /api/auth/gitlab` → `404 NOT_AVAILABLE_IN_LOCAL_MODE`, `od auth gitlab status` exits 2 with the same message `od auth login` uses. | `single-user-unchanged.test.ts` extended | T9-f |
| **A8 Nothing secret on the wire** | `/me.gitlab` carries `url, pagesUrl, id, username, scope[], scopeSufficient` only — never a token, never the refresh token's presence. The daemon copies the object field-by-field (never a spread) into `/api/auth/gitlab`. | explicit pick in `hub.ts` and `routes/auth.ts` | T9-g |

## 2. Hub (`tools/od-hub`)

### 2.1 Scope constants (`auth-service.ts`)

```ts
/** What device/browser/reconsent grants ask GitLab for. */
export const DEVICE_SCOPE = 'read_user api write_repository';
/** A grant is F14-ready when both granted scopes are present (order-independent). */
export function scopeSufficient(scope: string | null | undefined): boolean
export function parseScope(scope: string | null | undefined): string[]  // split on whitespace, dedupe, sorted
```

`startDevice` and `browserAuthorizationUrl` use `DEVICE_SCOPE`.

### 2.2 Store

- `UserRow.gitlabUsername: string | null`; `CreateUserInput.gitlabUsername?: string | null`. `upsertGitLabUser` passes `gitlabUser.username` so the display name refreshes at every login (F14 D7).
- `OAuthGrantRow.scope: string | null`. `putOAuthGrant` writes it; `getOAuthGrant` reads it. Memory and SQLite stores both.
- Migration `0010_gitlab_scope.sql`:

```sql
-- od-hub schema v10 (F14a): persist the granted OAuth scope and the GitLab username.
ALTER TABLE users ADD COLUMN gitlab_username TEXT;
ALTER TABLE oauth_grants ADD COLUMN scope TEXT;
```

  `workspace_settings` and `comments.ref` from the initiative's 0010 sketch are **not** in this slice (they belong to F14b/F14e and get their own migration numbers).

### 2.3 `storeGrant`

Signature grows a 5th argument `scope: string | undefined`. Device poll, browser login and reconsent pass `token.scope`. `refresh()` passes `token.scope ?? grant.scope ?? undefined` — a refresh response without `scope` keeps the stored value rather than nulling it.

### 2.4 `GET /api/v1/me` — new `gitlab` object

```ts
gitlab: {
  url: string;            // config.gitlabUrl (origin, no trailing slash)
  pagesUrl: string | null;// config.gitlabPagesUrl (GITLAB_PAGES_URL) or null
  id: number | null;      // users.gitlab_id
  username: string | null;// users.gitlab_username
  scope: string[];        // parseScope(grant.scope); [] when no grant (dev-seed)
  scopeSufficient: boolean;
}
```

Present only when `auth.enabled` (GitLab configured). The existing `user` object is untouched, so `hubUserFromMeBody` and every F10c consumer keep parsing. `grant` is read once via `store.getOAuthGrant` after `gitlabAccessOr401` already succeeded (no second refresh).

### 2.5 `POST /api/v1/auth/reconsent`

- Auth: `odc_` bearer only (`controlKeyOr403`). Body `{ redirect_uri: string }`. `redirect_uri` is validated with `isAllowedDaemonRedirect(config.allowedDaemonRedirects, …)` exactly like `/console/oauth/authorize` (403 `redirect_not_allowed`, 400 `invalid_request`).
- Answer `200 { authorizationUrl, scope: DEVICE_SCOPE.split(' ') }`. `authorizationUrl = <consoleOrigin>/console/oauth/reconsent?rc=<sealed>` where `rc` is a cipher-sealed, 10-minute one-shot payload `{ kind:'reconsent', userId, redirectUri, at }`. No store row; the same stateless-sealing pattern as the OAuth cookie.
- `GET /console/oauth/reconsent?rc=` opens the seal (400 on bad/expired), then calls `startGitLabAuthorization(ctx, { kind:'reconsent', userId, redirectUri })` — a new `OAuthCookiePayload` member. GitLab prompts for the wider scope.
- Callback branch `finishReconsent`: `completeBrowserLogin` already upserted the user and stored the grant; the branch **refuses** if the proven GitLab account is a different hub user than `session.userId` (403 `reconsent_account_mismatch`, grant of the *other* account is deleted again to undo the side-effect), audits `gitlab_reconsent { scope }`, and 302s to `redirectUri` with `?reconsent=ok`. No key minted, no cookie set beyond clearing the flow cookie.
- Audit action `gitlab_reconsent` joins the F13d console filter list only if that list is exhaustive (it is not — `action` is free text); nothing else to change.

### 2.6 Config

`GITLAB_PAGES_URL` → `HubConfig.gitlabPagesUrl: string | null` (origin, trailing slash stripped, must parse as `http(s)` URL). README env table row added. Not required; when unset the daemon will later ask GitLab (F14d).

### 2.7 Fake GitLab (`tests/helpers/fake-gitlab.ts`)

Accept `scope = read_user api write_repository` on `authorize_device`; echo the requested scope back in `issueTokens` (device flow remembers it per device code, authorization-code flow reads it from the `/oauth/authorize` query, refresh echoes the previous grant's scope). `issuedScopes` lists it for assertions.

## 3. Contracts (`packages/contracts`)

- `src/gitlab/urls.ts` (new, pure):

```ts
export interface GitLabUrlsInput { gitlabUrl: string; pagesUrl?: string | null }
export interface GitLabUrls {
  origin: string;
  api(path: string): string;                    // <origin>/api/v4/<path>
  oauth(path: string): string;                  // <origin>/oauth/<path>
  web(path: string): string;                    // <origin>/<path>
  cloneHttps(pathWithNamespace: string): string;// <origin>/<ns>.git
  mr(pathWithNamespace: string, iid: number): string;
  pages(pathWithNamespace: string, pathPrefix?: string | null): string | null; // null when no pagesUrl
}
export function gitlabUrls(input: GitLabUrlsInput): GitLabUrls
```

  Throws on a non-`http(s)` origin; strips trailing slashes; never string-concatenates a host. Exported from `src/index.ts`.
- `src/api/auth.ts`: `AuthGitLabAccess` (`url, pagesUrl, id, username, scope, scopeSufficient`), `AuthGitLabResponse = AuthGitLabAccess & { reconsentPath: '/api/auth/gitlab/reconsent' }`, `AuthGitLabReconsentResponse { authorizationUrl: string; scope: string[] }`, path constants `AUTH_GITLAB_PATH = '/api/auth/gitlab'`, `AUTH_GITLAB_RECONSENT_PATH = '/api/auth/gitlab/reconsent'`. `AuthMeResponse` is **not** widened (A7: local `/me` stays byte-identical; the multi-user client fetches `/api/auth/gitlab` on demand).
- `src/errors.ts`: `GITLAB_SCOPE_UPGRADE_REQUIRED` (428) and `GITLAB_NOT_CONFIGURED` (the hub has no GitLab; 404).
- `pnpm --filter @open-design/contracts build` before daemon/web typecheck.

## 4. Daemon (`apps/daemon`)

### 4.1 `HubClient` (`auth/hub-client.ts`)

- `reconsent(controlKey, body: { redirect_uri })` → `POST /api/v1/auth/reconsent`.
- `hubGitLabFromMeBody(body)` in `auth/resolve-principal.ts` (sibling of `hubUserFromMeBody`): explicit pick, `null` when the hub sent no `gitlab` key.

### 4.2 Routes (`routes/auth.ts`)

| Route | Local | Multi-user |
|---|---|---|
| `GET /api/auth/gitlab` | `404 NOT_AVAILABLE_IN_LOCAL_MODE` | requires a `user` principal (`403 USER_PRINCIPAL_REQUIRED` for service/tool); calls `hub.me(controlKey)` (no cache — this is a consent decision surface), picks `gitlab`; `404 GITLAB_NOT_CONFIGURED` when absent; hub 401 → invalidate credential like `/api/user/*` (I7). Answers `AuthGitLabResponse`. When `scopeSufficient === false` the status is still **200** — the 428 is for *feature* routes (F14b+) that need the scope, not for the status probe. |
| `POST /api/auth/gitlab/reconsent` | `404 NOT_AVAILABLE_IN_LOCAL_MODE` | `user` principal; body `{}`; forwards `{ redirect_uri: <publicOrigin>/api/auth/gitlab/callback }` to the hub; maps failures through `mapHubFailure`; returns `AuthGitLabReconsentResponse`. |
| `GET /api/auth/gitlab/callback` | 404 | open path (browser lands here from the hub). Reads `?reconsent=ok|error`, renders `renderOAuthResultPage` with "Repository access granted — you can close this tab" or the failure, and a link back to `/settings` (the web router routes by pathname only; `AUTH_GITLAB_CALLBACK_RETURN_PATH`). No state to check: no key is minted here, the daemon session cookie was never touched. Adds `/auth/gitlab/callback` to `OPEN_AUTH_PATHS`. |

A helper `requireGitLabScope(req, res)` is exported for later slices: fetches the status the same way and answers `428 GITLAB_SCOPE_UPGRADE_REQUIRED { details: { reconsentPath } }` when insufficient; unused by any route in F14a beyond its unit test.

### 4.3 Route inventory

`single-user-unchanged.test.ts`'s exact inventory grows to seven `/api/auth/*` entries (three new). Its `/api/auth/me` deep-equal stays unchanged.

## 5. Web (`apps/web`)

- `providers/daemon.ts`: `fetchAuthGitLab(): Promise<AuthGitLabResponse | null>` (404 → null), `authGitLabReconsent(): Promise<AuthGitLabReconsentResponse>`.
- `runtime/account/use-gitlab-access.ts`: tiny module store (`idle|loading|ready|unavailable`) fetched when Account & keys mounts in multi-user mode; `invalidate()` on `visibilitychange` after a reconsent tab was opened.
- `components/settings/account/GitLabAccessBlock.tsx` (+ `.module.css`): a block after Identity. States:
  - sufficient → `StatusPill` "Repository access granted" + host, scopes as plain chips, secondary "Re-connect".
  - insufficient → `AccountBanner variant="warning"` "Connect Design Loom to your projects on {host}" with body from F14 §9.1 and primary **Continue to GitLab** → `authGitLabReconsent()` → `window.open(authorizationUrl, '_blank', 'noopener')`; the "Not now" is simply not clicking. After the tab returns (`visibilitychange`), the block refetches.
  - unavailable / not configured → nothing rendered.
  - Rendered only when `multiUser`; local mode never mounts it (A7).
- i18n: `settings.gitlabAccess*` keys in `types.ts` and all 19 locales (`gitlabAccessTitle, gitlabAccessGranted, gitlabAccessNeeded, gitlabAccessNeededBody, gitlabAccessContinue, gitlabAccessReconnect, gitlabAccessScopes, gitlabAccessUser`). Vocabulary rule (F14 §5.0): no git nouns; "projects", not "repositories", in user-facing copy.

## 6. CLI (`apps/daemon/src/cli.ts`, `runAuth`)

```
od auth gitlab status [--json]       GET  /api/auth/gitlab   → human: host · user · "repository access: granted|needs consent"
od auth gitlab reconsent [--json]    POST /api/auth/gitlab/reconsent → prints authorizationUrl; opens the browser on a TTY unless --json/--no-open
```

Exit codes: 0 ok; 1 when `status` reports insufficient (so scripts can gate); 2 single-user / usage; 4 key rejected; 5 hub unavailable — same as `od auth whoami`. Help block lists both.

## 7. Guard (`scripts/guard.ts`)

`gitlabHostLiteralViolations(sources)` — flags `gitlab.com` (case-insensitive, also `gitlab\.com` in regex source) in any `.ts/.tsx` under `apps/daemon/src`, `apps/web/src`, `packages/contracts/src`, `tools/od-hub/src`, excluding `*.test.*`, `tests/`, `fixtures`, and lines containing `guard-allow: gitlab-host`. Registered as check "gitlab host literal". Unit test in `e2e/tests/scripts/gitlab-host-guard.test.ts`.

## 8. Fake hub (`e2e/lib/collab-hub-core`)

- `ClientIdentity` gains optional `gitlab?: { id: number; username: string; scope: string }` (default scope `read_user api write_repository`).
- `/api/v1/me` includes `gitlab { url: <fake url>, pagesUrl: options.gitlabPagesUrl ?? null, id, username, scope[], scopeSufficient }` when `options.auth` is set.
- `POST /api/v1/auth/reconsent` (odc_ only; runtime key → 403 `control_key_required`) validates `redirect_uri` origin against the allowlist and returns `{ authorizationUrl: <hub>/console/oauth/reconsent?rc=<memberId>, scope }`. `GET /console/oauth/reconsent` sets the member's scope to `DEVICE_SCOPE` (i.e. grants) and 302s to `redirect_uri?reconsent=ok`. Control knobs: `setGitLabScope(memberId, scope)`, `reconsentsFor(memberId)`.
- `conformance.ts` step `http.me.gitlab.shape`: `/me.gitlab` has the six fields with the right types and `scopeSufficient` agrees with the scope list.

## 9. Red specs

| Id | Layer | File | Asserts |
|---|---|---|---|
| T9-a | hub | `tools/od-hub/tests/gitlab-scope.test.ts` | device + browser login persist `scope`; `/me.gitlab.scope` sorted list; current grant → `scopeSufficient:true`; refresh without `scope` keeps it |
| T9-b | hub | same | insufficient grant: `/me` reports `scopeSufficient:false`; GitLab-dependent routes return 428 |
| T9-c | hub | same | `scopeSufficient` table covers empty, partial, complete, and reordered current scopes |
| T9-d | hub | same | `POST /auth/reconsent` odr_ → 403; bad redirect → 403; happy path: authorizationUrl → GitLab asks `read_user api write_repository` → callback 302 to daemon `?reconsent=ok`; keys list unchanged; `/me.gitlab.scopeSufficient` now true; account mismatch → 403 + original grant intact |
| T9-e/g | e2e | `e2e/tests/auth/multi-user-gitlab-scope.test.ts` | cookie user with insufficient scope: `GET /api/auth/gitlab` 200 `scopeSufficient:false`, body keys exactly the contract set; `POST …/reconsent` → url on the hub; driving it lands on `/api/auth/gitlab/callback?reconsent=ok` (200 HTML) and the next `GET` says `true`; service principal → 403; `od auth gitlab status --json` exit 1 then 0 |
| T9-f | daemon | `apps/daemon/tests/auth/single-user-unchanged.test.ts` | `/api/auth/me` deep-equal unchanged; `GET /api/auth/gitlab` 404 `NOT_AVAILABLE_IN_LOCAL_MODE`; inventory = 7 routes |
| T8 | contracts / guard | `packages/contracts/tests/gitlab-urls.test.ts`, `e2e/tests/scripts/gitlab-host-guard.test.ts` | every `gitlabUrls()` output starts with the given origin; `pages()` null without `pagesUrl`; trailing slash / path on origin normalised; guard flags a literal under `apps/daemon/src`, ignores tests and `guard-allow` |
| UI | web | `apps/web/tests/components/account/GitLabAccessBlock.test.tsx` | insufficient → banner + Continue calls reconsent and opens the URL; sufficient → pill + scopes; local `me` → nothing fetched, nothing rendered |

## 10. Out of scope

Token reveal (`GITLAB_ACCESS_TOKEN`, F14b); `/me/gitlab/groups`; `workspace_settings`; asking GitLab for the Pages origin (F14d); a daemon-side scope cache; RunActor.gitlab (F14c carries it when the first consumer exists).
