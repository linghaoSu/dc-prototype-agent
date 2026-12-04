# CURRENT-STATE — multi-user central daemon + GitLab-native projects (F10–F14)

> **Superseded deployment snapshot (2026-10-09).** This file records the old
> `feat/selfhosted-hub` implementation. Its Docker/Compose execution and
> deployment instructions are retired. Current deployment uses native
> Kubernetes agent Pods and the GitLab `main` image pipeline; read the
> [Kubernetes guide](../multi-user.md) and
> [current delivery record](../../../specs/current/design-loom-selfhost-refactor.md).
> Data paths are governed only by the
> [root contract](../../../AGENTS.md#daemon-data-directory-contract).
>
> **The `uid` execution-isolation mode was retired 2026-11-13 (Q8).** Supported modes are
> `process` and `kubernetes`; a multi-user daemon configured with
> `OD_EXECUTION_ISOLATION=uid` fails preflight with
> `ISOLATION_MODE_UNSUPPORTED`. Its code, pool script, env key and error
> codes are gone; mentions below are history.

> **What this file was.** The consolidated implementation snapshot for the
> multi-user / GitLab-native work on `feat/selfhosted-hub`. It consolidates
> the v2 design (`multi-user-design.md`), the F14 initiative plan
> (`f14-gitlab-native-projects.md`), every slice spec under `slices/` and the
> one-squashed-commit-per-slice git log, so a newcomer does not have to read
> 20+ slice specs to learn what landed, where it lives, and what is still open.
>
> **Authority order when this file disagrees with something else:** code →
> slice spec "Implementation notes (landed)" / "Decisions" sections → the commit
> message → this file → `multi-user-design.md` (the v2 *design*, which several
> slices deviated from on purpose). Section 9 indexes the decision tables.
>
> Snapshot: `feat/selfhosted-hub` @ `c667c8049c` (2026-09-13). Baseline before
> this work: `e1f0569658` (self-hosted hub phase 1, F1–F9). Operator runbook:
> `../multi-user.md`.

---

## 1) 一句话架构 / Architecture in one page

**One sentence.** A browser user authenticates against a self-hosted GitLab
through the **hub** (`tools/od-hub`), the **daemon** (`apps/daemon`) turns that
into a per-request *principal* and a per-run *actor*, fetches that user's
secrets from the hub at run time (never from disk), and executes the agent
inside that user's own **execution subject** (Docker container; the leased-uid mode was retired 2026-11-13 (Q8));
**GitLab** is the identity provider today and becomes the content store for
team projects in F14 (per-user clones, own branches, MR-based publish).

```
                 ┌────────────────────────────────────────────────────────────────────┐
                 │  GitLab @ GITLAB_URL (self-hosted, CE)                             │
                 │  OAuth (PKCE) · groups → workspaces · [F14] repos / MRs / Pages    │
                 └───────────────▲──────────────────────────────▲─────────────────────┘
                                 │ OAuth code / refresh          │ [F14c+] HTTPS clone/fetch/push
                                 │ (hub-only, per-user lock)     │ token via GIT_ASKPASS ← git child env
┌──────────────┐  browser login  │                              │
│  browser     │──cookie────────►│  hub  tools/od-hub  (SQLite, migrations 0001–0011)
│  od CLI      │──Bearer odc_──► │  identity · directory · user_secrets (AES-256-GCM) · user_settings
└──────┬───────┘                 │  browser_sessions · workspace_settings · audit_log · admin console
       │ /api/*                  │
       ▼                         │  GET /me · /workspaces · PUT /me/secrets/:name · POST /me/secrets/reveal (odr_ only)
┌──────────────────────────────────────────────────────────────────────────────────────┐
│  daemon  apps/daemon   OD_MULTI_USER=1                                              │
│  principal layer (auth/*) ── per-principal directory (collab/workspace-authority-*) │
│  run.actor pinned at internalRunCreation.start(run, analytics, starter, actor)      │
│  RunCredentialSource(strict|fallback|local)  ── reveal with actor.runtimeKey (odr_) │
│  MediaCredentialResolver(actor, providerId)  ── MEDIA_API_KEY:<id>                  │
│  routines: owner's live session actor        ── purpose 'routine'                   │
│  project history: PROJECTS_DIR/<id>/.git      ── one version per run (F13e)         │
│  ExecutionIsolation.spawn(handle, invocation) ── the ONLY spawn / signal path       │
└──────┬─────────────────────────────┬───────────────────────────┬────────────────────┘
       │ process (single-user)       │ container (default)       │ uid (retired 2026-11-13 (Q8))
       ▼                             ▼                           ▼
  host child, today's env     docker exec -i --env-file    setuid od-user-<n>, hidepid=2
                              od-user-<hubUserId>          leased from OD_ISOLATION_UID_POOL
                              user home / working tree / run scratch / ro projection
```

Two deployment shapes share the same code:

| | Central (multi-user) | Local (single-user) |
|---|---|---|
| Switch | `OD_MULTI_USER=1` | unset |
| Principal | cookie `od_session` (hub browser login) or `Bearer odc_` | unauthenticated `local-implicit`; an optional Native Hub account requires explicit `OD_HUB_URL` + `OD_HUB_CONTROL_KEY` |
| Credentials | **strict**: Hub reveal only, never app-config / process env | **local**, or **fallback** only with that explicit Native Hub account (Hub value overrides, absent → app-config) |
| Isolation | `container` (default); `uid` was retired 2026-11-13 (Q8); `process` needs `OD_MULTI_USER_ALLOW_SHARED_PROCESS=1` | `process` |
| Directory | partitioned per principal identityKey | singleton |
| Legacy unbound projects | invisible (nobody's) | unchanged |
| Team collaboration | GitLab-backed projects | GitLab-backed projects only; sharing a project's content through the hub was retired (Q-A, 2026-11-16) |

Every slice carries a "single-user unchanged" proof (byte-identical spawn env,
paths, argv when `OD_MULTI_USER` is unset). That proof covers runs and data
paths, not hub sync: since Q7 (2026-11-13) a single-user daemon no longer
auto-publishes project edits to the hub, and since Q-A (2026-11-16) no daemon
shares a project's content through the hub at all.

---

## 2) Landed capabilities by area

Each row: squashed commit · key files · invariants `pnpm guard` enforces ·
user-visible surfaces (UI + CLI). "Spec" = `slices/<file>`; its
"Implementation notes"/"Decisions" section is authoritative for deviations.

### 2.1 App-config credential masking — F10a (`8c21063fe5`)

- **What.** `GET/PUT /api/app-config` never return a stored credential; each
  `CREDENTIAL_ENV_NAMES` value is the strict sentinel `od:masked:<tail4>`.
  A placeholder echoed back in PUT keeps the stored value (restored in
  `writeAppConfig → doWrite` under the write lock); absent key still clears.
  Connection test resolves placeholders server-side and refuses a placeholder
  paired with an endpoint override (`MASKED_CREDENTIAL_ENDPOINT_OVERRIDE`).
- **Files.** `packages/contracts/src/api/app-config.ts` (`CREDENTIAL_ENV_NAMES`,
  `maskAgentCliEnv`, `restoreMaskedCredentials`), `apps/daemon/src/app-config.ts`
  (`maskAppConfigCredentials`), `routes/media.ts`, `routes/chat.ts`,
  `apps/web/src/components/settings/CliEnvSecretField.tsx`.
- **Surfaces.** Settings → configured-key row with Replace / Clear;
  `od config secret list|set|unset` (`--value-file <path|->` only).
- **Spec.** `F10a-app-config-masking.md`. Follow-up not done: echo adoption
  (plaintext lingers in React state until reload).

### 2.2 Hub browser login — F10b (`adc2150a36`)

- **What.** `GET /console/oauth/authorize` + callback run the hub's GitLab PKCE
  flow for a daemon; `POST /api/v1/auth/browser/exchange` (PKCE-bound,
  single-use, 5 min, burn-on-first-touch) mints an `odc_`/`odr_` pair.
  `GET/DELETE /api/v1/me/keys[/:id]` is key self-service with sibling revocation.
- **Files.** `tools/od-hub/migrations/0007_browser_sessions.sql`,
  `src/server/{daemon-redirect,auth-service,http}.ts`, `src/cli/keys.ts`.
- **Config.** `HUB_ALLOWED_DAEMON_REDIRECTS` (exact origins; empty disables).
- **Surfaces.** Native Hub account UI and HTTP self-service for key listing
  and revocation.
- **Spec.** `F10b-hub-browser-login.md`.

### 2.3 Daemon principal layer — F10c (`f6bf83d46f`)

- **What.** With `OD_MULTI_USER=1` every `/api` request resolves a
  `Principal` (`user` | `service` | `local-implicit`) from the `od_session`
  cookie (envelope-encrypted `daemon_sessions` row) or `Bearer odc_` (hub
  `/me`, 60 s cache); loopback bypass and `X-Forwarded-*` identity are gone;
  cookie mutations need a same-origin `Origin` (`auth/csrf.ts`). Startup
  preflight (`auth/multi-user-preflight.ts`) refuses missing
  `OD_SESSION_ENC_KEY` / `OD_HUB_URL` / `OD_PUBLIC_ORIGIN`, provider keys in
  the process env, and an unacknowledged shared-process isolation.
- **Files.** `apps/daemon/src/auth/{principal,resolve-principal,session-store,
  session-cipher,cookies,csrf,hub-client,pending-login,safe-next}.ts`,
  `routes/auth.ts`, `packages/contracts/src/api/auth.ts`.
- **Surfaces.** `/api/auth/{login,callback,logout,me}`; web 401
  `PRINCIPAL_REQUIRED` gate (`runtime/auth/principal-gate.ts`);
  `od auth login|whoami|logout` (`OD_CONTROL_KEY`, `OD_CONTROL_KEY_FILE`).
- **Deviations (landed notes).** Liveness grace measured from the end of the
  60 s interval; hub 403 treated like 401 (revoke); non-Bearer `Authorization`
  is `invalid`, never a cookie fall-through; cookie cleared only when the
  cookie was the failing credential. Multi-replica daemons unsupported
  (in-process pending-login cache).
- **Spec.** `F10c-daemon-principal-layer.md` §13.

### 2.4 Per-principal directory and selectors — F10d (`c62a24dd25`)

- **What.** Workspace directory, exact-authority cache and every hub call are
  partitioned per principal `identityKey` (LRU registry,
  `OD_MAX_ACTIVE_PRINCIPALS`, default 256); the daemon itself has **no** hub
  identity in multi-user. Self-reported `x-od-workspace-*` headers become
  selectors validated against that principal's directory; headerless requests
  get the personal workspace injected, so `project-request-authority.ts` /
  `workspace-resource-mutation.ts` stayed unchanged. Native Hub HTTP is the
  only workspace authority; `/artifacts` is gated; background pollers run with
  no principal; multer routes re-enter the principal context.
- **Files.** `apps/daemon/src/collab/{workspace-authority-registry,
  native-workspace-context,native-workspace-directory,
  default-workspace-headers}.ts`, `auth/principal-context.ts`.
- **Guard.** Workspace identity and directory reads flow through the
  principal-bound Native Hub context; agent-runtime adapters cannot act as a
  workspace authority.
- **Denials.** `PUT /api/workspace/context` → 403 `NOT_AVAILABLE_IN_MULTI_USER`;
  `GET /api/projects` legacy unbound → `[]`; preflight rejects shared
  collaboration credentials in daemon app config.
- **Spec.** `F10d-per-principal-directory.md` §12 (25 landed notes). Owed:
  `od project claim`, identity-keyed hub push subscriptions, per-user
  background hub jobs, persisted per-user workspace pins.

### 2.5 Hub secret store + settings + reveal — F11a+b (`68bea24ebc`)

- **What.** Migration 0008 `user_secrets` (AES-256-GCM envelope, `key_id` as
  GCM AAD, `tail` display-only) + `user_settings` (`UserSettingsDoc`, revision
  CAS). Multi-key `TokenCipher` (`TOKEN_ENC_KEY` current +
  `TOKEN_ENC_KEYS_PREVIOUS`). `POST /api/v1/me/secrets/reveal` is `odr_`-only,
  batch (≤32 names), audited once per 200, decrypt failure soft
  (`secret_unavailable`, nothing revoked). Secret grammar:
  fixed `ANTHROPIC_API_KEY, ANTHROPIC_AUTH_TOKEN, CODEX_API_KEY,
  OPENAI_API_KEY` + `BYOK_API_KEY:<id>` + `MEDIA_API_KEY:<id>`
  (`<id>` = `^[a-z0-9-]{1,32}$`).
- **Files.** `tools/od-hub/src/server/{secret-names,user-settings,
  user-secrets-service,token-cipher}.ts`, `src/cli/{settings,secret}.ts`.
- **Breaking (deploy).** `HUB_REQUIRE_TOKEN_ENC_KEY` defaults on when
  `NODE_ENV=production`: a keyless compose deploy refuses to boot after this
  slice.
- **Surfaces.** Native Hub settings and secret HTTP endpoints plus the account
  UI; values never cross an agent-runtime CLI boundary.
- **Spec.** `F11ab-hub-secret-store.md` §13. Free-text *values* are not
  scanned for smuggled secrets (documented).

### 2.6 Per-run credential injection — F11c+d (`1c3091f033`)

- **What.** `services/run-credentials.ts` `RunCredentialSource` is the single
  seam that turns an agent id into credential-bearing child env. **Strict**
  (multi-user): only names revealed with THIS run's `actor.runtimeKey`;
  app-config / process credential values stripped before merge and re-asserted
  after; fail closed (`HUB_UNAVAILABLE`, `RUNTIME_KEY_REJECTED`,
  `SECRET_MISSING:<name>`, `RUN_ACTOR_REQUIRED`). **Fallback** (local, logged
  into a hub): hub overrides per name, absent/outage → app-config, provider
  401 → one retry with the local value + `SECRET_INVALID`. `run.actor` is
  pinned at the start choke point, inherited by retry/continuation/repair,
  stripped before persistence; replay by another user → `RUN_ACTOR_MISMATCH`.
  BYOK profiles revealed server-side (`BYOK_API_KEY:<id>`). Per-user CLI homes
  under `RUNTIME_DATA_DIR/users/<id>/` (`services/user-runtime-homes.ts`).
- **Guard.** `run start choke point` (`.runs.start(` only inside
  `internal-run-service.ts`); `credential env readers` (every
  `agentCliEnvForAgent(` outside the allowlist wrapped by
  `stripCredentialEnv(` on the same line).
- **AGENTS.md.** "Starting a physical Run" — 4th `actor` param required.
- **Spec.** `F11cd-run-credentials.md`. `daemonInstanceId` = installationId.

### 2.7 User settings API + CLI — F12a (`b052ba9088`)

- **What.** `GET/PUT /api/user/settings`, `GET /api/user/secrets`,
  `PUT/DELETE /api/user/secrets/:name`, `GET/DELETE /api/user/keys[/:id]`
  forward to the Hub with the principal's control key (multi-user) or the
  explicitly configured `OD_HUB_CONTROL_KEY` (local; 404
  `HUB_LOGIN_REQUIRED` when no Native Hub account is configured).
  One two-mode resolver (`auth/hub-target.ts` `createHubTargetResolver`), one
  pure `mapHubFailure`, explicit field picks (no value can leave), credential
  cache invalidated exactly once on 2xx writes, hub 401 revokes the producing
  credential. `PUT /api/app-config` with a plaintext credential key in
  multi-user → 400 `USE_USER_SETTINGS`. Service / tool-token principals →
  403 `USER_PRINCIPAL_REQUIRED`.
- **Files.** `apps/daemon/src/routes/user-settings.ts`, `auth/hub-target.ts`,
  `packages/contracts/src/api/user-settings.ts`.
- **Surfaces.** `od settings get|set` (CAS, exit 3), `od secret list|set|rm`
  (`--value-file` only), `od keys list|revoke`.
- **Spec.** `F12a-user-settings-api-cli.md` §10. Not landed in-slice: the e2e
  passthrough spec `user-settings-passthrough.test.ts` (F12b covered the
  routes through the web account spec instead).

### 2.8 Web multi-user UI — F12b (`8712fb55b7`)

- **What.** P1 `LoginGate` (GitLab sign-in, hub-down countdown, state-mismatch),
  P2 Settings → **Account & keys** (identity card, secrets table tail-only,
  catalog-driven `SecretSheet`, devices/sessions with self-revoke), P3
  credential-source badges (`CredentialSourceBadge`: hub / local fallback /
  missing / process env) + hub BYOK profiles, P4 avatar menu (Local /
  Multi-user pill, isolation label, Sign out), P5 run error copy + CTAs for
  `HUB_UNAVAILABLE`, `SECRET_MISSING/INVALID`, `RUNTIME_KEY_REJECTED`,
  `ISOLATION_*`. Mode has one source: `GET /api/auth/me` via
  `useAuthSession()`; all hub reads/writes via `useUserAccount()`.
- **Files.** `apps/web/src/runtime/auth/use-auth-session.ts`,
  `runtime/account/*`, `components/auth/LoginGate.tsx`,
  `components/settings/account/*`, `components/settings/CredentialSourceBadge.tsx`.
- **Invariant.** Local mode byte-identical except the Account & keys entry,
  the connect-to-hub callout and the Local pill (`e2e/ui/local-mode-unchanged.test.ts`).
- **Spec.** `F12b-web-multi-user-ui.md`. No CLI work (F12a shipped it).

### 2.9 Execution isolation — F13c (`7ff9896257`, follow-ups `72986879f7`)

- **What.** `ExecutionIsolation` is the single spawn and single kill path for
  agent children. `process` reproduces today's spawn options byte-for-byte and
  loads no docker code. `container`: one long-lived sidecar per user
  (`od-user-<hubUserId>`, or per user+project with
  `OD_ISOLATION_SUBJECT_SCOPE=project`), `docker create --init --read-only
  --cap-drop ALL --security-opt no-new-privileges --user <uid>:<gid>`, every
  run `docker exec -i --env-file <0600 file> … /od/bin/od-exec-shim <pidfile>
  -- <agent>`; env travels only in the per-attempt env-file; every bind source
  realpath-checked under `RUNTIME_DATA_DIR`; `run.processGroupId` becomes an
  opaque ownership token (`encodeOwnership`, `od-exec:<subject>:<runId>:<attempt>`);
  termination ladder group-signal → pid → `pkill` by `OD_RUN_ID`; container
  stop is **never** a per-run step (`force_stopped` only when the exec channel
  itself is broken); idle TTL stop / rm TTL / destroy on logout (homes kept);
  restart prewarm; dead-instance reconcile. `uid` (Linux pool,
  `OD_ISOLATION_UID_POOL`, `daemon_isolation_leases`, `hidepid=2` preflight)
  was retired 2026-11-13 (Q8); `OD_EXECUTION_ISOLATION=uid` now fails preflight with
  `ISOLATION_MODE_UNSUPPORTED`.
- **Files.** `apps/daemon/src/services/execution-isolation/{index,process,
  container,docker-client,projection,subject-registry,nofollow}.ts` (`uid.ts`
  retired 2026-11-13 (Q8)),
  `runtimes/isolation-image-staging.ts`, `routes/daemon-isolation.ts`,
  `deploy/agent-image/{Dockerfile,versions.env,od-exec-shim,write-manifest.mjs,
  check-versions.mjs}`, `deploy/docker-compose.multi-user.yml`,
  `deploy/.env.multi-user.example` (`deploy/uid-pool/create-pool.sh` retired 2026-11-13 (Q8)).
- **Guard.** `execution isolation kill path` — no `process.kill(-pgid)` and no
  agent `spawn(` outside `services/execution-isolation/`.
- **AGENTS.md.** Data-root sanctioned exception "Execution-isolation child
  projection"; "Boundary constraints" bullet on the kill path.
- **Surfaces.** `/api/auth/me.isolation` (kind, image digest, subjectScope,
  subjects, notes); `GET /api/runs/:id.isolation`; `GET /api/daemon/isolation/
  subjects`, `POST …/:hubUserId/{stop,purge}` (self or `OD_ADMIN_USERS`; 409
  `ISOLATION_SUBJECT_BUSY` while a run is live); `od daemon isolation
  status|stop <user>|purge <user>`; Settings → Account & keys "Execution
  isolation" block (`IsolationBlock.tsx`); terminals / host-tools open-in →
  403 `ISOLATION_UNSUPPORTED_SURFACE`.
- **Deviations (landed notes).** Interface is `signal/isAlive/waitForExit`
  (not `terminate`); `prepare(PrepareInput)` not `prepare(actor)`; no probe
  `prepare` at boot (synthetic `subjectId:'probe'`); `versions.env` pins only
  `claude, codex, opencode, qwen, copilot, hyperframes` — every other def is
  hidden from `GET /api/agents` in container mode; `OD_AGENTS_ICC` exposed
  because with ICC off subjects cannot reach `od-daemon` on the agent bridge.
- **Spec.** `F13c-execution-isolation.md` §14; runbook `../multi-user.md`.

### 2.10 Media credential path — F13a (`5b30b82875`)

- **What.** `services/media-credentials.ts` `MediaCredentialResolver.resolve(
  actor, providerId, {purpose, caller, runId})` is the only code that turns a
  provider id into a usable API key. Strict is constructed with `local: null`
  and structurally cannot reach the shared `media-config.json`; `baseUrl`/
  `model` come from hub `settings.mediaProviders[id]`. The unscoped disk/env/
  OAuth reader is `readProviderCredentialUnscoped`; the 2-arg
  `resolveProviderConfig` was deleted so arity is the typecheck gate. Actor is
  threaded through `generateMedia`, research, ElevenLabs voices, xAI, BYOK
  tools, memory extraction (run actor for runs, `req.principal` for request
  paths, tool grant bound to the run's pinned actor for `od media|research`
  inside a run). xAI OAuth routes gated `NOT_AVAILABLE_IN_MULTI_USER`; a
  host-identity-only media provider in strict →
  `MEDIA_PROVIDER_UNAVAILABLE_IN_MULTI_USER`; child env strips
  `MEDIA_PROVIDER_ENV_NAMES`; resolved keys exact-value scrubbed from task
  errors / SSE / CLI stderr.
- **Guard.** `media provider config readers` — the file literal,
  `readProviderCredentialUnscoped` and `readMaskedConfig` importable only by the
  seam, the projection, and the legacy migrator; `cli.ts` never imports
  `./media/config.js`.
- **Surfaces.** `GET/PUT /api/media/config` (multi-user: names/baseUrl/model
  only, keys → `USE_USER_SETTINGS`); Settings → Media providers per-provider
  From hub / Local badge, "Manage in Account & keys"; failed media cells
  deep-link `add-account-key` with `MEDIA_API_KEY:<id>` pre-filled;
  `od media generate|wait`, `od research search` work per user.
- **Spec.** `F13a-media-credential-path.md` §10–§12. **E3 (Docker lane,
  container-child `od media` path) deferred** — covered at the route layer with
  `Host: host.docker.internal` only.

### 2.11 Routines owner — F13b (`ed4c7e5d63`)

- **What.** `routines.owner_hub_user_id / owner_user_json / owner_claimed_at /
  last_skip_*`, `routine_runs.actor_user_id`. Scheduled fires run with the
  owner's most recent live daemon-session runtime key
  (`services/routine-owner-actor.ts`, single VALID definition
  `SessionStore.liveSessionsForUser`, no touch, no hub call); no owner →
  `routine_skipped_no_owner`, signed-out owner →
  `routine_skipped_owner_signed_out` (persisted on the row, no run rows).
  Owner-only PATCH/run/crystallize; anyone visible may claim
  (`POST /api/routines/:id/claim` always writes `req.principal`);
  `OD_ADMIN_USERS` grants DELETE only. Manual run = requester's actor. A
  `RUNTIME_KEY_REJECTED` routine run revokes the owner's sessions (self-heal).
  Legacy null-owner rows refuse to run only in multi-user.
- **Surfaces.** P6 `RoutineOwnerChip` (owner, "runs with this user's
  credentials", red absent/signed-out state, Change to me); `od automation
  list|show` owner + last skip columns, `od automation claim <id>`.
- **Spec.** `F13b-routines-owner.md` §11 (D-1…D-10). Orbit still uses
  `backgroundRunActor()`.

### 2.12 Secret rewrap + admin audit — F13d (`5923a5d5e4`)

- **What.** `od-hub admin rewrap --sqlite <file> [--from <keyId>…] [--to
  current] [--batch N] [--dry-run] [--json]`: offline `TOKEN_ENC_KEY` rotation,
  per-row immediate transaction with CAS on `(key_id, value_enc)` and
  read-back verify; dry-run writes nothing (no audit either); exit 0 only when
  no retired/unloadable key still holds rows (3 otherwise; 2 = bad input such
  as a missing sqlite path); `oauth_grants` counted, not rewrapped. Migration
  0009 `audit_log(action, id)` index. Admin console `GET /console/admin/audit`
  for `HUB_ADMIN_USERS` (odc_ Bearer or sealed 8 h `od_hub_console` cookie
  scoped to `/console/admin`, GET-only, value-free); the same filters reach
  `GET /api/v1/admin/audit` through a shared `audit-query.ts`.
- **Files.** `tools/od-hub/src/server/{secret-rewrap-service,audit-query}.ts`,
  `src/admin/rewrap.ts`, `templates/admin-audit.html`.
- **Deferred.** P7 hub `/console/settings` secrets page (served by P2 + CLI).
- **Spec.** `F13d-rewrap-admin-audit.md` §12 (D1–D13); rotation runbook in
  `../multi-user.md` "Hub key rotation".

### 2.13 Project version history — F13e (`a35573025f`)

- **What.** A local git repository at `PROJECTS_DIR/<id>/.git`, driven only by
  the daemon through `services/project-history/git.ts` (execFile, allowlisted
  subcommands + env built from scratch, per-call `-c` neutralization,
  plumbing commits with a private index, blobs hashed `--no-filters`). One
  version per **successful** run (committed after the design-completion gate;
  failed/cancelled/tool-token writes never commit), manual edits coalesce
  1.5 s into `edit:` / `chore:` versions. Author = run actor (hub user) in
  multi-user, fixed `Design Loom` identity locally; committer always the
  product. Append-only, forward-only (restore = new commit, `update-ref` CAS,
  `HISTORY_PROJECT_BUSY` while a run is active). Wire `versionId` = opaque
  40-hex object id. `.git` is a reserved path for every file API.
- **Guard.** `project history git seam` (no `git` spawn outside `git.ts` +
  pre-existing allowlist); `project history vocabulary` (no
  sha/commit/branch/HEAD/revert/checkout in `projectHistory.*` locale values).
- **AGENTS.md.** Data-root exception: `PROJECTS_DIR/<id>/.git` is project
  data; `RUNTIME_DATA_DIR/git-home/` (empty `HOME`, `no-hooks/`, askpass
  stub) is daemon data; the F13c projection gains no file.
- **Surfaces.** `GET /api/projects/:id/history[…]`, version detail, page
  history (`--follow`), compare, version-scoped raw route, restore,
  `PUT /history/settings` (imported folders opt-in); web `ProjectHistoryPanel`,
  `ProjectVersionBanner` (read-only pinned viewer), `VersionCompareView`;
  `od project history|show|restore|compare [--json]`.
- **Spec.** `F13e-project-version-history.md` §14. **E5 container half**: the
  docker-gated lane asserting "subject sees `/workspace/<id>/.git` but no
  `git` process ever runs inside it" is only exercised when
  `OD_E2E_DOCKER=1` — see §7.

### 2.14 GitLab scope + consent — F14a (`155c50ddbb`)

- **What.** Hub `DEVICE_SCOPE` and browser login request
  `read_user api write_repository`; migration 0010 adds `oauth_grants.scope`
  and `users.gitlab_username`; fresh grants require `read_user api write_repository`;
  `GET /api/v1/me` reports `gitlab {url, pagesUrl, id, username, scope,
  scopeSufficient}`; `POST /api/v1/auth/reconsent` (odc_ only) starts a sealed
  one-shot browser code-flow that verifies the proven GitLab account matches
  the requester before storing (mismatch → 403, nothing stored). Daemon
  `requireGitLabScope` gate → 428 `GITLAB_SCOPE_UPGRADE_REQUIRED`
  (`auth/gitlab-scope.ts`). `packages/contracts/src/gitlab/urls.ts`
  `gitlabUrls()` derives every GitLab/Pages URL from the hub-reported instance.
- **Guard.** `gitlab host literal` — no hard-coded SaaS host under
  `apps/daemon/src`, `apps/web/src`, `packages/contracts/src`, `tools/od-hub/src`.
- **Surfaces.** `GET /api/auth/gitlab`, `POST /api/auth/gitlab/reconsent`;
  Account & keys "GitLab access" block (`GitLabAccessBlock.tsx`);
  `od auth gitlab status|reconsent [--json]`.
- **Spec.** `F14a-gitlab-scope-consent.md`. Amended by F14b L3 (the lease is
  the one route that consults scope).

### 2.15 GitLab token lease + workspace merge policy — F14b (`79dd4de739`)

- **What.** `GITLAB_ACCESS_TOKEN` is a hub-only pseudo-secret served through the
  existing `odr_`-only reveal with `purpose {kind:'gitlab', operation,
  projectId?, ref?, rejectedTokenTail?}`; `tools/od-hub/src/server/
  gitlab-token-lease.ts` is the sole caller of `ensureGitLabAccess` /
  `handleRejectedToken`; a matching `rejectedTokenTail` triggers exactly one
  refresh under the per-user lock, a hard reject revokes the user's sessions;
  budgets 60/min, 10 per 2 s, 5 forced refreshes per 5 min
  (`HUB_GITLAB_LEASE_RATE`, numbers only, never off) → 429. Legacy scope →
  `unavailable/scope_insufficient`; no grant (dev-seed) → `no_grant`. Storing
  the pseudo-name → 400 `reserved_secret_name`. Migration 0011
  `workspace_settings` (`direct_merge | requires_approval`,
  `required_approvals` 1..10, revision CAS; personal `u<gitlabId>` fixed
  direct, no row). `GET /api/v1/me/gitlab/groups` (access ≥ 30 floor-clamped,
  30 s cache, policy folded per group) is the only GitLab REST the hub proxies.
- **Guard.** `gitlab token never in agent env` — `HUB_ONLY_REVEAL_NAMES`
  (contracts) never joins `CREDENTIAL_ENV_NAMES`.
- **Surfaces.** Daemon passthrough `GET/PUT /api/workspaces/:id/settings`,
  `GET /api/gitlab/groups` (PUT and groups behind `requireGitLabScope`);
  Settings → Workspace publishing policy (`settings/workspace/
  MergePolicyControl.tsx`, multi-user only); `od workspace merge-policy
  get|set [--approvals n] [--force]` (exit 6 on stale revision), `od auth
  gitlab groups`.
- **Spec.** `F14b-hub-gitlab-token-lease.md` §13 (B1–B13). Residual risk
  recorded in `../multi-user.md` "Residual risks".

### 2.16 In progress — F14c git remote seam + per-user clones (`c667c8049c`, spec only)

Synthesized slice spec landed; implementation not on the branch. Scope:
remote verbs on the F13e `GitTool` (`remote, fetch, push, ls-remote,
for-each-ref, merge-base, merge-tree, symbolic-ref`; never `merge/checkout/
rebase/reset`), `withGitLabToken` closure-only lease, token to git through
`GIT_ASKPASS` fed from the git child's env (`OD_GIT_CREDENTIAL`, host side),
**external git dir** `users/<id>/clones/<projectId>.git` (0700, unmounted) with
`GIT_DIR`+`GIT_WORK_TREE` so the rw-mounted work tree has no `.git`,
`resolveProjectDir(…, { actor })` via an injected `ProjectDirResolver`, F13c
mount row + `assertOwnUserTree`, subject `no-credentials` askpass,
`project_gitlab_sync` table, fake GitLab harness. See
`F14c-git-remote-seam-clones.md` §13 (D1–D14).

### 2.17 Connect an existing project to GitLab — F14i (`75ab8579bb`)

`POST /api/projects/:id/gitlab/connect` moves a personal managed (F13e
in-tree) project into a GitLab namespace without losing a version:
the prior head is pushed verbatim through the same F14d `BootstrapTicket`
one-push gate create uses, plus one daemon-owned `chore: connect to team
version` commit on top (`OD-Kind: connect`, `OD-Connect-From: <priorHead>`).
`metadata.gitlab` and `history.mode:'gitlab'` appear only at READY (M4); a
failed connect leaves the project exactly as it was. Prelaunch shared-project
data is rejected before any scaffold write and is never migrated. Web: "Move
to a team…" in the Design Files project menu and the Recent Projects card
menu for an eligible personal managed project, `ConnectToTeamSheet.tsx`,
`ProjectCreationPendingView`'s
`mode:'connect'` copy variant. CLI: `od project connect`. e2e: `tests/gitlab/
connect.test.ts` (a managed project with run history is connected into a
group; a member joins the now-team project and writes to their own line). See
`slices/F14i-connect-migration-docs.md`.

Landed alongside a pre-existing daemon wiring bug this slice's own e2e test
surfaced: `server.ts`'s `gitlabConnect` dependency object had been passed to
`registerProjectFileRoutes` instead of `registerProjectRoutes` — the two
calls sit far apart in the file and the wrong function's deps type happened
to structurally tolerate the excess property, so `tsc` raised no error while
the connect route silently never registered (404 at the Express layer). Fixed
in the same commit as the e2e test that caught it.

---

## 3) Data & path layout

### 3.1 Daemon data paths

The historical path tree and subject mount examples have been removed. Read the
[root data-directory contract](../../../AGENTS.md#daemon-data-directory-contract)
for the single authoritative path boundary, and the
[current Kubernetes guide](../multi-user.md) for deployment and restore.

### 3.2 Daemon SQLite additions

| Table / column | Slice | Owner |
|---|---|---|
| `daemon_sessions` (id, hub_user_id, control_key_enc, runtime_key_enc, key_id, user_json, created/last_seen/expires/revoked_at, revoke_reason) | F10c | `auth/session-store.ts` |
| `daemon_isolation_subjects`, `daemon_isolation_leases` | F13c | `services/execution-isolation/subject-registry.ts` |
| `routines.owner_hub_user_id / owner_user_json / owner_claimed_at / last_skip_at / last_skip_slot_at / last_skip_reason`; `routine_runs.actor_user_id`, `error_code` | F13b | `db.ts` |
| `agent_sessions.actor_user_id` (resume identity includes actor) | F11c | `db.ts` |
| `messages.history_version_id` | F13e | `db.ts` |
| `project_gitlab_sync` | F14c (planned) | — |

### 3.3 Hub SQLite (`tools/od-hub/migrations/`)

| # | File | Adds |
|---|---|---|
| 0001–0006 | phase 1 (F1–F9) | users, `oauth_grants`, `api_keys`, workspaces/members, device flow + outbox, device code at rest, resources/manifests/receipts, comments, snapshots/`audit_log` |
| 0007 | `browser_sessions.sql` | `browser_sessions` (code_hash PK, PKCE challenge, redirect_uri, control/runtime key ids, consumed_at/result) + `api_keys_user_live` index — F10b |
| 0008 | `user_settings_secrets.sql` | `user_secrets` (PK user_id+name, value_enc, key_id, tail) + `user_secrets_key_id` index; `user_settings` (settings_json ≤32 KiB, revision) — F11a |
| 0009 | `audit_action_index.sql` | `audit_log_action (action, id)` — F13d |
| 0010 | `gitlab_scope.sql` | `users.gitlab_username`, `oauth_grants.scope` — F14a |
| 0011 | `workspace_settings.sql` | `workspace_settings` (workspace_id PK, merge_policy, required_approvals, revision, updated_by/at) — F14b |

Envelope format everywhere: `TokenCipher` `<12 iv><16 tag><ct>`, key id
`k_<sha256(key)[:12]>` used as GCM AAD; `oauth_grants` and `user_secrets` both
record the sealing `key_id`.

### 3.4 Child `OD_DATA_DIR` projection (F13c, `execution-isolation/projection.ts`)

Exactly `PROJECTION_ENTRIES = ['app-config.json', 'media-config.json',
'skills', 'design-systems', 'design-templates']`: `app-config.json` holds
`{installationId, telemetry}` only; `media-config.json` is the daemon copy with
every credential-shaped value replaced by `od:masked:<tail4>`; the three
resource entries are symlinks. Files are 0400, rewritten on every `prepare`.
The deny-list test `apps/daemon/tests/execution-isolation/projection.test.ts`
pins the entry set — adding a file there is the required first step of any
change. Never present: SQLite, full `app-config.json`, `mcp-config`, tokens,
`artifacts/`, `runs/`, another user's data. Child-side `od` subcommands reach
daemon data through `OD_DAEMON_URL` + `OD_TOOL_TOKEN`.

---

## 4) Configuration reference

One line each; details in `../multi-user.md` (daemon/isolation) and
`deploy/od-hub/README.md` + `tools/od-hub/README.md` (hub). Defaults in
parentheses.

**Daemon — mode & identity (F10c/F10d)**

| Env | Meaning |
|---|---|
| `OD_MULTI_USER` | `1` enables the principal layer, strict credentials, isolation preflight |
| `OD_SESSION_ENC_KEY` | 64 hex; envelope key for `daemon_sessions` (required in multi-user) |
| `OD_HUB_URL` | hub origin (https, or http loopback) |
| `OD_PUBLIC_ORIGIN` | browser-visible web/proxy origin; must also be in `OD_ALLOWED_ORIGINS` and the hub's `HUB_ALLOWED_DAEMON_REDIRECTS` |
| `OD_ALLOWED_ORIGINS` | existing origin allowlist; must contain `OD_PUBLIC_ORIGIN` |
| `OD_MULTI_USER_ALLOW_INSECURE_ORIGIN` | accept an http non-loopback `OD_PUBLIC_ORIGIN` (trial only) |
| `OD_MULTI_USER_ALLOW_INSECURE_HUB_URL` | accept an http `OD_HUB_URL` on a private IPv4 literal or dotless compose service name (intranet trial only; mirrors the hub's `HUB_ALLOW_INSECURE_DAEMON_REDIRECTS`) |
| `OD_MULTI_USER_ALLOW_PROCESS_KEYS` | escape: allow `CREDENTIAL_ENV_NAMES` in the daemon process env |
| `OD_MULTI_USER_ALLOW_SHARED_PROCESS` | escape: run multi-user with `process` isolation (flagged in `/api/auth/me` and the avatar menu) |
| `OD_PRINCIPAL_CACHE_MS` | bearer principal cache (60 000) |
| `OD_HUB_GRACE_MS` | cookie liveness grace during a hub outage (60 000, measured after the liveness interval) |
| `OD_SESSION_ABSOLUTE_MAX_DAYS` | absolute session lifetime (90) on top of the 30 d sliding TTL |
| `OD_MAX_ACTIVE_PRINCIPALS` | LRU size of per-principal directory partitions (256) |
| `OD_ADMIN_USERS` | hub user ids: routine DELETE, all isolation subjects, stop/purge others; with `HUB_ADMIN_USERS`: system credential bindings (`GET /api/auth/capabilities` → `isSystemAdmin`), workspace token budgets, the credential owner sweep |
| `OD_ADMIN_CONTACT` | free text (≤ 200 chars) naming whom members ask to raise a workspace budget; shown in Settings → Workspace and the `USAGE_BUDGET_EXCEEDED` message (unset = none) |
| `OD_CREDENTIAL_REVOCATION_CHECK_MS` | re-check interval of live credential-routed runs (300 000; `0` = off; ≥ 10 000); a revoked grant stops the run |
| `OD_CONTROL_KEY`, `OD_CONTROL_KEY_FILE` | CLI bearer sources for `od auth|settings|secret|keys|…` against a multi-user daemon |

**Daemon — execution isolation (F13c)**

| Env | Meaning |
|---|---|
| `OD_EXECUTION_ISOLATION` | `process` \| `container` (`uid` retired 2026-11-13 (Q8): refused with `ISOLATION_MODE_UNSUPPORTED`) |
| `OD_ISOLATION_SUBJECT_SCOPE` | `user` (default) \| `project` |
| `OD_AGENT_IMAGE` | pinned agent image ref@digest |
| `OD_AGENT_UID` | subject uid (daemon's own uid); must match label `org.opendesign.agent-uid` |
| `OD_AGENT_IMAGE_PROVIDES_RESOURCES` | `1` use baked skills/DS/craft/templates; `0` bind-mount daemon copies |
| `OD_AGENT_MEMORY` (2g), `OD_AGENT_PIDS` (512), `OD_AGENT_CPUS`, `OD_AGENT_TMP_SIZE` (512m), `OD_AGENT_SECCOMP`, `OD_AGENT_NETWORK` | container capacity / profile knobs |
| `OD_AGENTS_ICC` | inter-container communication on the agent bridge (`false`) |
| `OD_ISOLATION_DAEMON_URL` | what the child receives as `OD_DAEMON_URL` when the daemon is containerized |
| `OD_ISOLATION_HOST_DATA_DIR` / `OD_DATA_HOST_DIR` | host alias of `RUNTIME_DATA_DIR` for bind sources (compose sets both) |
| `OD_ISOLATION_MOUNT_ALLOWED_ROOTS` | extra roots a linked folder may come from |
| `OD_ISOLATION_IDLE_TTL` (2h), `OD_ISOLATION_RM_TTL` (24h), `OD_ISOLATION_SWEEP_INTERVAL_MS`, `OD_ISOLATION_PREWARM_MAX` | lifecycle |
| `OD_ISOLATION_ALLOW_MOCKS`, `OD_AGENT_IMAGE_MOCKS` | test-only: allow the mocks image |
| `OD_ISOLATION`, `OD_ISOLATION_SUBJECT`, `OD_ISOLATION_ATTEMPT` | child-visible facts (all other `OD_ISOLATION_*`/`OD_AGENT_*`/`DOCKER_*` are stripped) |
| `OD_SANDBOX_MODE` | must be unset in container mode (`ISOLATION_SANDBOX_CONFLICT`) |
| `DOCKER_HOST` | engine endpoint (compose: `tcp://docker-proxy:2375`) |

**Daemon — misc**

| Env | Meaning |
|---|---|
| `OD_ROUTINES_TEST_FIRE_INTERVAL_MS` | F13b test knob, honoured only under vitest / mocks overlay |
| `OD_HISTORY_EDIT_COALESCE_MS` | F13e manual-edit debounce (1500) |
| `OD_GIT_BIN` | git binary for the F13e seam |
| `OD_E2E_DOCKER`, `OD_E2E_AGENT_IMAGE`, `OD_E2E_REBUILD_AGENT_IMAGE` | docker-gated e2e lane switches |

**Hub (`tools/od-hub`)**

| Env | Meaning |
|---|---|
| `GITLAB_URL` | the one self-hosted instance (OAuth, groups, [F14] repos) |
| `GITLAB_OAUTH_CLIENT_ID` / `_SECRET` | OAuth app used for request-bound GitLab sessions; group membership writes use the current operator's OAuth `api` token |
| `GITLAB_PAGES_URL` | Pages origin reported on `/me.gitlab.pagesUrl` (F14a) |
| `GITLAB_MIN_ACCESS_LEVEL` | directory floor (20); groups API clamps to ≥30 regardless |
| `TOKEN_ENC_KEY`, `TOKEN_ENC_KEYS_PREVIOUS` | current + retired envelope keys (F11a) |
| `HUB_REQUIRE_TOKEN_ENC_KEY` | refuse to boot without a key (on when `NODE_ENV=production`) |
| `HUB_ALLOWED_DAEMON_REDIRECTS` | exact daemon callback origins for browser login (F10b) |
| `HUB_CONSOLE_URL` | browser-facing console origin |
| `HUB_ADMIN_USERS` | hub operators: `visibility: all` audit, admin console, workspace-settings write (F13d/F14b) |
| `HUB_GITLAB_LEASE_RATE` | `<perMin>,<burst>,<forcedPer5Min>` (`60,10,5`); cannot be disabled (F14b) |
| `HUB_GITLAB_GROUPS_CACHE_MS` | groups listing reuse (30 000) |
| `HUB_CREDENTIAL_OWNER_SWEEP_MS` | credential owner sweep interval (one day; `0` = off; ≥ 60 000): credentials of owners GitLab blocked or the hub no longer knows are disabled |
| `PRESENCE_TTL_MS` | presence lease (30 000) |

---

## 5) Error codes introduced (`packages/contracts/src/errors.ts` unless hub-side)

**Identity / session (F10c, F10d, F12a).** `PRINCIPAL_REQUIRED` 401 ·
`CSRF_ORIGIN_MISMATCH` 403 · `WORKSPACE_ACCESS_DENIED` 403 ·
`NOT_AVAILABLE_IN_MULTI_USER` 403/404 · `NOT_AVAILABLE_IN_LOCAL_MODE` 404/409 ·
`HUB_LOGIN_REQUIRED` 404 · `USER_PRINCIPAL_REQUIRED` 403 · `HUB_UNAVAILABLE` 503.
Preflight (log + exit): `SESSION_ENC_KEY_MISSING`, `PROCESS_ENV_HAS_CREDENTIALS`,
`ISOLATION_SHARED_PROCESS`, and shared collaboration credentials in app config.

**Credentials (F10a, F11c/d, F12a, F13a).** `MASKED_CREDENTIAL_ENDPOINT_OVERRIDE`
400 · `APP_CONFIG_UNAVAILABLE` 503 · `USE_USER_SETTINGS` 400 ·
`RUN_ACTOR_REQUIRED` · `RUN_ACTOR_MISMATCH` · `RUNTIME_KEY_REJECTED` ·
`SECRET_MISSING` (details `names[0]`, e.g. `MEDIA_API_KEY:openai`) ·
`SECRET_INVALID` · `BYOK_PROFILE_UNKNOWN` ·
`MEDIA_PROVIDER_UNAVAILABLE_IN_MULTI_USER`.

**Routines (F13b).** `ROUTINE_NOT_OWNER` 403 · `ROUTINE_NO_OWNER` 409 ·
`ROUTINE_OWNER_SIGNED_OUT` 409.

**Isolation (F13c).** Preflight: `ISOLATION_DOCKER_UNREACHABLE`,
`ISOLATION_IMAGE_MISSING`, `ISOLATION_UID_MISMATCH`,
`ISOLATION_IMAGE_REVISION_MISMATCH` (warning), `ISOLATION_HOST_DATA_DIR_MISSING`
/ `_UNVERIFIED`, `ISOLATION_DAEMON_URL_MISSING`, `ISOLATION_SANDBOX_CONFLICT`.
Run: `ISOLATION_UNAVAILABLE`, `ISOLATION_SUBJECT_FAILED`,
`ISOLATION_PATH_UNMOUNTED`, `ISOLATION_AGENT_NOT_IN_IMAGE`,
`ISOLATION_EXEC_FAILED`, `ISOLATION_EXEC_LOST`, `ISOLATION_ACTOR_REQUIRED`.
HTTP: `ISOLATION_UNSUPPORTED_SURFACE` 403, `ISOLATION_SUBJECT_BUSY` 409.
Daemon preflight (`OD_MULTI_USER=1`): `ISOLATION_MODE_UNSUPPORTED` for a
retired or unknown `OD_EXECUTION_ISOLATION` value (Q8). The uid-mode codes
(`ISOLATION_POOL_EXHAUSTED`, `ISOLATION_UID_POOL_INVALID`,
`ISOLATION_HIDEPID_MISSING`, `ISOLATION_UID_PRIVILEGE_MISSING`,
`ISOLATION_UID_UNSUPPORTED_PLATFORM`, `ISOLATION_ACL_MISSING`,
`ISOLATION_PROJECT_ACCESS`) were removed with the mode. F14c adds `ISOLATION_PROJECT_DIR_REQUIRED`,
`ISOLATION_SCOPE_UNSUPPORTED` (planned).

**History (F13e).** `HISTORY_UNAVAILABLE`, `HISTORY_DISABLED_FOR_PROJECT`,
`HISTORY_INVALID_VERSION_ID` 400, `HISTORY_VERSION_NOT_FOUND`,
`HISTORY_FILE_NOT_IN_VERSION`, `HISTORY_ENTRY_NOT_A_FILE`,
`HISTORY_PROJECT_BUSY` 409, `HISTORY_CONFLICT`, `HISTORY_REF_MOVED`,
`HISTORY_REPO_LOCKED`, `HISTORY_REPO_READ_ONLY`, `HISTORY_REPO_UNREADABLE`,
`HISTORY_BLOB_TOO_LARGE`, `HISTORY_RESTORE_TOO_LARGE`,
`HISTORY_NOTHING_TO_RESTORE`. SSE diagnostic `history_commit_failed`.

**GitLab (F14a/b landed; more planned in `f14-gitlab-native-projects.md` §4.2).**
`GITLAB_SCOPE_UPGRADE_REQUIRED` 428 · `GITLAB_NOT_CONFIGURED` ·
`GITLAB_LEASE_RATE_LIMITED` 429 · `WORKSPACE_SETTINGS_CONFLICT` 409.

**Hub-side JSON codes (not in contracts).** F10b: `redirect_not_allowed`,
`invalid_grant`, `code_consumed` 410, `key_not_found`. F11a: `invalid_revision`,
`invalid_settings`, `settings_contains_secret {path}`,
`resource_version_conflict {revision}` 409, `invalid_secret_name`,
`invalid_secret_value`, `runtime_key_required` / `control_key_required` 403.
F14a: `reconsent_account_mismatch` 403 (HTML error page). F14b: `reserved_secret_name` 400,
`rate_limited` 429, `gitlab_unavailable` 503, `workspace_forbidden`,
`workspace_not_found`, `workspace_id_mismatch`, `invalid_merge_policy`,
`invalid_required_approvals`, `personal_workspace_fixed_policy` 409; reveal
`reasons`: `not_set | unavailable | no_grant | scope_insufficient`.

Audit actions (hub `audit_log`, details never carry values):
`session_issued`, `session_exchange_rejected`, `session_revoked{trigger}`,
`key_revoked`, `settings_put`, `secret_set`, `secret_delete`, `secret_read`
(+ `operation/projectId/ref/expiresAt/refreshed/rejectedTail` for leases),
`reveal_denied{control_key | rate_limited}`, `secret_unavailable`,
`secrets_rewrapped`, `secret_rewrap_failed`, `console_login`,
`console_admin_denied`, `workspace_settings_put`.

---

## 6) Test harnesses and how to run each slice's tests

### 6.1 Harnesses

| Harness | Where | Used by |
|---|---|---|
| **Fake collab hub** (state machine + Native Hub HTTP/SSE; multi-user identities, `browserLogin`, `requestLog`, settings/secrets/reveal, keys, `/me.gitlab`, groups, workspace settings, lease) | `e2e/lib/collab-hub-core/`, `e2e/lib/playwright/fake-collab-hub.ts`, `e2e/lib/vitest/multi-user-env.ts` | every `e2e/tests/auth/multi-user-*.test.ts`, `e2e/ui/multi-user-*.test.ts` |
| **Fake auth hub** (daemon unit level, `directories` map per key) | `apps/daemon/tests/helpers/fake-auth-hub.ts` | `tests/auth/*.test.ts` |
| **Fake media provider** (records `Authorization` tails) | `e2e/tests/auth/multi-user-media-credentials.test.ts` | F13a E1/E2 |
| **Fake GitLab** (hub tests) | `tools/od-hub/tests/helpers/fake-gitlab.ts` | hub `auth`, `browser-login`, `gitlab-*` tests |
| **Fake docker client** (argv recorder, scripted inspect/top/exec) | `apps/daemon/tests/execution-isolation/fake-docker-client.ts` | `container.test.ts`, `contract.test.ts` |
| **Mock CLIs** (replay-based `claude`/`codex`/… with env dump) | `mocks/bin`, `OD_MOCKS_TRACE`, `OD_MOCKS_NO_DELAY=1`, `OD_MOCKS_ENV_DUMP_DIR` | credential e2e (asserting the child env), routine e2e, container e2e |
| **Conformance** (fake **and** real hub, 20+ checks; `HUB_OWNER_RUNTIME_KEY=odr_…` enables the per-user + lease steps) | `e2e/lib/collab-hub-core/conformance.ts`, `conformance-cli.ts`, `tools/od-hub/scripts/conformance.ts`, `e2e/tests/collab/hub-conformance.test.ts` | F11ab, F12a, F14a, F14b parity |
| **Docker-gated lanes** (`describe.skipIf(!OD_E2E_DOCKER || !dockerAvailable())`) | `e2e/tests/isolation/container-isolation.test.ts`, `deploy/tests/{agent-image,multi-user-compose,od-hub-deploy}.test.ts`; CI job `agent-image-isolation` in `.github/workflows/docker-image.yml` (outside `ci.yml`) | F13c, F13e E5 container half |
| **Guard specs** (synthetic violations against `scripts/guard.ts`) | `e2e/tests/scripts/guard-f10d-boundaries`, `guard-f11c-boundaries`, `guard-f13a-boundaries`, `guard-f13c-kill-path`, `guard-f14b-boundaries`, `project-history-guards`, `gitlab-host-guard` | all |

Process rule (memory `multiuser-loop-process`): on this loaded machine run test
**files one at a time** with a Bash timeout ≤ 240 s; full-server daemon suites
may need `--hookTimeout 60000`.

### 6.2 Per-slice commands

Always first: `pnpm guard && pnpm typecheck`.

| Slice | Commands (file by file) |
|---|---|
| F10a | `pnpm --filter @open-design/contracts test tests/app-config-credentials.test.ts` · daemon `tests/app-config.test.ts`, `tests/routes/app-config-credentials.test.ts`, `tests/connection-test.test.ts`, `tests/cli-config-secret.test.ts` · web `tests/state/config.test.ts`, `tests/components/SettingsDialog.cli-env-credentials.test.tsx` |
| F10b | `pnpm --filter @open-design/tools-od-hub test tests/browser-login.test.ts tests/daemon-redirect.test.ts tests/keys-cli.test.ts tests/store.test.ts` |
| F10c | daemon `tests/auth/{resolve-principal,session-store,session-cipher,csrf,safe-next,multi-user-middleware,multi-user-preflight,single-user-unchanged,log-redaction,session-key-leak,tool-endpoint-match}.test.ts`, `tests/cli-auth.test.ts` · e2e `tests/auth/multi-user-principal.test.ts` |
| F10d | daemon `tests/auth/{multi-user-directory,single-user-unchanged-directory,log-redaction-directory}.test.ts`, `tests/collab/{native-workspace-context,native-workspace-directory,workspace-authority-registry-liveness}.test.ts` · e2e `tests/auth/multi-user-directory-isolation.test.ts`, `tests/scripts/guard-f10d-boundaries.test.ts` |
| F11ab | hub `tests/{store,secret-names,user-settings,user-secrets-server,token-cipher,config,settings-cli,secret-cli}.test.ts` · e2e `tests/collab/hub-secret-catalog-parity.test.ts` (spawns the real hub via tsx) |
| F11cd | daemon `tests/auth/{run-actor,log-redaction-credentials}.test.ts`, `tests/services/run-credentials.test.ts` · e2e `tests/auth/multi-user-credentials.test.ts` (mocks overlay), `tests/auth/local-hub-fallback.test.ts`, `tests/scripts/guard-f11c-boundaries.test.ts` |
| F12a | daemon `tests/routes/user-settings.test.ts`, `tests/routes/app-config-multi-user.test.ts`, `tests/auth/{hub-client,hub-target}.test.ts`, `tests/cli-hub-user.test.ts` · contracts `tests/user-settings.test.ts` |
| F12b | web `tests/runtime/account/*`, `tests/components/{SettingsDialog.account-multi-user,EntryNavRail.account-identity,ChatPane.run-error-account}.test.tsx`, `tests/runtime/entry-rail-account-state.test.ts` · Playwright `e2e/ui/{multi-user-login-gate,multi-user-account-keys,multi-user-account-keys-run,multi-user-avatar-menu,local-mode-unchanged}.test.ts` (workers 1) |
| F13c | daemon `tests/execution-isolation/{process,container,contract,projection,capabilities.subject-scope,runs.termination-through-isolation,image-staging}.test.ts`, `tests/termination-choke-point.test.ts` · e2e `tests/scripts/guard-f13c-kill-path.test.ts` · `node --test deploy/tests/agent-image.test.ts deploy/tests/multi-user-compose.test.ts` · docker: `OD_E2E_DOCKER=1 OD_E2E_AGENT_IMAGE=od-agent-mocks:e2e pnpm --filter @open-design/e2e vitest tests/isolation/container-isolation.test.ts` |
| F13a | daemon `tests/services/media-credentials.test.ts`, `tests/routes/media-credentials-routes.test.ts`, `tests/routes/chat-proxy-media-seed.test.ts` · e2e `tests/auth/multi-user-media-credentials.test.ts`, `tests/auth/local-hub-media-fallback.test.ts`, `tests/scripts/guard-f13a-boundaries.test.ts` · Playwright `e2e/ui/multi-user-media-providers.test.ts` |
| F13b | daemon `tests/{db-routines-owner,routine-owner-actor,routine-owner-key-rejected,routine-routes.owner,routines}.test.ts` · web `tests/runtime/routine-owner.test.ts` · e2e `tests/automations/multi-user-routine-owner.test.ts` |
| F13d | hub `tests/{secret-rewrap,rewrap-cli,admin-audit-console,audit-export,templates,designed-templates,store}.test.ts` |
| F13e | daemon `tests/project-history/*.test.ts` (D1–D10), `tests/critique-conformance-history.test.ts` · e2e `tests/history/{run-creates-version,failed-run-no-version,edit-creates-version,restore-creates-version,multi-user-author,history-hidden-from-files}.test.ts` (E1–E6) · web `tests/components/{FileViewer.manual-edit-history,TasksView.history}.test.tsx` and `tests/**/history*` · e2e `tests/scripts/project-history-guards.test.ts` |
| F14a | hub `tests/gitlab-scope.test.ts` · daemon `tests/auth/gitlab-scope.test.ts` · e2e `tests/auth/multi-user-gitlab-scope.test.ts`, `tests/scripts/gitlab-host-guard.test.ts` · contracts `tests/gitlab-urls*` |
| F14b | hub `tests/{gitlab-token-lease,gitlab-lease-limiter,gitlab-groups,workspace-settings}.test.ts` · daemon `tests/routes/workspace-settings.test.ts` · e2e `tests/collab/workspace-settings-fake-hub.test.ts`, `tests/collab/hub-conformance.test.ts`, `tests/scripts/guard-f14b-boundaries.test.ts` · real hub: `pnpm --filter @open-design/tools-od-hub conformance` |

---

## 7) Known gaps / adjacent issues

Collected from every slice's "Out of scope", "Open questions", "Implementation
notes" and the working memory. Grouped; owner slice in brackets.

**Residual risks of GitLab Community Edition (2026-10-27)**
- `od/*` work lines are protected with push access for Developers, so any
  Developer of the group can push to — or create — another member's line with
  plain git. Design Loom only ever pushes the requester's own line, but GitLab
  does not enforce line ownership.
- `requires_approval` is enforced only inside Design Loom (CE has no approval
  rules API). Anyone with merge rights can still merge in GitLab's own UI.
- A merge done in GitLab's UI reaches Design Loom on the next fetch; until
  then teammates see the previous team version.

**Product / security follow-ups**
- F10a: echo adoption after a successful PUT (plaintext lingers in React state
  until reload); Cancel in `CliEnvSecretField` is deliberately not an undo.
- F10d: detection / connection-test subprocess runs in the daemon's env in
  `process` kind; `OD_MAX_ACTIVE_PRINCIPALS`
  thrash has no back-pressure; team-removal reads are lease-bounded (≤ ~25 s);
  no identity-keyed hub push subscriptions (multi-user opens no upstream
  stream); background hub jobs for user workspaces are inert; `od project claim`
  never landed.
- F11: no `od settings migrate-to-hub`; keys are not rotated mid-run; the
  daemon process holds revealed plaintext in memory (heap dumps are a leak
  surface); BYOK client-upload path in local mode still exists (planned
  removal F12b+1 not done); `MAX_REVEAL_NAMES = 32` untested at scale; orphan
  `BYOK_API_KEY:<id>` rows are not cleaned when a profile is removed.
- F13a: no per-user OAuth borrows (Codex/Hermes/xAI) in multi-user; hub
  `mediaProviders` is per-user only (no fleet-wide base URL); memory
  extraction may issue one reveal per extraction.
- F13b: Orbit still runs with `backgroundRunActor()`; live routine runs are
  not killed on owner revocation; no skip history table.
- F13c: `user` scope mounts the whole `projects/` tree (daemon authz is the
  gate); the socket proxy limits surface, not privilege; no per-user egress
  policy; terminals / host tools are refused, not sandboxed; Windows daemon +
  container unsupported; logout keeps homes (retention/GDPR decision open);
  `versions.env` covers six agents only.
- F13d: `oauth_grants` are not rewrapped (`--include-oauth-grants` follow-up);
  no audit retention policy; P7 hub console secrets page deferred.
- F13e: two concurrent runs in one cwd attribute per file, never per hunk
  (`OD-Contended`); a run starting during a restore may straddle it; git is
  not bundled into packaged desktop builds (tools/pack decision flagged);
  raw 40-hex `versionId` appears in `--json` CLI output (vocabulary concern
  only, not a secret).
- F14b: a stolen `odr_` leases the owner's full-`api` token for ~2 h
  (documented residual; compensating controls in `../multi-user.md`); daemon
  runtime-key rotation on `destroy(user,'revoked')` is F14c work.
- Phase-1 limits still standing: presence is in-memory. (The CAS team-project
  last-push-wins limit went away with the hub-shared project lane, Q-A.)

---

## 7b) Handoff — 2026-09-30 (next owner start here)

**Branch / sync.** `feat/selfhosted-hub` (worktree `bold-golick-506775`),
mirrored to GitLab `main` through the slim `gitlab-main` branch
(`/private/tmp/od-gitlab-sync`): cherry-pick new commits, check
`git diff feat/selfhosted-hub gitlab-main` is empty, `git push gitlab
gitlab-main:main`. Never push the full branch to GitLab.

| Commit | What | Image |
|---|---|---|
| `e6be9af3df` | Pages CI: job image `m.daocloud.io/docker.io/alpine/git:latest`; allowlist keeps fonts/gif/ico/avif/mjs/video; root `public/index.html` → `./main/`; a push refreshes a stale `.gitlab-ci.yml` with one `chore` version. Web: a `PROCESS_FAILED`-only report is not shown as "blocked by its saved validation policy". | daemon `62159f8bb8` |
| `62159f8bb8` | Agent CLIs: claude 2.1.285, codex 0.159.2, opencode 1.18.33, qwen 0.24.7, copilot 1.0.89 | agent `sha256:3852082259a2…` (pinned by `od-probe-62159f8bb8`) |
| `0ffcc05da2` | srcDoc previews on a multi-user daemon mint a scoped preview base for every project (fixes "page loses styles after manual edit") | daemon `0ffcc05da2` |
| `ebf8860a1c` | Composer "+" → 连接/创建远程仓库 (opens the connect-to-team sheet; same gate as the project menu item) | daemon `ebf8860a1c` (current) |
| `15e6099a97` | F16 design doc only | — |

**F16 partly built (status 2026-10-27)** — `slices/F16-hub-sharing-and-visibility.md`
is the spec; all user decisions are in its §7. Built so far: design systems
connect to / are created in GitLab, publish through merge requests, are tagged
`v<semver>` on merge, and can be copied or moved between namespaces. Not built:
visibility writes (the UI only displays GitLab's visibility), `v<n>` tags,
discovery of tags created directly in GitLab, tag retraction warnings, F16c
(plugins/skills in GitLab); hub resource sharing is still live beside GitLab
for team skills/plugins/design systems (hub-shared projects were retired in
Q-A, below), and
public GitLab projects are read live rather than through immutable
snapshots (kept on purpose until the user decides). Q7 (2026-11-13) retired
the parts of hub sharing nothing reached: the `/collab-demo` page, the
`POST /api/projects/:id/collab/{changed,publish,sync-intent}` triggers with
`od collab changed|publish|share`, and the single-user publish watcher.
Owner decision: nobody runs a local single-user daemon attached to a hub
team, so automatic hub publishing from a single-user daemon is no longer
supported. Such a daemon (`OD_HUB_URL` + `OD_HUB_CONTROL_KEY`) can still do an
explicit share or move to a team; later edits are not published, and team
collaboration goes through GitLab-backed projects. Presence, `/collab/status` (it carries the GitLab write answer), workspace
identity/directory and team-resource sharing stay; the remaining decisions
are listed in the Q7 hand-over.

**Q-A (2026-11-16) — hub-shared project lane retired.** Owner decision "删 hub
部分代码". Live census before removal (design-loom, read-only): 0 projects
shared through the hub that are not GitLab-backed, 0 teammate mirrors, hub
`team_projects` empty; the only hub-tagged row is a design-system backing
project (library sharing). Removed from the daemon: `POST
/api/projects/:id/collab/pull`, `PUT /collab/bootstrap`,
`GET /api/workspace/projects/team`, the team-mirror materializer/promotion
journal, authorized staged pull, proactive content pull + background size
guard, content-transfer state, the catalog display/SWR/digest snapshot caches,
the `workspace_projects` reconciler, the first-open placeholder stamp and every
gate on it (the fresh-install wipe guard), `runtime.pullLatest`,
`od collab pull` and `od workspace projects team`. `/move` and `batch-move` to
`team` refuse a project without `metadata.gitlab` with 410 `CAPABILITY_RETIRED`
(`replacement: gitlab_connect`); move to personal still works. Web: no catalog
poll, no auto/deep-link pull, no first-open bootstrap, no sync badges; a
non-GitLab project whose row still says `team` shows a one-line notice and,
for its creator, "Connect to GitLab" (make personal, then the connect sheet —
connect never adopts a legacy share). `GET /collab/status` stays (sync state,
owner, GitLab own-line answer). Kept on purpose: the collab runtime + publish
scheduler (design-system backing-project share, Q-B), the uncached hub catalog
lister behind the comment relay and presence share check (Q-C), the workspace
invalidation poller (context/members only), all DB tables. Hub endpoints:
`/api/v1/team-projects` list/get/put/delete stay (the runtime's catalog sink
for the design-system share and the comment relay's owner lookup call them).
`/api/v1/collab/sync-digest` and `/api/v1/team-projects/:id/pull-authorization`
are no longer called by the daemon — only `e2e/tests/collab/hub-conformance`
exercises them — and can be retired in a later hub-side slice together with
that conformance coverage. `/move` to team also refuses a project without
`metadata.gitlab` in `canMoveToTeam`, and move/batch-move to personal refuse
(409 `PROJECT_MATERIALIZATION_PENDING`, reason
`legacy_hub_share_without_local_content`) a legacy share whose content is not
on this machine, so the legacy connect path never removes the only hub copy. Map: `side-session-notes/q7-collab-map.md` § Q-A.

Summary of what was decided:
1. Sharing works **only through GitLab repositories** under Native Hub
   authority; there is no parallel collaboration transport.
2. **Visibility is GitLab's**: no visibility of our own. Changing it = PUT the
   linked repo's visibility on GitLab with the requester's token; objects with
   no repo are permanently Private; GitLab-side changes sync back (60 s read
   TTL + optional hub webhook).
3. **Versions are git tags** `v<n>` (auto-incrementing; optional label + notes
   in the annotated tag). **Any `v*` tag counts**, including tags created
   directly on GitLab; deleted/moved tags are "retracted" and pinned consumers
   keep their digest with a warning.
4. Permissions: authors manage their own, workspace owner/admin manage all;
   GitLab's own role rules (Maintainer for visibility / repo creation) apply.
5. Order: **F16a** connect an existing design system to GitLab + tag versions
   → **F16b** GitLab-owned visibility → **F16c** plugins/skills in GitLab.

**Open asks not yet scheduled** (from the same session):
- Connect a project to an *existing* GitLab repo or a sub-directory of one
  (today connect only creates a new repo). Needs decisions: whole repo vs
  sub-directory, how histories merge, who wins on conflicts.
- DCE6 design system: add a full "three-level drill-down" layout example
  (`P-NAV-3rd`) to `preview/` and a rule in `DESIGN.md` §9 so generated detail
  pages stop imitating tabs with a hand-rolled sidebar.

**Known baseline test failures observed today** (fail identically on the
parent commit; not caused by these changes): 4 in
`apps/web/tests/components/FileViewer.test.tsx` (cached-source remount,
in-tab presentation downloads, 2× publish help); 8 in
`apps/web/tests/components/ChatComposer*` (send gating / typing loop). The
FileViewer suites also time out under parallel load — run them with
`--no-file-parallelism`. Web typecheck needs `NODE_OPTIONS=--max-old-space-size=8192`
on this machine (exit 137 otherwise).

---

## 8) Roadmap pointer

**Now.** F14c (git remote seam + per-user clones, tournament slice) — spec
landed `c667c8049c`, implementation in progress.

**Next (F14, order a → b → c → d → {e, f} → g → h; i trails e;
`f14-gitlab-native-projects.md` §7).**
F14d scaffold + own-branch commits + push + publish + Pages (tournament) →
F14e switcher + presence + comments-by-ref + read-only viewing →
F14f review + approve/merge UI + CLI → F14g conflict resolver (tournament) →
F14h design systems in GitLab + bulk upgrade → F14i migration (`connect`) +
docs + guards — **landed** (§2.17 above); the retirement of the CAS path and
reclaiming a connected project's inert in-tree repo is a follow-up slice
(F14i §11).

**Later (queued after F14, from working memory).**
1. Stability investigation of high-frequency stock run failures
   (`stability-followup-after-multiuser`).
2. Orthogonal variant expansion — one-click render of all page/component states.
3. Inspect DOM ancestor picker — right-click in comment/edit mode to walk the
   DOM.
4. Document-style prototype — flow/state/notes doc that auto-updates with
   per-page opt-in.
5. Canvas edit mode — Figma/Sketch-style canvas for edit mode (large, design
   first).

---

## 9) Decision log index

Each slice spec ends with a Decisions / Implementation-notes section that is
authoritative over the v2 design. Read the row for the area you are touching.

| Slice | Spec | Decisions / landed-notes section | Highlights |
|---|---|---|---|
| Design v2 | `multi-user-design.md` | §11 (changes vs v1), §8 (F13c deviations) | container/uid isolation as a precondition; local fallback = hub overrides; gateway mode cancelled |
| F14 initiative | `f14-gitlab-native-projects.md` | §10 D1–D20, §11 open questions (answered 2026-09-13, see §8 above) | askpass-from-env token delivery; no daemon refresh; one project id + per-user clones; hub is not a REST proxy; `merge-tree --write-tree`; branch grammar `od/<gitlabId>-<username>/<slug>`; CE approval counting; no git nouns in UI |
| F10a | `slices/F10a-app-config-masking.md` | §1 invariants, §8 out of scope, §9 open questions | strict `od:masked:<tail>` sentinel; whole-map echo; `credentialSource` response-only |
| F10b | `slices/F10b-hub-browser-login.md` | §1 invariants, §9–§10 | two PKCE pairs; exact-origin allowlist; keys minted only at exchange |
| F10c | `slices/F10c-daemon-principal-layer.md` | §13 Implementation notes (11 deviations) | grace after liveness interval; hub 403 ≡ 401; Host-derived CSRF origin; cookie cleared only when it failed |
| F10d | `slices/F10d-per-principal-directory.md` | §12 Implementation notes (25 items), §10 owed | symbol-bound principal; eviction ordering; Native Hub-only authority; ALS re-entry for multer; timer hygiene |
| F11ab | `slices/F11ab-hub-secret-store.md` | §13 Implementation notes, §11–§12 | `HUB_REQUIRE_TOKEN_ENC_KEY` breaking default; `__proto__` refusal; URL query/fragment refused |
| F11cd | `slices/F11cd-run-credentials.md` | §1 invariants C1–C6, §12 single-user proof, §14 open | syntactic guard (no marker comments); `SECRET_INVALID` one retry; `installationId` as `daemonInstanceId` |
| F12a | `slices/F12a-user-settings-api-cli.md` | §10 Implementation notes | `hub-target.ts` factory; 413 pre-check; self-revoke fires for every principal kind |
| F12b | `slices/F12b-web-multi-user-ui.md` | §1 invariants, §11–§12 | one mode source; 409 never replayed; `CliEnvSecretField` not reused for hub secrets |
| F13a | `slices/F13a-media-credential-path.md` | §10 Decisions (14), §11 out of scope, §12 open | candidate 3 over product pick; `local: null` structural strictness; hub-only baseUrl; xAI gated; `agentId = caller` |
| F13b | `slices/F13b-routines-owner.md` | §11 Decisions D-1…D-10 | owner-only edit/run; claim = spend my keys; no touch in gate; skips are not runs |
| F13c | `slices/F13c-execution-isolation.md` | §14 Implementation notes, §12–§13 | `signal/isAlive/waitForExit`; opaque ownership tokens; no probe prepare; six-agent `versions.env`; `user` scope default |
| F13d | `slices/F13d-rewrap-admin-audit.md` | §12 Decisions D1–D13, §5 P7 deferral | `HUB_ADMIN_USERS` identity; CAS on `(key_id, value_enc)`; dry-run writes nothing; exit 3 on unloadable keys |
| F13e | `slices/F13e-project-version-history.md` | §14 Decisions (12), §12 F14 hooks | in-tree `.git`; plumbing + private index; debounce not amend; 40-hex opaque id; `OD-` trailers |
| F14a | `slices/F14a-gitlab-scope-consent.md` | §1 A1–A8 (+ F14b L3 footnote), §10 | scope is a grant property; reconsent reuses the browser flow; `gitlabUrls()` total |
| F14b | `slices/F14b-hub-gitlab-token-lease.md` | §13 Decisions B1–B13, §12 | scope consulted for leases only; one refresh then revoke; limits never off; `HUB_ONLY_REVEAL_NAMES` |
| F14c (spec) | `slices/F14c-git-remote-seam-clones.md` | §13 Decisions D1–D14 | external git dir via `GIT_DIR`; explicit URL on every remote argv; per-mode no-credentials askpass; 403 vs 409 split |
| F14i | `slices/F14i-connect-migration-docs.md` | Supported source, state machine, decisions | managed personal projects only; verbatim push + one daemon-owned commit on top; prelaunch shared data and imported folders are rejected |
| Process | memory `multiuser-loop-process` | — | tournament only for credential/isolation slices; lightweight path otherwise; file-by-file test runs |
