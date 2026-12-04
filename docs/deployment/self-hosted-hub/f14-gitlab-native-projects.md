# F14 — GitLab-native projects: initiative design

Synthesis of the three F14 tournament designs (`security`, `product`, `reuse`) and the three judge reports (security reviewer, daemon maintainer, product owner). The judges each picked a different base; this document takes the **security design's trust path** as the load-bearing skeleton (all three judges agreed on its invariants and on the fatal flaws of the alternatives), the **product design's journeys, copy and screens** as the UX section, and the **reuse design's plumbing, adapter and migration story** for daemon internals. Every judge disagreement is resolved explicitly in §12.

Anchors verified at `a35573025f` on `feat/selfhosted-hub`. Product decisions 1–10 of the brief are fixed and restated as invariants below; they are not reopened here.

Vocabulary: "hub" = `tools/od-hub`; "daemon" = `apps/daemon`; "subject" = the F13c execution-isolation container/uid; "GitLab" = the self-hosted instance at `GITLAB_URL`. UI copy never uses git nouns (see §5.0); this document does.

---

## 1. Goal & invariants

A team project is one GitLab repository under a group the user picked. Every user works in their own clone inside their own F13c subject; every successful run becomes one commit on that user's branch and is pushed; "publish to team" is a merge request onto the default branch, merged without squash; reviewing, approving, merging, resolving conflicts and upgrading design systems all happen inside Design Loom through GitLab's APIs, with GitLab as the authority. Existing F13e history (plumbing-only commits, `OD-*` trailers, opaque `versionId`, forward-only restore, version-scoped raw route) is reused as-is; only the target ref changes.

| # | Invariant | Enforced where | Red-spec theme |
|---|---|---|---|
| **G1 No shared GitLab credential** | The daemon holds no bot/group/deploy token. Every clone/fetch/push/API call and direct group-member write uses the current user's leased OAuth token. | hub audit rows carry a per-user `gitlab` purpose; guard: no `GITLAB_*TOKEN` env read under `apps/daemon/src` | T1 |
| **G2 Token never in argv, never on disk** | The token exists in hub `oauth_grants` (encrypted) and, on the daemon, only as a closure argument for the duration of one lease. It reaches `git` through `GIT_ASKPASS` fed from the **git child's own env** (`OD_GIT_CREDENTIAL`, host process, daemon uid), never `-c http.extraHeader`, never a file, never `.git/config`, never `remote.origin.url`, never a subject-mounted path. It never enters the subject (§2.3). | `git.ts` env allowlist; `execFile` spy; fs walk of `users/<id>/` after a run | T2 |
| **G3 Push authority = GitLab authority, narrowed by the daemon** | The daemon refuses to build a push to any ref other than the requester's own `refs/heads/od/<id>-<username>/<slug>` (`assertOwnBranchRef`) and never `--force`. GitLab enforces the same via protected branches created at scaffold. Two layers, never one. | `services/gitlab/refs.ts` pure; scaffold protection | T3 |
| **G4 Approve/merge is GitLab's decision, with the requester's token** | Every MR call uses the requester's token; GitLab errors surface verbatim (`GITLAB_FORBIDDEN`, `GITLAB_MERGE_BLOCKED`). Hub merge policy is an additional gate, never a replacement. Self-approval is refused daemon-side and (where the tier allows) GitLab-side. | daemon `withGitLabToken(runActorForRequest(req), …)` | T4 |
| **G5 Hub trust widens by one enum member** | The only trust-path change on the hub is `REVEAL_PURPOSE_KINDS += 'gitlab'` and the fixed reveal name `GITLAB_ACCESS_TOKEN` served from `oauth_grants` via `ensureGitLabAccess`. Same `odr_`-only gate, same `daemonInstanceId` binding, same value-free audit row. The hub is **not** a GitLab REST proxy. | `secret-names.ts`, `http.ts:559` | T5 |
| **G6 One project id, per-user clones, per-user subjects** | A team project has one `projects.id` shared by every member. In multi-user mode the clone is `RUNTIME_DATA_DIR/users/<hubUserId>/clones/<projectId>/`, bind-mounted rw into that user's subject at `/workspace/<projectId>`. No shared work tree; V's request never touches `users/U/…`. | `resolveProjectDir(…, { actor })`; F13c mount row; `mapPath` | T6 |
| **G7 Git runs host-side only, plumbing only** | All remote operations extend `services/project-history/git.ts` (allowlist, from-scratch env, per-call neutralization). `merge`, `checkout`, `rebase`, `reset` stay absent (F13e H4). Merges are computed with `merge-tree --write-tree`; work trees are materialized by writing bytes through `writeProjectFile`. Inside the subject, `git push` fails fast: `GIT_ASKPASS=/od/bin/no-credentials`, `GIT_TERMINAL_PROMPT=0`. | guard G1 (single spawner); allowlist type | T7 |
| **G8 URL derivation is total and self-hosted-first** | Every URL is `new URL(path, GITLAB_URL)`; Pages from `GITLAB_PAGES_URL` (or GitLab's own `/pages` answer). No `gitlab.com` literal under `apps/`, `packages/`, `tools/od-hub/src` outside fixtures. The daemon learns both URLs from the hub (`/api/v1/me.gitlab`), so they cannot drift. | `packages/contracts/src/gitlab/urls.ts`; guard | T8 |
| **G9 Scope growth is consented, not silent** | `DEVICE_SCOPE` becomes `read_user api write_repository` for new grants. An old grant is detected from the persisted `oauth_grants.scope`; F14 features answer `GITLAB_SCOPE_UPGRADE_REQUIRED` (428) and the UI shows a re-consent sheet. Nothing outside F14 changes for users who decline. | hub `/me.gitlab.scopeSufficient`; migration §9 | T9 |
| **G10 Forward-only, no squash, trailers survive** | `commitStaged(ref)` targets the user's branch; the local default branch is only advanced by `fetch` + CAS `update-ref` when the remote tip is a descendant. MRs are created with `squash=false`, `remove_source_branch=false`; the project is scaffolded with `squash_option=never`, `merge_method=merge`. `git log --first-parent <default>` after a merge still shows every `OD-Run-Id`. | scaffold settings; publish body | T10 |

Residual risk (accepted, to be documented in `docs/deployment/multi-user.md`): the revealed token is the user's full `api`-scope OAuth access token; no design achieved least privilege on the credential itself (project access tokens are bot users with ≥1 day TTL; impersonation needs an admin token). Compensating controls: per-lease reveal with `operation/projectId/ref` in the audit row, closure-only lifetime, hub-side per-user reveal rate limit.

---

## 2. Architecture

```
browser (U) ──cookie──▶ daemon /api/*            hub (tools/od-hub)                 GitLab @ GITLAB_URL
                          │                        │
                          │ POST /me/secrets/reveal │ oauth_grants(U) ── refresh ──▶ /oauth/token
                          │  names:[GITLAB_ACCESS_TOKEN]  (encrypted at rest, per-user lock)
                          │  purpose:{kind:'gitlab', operation, projectId, ref}
                          ▼
                 withGitLabToken(actor, op, fn)   ── token lives only inside fn ──
                   ├─ git (host, project-history seam) ─ GIT_ASKPASS ← OD_GIT_CREDENTIAL (git child env) ─▶ HTTPS clone/fetch/push
                   ├─ services/gitlab/client.ts ─────────── Bearer ────────────────────────────────────▶ /api/v4 MRs, approvals, tags, pages
                   └─ ExecutionIsolation.spawn(U) ─ env-file: OD_GITLAB_* NON-secret facts only ─▶ subject: /workspace/<projectId> rw (U's clone)
                                                                                                    GIT_ASKPASS=/od/bin/no-credentials
GitLab CI ──▶ Pages: GITLAB_PAGES_URL/<group>/<repo>/od/<id>-<user>/<slug>/
```

### 2.1 Responsibilities

| Layer | Owns | Never does |
|---|---|---|
| **GitLab** | repos, branches, protected-branch rules, MRs, approvals, merge, tags, Pages, permission truth (`access_level`), attribution | — |
| **hub** | identity ↔ GitLab identity (`users.gitlab_id`, new `gitlab_username`), OAuth grant + refresh under the per-user lock, **reveal** of the access token to a daemon acting for that user, group listing (`listGroups`, already exists, needs no reveal), per-workspace merge policy, presence heartbeat with `ref`, comments-by-ref, collab events | proxy repo/MR calls; hold a bot token on the F14 path; register webhooks (out of scope v1) |
| **daemon** | per-user clone lifecycle, run → commit → push, publish (MR open/update/merge) *as the requester*, review DTOs, branch switcher data, conflict engine, DS upgrade orchestration, CLI | store a token; refresh a token; push outside the requester's namespace; act with one user's token for another's request |
| **subject** | agent edits the clone work tree | any credentialed call to GitLab |

Why daemon-direct REST rather than a hub proxy (reuse design §3.1): once the daemon holds a per-lease token the requester's identity is guaranteed by construction, the hub keeps F13d's flat attack surface, and MR bodies/diffs never transit hub logs (security judge R-3, maintainer F13). The one hub-side GitLab call kept is `listGroups` because the hub already owns that code and the grant lock.

### 2.2 Token lifecycle: issue → lease → reveal-into-daemon → revoke

1. **Issue.** GitLab issues the access/refresh pair to the hub at login (`auth-service.ts:139`, device flow; browser flow `:257`) with the widened `DEVICE_SCOPE`. The hub persists `oauth_grants.scope` (new column) from `GitLabTokenResponse.scope`.
2. **Lease.** The daemon calls the **existing** `POST /api/v1/me/secrets/reveal` with `names:['GITLAB_ACCESS_TOKEN']` and `purpose:{ kind:'gitlab', operation, projectId?, ref?, rejectedTokenTail? }`. `operation ∈ clone|fetch|push|publish|approve|merge|resolve|tag|pages|api`. The hub resolves this name differently from `user_secrets`: it calls `ensureGitLabAccess(user)` (`auth-service.ts:446`, refresh under lock, 30 s skew) and returns the plaintext plus `expiresAt`. `no_grant` (dev-seed accounts) → `unavailable`; `GitLabUnavailableError` → 503; `GitLabSessionRevokedError` → 401. Gate unchanged: `odr_` only, `daemonInstanceId` required, `odc_` refused and audited `reveal_denied`. New: a per-user rate limit on `kind:'gitlab'` reveals (60/min) so a runaway daemon loop cannot hammer the refresh lock.
3. **Hold.** Daemon `services/gitlab/token-lease.ts` exposes `withGitLabToken(actor, op, fn: (token, expiresAt) => Promise<T>)`. The token is a function argument; never a field, never logged, never cached beyond `fn`. **One lease covers one user-visible operation**: a publish (fetch + push + MR open + optional merge) is one lease, one audit row with `operation:'publish'` (maintainer F5). Single-user mode: `revealOne` returns `null` → `GITLAB_NOT_AVAILABLE_IN_LOCAL_MODE` (409).
4. **Rejection.** On a GitLab 401 mid-lease the daemon re-reveals once with `rejectedTokenTail` (last 4 chars); the hub's `handleRejectedToken` (`:470`) forces one refresh under the per-user lock. A second 401 → `GITLAB_SESSION_REVOKED`; the existing `onUserInvalidated` path fires (`runCredentials.forgetUser`, `executionIsolation.destroy(user,'revoked')`). **There is no daemon-side refresh** — the daemon has no refresh token and the hub owns the lock (all three judges).
5. **Delivery to git.** `git.ts` builds the child env from scratch; for remote subcommands it adds `OD_GIT_CREDENTIAL=<token>` and points the already-allowlisted `GIT_ASKPASS` at `<RUNTIME_DATA_DIR>/git-home/askpass` (daemon-written, 0700, prints `oauth2` for the username prompt and `$OD_GIT_CREDENTIAL` for the password prompt). The env of a host process owned by the daemon uid is not readable by a different uid (unlike `/proc/<pid>/cmdline`), which is what makes this acceptable where `-c http.extraHeader` is not. `OD_GIT_CREDENTIAL` joins `GIT_ENV_ALLOWLIST` and the daemon-only key list; it is never a `CREDENTIAL_ENV_NAMES` member and never reaches `agentCliEnv`.
6. **Revoke.** Logout/`onUserInvalidated`/admin key revocation already drop the grant; no daemon state survives because none exists. Clones are kept (they are user data recoverable from GitLab); `od daemon isolation purge <user>` removes `users/<id>/clones` too.

### 2.3 What crosses into the subject

Nothing secret. Via the F13c env-file: `OD_GITLAB_PROJECT_PATH`, `OD_GITLAB_BRANCH` (the run's target ref), `OD_GITLAB_DEFAULT_BRANCH`, `OD_GITLAB_PAGES_URL`, plus `GIT_ASKPASS=/od/bin/no-credentials` (exit 1) and `GIT_TERMINAL_PROMPT=0`. An agent that runs `git push` fails with a legible auth error instead of hanging; any local commits it made are foreign commits on the user's branch and ride the daemon's next push (F13e §2.7 already tolerates them). The product design's opt-in `GITLAB_TOKEN` for `od.gitlab.requires` skills is **rejected** (security judge P-2, product judge): the agent has no necessity for the token, and a prompt-injected agent would gain "push anywhere U can push". Agent-initiated publish, if ever wanted, goes through `OD_DAEMON_URL + OD_TOOL_TOKEN → POST /api/projects/:id/publish` with the tool-token principal mapped to `run.actor`.

### 2.4 Clone lifecycle

| Mode | Clone | Subject mount | Remote |
|---|---|---|---|
| single-user | `PROJECTS_DIR/<id>/` (F13e repo unchanged); F14 features unavailable | n/a | none (PAT follow-up) |
| multi-user, GitLab-backed | `RUNTIME_DATA_DIR/users/<hubUserId>/clones/<projectId>/` | `/workspace/<projectId>` rw (replaces the `projects/<projectId>` row for these projects) | `origin = ${GITLAB_URL}/<path>.git`, token-free |

- `PROJECTS_DIR/<id>/` for a GitLab-backed project holds `project.json` only. `resolveProjectDir(projectsRoot, projectId, metadata, { actor })` (`apps/daemon/src/projects.ts:131`) gains an actor-aware branch returning the requester's clone; V opening U's project gets V's own lazily created clone (GitLab decides visibility: a 403 on clone → `GITLAB_FORBIDDEN`, no local data). This is the cross-cutting refactor the maintainer flagged (F1); it is the F14c tournament's scope, done once through an injected `ProjectDirResolver`, rather than forking project identity per user (§12 D4).
- **Create**: daemon `POST /api/v4/projects` with the creator's token (`namespace_id`, `default_branch:'main'`, `initialize_with_readme:false`, `squash_option:'never'`, `merge_method:'merge'`, `remove_source_branch_after_merge:false`, `only_allow_merge_if_pipeline_succeeds:false`) → `ensureRepo` (F13e bootstrap: `.gitattributes`, `.gitignore`, **plus** `.gitlab-ci.yml` §2.7) → `remote add origin` → push bootstrap to `main` (the only direct push to `main`, before protection) → protect (§2.5) → create `od/<id>-<user>/main` → push. Creation is async behind `ProjectCreationPendingView`; failure keeps the local project and offers "Retry connecting".
- **Join**: another member opens the project → `init` + `remote add` + `fetch origin +refs/heads/*:refs/remotes/origin/*` (full; shallow/partial refused — F13e `--first-parent` reads and `compare` on arbitrary ids need full history) → materialize the default branch into the work tree through `writeProjectFile` (never `checkout`). The user's branch is created lazily on first commit.
- **Fetch cadence**: on project open, before publish/merge/resolve, on hub collab events, and by the switcher at most every 30 s per clone. No webhooks in v1.
- **Per-user state** (`.od-clone.json` next to `.git`: `currentRef`, `lastFetchAt`, `lastPushAt`) plus a SQLite `project_gitlab_sync(project_id, user_id, last_push_at, last_push_version_id, last_fetch_at, push_failures, last_error)` row for the status chip and retry backoff (reuse design). Shared project metadata never carries one user's working state.
- Quota: `OD_GITLAB_CLONE_MAX_BYTES` per user (default 4 GiB) → `GITLAB_CLONE_QUOTA` 413. Idle clones are not evicted in v1 (§14 Q4).
- Delete: removes the local clone(s) and unlinks; the GitLab repo is untouched. `OD_ADMIN_USERS` gains no repo-deletion power.

### 2.5 Branch / ref enforcement

- Grammar: `refs/heads/od/<gitlabId>-<gitlabUsername>/<slug>`, regex `^od/(\d+)-[a-z0-9._-]+/[a-z0-9][a-z0-9-]{0,62}$`. The numeric GitLab id is the authority (immutable across renames); the username is display, refreshed at each login into `users.gitlab_username`. `hubUserId` is not used because GitLab rules cannot see it. The hub exposes both on `/api/v1/me.gitlab`; the daemon carries them as `RunActor.gitlab { id, username }` (non-secret).
- Default work line per user is `od/<id>-<user>/main` so `pages.path_prefix` is stable; extra lines ("Start a new work line…") are optional.
- Daemon narrowing (`services/gitlab/refs.ts`, pure): `assertOwnBranchRef(actor, ref)` checks the numeric id; every push argv is `push --porcelain -- origin <ref>:<ref>` from a typed refspec builder; `--force`, `+refspec`, `--delete`, `--mirror`, `--all`, `--tags` cannot compile. DS tag pushes are a separate allowlisted operation (`refs/tags/v<semver>`, DS repos only).
- GitLab-side at scaffold (creator's token): `protected_branches name=<default> push_access_level=0 merge_access_level=30 allow_force_push=false`; `name=od/* push_access_level=30 allow_force_push=false`. Protecting needs Maintainer; when the creator is Developer-only the scaffold records `metadata.gitlab.protection:'unavailable'` and the UI shows a one-time "Ask a group maintainer to protect this project" notice that any Maintainer can act on from project settings. Daemon narrowing holds regardless.
- Non-fast-forward push → `GITLAB_PUSH_REJECTED` 409 → UI "fetch and retry"; never force.

### 2.6 Remote git hardening (extends F13e §2.1)

Allowlist additions: `clone`-equivalent is done as `init` + `remote` + `fetch`; new verbs `remote`, `fetch`, `push`, `ls-remote`, `for-each-ref`, `merge-base`, `merge-tree`, `symbolic-ref`. Per-call neutralization for remote verbs adds `protocol.allow=never`, `protocol.https.allow=always`, `http.followRedirects=initial`, `credential.helper=` (emptied), `push.default=nothing`, `fetch.prune=true`, `submodule.recurse=false`; `OD_GITLAB_CA_BUNDLE` → `http.sslCAInfo` (never `sslVerify=false`). `merge-tree --write-tree` needs git ≥ 2.38: the F13e probe is bumped for the conflict feature only (`GITLAB_CONFLICTS_GIT_TOO_OLD` on older git; everything else keeps the 2.35 floor). `github-import.ts`'s private `execFile('git')` is retired into `git.ts` when DS repos land, closing that guard exception.

### 2.7 Self-hosted URL derivation and Pages

`packages/contracts/src/gitlab/urls.ts`: `gitlabUrls({ gitlabUrl, pagesUrl? })` → `{ api(path), oauth(path), cloneHttps(pathWithNamespace), web(path), mr(path, iid), pages(path, pathPrefix?) }`. The hub surfaces `gitlab: { url, pagesUrl }` on `/api/v1/me`; the daemon has no GitLab config of its own. `GITLAB_PAGES_URL` is a hub env var overriding the Pages origin; when unset the daemon uses GitLab's `GET /projects/:id/pages` `url` and caches it in `metadata.gitlab.pagesUrl`. Scaffolded `.gitlab-ci.yml` (a `DAEMON_OWNED_HISTORY_FILES` constant, byte-exact):

```yaml
pages:
  stage: deploy
  script:
    - mkdir -p public && git ls-files -z -- '*.html' '*.css' '*.js' '*.svg' '*.png' '*.jpg' '*.webp' '*.artifact.json' | xargs -0 -I{} cp --parents {} public/
  pages:
    path_prefix: "$CI_COMMIT_REF_SLUG"
  artifacts: { paths: [public] }
  rules: [ { if: "$CI_COMMIT_BRANCH" } ]
```

Pages links are outbound only (cross-origin, no viewer bridges). If a group has no runner the link is simply absent; in-app preview always uses the daemon raw route.

---

## 3. Data model

### 3.1 Hub — migration `0010_gitlab_projects.sql`

```sql
ALTER TABLE users ADD COLUMN gitlab_username TEXT;                -- refreshed at every login
ALTER TABLE oauth_grants ADD COLUMN scope TEXT;                   -- from GitLabTokenResponse.scope
CREATE TABLE IF NOT EXISTS workspace_settings (
  workspace_id TEXT PRIMARY KEY REFERENCES workspaces(id),
  merge_policy TEXT NOT NULL CHECK (merge_policy IN ('direct','requires_approval')),
  required_approvals INTEGER NOT NULL DEFAULT 1,
  revision INTEGER NOT NULL, updated_by TEXT NOT NULL, updated_at TEXT NOT NULL);
ALTER TABLE comments ADD COLUMN ref TEXT;                         -- NULL = default branch / legacy
CREATE INDEX IF NOT EXISTS comments_ref ON comments (workspace_id, project_id, ref, seq);
```

- No row → `requires_approval` for group workspaces (safe default); personal workspaces (`u<gitlabId>`) are always `direct` and store nothing.
- `FIXED_SECRET_NAMES += 'GITLAB_ACCESS_TOKEN'` (kept sorted); `REVEAL_PURPOSE_KINDS += 'gitlab'`; `RevealPurpose` gains `operation`, `projectId?`, `ref?`, `rejectedTokenTail?`.
- Audit: `secret_read` rows gain `details.{operation,projectId,ref}` (no new action); new `workspace_settings_put`. The F13d console filter list is unchanged.
- No hub table is the authority for GitLab-project ↔ OD-project mapping; the daemon's project record owns it. A `team_projects` row is never accepted as a GitLab-connect source.
- Presence stays in-memory (`presence-service.ts`); the heartbeat payload gains `ref`.

### 3.2 Daemon — `project.metadata.gitlab` (`packages/contracts/src/api/projects.ts` `ProjectMetadata`)

```ts
gitlab?: {
  projectId: number; pathWithNamespace: string; webUrl: string;
  defaultBranch: string;                       // 'main'
  namespaceKind: 'personal' | 'group'; groupId?: number; workspaceId: string;
  pagesUrl?: string | null;                    // origin only; per-ref URL derived
  protection: 'applied' | 'unavailable';
  scaffoldedBy: string; createdAt: number;
}
metadata.history = { mode: 'gitlab', enabledAt }   // F13e §12 switch
```

Privileged like `fromTrustedPicker`: rejected on `POST/PATCH /api/projects` bodies, written only by scaffold/connect. `classify()` (`project-history/index.ts`) gains `{ kind:'gitlab', repoRoot, ref }`; `availability()` returns `remote:{ provider:'gitlab', defaultBranch, branch }`; `should-publish.ts` returns `false` for GitLab projects and `publish-scheduler` receives a `GitLabResourcePublishAdapter` (`publish` = push, `syncLatest` = `ls-remote`, `pull` = fetch + CAS ff + materialize) so one scheduler drives both sync systems. New trailer `OD-Work: <slug>`; merge commits carry `OD-Kind: merge`, `OD-Merge-Base`, `OD-Resolved: <path>=(mine|theirs|regen:<runId>)`.

### 3.3 Branches, presence, comments-by-ref (`packages/contracts/src/api/team-work.ts`)

```ts
interface WorkLine {                     // one row per ref the switcher shows
  ref: TeamRef;                          // opaque branded string; never rendered
  kind: 'team' | 'mine' | 'teammate';
  owner?: ProjectVersionActor; title: string;
  head: ProjectVersionSummary; aheadOfTeam: number; behindTeam: number;
  publish: null | { iid: number; state: 'draft'|'in-review'|'changes-requested'|'approved'|'published'|'clashes';
                    approvals: number; required: number; canMerge: boolean; webUrl: string; updatedAt: number };
  pagesUrl: string | null; presence: PresenceMember[];   // PresenceMember gains ref + mode
}
```

Versions stay 40-hex object ids (F13e H8), stable across clones, so review/compare URLs are shareable between teammates. `mergedInto` per version (`merge-base --is-ancestor`) drives the "Published" tag in History.

---

## 4. API surface

### 4.1 Hub

| Route | Auth | Notes |
|---|---|---|
| `GET /api/v1/me` | any | adds `gitlab: { url, pagesUrl, id, username, scope: string[], scopeSufficient }` |
| `GET /api/v1/me/gitlab/groups?minAccessLevel=30` | `odc_`/`odr_` | `listGroups` with U's token; `{ id, fullPath, fullName, accessLevel, workspaceId }[]`, personal namespace first |
| `POST /api/v1/me/secrets/reveal` | `odr_` | accepts `GITLAB_ACCESS_TOKEN` + `purpose.kind:'gitlab'`; response adds `expiresAt` for this name; rate-limited |
| `GET/PUT /api/v1/workspaces/:id/settings` | PUT owner/admin | `{ mergePolicy, requiredApprovals, revision }`, CAS on `revision`, audited |
| `POST /api/v1/collab/projects/:id/presence/heartbeat`, comments routes | existing | gain `ref` |
| `POST /api/v1/auth/reconsent` | session | returns `authorizationUrl` with the new scope; callback unchanged; `storeGrant` overwrites `scope` |

### 4.2 Daemon (reads under `authorizeProjectRequest`, writes under `enforceWorkspaceProjectMutation`; every mutation resolves `runActorForRequest(req)` or fails `GITLAB_ACTOR_REQUIRED` 403)

| Route | Purpose | Lease op |
|---|---|---|
| `GET /api/gitlab/groups` | picker (hub-proxied, no reveal) | — |
| `POST /api/projects { …, gitlab: { namespace: 'personal' \| { groupId } } }` | create repo + scaffold + protect + Pages CI | `api` |
| `POST /api/projects/:id/gitlab/connect { namespace }` | connect an eligible personal managed project (§9.2) | `api` |
| `POST /api/projects/:id/gitlab/clone` | ensure requester's clone | `clone` |
| `GET /api/projects/:id/work` | work lines (fetch ≤ 1/30 s) | `fetch` |
| `POST /api/projects/:id/work { slug }` | new own line | `push` |
| `POST /api/projects/:id/work/:ref/sync` | fetch; returns `behindTeam`, overlapping paths | `fetch` |
| `POST /api/projects/:id/publish { title?, note? }` | push + open/update MR; `direct` → merge; returns `PublishResult` or 409 `PUBLISH_HAS_CLASHES { clashes[] }` | `publish` |
| `GET /api/projects/:id/reviews[/:iid]` | MR mapped to render-level DTO: `added/changed/removed`, `mergeBase`, approvals, comments, `pagesUrl` | `api` |
| `POST …/reviews/:iid/approve` · `/request-changes { note }` · `/merge` | GitLab approvals / note / merge; daemon counts approvals when policy is `requires_approval` (§12 D8) | `approve`/`api`/`merge` |
| `POST /api/projects/:id/work/:ref/resolve { base, picks: Record<path,'mine'\|'theirs'\|'regenerate'\|'accept-merged'> }` | conflict engine; `regenerate` starts a run via `internalRunCreation.start(run, analytics, starter, actor)`; returns `stagingVersionId`, `runIds` | `resolve` |
| `GET /api/projects/:id/work` · `POST /api/projects/:id/work/copy-page { fromRef, paths[], expectedOwnHead?, acknowledgePresence? }` | F14e (shipped): `/work` = team + own + teammate lines from the requester's clone with presence grouped by line, one throttled fetch per 30 s; `copy-page` = whole-file copy of 1–50 paths onto the own line as one F13e `revert` version (`OD-Restore-Of`, `OD-Restore-From-Work`), then the own-line push; `needsAcknowledgement` when someone is editing the source line (soft lock) | `push` |
| `GET /api/projects/:id/history?ref=` · `/compare?from&to` · `/history/:versionId/raw/*` | F13e routes; `ref` defaults to own line; raw works for any fetched id | — |
| `GET /api/design-systems/:id/dependents` · `POST /api/design-systems/:id/publish { version, notesFile }` · `POST /api/design-systems/:id/upgrades { targets[], mode:'review'\|'apply' }` | §5.7 | `tag`/`publish` |

Errors (`packages/contracts/src/errors.ts`): `GITLAB_NOT_AVAILABLE_IN_LOCAL_MODE` 409, `GITLAB_ACTOR_REQUIRED` 403, `GITLAB_SCOPE_UPGRADE_REQUIRED` 428, `GITLAB_SESSION_REVOKED` 401, `GITLAB_UNAVAILABLE` 503, `GITLAB_FORBIDDEN` 403, `GITLAB_MERGE_BLOCKED` 409, `GITLAB_BRANCH_NOT_OWNED` 403, `GITLAB_REF_INVALID` 400, `GITLAB_PUSH_REJECTED` 409, `GITLAB_CLONE_QUOTA` 413, `GITLAB_REPO_CREATE_FAILED` 502 (project kept), `PUBLISH_HAS_CLASHES` 409, `PUBLISH_APPROVALS_REQUIRED` 409, `REVIEW_SELF_APPROVAL` 403, `WORK_LINE_BUSY` 409 (reuses `HISTORY_PROJECT_BUSY` semantics), `GITLAB_CONFLICTS_GIT_TOO_OLD` 501. SSE: `work-changed`, `review-changed`, `presence-changed`, `design-system-published`; diagnostic `team_sync_failed` (push failure never fails a run, F13e H2).

---

## 5. UI surfaces (by journey)

### 5.0 Vocabulary

F13e H9 extends: no `\b(sha|commit|branch|HEAD|revert|checkout|merge|rebase|push|pull|clone|MR|repo)\b` in `projectHistory.*`, `teamWork.*`, `dsUpgrade.*`, `gitlabConsent.*` locale values or CLI human output. UI says **Team version / Your work / Mei's work / Publish to team / Send for review / Review / Combine / Copy pages from here**. GitLab nouns appear only in the admin merge-policy setting and the single "Open in GitLab ↗" link. "Work line" is internal; the UI says "Your work". Consent copy interpolates the host of `GITLAB_URL`.

### 5.1 J1 — Create in a group (`NewProjectModal`, multi-user only)

```
┌ New project ─────────────────────────────────────────────────────────────────┐
│ Name        [ Checkout redesign                                    ]          │
│ Location    [ ◉ Only me (personal)              ▾ ]                           │
│             │ Only me (personal)                                              │
│             │ ─ Teams ─────────────────────────                               │
│             │ Platform Design      · publishes directly                       │
│             │ Marketing / Web      · needs 1 approval                         │
│ Skill       [ Landing page ▾ ]     Design system  [ Acme DS 1.4 ▾ ]           │
│                                                        [Cancel] [Create]      │
└──────────────────────────────────────────────────────────────────────────────┘
```

Groups with `accessLevel < 30` are hidden (no enumeration). Each row shows the merge policy in plain words. Old-scope users see the consent sheet (§9.1) instead of the picker. Pending view copy: "Creating in Platform Design…"; failure keeps the project with "Retry connecting".

### 5.2 J2 — Run the agent

No new UI. Each successful run commits to the user's line and pushes. `ProjectHistoryPanel` header shows `History · Your work · 12 versions`; rows already in the team version carry a `Published` tag. Push failure → chip "Not yet saved to team · Retry" in the switcher (backoff from `project_gitlab_sync`).

### 5.3 J3 — Work switcher (evolves F13e `ProjectVersionBanner`, same slot in `FileWorkspace`)

```
┌ [ Your work ▾ ]  ● in sync with team · 3 versions not yet published    [Publish to team]  [Open published page ↗] ┐
│  ▾  ✓ Your work              12 versions · updated 14:32                                                          │
│       Team version            updated yesterday by Mei                            [Open published page ↗]         │
│     ─ Teammates ─────────────────────────────────────────                                                          │
│       Mei's work              ● Mei is editing now · in review (0 of 1 approvals)                                  │
│       Chen's work             updated Sep 9 · draft                                                                │
│     ─────────────────────────────────────────────────────                                                          │
│       Compare two versions…     Start a new work line…                                                             │
└───────────────────────────────────────────────────────────────────────────────────────────────────────────────────┘
  while viewing:  ⓵ Viewing Mei's work · updated 10:05 · read-only   [Back to your work] [Compare with your work] [Copy pages from here…]
```

Selecting Team or a teammate sets `viewingVersion` to that ref's head → F13e read-only gating (hidden edit/inspect/tweaks, refused writes, raw base `/history/<head>/raw/`) applies unchanged. Presence (30 s heartbeat with `ref`, `mode: viewing|editing|running`) is a badge and a confirm ("Mei is still working on this — copy the current state anyway?"), never a block. In single-user/personal projects the strip keeps F13e behaviour.

### 5.4 J4 — Publish sheet

```
┌ Publish to team · Checkout redesign ─────────────────────────────────────────┐
│ Your work is 3 versions ahead of the team version.                           │
│   + pricing.html   new            [Preview]                                   │
│   ~ index.html     changed        [Compare]                                   │
│   − old-hero.svg   removed                                                    │
│ Title   [ Checkout redesign — pricing & new hero            ]                 │
│ Note    [ Second pass after the Tuesday review…             ] (optional)      │
│ ⓘ Platform Design publishes directly — the team version updates as soon as   │
│   you confirm. Your versions stay in history under your name.                 │
│                                                       [Cancel] [Publish]      │
└──────────────────────────────────────────────────────────────────────────────┘
```

Approval groups: "Marketing / Web needs 1 approval. Reviewers will be notified." CTA **Send for review**; afterwards the strip shows `● In review · 0 of 1 approvals · [View review]` and later runs auto-update the review. Pre-flight: `behindTeam > 0` → the daemon computes `merge-tree --write-tree origin/<default> <mine>`; clean → a forward merge commit on **my** line is created and pushed, then the MR opens; conflicts → the sheet swaps to J6 before anything is sent. Never porcelain `merge`.

### 5.5 J5 — Review inside Design Loom (`#/projects/:id/review/:iid`)

```
┌ Review · Mei's work → Team version · "Pricing & new hero" · 1 approval needed · [Open published preview ↗] [Open in GitLab ↗] ┐
│ Added (1)    ┌ pricing.html ─────────┐  [Open full]                                                                    │
│ Changed (1)  index.html                        [Desktop|Mobile] [Highlight changes ●] 5 regions ‹ ›                     │
│              │ Team version (before)        │ Mei's work (after)            │   ← VersionCompareView {from: mergeBase, to}│
│ Removed (1)  old-hero.svg                                                                                               │
│ ▸ Text changes (2 files) — collapsed unified diff, code-ish files only                                                  │
│ Comments (3) pinned to this review                                                                                      │
│ [Request changes…]  [Approve]  [Publish now]    ⓘ Approve records your OK; Publish now makes it the team version.        │
└─────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────┘
```

`from = merge-base(team, line)` so a moved team version does not show unrelated changes. Buttons render only when the review DTO says `canMerge`/approvals allow — and still handle 403 gracefully (GitLab is truth, UI is hint). Self-approval greyed: "Someone else needs to approve".

### 5.6 J6 — Clash resolver

```
┌ Some pages changed on both sides ────────────────────────────────────────────────────────────────┐
│ index.html                                                                                       │
│  │ Team version (Chen, Sep 10)   │ Your work (today)             │  ◉ Keep yours                  │
│  │ ┌ iframe ────────┐            │ ┌ iframe ────────┐            │  ○ Keep team's                 │
│  │ └────────────────┘            │ └────────────────┘            │  ○ Want both → agent            │
│ styles/tokens.css   ▸ text preview                               │  ◉ Keep yours                  │
│ ⓘ "Want both" asks the agent to redo this page on top of the team version, using both prompts.     │
│   You'll see before/after before anything is published.                                            │
│                                                                    [Cancel] [Continue]            │
│ ── after Continue ─────────────────────────────────────────────────────────────────────────────── │
│  Team version          │ Your work             │ Combined  ← three VersionCompareView panes, shared scroll bus           │
│                                        [Use team's] [Use yours] [Accept combined]                 │
└──────────────────────────────────────────────────────────────────────────────────────────────────┘
```

Engine: `merge-tree --write-tree` honours `.gitattributes` (`-merge` on rendered files, `merge=ours` on code-ish files) and lists conflicted paths in one call. Picked blobs override the merged tree (`update-index --index-info` into a private index → `write-tree` → `commit-tree -p <mine> -p <theirs>`). "Want both" is a real run started through `internalRunCreation.start` with `run.actor` = the publisher and a prompt composed from both runs' `OD-*` trailer bodies; its cwd is a scratch extraction under the user's `run-tmp` (never `checkout` of the main tree). Before acceptance the merged commit is exposed on a temporary `refs/od-staging/<uuid>` so the "Combined" pane renders through the existing raw route; `accept` moves it to the user's line and pushes, `discard` deletes the ref; `maintenance.ts` prunes staging refs older than 1 h. `main` is never written locally by a resolve; no conflict marker is ever committed.

**Landed (F14g).** Vocabulary in the shipped UI/CLI: *Keep yours / Take team's / Combine with the agent / Accept resolution*. The engine lives in `services/gitlab/clashes.ts` + `resolve.ts` (`docs/deployment/self-hosted-hub/slices/F14g-clash-resolver.md`). Two findings changed the spec's assumptions: (1) the shipped `.gitattributes` listed several patterns per line, which git reads as invalid attribute names — no attribute was ever honoured; it now carries one pattern per line, `writeHistoryDotfiles` replaces the legacy work-tree text on sight, and — because `attr.tree` reads the COMMITTED copy and F14d's `restoreDaemonOwned` puts the committed text back before every run/edit commit — `resolve.open()` writes ONE daemon-owned own-line version `chore: refresh attributes` when the own head still carries the legacy blob, so pre-F14g projects gain `merge=ours`/`-merge`/`binary` on their first resolve; (2) `merge-tree` reads `.gitattributes` from the WORK TREE when one is present, so the seam pins `-c attr.tree=<ownHead>` beside the `merge.ours.driver=true` pair. **git floor for K3**: `attr.tree` exists from git 2.43; on 2.38–2.42 the key is silently ignored and the rw work-tree copy decides, so there the daemon-restored work-tree `.gitattributes` (rewritten before every commit, K1 overwrites every clash path regardless) is the guard — an agent's rewrite can change which paths merge-tree LISTS, never what gets committed. Sessions: `project_resolve_sessions`, staging refs `refs/od-staging/<uuid>` pruned on every terminal and by the maintenance sweeper over per-user clones; the resolution version is `OD-Kind: resolve` with multi-valued `OD-Resolve-Pick` trailers, two parents `[ownHead, teamHead]`, pushed through the T3 own-line push; `main` is never written. HTTP `/api/projects/:id/resolve{,/picks,/combine,/accept}`; `od project resolve <id> status|pick|accept|discard`; SSE `resolve-changed`; `WorkLine.resolving`.

### 5.7 J7 — Design systems in GitLab + bulk upgrade (Settings → Workspace or DS tab)

```
┌ Acme DS 1.5.0 is available · 7 projects use 1.4.x ─────────────────────────────────────────────────┐
│ Project              Current   Impact                         Action                               │
│ Checkout redesign    1.4.0     No visual impact               [Apply]                              │
│ Pricing site         1.3.2     3 pages affected · 1 uncovered [Review…]                            │
│ Marketing / Web home 1.4.0     needs 1 approval to publish    [Apply → sends for review]           │
│ [Apply all with no impact (4)]                                                                     │
└────────────────────────────────────────────────────────────────────────────────────────────────────┘
```

A DS repo is a GitLab repo under a group with `DESIGN.md` on the default branch; **versions = protected tags** `vX.Y.Z` created by an explicit `od ds publish` / "Propose version" (MR onto the DS default branch → merge → daemon tags with the publisher's token). `DesignSystemLockedDependency.source` gains `type:'gitlab' { gitlabProjectId, tag, commit }`; `digest` stays the bundle digest of the fetched tag tree (daemon-owned mirror under `RUNTIME_DATA_DIR/design-systems/gitlab/<id>.git`, through `git.ts`). Hub event `design_system_published` → daemon matches `lock.dependencies[].source` → SSE badge. Per-project Review = `reviewUpgrade` (`project-service.ts:375`) in the J5 shell; Apply = `applyUpgrade` committed on `od/<id>-<user>/ds-upgrade-<dsId>-<version>` + publish (each apply its own MR; direct-merge groups feel one-click). Uncovered screens → "Redo with the agent" run with before/after.

### 5.8 Admin: merge policy (`SettingsWorkspaceSection`, owner/admin)

`Publishing in Platform Design: ( ) Publishes directly  (•) Needs [1] approval` → `PUT /api/v1/workspaces/:id/settings`. Mirrored to GitLab project settings at scaffold where the tier allows.

---

## 6. CLI parity (`apps/daemon/src/cli.ts`, `SUBCOMMAND_MAP`; `--json` everywhere; long text via `--*-file <path|->`)

```
od project create --name <t> [--gitlab-group <id|personal>] [--json]
od project connect <id> --gitlab-group <id|personal> [--yes] [--json]      # connect a personal managed project
od project clone <id> [--json]                                             # ensure my clone; prints local path
od project branches <id> [--json]                                          # human: "team · your work · Mei's work (in review)"
od project branch <id> <slug> [--json]                                     # new own work line
od project sync <id> [--json]
od project publish <id> [--title <t>] [--note-file <path|->] [--no-merge] [--json]   # exit 3 on clashes
od project review list <id> | show <id> <iid> | approve <id> <iid> | request-changes <id> <iid> --note-file <p|-> [--json]
od project merge <id> <iid> [--yes --expect-head <versionId>] [--json]     # human verb "publish"; alias kept for scripts
od project resolve <id> status [--json] [--watch]                          # F14g: clash list + picks + state
od project resolve <id> pick <path> mine|theirs|regenerate [--note-file <p|->] [--wait] [--json]   # regenerate = Combine with the agent
od project resolve <id> accept [--yes --expect-head <versionId>] [--json]   # TTY asks y/N; non-TTY without --yes prints the plan, exit 2; non-TTY --yes needs --expect-head (ownHead); unresolved → exit 3
od project resolve <id> discard [--json]
od project work <id> [--json]                                             # team + own + teammate lines, presence
od project view <id> <team|@<user>[/<slug>]|<slug>> [--path <file>] [--json] # read-only raw URL for a line's page
od project copy-page <id> --from <team|@<user>[/<slug>]> <path...> [--yes] [--json]   # exit 2 when someone is editing there
od project history <id> --line <team|@<user>[/<slug>]|<slug>> …          # another line's versions, read-only
od ds publish <dsId> --version <semver> [--notes-file <path|->] [--json]
od ds upgrade <projectId> --to <dsId>@<version> [--review|--apply] [--json]
od ds upgrades [--workspace <id>] [--json]
od workspace merge-policy <workspaceId> get | set direct|requires-approval [--approvals <n>] [--json]
od gitlab reconsent [--json]                                               # prints authorization URL; opens browser on TTY
```

Every verb calls the routes in §4.2 (UI/CLI dual-track). Human output never prints refs or ids beyond `iid`/`projectId`; vocabulary regex applies.

---

## 7. Sub-slice plan

Risk rule (F13 process): a slice that touches credentials, the isolation boundary, or push/merge authority runs the full tournament (three designs, three judges, synthesis); everything else is lightweight (one synthesis, one implementation, one review).

| Slice | Content | Depends | Risk | Red-spec themes |
|---|---|---|---|---|
| **F14a scope + consent** (hub) | `DEVICE_SCOPE`, `oauth_grants.scope`, `users.gitlab_username`, `/me.gitlab{url,pagesUrl,id,username,scope,scopeSufficient}`, `POST /auth/reconsent`, daemon `GITLAB_SCOPE_UPGRADE_REQUIRED` + consent sheet, `gitlabUrls()` contract + `gitlab.com` guard | — | lightweight | T8, T9: old-scope grant → `scopeSufficient:false`; nothing outside F14 breaks; reconsent overwrites scope |
| **F14b hub token lease + settings** (hub) | `GITLAB_ACCESS_TOKEN` reveal via `ensureGitLabAccess`, purpose `gitlab` + `operation/projectId/ref`, `rejectedTokenTail` forced refresh, per-user rate limit, `workspace_settings` GET/PUT (CAS, owner/admin, audit), `/me/gitlab/groups`, `od workspace merge-policy` | F14a | **tournament** (trust path) | T5: `odc_` denied; `daemonInstanceId` required; audit row value-free with operation/ref; `no_grant` → unavailable; one refresh under lock then revoke on hard reject; member PUT → 403; CAS → 409 |
| **F14c git remote seam + per-user clone** (daemon) | allowlist verbs (no `merge`/`checkout`), remote neutralization, `withGitLabToken` + askpass-from-env, `users/<id>/clones/<projectId>`, `resolveProjectDir(actor)` via injected resolver, F13c mount row, subject `no-credentials` askpass, `classify()` kind `gitlab`, `GitLabResourcePublishAdapter`, `project_gitlab_sync` | F14b (can develop against the fake hub in parallel) | **tournament** (credential + isolation boundary) | T2: execFile spy — no argv/env-file/run-tmp/`.git/config`/`remote.origin.url`/log/SSE frame contains the token; T6: V never opens `users/U/`, `mapPath` rejects; T7: subject `git push` exits non-zero without prompt; `protocol.allow=never` on every remote argv |
| **F14d scaffold + own-branch commits + push + publish + Pages** | `POST /api/projects` gitlab mode, protected branches, project settings, bootstrap incl. `.gitlab-ci.yml`, `commitStaged(ref)`, run-success commit → own line + push (`coalesceMs:0` with upstream), `assertOwnBranchRef`, publish (MR open/update, `direct` merge, pre-flight `merge-tree`), J1/J2/J4 UI, `od project create/clone/branches/branch/sync/publish` | F14c | **tournament** (G3/G4) | T3: refuses `od/<other>/x`, `main`, tags, `+refspec`; argv never has `--force/--delete/--mirror`; T4: `requires_approval` publish makes zero `/merge` calls, `direct` merges with the requester's bearer (fake GitLab asserts token tail), 403 surfaces verbatim with no retry under another identity; T10: `squash=false`, trailers survive on `--first-parent main`; push failure → run still `succeeded` + diagnostic |
| **F14e switcher + presence + comments-by-ref + read-only viewing** | `GET /work`, throttled fetch, J3 switcher, presence `ref` via hub heartbeat, comments `ref`, `history?ref=`, `copy-page`, `mergedInto` tag | F14d | lightweight | teammate view has no write path (`GITLAB_BRANCH_NOT_OWNED`); presence never blocks; heartbeat sweep; vocabulary regex |
| **F14f review + approve/merge UI + CLI** | review DTO (`from=mergeBase`), J5 shell on `VersionCompareView`, approve/request-changes/merge, daemon approval counting, hub events → in-app notification, `od project review/approve/merge` | F14d | lightweight | UI hides buttons per `canMerge`, server still 403s; self-approval refused; author excluded from count |
| **F14g conflict resolver** ✅ | `merge-tree --write-tree` engine (+ `attr.tree`, `merge.ours.driver` pair), picks, staging refs + sweeper, combine run, J6 UI, `od project resolve` | F14f | **tournament** (agent-driven merge, scratch tree, F13e H4) | never a marker in a committed file; `-merge`/`merge=ours` honoured; pick reproduces exact blob id; regen run carries requester actor + two prompts; staging pruned; `main` untouched; resolve push passes T3 |
| **F14h design systems in GitLab + bulk upgrade** | DS repo/tags, `source.type:'gitlab'`, propose-version MR, `design_system_published` event, dependents panel, per-project review/apply MRs, agent regen for uncovered, retire `github-import.ts` `execFile`, `od ds …` | F14f | lightweight | lock digest equals digest of fetched tag tree; apply = one MR; tag grammar `refs/tags/v<semver>` only on DS repos; badge cleared on merge |
| **F14i managed connect + docs + guards** ✅ | `POST /gitlab/connect` + `od project connect` + "Move to a team" menu, data-root exception in AGENTS.md, self-hosted-first `docs/deployment/multi-user.md` GitLab section, residual-risk note | F14e | lightweight | only fresh managed personal projects connect; prelaunch shared data is rejected; the F13e history lands verbatim as `main` |

Order: **a → b → c → d → {e, f} → g → h; i trails e.** Value first becomes visible at F14d (a project appears in a group and every version is backed up under the user's name with a Pages link); F14b/F14c are pure infrastructure and may be reviewed in parallel because F14c tests against the fake hub.

### 7.1 Test harness

- **Fake GitLab in e2e**: extend `e2e/lib/playwright/fake-collab-hub.ts` with `startFakeGitLab()` — a bare-repo `git http-backend` (smart HTTP over `http.createServer`) plus a minimal `/api/v4` (`projects`, `protected_branches`, `merge_requests` incl. `approve`/`merge`/`changes`, `pages`, `tags`, `groups`). It asserts the `Authorization: Bearer` tail per request, records every push refspec, and can be told to answer 401/403/409 on demand. The fake hub's reveal handler returns a per-user fake token and records `purpose`.
- **Daemon unit**: `execFile` spy over `git.ts` (argv/env assertions), `refs.ts` table tests, `token-lease.ts` with a stub hub (rejected-tail path).
- **Isolation**: F13c `projection.test.ts` deny-list stays green; a `uid`-mode test asserts `mapPath` rejects `users/<other>/clones`; container test asserts the env-file contains only `OD_GITLAB_*` facts.
- **Vocabulary**: F13e W1 locale test extended to the new namespaces; CLI human-output guard extended.
- **Mock CLIs** (`mocks/`): existing agent recordings run unchanged inside the clone; a recording that shells `git push` is added to prove the fast failure.

---

## 8. Out of scope

SSH transport and deploy keys; group/project/bot access tokens on the daemon; GitLab webhooks into the hub (fetch-on-open + hub events suffice for v1; reconsider once GitLab→hub reachability is established); LFS; shallow/partial clones; realtime co-editing, CRDT, hard locks; daemon-side approval *rules* beyond counting (GitLab owns rules where the tier has them); cross-instance GitLab (one `GITLAB_URL` per hub); single-user PAT integration (follow-up through the F13a masked reader); migration of prelaunch shared-project data; GitLab Pages rendered inside the viewer; MR discussions mirrored as hub comments; pipeline status beyond Pages; group creation from OD; `git` with credentials inside the subject; agent-initiated push; per-hunk attribution; idle-clone eviction.

---

## 9. Migration

### 9.1 GitLab OAuth scope

- Every login requests `read_user api write_repository`. A grant without that complete scope is insufficient and every GitLab-dependent route directs the user through the current reauthorization flow; no old-grant compatibility path is retained.
- The first F14 action by an old-scope user (open the group picker, open a team project, publish) returns `GITLAB_SCOPE_UPGRADE_REQUIRED`; the UI shows:

```
┌ Connect Design Loom to your GitLab projects ─────────────────────────────────┐
│ To save your work to the team and publish it, Design Loom needs permission  │
│ to create and update projects on {gitlabHost} on your behalf.               │
│ You'll be sent to GitLab to confirm. Nothing else about your account changes.│
│                                              [Not now]  [Continue to GitLab] │
└──────────────────────────────────────────────────────────────────────────────┘
```

`Continue` → `POST /api/v1/auth/reconsent` → browser code flow (F10b) with the new scope → `storeGrant` overwrites the grant and `scope`. Declining leaves everything else working; Settings → Account shows current scopes and "Re-connect". The scope is a property of the grant, not the browser session.

### 9.2 Existing managed projects — landed (F14i)

- No shared-project migration. `POST /api/projects/:id/gitlab/connect { namespace }` / `od project connect` / "Move to a team…" accepts only an eligible personal managed project, creates the repository, pushes the existing F13e `main` verbatim (history preserved), scaffolds protection and Pages CI, and writes `metadata.gitlab` at READY. Prelaunch shared data is rejected before any scaffold write.
- Prelaunch shared-project data has no compatibility path, role override, dual read, or retirement callback. Recreate it as a fresh managed project before connecting GitLab.

---

## 10. Decisions (judge disagreements resolved)

| # | Question | Decision | Basis |
|---|---|---|---|
| D1 | Which design is the base? | Security design's trust path (G1–G10) is the skeleton; product design's journeys/copy/screens are the UX; reuse design's plumbing (`commitStaged(ref)`, `classify()`, publish adapter, `project_gitlab_sync`, staging refs, migration verb, fake-GitLab harness) is the daemon internals. | Security judge chose S; product judge chose P; maintainer chose R. All three agreed on the same fatal flaws and on these grafts, so the union is the actual consensus. |
| D2 | Token delivery to git | `GIT_ASKPASS` fed from the git child's env (`OD_GIT_CREDENTIAL`), host-side, daemon uid. Never `-c http.extraHeader` (argv is world-readable under uid isolation), never a token file under `run-tmp` (rw-mounted into the subject). | Security judge P-1/R-1, maintainer F6, product judge on R. |
| D3 | Daemon-side token cache/refresh | None. Per-lease reveal; one lease per user-visible operation (publish = fetch+push+MR+merge); re-reveal with `rejectedTokenTail` on 401; hub-side 60/min/user rate limit. | Maintainer F7 (daemon has no refresh token), F5 (reuse across one publish); security judge S-5. |
| D4 | One project id vs per-user project rows | One `projects.id` per repo; per-user clones under `users/<id>/clones/<projectId>`; `resolveProjectDir(…, { actor })` refactor is F14c's tournament scope through an injected resolver. | Security judge R-5 and product judge (shareable identity, comments/presence/DS dependents) over maintainer F1 (diff size). The diff is paid once; forked identity is paid forever. |
| D5 | Hub as GitLab REST proxy | No. Hub proxies only `listGroups` (existing code, no reveal). Repo create, MRs, approvals, merge, tags, pages are daemon-direct with the leased token. | Security judge R-3, maintainer F13. |
| D6 | Merge engine | `merge-tree --write-tree` (honours `.gitattributes` merge drivers, one-call conflict list; needs git ≥ 2.38, probe bumped for the conflict feature only). Not `read-tree -m` (ignores merge drivers, needs non-allowlisted `ls-files --unmerged`, misses delete/modify). Porcelain `merge` never enters the allowlist. | Maintainer F14 over security judge S-4; all judges on porcelain `merge` (P-3/F8/R-2). |
| D7 | Branch grammar | `od/<gitlabId>-<username>/<slug>`; narrowing keys on the immutable numeric id; username is display, refreshed at login. Closes the rename hole without a "previous username" list. | Security judge S-3 over S's own Q4 and maintainer's "current + previous". |
| D8 | Approvals on a non-Premium instance | `requires_approval` is enforced by the daemon counting GitLab approvals (`approved_by`, author excluded, `>= requiredApprovals`) before it calls `/merge`; GitLab approval rules and `merge_requests_author_approval=false` are applied at scaffold **best-effort** when the tier accepts them. GitLab still decides `can_merge`. | Maintainer F4/F18; reuse §3.1 mechanism moved daemon-side per D5. |
| D9 | Developer-only creator and protected branches | Keep the picker at `>= 30` (fixed decision 1); record `protection:'unavailable'` + maintainer nudge. Every GitLab write remains request-bound to the current user's OAuth token. Raising creation to 40 is Q1 for the user. | Security design option (a); security judge preferred (b) but flagged it for product confirmation. |
| D10 | Webhooks | Out of scope v1; fetch-on-open + 30 s throttled switcher fetch + hub events. | Security judge R-4, maintainer F16. |
| D11 | Scope/consent ordering | Own first slice, lightweight, hub-only. | Reuse design F14g-first; both judges who commented. |
| D12 | Slice granularity | Nine slices, four tournaments (b, c, d, g). Hub lease (b) and daemon seam (c) stay separate for review size but may run in parallel against the fake hub. Pages CI rides with scaffold (d). | Maintainer F2/F10/F17, product judge on P's fat F14a. |
| D13 | Presence authority | Hub heartbeat route (existing) gains `ref`; the daemon relays only for the requester. Not a daemon-only route. | Maintainer F11. |
| D14 | Default work line | One line per user, `od/<id>-<user>/main`; extra lines optional. Keeps `pages.path_prefix` stable. | Product judge #17 closes P's Q1. |
| D15 | Token into subject for skills | Rejected entirely; agent-initiated publish goes through `OD_TOOL_TOKEN` → daemon route → `run.actor`. | Security judge P-2. |
| D16 | DS version tagging | Explicit `od ds publish` / "Propose version", not a magic MR title. | Product judge on R. |
| D17 | Single-user mode | F14 unavailable (`GITLAB_NOT_AVAILABLE_IN_LOCAL_MODE`); PAT via the F13a masked reader is a follow-up. `PROJECTS_DIR/<id>/` stays the single-user repo (no symmetry migration). | Security design Q3, proposed answer adopted. |
| D18 | Review compare base | `from = merge-base(team, line)`, not the target tip. | Product design; all judges. |
| D19 | Vocabulary | No git nouns in UI or CLI human output; GitLab nouns only in admin settings and "Open in GitLab". S's "branch/MR are product words" is rejected. | Product judge on S. |
| D20 | Credential least privilege | Accept the full-`api` OAuth token as a documented residual risk with per-lease audit as the compensating control; PAT-via-API and impersonation rejected. | Security judge S-1, maintainer F12 (stop calling the TTL a clamp). |

---

## 11. Open questions for the user

1. **Creation threshold.** Decision 1 fixes the picker at `min_access_level >= 30` (Developer). GitLab needs Maintainer (40) to protect branches, so a Developer-created project ships with `protection:'unavailable'` until a Maintainer acts (D9). Accept that state, or require Maintainer to *create* while keeping Developer for *see/join*?
2. **GitLab tier of the target instance.** Are approval rules / `merge_requests_author_approval` available (Premium)? D8 works either way, but it decides whether "needs approval" is GitLab-enforced or daemon-enforced, and the docs should say which.
3. **Reveal granularity.** One lease per user-visible operation (D3) is the recommendation; confirm this is acceptable hub load at the expected user count, or ask for a measured alternative before F14b.
4. **Clone retention and quota.** 4 GiB per user across clones and no idle eviction in v1. Confirm, or name a window (30 d was floated) and budget.
5. **Draft visibility.** Any group member can view a teammate's unpublished work (GitLab repo visibility already grants read). Is a per-line "hide my draft" flag wanted in v1?
6. **Combine-run attribution.** The "Want both" regeneration run executes as the publisher; should its analytics link both source runs (`OD-Parent-Run` twice)?
