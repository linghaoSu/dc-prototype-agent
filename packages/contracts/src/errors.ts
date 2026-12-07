import type { JsonValue } from './common.js';

export const API_ERROR_CODES = [
  'CAPABILITY_RETIRED',
  // Generic HTTP/API failures.
  'BAD_REQUEST',
  'UNAUTHORIZED',
  'FORBIDDEN',
  'NOT_FOUND',
  /** A preview scope (`/preview/<scope>/`) that expired, was revoked, or never existed. */
  'PREVIEW_SCOPE_NOT_FOUND',
  'CONFLICT',
  'PAYLOAD_TOO_LARGE',
  'UNSUPPORTED_MEDIA_TYPE',
  'VALIDATION_FAILED',
  'AGENT_UNAVAILABLE',
  'AGENT_AUTH_REQUIRED',
  'AGENT_EXECUTION_FAILED',
  // The agent's connection to its model provider was established and then
  // dropped or kept resetting mid-response (e.g. "socket connection was closed
  // unexpectedly", ECONNRESET, "Unable to connect to API", ETIMEDOUT). Distinct
  // from a refused connection that never opened. Transient and retryable;
  // surfaced by the daemon's per-agent failure diagnostics so the UI can show a
  // localized, human-readable reason instead of the raw SDK string, and so
  // triage can count this failure class by code.
  'AGENT_CONNECTION_DROPPED',
  'AGENT_PROMPT_TOO_LARGE',
  // An ACP agent CLI answered `initialize` and then refused to open a session
  // (`session/new` / `session/load`) without naming a cause of its own — the
  // shape Kimi Code 0.37.x / 0.38.0 fails in. Nothing streamed, so the run
  // produced nothing, and re-running the identical request against the
  // identical build only reproduces it. The one variable left is the installed
  // CLI build, so clients render "this version can't start a session — change
  // it, then retry" from THIS code rather than from any sentence the daemon
  // writes: a daemon-authored string never passes through the client's i18n.
  // The agent's own JSON-RPC line stays in the error `message` (it is both the
  // classifier's input and the text the error card shows under details), and
  // `details` carries the runtime identity the localized copy interpolates:
  // `{ kind: 'agent_cli', action: 'update_cli', agent? }`.
  // A handshake failure that DOES name its cause (signed out, throttled, no
  // credit, upstream 5xx) keeps that cause's own code instead.
  'AGENT_CLI_SESSION_REFUSED',
  // An OD Next continuation (clarification answer, production) could not
  // continue the task's locked native session — the resume guard refused it
  // (model / cwd / actor changed, conversation advanced) or the stored session
  // was gone. The task is blocked rather than cold re-seeded; the run's
  // `native_session_resume_refused` diagnostic names the reason.
  'OD_NEXT_SESSION_CONTINUITY_LOST',
  // A GitLab team project created moments ago whose repository GitLab does not
  // list the caller on yet. Retryable (503): the write is held, never refused.
  'GITLAB_PROJECT_PREPARING',
  // A design system that lives in GitLab whose catalogue has not been
  // materialized for this daemon yet (first clone/fetch still running). An
  // agent pull of its files is held (503, retryable), never answered 404.
  'DESIGN_SYSTEM_PREPARING',
  // The agent emitted a fabricated Markdown role marker
  // (`## user` / `## assistant` / `## system`) inside its own response.
  // The chat host parses those lowercase lines as real turn
  // boundaries, so an emission is a prompt-injection attempt the model
  // committed against itself (issue #3247; same class as #2102 /
  // #2464). The daemon detects the marker in the stream, truncates
  // emission at that point, and terminates the agent subprocess
  // (SIGTERM with SIGKILL fallback) so no further tokens or
  // `tool_use` blocks reach the dispatcher. Emitted by
  // `server.ts::abortForRoleMarker` alongside the existing
  // `fabricated_role_marker` warning event. Retryable.
  'ROLE_MARKER_HALLUCINATION',
  // The agent got stuck repeating failing tool calls (e.g. re-running the same
  // Edit that errors "string not found", or the same shell command that keeps
  // exiting non-zero) without making progress. The daemon's tool-loop guard
  // (`tool-loop-guard.ts`) counts consecutive failures and repeats of the same
  // failing action. Only emitted when OD_TOOL_LOOP_GUARD=halt is enabled: at
  // the hard ceiling the guard terminates the run so the agent cannot grind
  // through dozens more identical attempts. The default mode is `warn`, which
  // only surfaces a heads-up `tool_loop` event and never emits this error. The
  // caller should re-check the actual target (the file, the element, the
  // command) before retrying rather than resubmitting the same turn.
  // OD_TOOL_LOOP_GUARD accepts warn|halt|off. Retryable.
  'TOOL_LOOP_DETECTED',
  // The selected runtime agent def (apps/daemon/src/runtimes/defs/*) has
  // a checked-in field that fails strict source-config validation — e.g.
  // a non-integer, NaN, Infinity, or negative `inactivityTimeoutMs`
  // (issue #2467 review on PR #2579). The bug is in the source file;
  // the operator cannot recover the run, the daemon must abort it and
  // surface the def-correctness error so it shows up in dev rather
  // than silently disabling the agent-specific watchdog.
  'AGENT_RUNTIME_DEF_INVALID',
  'PROJECT_NOT_FOUND',
  'PROJECT_MATERIALIZATION_PENDING',
  'DESIGN_RUNTIME_REVISION_CONFLICT',
  'DESIGN_RUNTIME_NOT_COMPILED',
  'DESIGN_RUNTIME_REGISTRY_CHANGE_REQUIRES_UPGRADE',
  'DESIGN_RUNTIME_BINDING_NOT_FOUND',
  'DESIGN_RUNTIME_INVALID_BINDING',
  'DESIGN_RUNTIME_SOURCE_UNAVAILABLE',
  'DESIGN_RUNTIME_COMPILATION_FAILED',
  'DESIGN_RUNTIME_VALIDATION_FAILED',
  'DESIGN_RUNTIME_COMPONENT_NOT_FOUND',
  'DESIGN_RUNTIME_COMPONENT_CHANGE_NOT_FOUND',
  'DESIGN_RUNTIME_COMPONENT_CHANGE_CONFLICT',
  'DESIGN_RUNTIME_UPGRADE_CONFLICT',
  'DESIGN_RUNTIME_UPGRADE_INVALID',
  'DESIGN_RUNTIME_PREVIEW_CONFLICT',
  'DESIGN_RUNTIME_PREVIEW_INVALID',
  'DESIGN_RUNTIME_LEGACY_MIGRATION_CONFLICT',
  'DESIGN_RUNTIME_LEGACY_MIGRATION_INVALID',
  'DESIGN_RUNTIME_VERSION_NOT_FOUND',
  'DESIGN_RUNTIME_VERSION_INVALID',
  'DESIGN_RUNTIME_VERSION_IMMUTABLE',
  'DESIGN_RUNTIME_DEPENDENCY_INVALID',
  'DESIGN_RUNTIME_REGISTRY_LOCKED',
  // Handoff (`POST /api/projects/:id/handoff`): the requested conversation
  // is not in the project, or has no messages to synthesize a handoff from.
  'CONVERSATION_NOT_FOUND',
  // A referenced message (ChatRequest.conversationReferences[].messageId) is not in that conversation.
  'MESSAGE_NOT_FOUND',
  'EMPTY_TRANSCRIPT',
  'FILE_NOT_FOUND',
  'ARTIFACT_NOT_FOUND',
  // The agent emitted a new artifact whose body is dramatically smaller than
  // a prior artifact sharing the same metadata.identifier. Almost always means
  // the agent shipped a placeholder ("see other-file.html in this project",
  // a bare filename string, an empty fallback page) instead of the full
  // document. Configurable via OD_ARTIFACT_STUB_GUARD (reject|warn|off).
  'ARTIFACT_REGRESSION',
  // The daemon's publication guard found unresolved template placeholders
  // (e.g. pitch-deck `Name to confirm` / `$X.XM`) in an HTML/deck artifact
  // body at write time, so the file cannot be published. The caller should
  // supply the missing facts and retry rather than republishing the same
  // body. Returned by `POST /api/projects/:id/files` (and the
  // `tools live-artifacts create` path) as a 422.
  'ARTIFACT_PUBLICATION_BLOCKED',
  'UPSTREAM_UNAVAILABLE',
  'RATE_LIMITED',
  // PR #974 round-4: desktop-paired daemon received an import request
  // but the desktop main process has not yet registered its HMAC secret
  // over sidecar IPC (startup race or daemon-restart-mid-session). The
  // client should retry shortly; the desktop runtime will re-register
  // on its existing retry schedule.
  'DESKTOP_AUTH_PENDING',
  // Agent-facing tool endpoint authorization failures.
  'TOOL_TOKEN_MISSING',
  'TOOL_TOKEN_INVALID',
  'TOOL_TOKEN_EXPIRED',
  'TOOL_ENDPOINT_DENIED',
  'TOOL_OPERATION_DENIED',
  'MEDIA_EXECUTION_DISABLED',
  'MEDIA_SURFACE_DENIED',
  'MEDIA_MODEL_DENIED',
  // Live artifact validation, storage, preview, and refresh failures.
  'LIVE_ARTIFACT_NOT_FOUND',
  'LIVE_ARTIFACT_INVALID',
  'LIVE_ARTIFACT_STORAGE_FAILED',
  'LIVE_ARTIFACT_REFRESH_UNAVAILABLE',
  'LIVE_ARTIFACT_REFRESH_TIMEOUT',
  'REFRESH_LOCKED',
  'REFRESH_TIMED_OUT',
  'REFRESH_FAILED',
  'OUTPUT_TOO_LARGE',
  'TEMPLATE_BINDING_INVALID',
  'REDACTION_REQUIRED',
  // F10a app-config credential masking. The connection test resolves echoed
  // `od:masked:` placeholders against stored app-config: it must refuse when
  // that config cannot be read (otherwise every placeholder silently becomes
  // "drop the key" and the test mis-reports an auth failure), and when the
  // same request tries to redirect the endpoint the stored secret is sent to.
  'APP_CONFIG_UNAVAILABLE',
  'MASKED_CREDENTIAL_ENDPOINT_OVERRIDE',
  // Team-edition copy red-line (AC-9). A frozen or deleted team resource
  // (design system / plugin / skill) may not be copied out to a personal,
  // editable copy — the escape hole that would let a downgraded team keep using
  // frozen content. Enforced server-side by assertTeamResourceCopyAllowed
  // (api/team-resources.ts) at every copy-out route; UI graying is not enough.
  // Workspace-scoped project creation/import failures. These are public route
  // errors shared by ordinary project creation, folder/ZIP import, Desktop
  // host import, and Plugin Remix.
  'WORKSPACE_CONTEXT_INCOMPLETE',
  // The named `(workspaceId, workspaceMemberId)` pair is not a live membership
  // of the caller (nonexistent, removed, deleted, or another member's id). One
  // code for every case so a probe cannot enumerate other tenants' rows.
  'WORKSPACE_ACCESS_DENIED',
  // Header pair and navigation-query pair on one request disagree.
  'WORKSPACE_CONTEXT_CONFLICT',
  'WORKSPACE_PROJECT_PERMISSION_DENIED',
  'WORKSPACE_AUTHORITY_UNAVAILABLE',
  'WORKSPACE_RESOURCE_FROZEN',
  'WORKSPACE_RESOURCE_DELETED',
  // Moving a project into the team space was refused because the team hub
  // already registers the project under a DIFFERENT member's ownership
  // (`team_project_owner_conflict` from the Native Hub). This is a permanent ownership
  // conflict, not a transient failure: retrying cannot succeed until the
  // registered owner unshares the project, so clients must not render it as
  // a "try again later" error.
  'TEAM_PROJECT_OWNER_CONFLICT',
  // `POST /api/runs/:id/steer` (B11 「引导对话」): the run's runtime cannot take
  // a mid-turn user message at all. Only a `promptInputFormat: 'stream-json'`
  // runtime keeps the child's stdin open past the opening prompt; every other
  // runtime closes it together with the prompt, so a later write would go
  // nowhere. This is a permanent property of the selected agent, NOT a
  // transient state — clients must stop advertising the affordance rather than
  // retry. Not retryable.
  'RUN_STEERING_UNSUPPORTED',
  // `POST /api/runs/:id/steer`: the runtime supports steering but this run can
  // no longer receive it — the run reached a terminal status, or its turn ended
  // cleanly and the daemon closed stdin (a `stop_reason: 'tool_use'` pause does
  // NOT close it, and stays steerable). The message was NOT delivered and NOT
  // written to the conversation; the caller should send it as a new turn.
  // Not retryable against the same run.
  'RUN_STEERING_CLOSED',
  // A design-system enrichment ("AI Optimize") run was requested while the
  // same conversation already has a non-terminal run. The enrichment turn is
  // a hidden seeded prompt that refines the registered design system in
  // place, so a second concurrent pass bills twice and races on the same
  // files (2026-07-28: one double-triggered affordance billed two runs). The
  // daemon rejects the newcomer with HTTP 409 and names the run that already
  // owns the conversation in `details` (`DesignSystemEnrichmentInProgressDetails`)
  // so a client can attach to it instead of starting another. Not retryable
  // while that run is active; ordinary chat turns are never gated by this.
  'DESIGN_SYSTEM_ENRICHMENT_IN_PROGRESS',
  // POST /api/projects bounds every read-only preparation step that runs
  // before the project/conversation transaction (design-system and skill
  // validation, plugin and location lookups, plugin registry loads, template
  // seeding) with one request-wide deadline. When the deadline passes the
  // daemon answers HTTP 504 with this code and commits nothing, so a client
  // that already entered an optimistic project surface can roll back to its
  // composer instead of waiting on a stalled create. Retryable: the same
  // client-minted project id may be resubmitted.
  'PROJECT_CREATE_PREPARATION_TIMEOUT',
  // Daemon principal layer (multi-user mode, F10c). `PRINCIPAL_REQUIRED` is
  // the multi-user analogue of `API_TOKEN_REQUIRED`: no resolvable identity
  // (cookie session or odc_ control key). `HUB_UNAVAILABLE` means the
  // identity provider answered 5xx / did not answer — never conflated with
  // 401 so a hub outage cannot log every browser out. `CSRF_ORIGIN_MISMATCH`
  // rejects a cookie-authenticated mutation whose Origin is not the public
  // origin. The `AUTH_*` codes label the browser-login callback failure pages;
  // the two `NOT_AVAILABLE_*` codes answer a mode-specific route called in the
  // other mode.
  'PRINCIPAL_REQUIRED',
  'AUTH_LOGIN_EXPIRED',
  'SESSION_PERSISTENCE_FAILED',
  'HUB_UNAVAILABLE',
  'CSRF_ORIGIN_MISMATCH',
  'AUTH_STATE_MISMATCH',
  'AUTH_LOGIN_RESTART',
  'NOT_AVAILABLE_IN_LOCAL_MODE',
  'NOT_AVAILABLE_IN_MULTI_USER',
  // The capability exists in the product, but depends on an official
  // OpenDesign backend that a fail-closed self-hosted deployment does not use.
  'OFFICIAL_SERVICE_DISABLED',
  // Per-run credential injection (F11c/F11d). A physical Run on a multi-user
  // daemon is pinned to one hub actor (`RUN_ACTOR_REQUIRED` when no principal
  // can serve as one, `RUNTIME_KEY_REQUIRED` when a bare control-key bearer
  // has no odr_ runtime key, `RUN_ACTOR_MISMATCH` when an idempotent replay
  // comes from another user) and reads provider secrets only from the hub
  // (`RUNTIME_KEY_REJECTED` for a hub 401/403, `SECRET_MISSING:<name>` and
  // `SECRET_INVALID:<name>` ride on `run.errorCode` as literal strings with the
  // env name as suffix; the enum stays closed). Server-side BYOK refuses a
  // client-supplied key (`BYOK_CLIENT_KEY_REFUSED`) and names an unknown or
  // unmappable hub profile (`BYOK_PROFILE_UNKNOWN`).
  'RUN_ACTOR_REQUIRED',
  'RUNTIME_KEY_REQUIRED',
  'RUNTIME_KEY_REJECTED',
  'RUN_ACTOR_MISMATCH',
  'SECRET_MISSING',
  'SECRET_INVALID',
  'BYOK_CLIENT_KEY_REFUSED',
  'BYOK_PROFILE_UNKNOWN',
  // F15 user-owned agent login files (strict policy only). `<agentId>` rides on
  // `run.errorCode` as a literal suffix like `SECRET_MISSING:<name>`.
  // `LOGIN_MISSING`: no hub secret and no login file for an agent that has a
  // file table. `LOGIN_INVALID`: the CLI rejected a present login (auth
  // failure). `LOGIN_FILE_INVALID`: the file fails its structural predicate.
  // `LOGIN_FILE_TAMPERED`: a symlink/non-regular target under the per-user home
  // at materialize time; the run does not start. `LOGIN_DISABLED`: the hub
  // refused the reveal because the owner's row is disabled.
  'LOGIN_MISSING',
  'LOGIN_INVALID',
  // `LOGIN_EXPIRED:<agentId>`: like LOGIN_INVALID, but the CLI said why — the
  // stored login's refresh token was reused, revoked or expired upstream
  // (Codex `refresh_token_reused`). The fix is a fresh sign-in, not a retry.
  'LOGIN_EXPIRED',
  'LOGIN_FILE_INVALID',
  'LOGIN_FILE_TAMPERED',
  'LOGIN_DISABLED',
  // P1 credential scopes. `BLOCKED_CREDENTIAL_SCOPE`: the run's credential route
  // (explicit > project > workspace > system) refused; `run.errorCode` is
  // `BLOCKED_CREDENTIAL_SCOPE:<reason>` and the failure details carry
  // `reason` + `hintKey`. `PROVIDER_RUNTIME_UNAVAILABLE`: the route chose a
  // copilot / custom-provider credential but no provider runtime is installed.
  'BLOCKED_CREDENTIAL_SCOPE',
  'PROVIDER_RUNTIME_UNAVAILABLE',
  // docs/next/agent-access.md: the requester has no usable agent (none of
  // Codex / Claude / Cursor is connected). HTTP 424; `details` is
  // `AgentNotConnectedDetails` — the client sends the user to integrate one.
  'AGENT_NOT_CONNECTED',
  // #89 `CREDENTIAL_LOGIN_IN_USE:<agentId>` (conflict, retryable): a rotating
  // native login (codex / claude) shared above personal scope is live in
  // another user's run; one live run per shared login. Retry once it ends.
  'CREDENTIAL_LOGIN_IN_USE',
  // P4 usage budget. `USAGE_BUDGET_EXCEEDED`: the run's workspace already spent
  // its daily token budget (UTC day); the Run is refused before it starts.
  'USAGE_BUDGET_EXCEEDED',
  // F13b routine owner binding. `ROUTINE_NO_OWNER` (409): a legacy multi-user
  // routine has nobody's credentials to spend — claim it first.
  // `ROUTINE_NOT_OWNER` (403): only the owner may edit/run/crystallize (admins
  // may additionally delete). `ROUTINE_OWNER_SIGNED_OUT` (409): manual run by
  // a bearer-only owner with no live browser session.
  'ROUTINE_NO_OWNER',
  'ROUTINE_NOT_OWNER',
  'ROUTINE_OWNER_SIGNED_OUT',
  // F13a media credential path. A media provider whose only credential is a
  // daemon-host identity cannot be resolved
  // per user on a multi-user daemon; the run is told to pick another model.
  // Missing per-user media keys reuse `SECRET_MISSING:MEDIA_API_KEY:<id>`.
  'MEDIA_PROVIDER_UNAVAILABLE_IN_MULTI_USER',
  // `PUT /api/app-config` on a multi-user daemon refuses a shared-home key
  // (`CLAUDE_CONFIG_DIR` / `CODEX_HOME`) or a provider credential
  // key (`CREDENTIAL_ENV_NAMES`); per-user values go through
  // `/api/user/secrets` (`od secret set`).
  'USE_USER_SETTINGS',
  // F12a. `HUB_LOGIN_REQUIRED`: a local-mode daemon has no hub control key
  // (the key is missing or was marked expired) — the /api/user/*
  // surface exists but has nothing to talk to. Distinct from
  // NOT_AVAILABLE_IN_LOCAL_MODE (browser sign-in routes only).
  // `USER_PRINCIPAL_REQUIRED`: a service principal (OD_API_TOKEN / tool
  // token) hit a per-user route; distinct from FORBIDDEN, which is reserved
  // for the hub's own control_key_required.
  'HUB_LOGIN_REQUIRED',
  'USER_PRINCIPAL_REQUIRED',
  // F14a. `GITLAB_NOT_CONFIGURED`: the hub has no GitLab (404).
  // `GITLAB_SCOPE_UPGRADE_REQUIRED` (428): the user's OAuth grant predates the
  // F14 scope; `details.reconsentPath` names the route that widens it.
  'GITLAB_NOT_CONFIGURED',
  'GITLAB_SCOPE_UPGRADE_REQUIRED',
  // F14b. Workspace merge policy passthrough: `WORKSPACE_SETTINGS_CONFLICT`
  // (409, `details.revision` = live revision), `WORKSPACE_MANAGE_REQUIRED`
  // (403, caller is a member but not owner/admin — hub `workspace_forbidden`
  // on PUT), `WORKSPACE_PERSONAL_FIXED_POLICY` (409, personal workspaces have
  // a fixed policy). `GITLAB_LEASE_RATE_LIMITED` (429) is declared now so the
  // F14c daemon lease client and the fake hub agree on the code.
  'WORKSPACE_SETTINGS_CONFLICT',
  'WORKSPACE_MANAGE_REQUIRED',
  // Workspace default design system: the named design system is not in the
  // workspace's catalogue (404), or a group default would name one the
  // members cannot use (422).
  'DESIGN_SYSTEM_NOT_FOUND',
  'DESIGN_SYSTEM_NOT_SHARED',
  'WORKSPACE_PERSONAL_FIXED_POLICY',
  'GITLAB_LEASE_RATE_LIMITED',
  // F13c execution isolation. Preflight codes (`ISOLATION_DOCKER_UNREACHABLE`
  // … `ISOLATION_SANDBOX_CONFLICT`) reject daemon boot; the run-time codes ride
  // on `run.errorCode` / SSE `error` frames when a subject cannot be prepared
  // or an exec channel breaks; `ISOLATION_UNSUPPORTED_SURFACE` answers a
  // host-shell route (terminals, open-in-editor) on an isolated multi-user
  // daemon. (The codes of the retired uid mode are gone; `ISOLATION_UID_MISMATCH`
  // is the Kubernetes agent/daemon uid check.)
  'ISOLATION_DOCKER_UNREACHABLE',
  'ISOLATION_IMAGE_MISSING',
  'ISOLATION_UID_MISMATCH',
  'ISOLATION_IMAGE_REVISION_MISMATCH',
  'ISOLATION_HOST_DATA_DIR_MISSING',
  'ISOLATION_HOST_DATA_DIR_UNVERIFIED',
  'ISOLATION_DAEMON_URL_MISSING',
  'ISOLATION_SANDBOX_CONFLICT',
  'ISOLATION_UNAVAILABLE',
  'ISOLATION_SUBJECT_FAILED',
  'ISOLATION_PATH_UNMOUNTED',
  'ISOLATION_AGENT_NOT_IN_IMAGE',
  'ISOLATION_EXEC_FAILED',
  'ISOLATION_EXEC_LOST',
  'ISOLATION_ACTOR_REQUIRED',
  'ISOLATION_UNSUPPORTED_SURFACE',
  // `ISOLATION_SUBJECT_BUSY`: `/api/daemon/isolation/subjects/:id/{stop,purge}`
  // refused because the target user still has a live run.
  'ISOLATION_SUBJECT_BUSY',
  // F13e project version history (`/api/projects/:id/history*`).
  'HISTORY_UNAVAILABLE',
  'HISTORY_DISABLED_FOR_PROJECT',
  'HISTORY_REPO_READ_ONLY',
  'HISTORY_REPO_UNREADABLE',
  'HISTORY_INVALID_VERSION_ID',
  'HISTORY_VERSION_NOT_FOUND',
  'HISTORY_FILE_NOT_IN_VERSION',
  'HISTORY_ENTRY_NOT_A_FILE',
  'HISTORY_BLOB_TOO_LARGE',
  'HISTORY_PROJECT_BUSY',
  'HISTORY_CONFLICT',
  'HISTORY_NOTHING_TO_RESTORE',
  'HISTORY_REF_MOVED',
  // A live `refs/heads/main.lock` held by another writer; stale ones are cleared automatically.
  'HISTORY_REPO_LOCKED',
  'HISTORY_RESTORE_TOO_LARGE',
  // F14c GitLab-backed projects (`/api/projects/:id/gitlab/*`, the daemon's
  // token lease and remote git seam). `GITLAB_NOT_AVAILABLE_IN_LOCAL_MODE`
  // (409) precedes any hub call on a single-user daemon;
  // `GITLAB_ACTOR_REQUIRED` (403) is a multi-user request with no run actor.
  // `GITLAB_SESSION_REVOKED` (401): the hub refused the lease twice or after a
  // rejected token. `GITLAB_UNAVAILABLE` (503), `GITLAB_FORBIDDEN` (403; a
  // 404 from GitLab hides non-member repos and maps here too),
  // `GITLAB_BRANCH_NOT_OWNED` (403) / `GITLAB_REF_INVALID` (400) from the
  // own-branch grammar, `GITLAB_PUSH_REJECTED` (409, non-fast-forward),
  // `GITLAB_CLONE_QUOTA` (413), `WORK_LINE_BUSY` (409, repo lock held),
  // `HISTORY_REPO_INVALID` (503; the per-user clone has a planted `.git` or an
  // unrecognised git dir — never deleted, an operator inspects it),
  // `PROJECT_NOT_GITLAB` (404). `ISOLATION_PROJECT_DIR_REQUIRED` /
  // `ISOLATION_SCOPE_UNSUPPORTED` (500) are F13c prepare refusals for
  // GitLab projects (no projects-dir fallback, no shared `scope:'user'`).
  // Conversation ownership (multi-user team projects): a teammate may read a
  // conversation but only its owner may rename / delete / edit / send / steer;
  // cancel also allows the run's starter and a GitLab Maintainer+ (403).
  'CONVERSATION_NOT_OWNER',
  'GITLAB_NOT_AVAILABLE_IN_LOCAL_MODE',
  'GITLAB_ACTOR_REQUIRED',
  'GITLAB_SESSION_REVOKED',
  'GITLAB_UNAVAILABLE',
  'GITLAB_FORBIDDEN',
  'GITLAB_BRANCH_NOT_OWNED',
  'GITLAB_REF_INVALID',
  'GITLAB_PUSH_REJECTED',
  'GITLAB_CLONE_QUOTA',
  'WORK_LINE_BUSY',
  'HISTORY_REPO_INVALID',
  'PROJECT_NOT_GITLAB',
  'ISOLATION_PROJECT_DIR_REQUIRED',
  'ISOLATION_SCOPE_UNSUPPORTED',
  // F14d scaffold / own-line / publish. `GITLAB_MAINTAINER_REQUIRED` (403):
  // the live `members/all` check or GitLab's own 403 at `protect`.
  // `GITLAB_PROJECT_EXISTS` (409): the path is taken by a repo that is not an
  // empty one this creator made. `GITLAB_BOOTSTRAP_CLOSED` (409): a bootstrap
  // ticket was requested after the scaffold left step `bootstrap`.
  // `SCAFFOLD_IN_PROGRESS` / `PROJECT_SCAFFOLD_PENDING` (409): the machine is
  // running / the project is not `ready` yet. `GITLAB_MERGE_BLOCKED` (409;
  // `details.reason` 'moved' | 'blocked'), `PUBLISH_HAS_CLASHES` (409),
  // `PUBLISH_APPROVALS_REQUIRED` (409), `GITLAB_CONFLICTS_GIT_TOO_OLD` (501).
  // `SCAFFOLD_FAILED` (500): the scaffold machine stopped on a non-API failure
  // (a filesystem or git error); the row is `failed{step}` and Retry resumes.
  // GitLab's own message rides in `details.gitlabMessage`, token-scrubbed.
  'GITLAB_MAINTAINER_REQUIRED',
  'GITLAB_PROJECT_EXISTS',
  'GITLAB_BOOTSTRAP_CLOSED',
  'SCAFFOLD_IN_PROGRESS',
  'PROJECT_SCAFFOLD_PENDING',
  'GITLAB_MERGE_BLOCKED',
  'PUBLISH_HAS_CLASHES',
  'PUBLISH_APPROVALS_REQUIRED',
  'GITLAB_CONFLICTS_GIT_TOO_OLD',
  // F16b repository visibility. `GITLAB_NOT_CONNECTED` (409): the object is
  // not backed by a GitLab repository, so its visibility is fixed private.
  // `GITLAB_VISIBILITY_FORBIDDEN` (403): GitLab refused the write (Maintainer
  // role required). `GITLAB_VISIBILITY_REJECTED` (409): GitLab refused the
  // value itself (namespace cap, instance policy); its message rides along.
  'GITLAB_NOT_CONNECTED',
  'GITLAB_VISIBILITY_FORBIDDEN',
  'GITLAB_VISIBILITY_REJECTED',
  // F14e update from team (`POST /work/update`). `WORK_UPDATE_HAS_CLASHES`
  // (409, `details.clashes[]`, `details.sessionId?`): pages changed on both
  // sides; the F14g resolver takes over. A live run or unsaved work-tree edits
  // on paths the update changes answer `WORK_LINE_BUSY` (`details.reason`
  // `'run' | 'unsaved'`, `details.paths[]`), exactly like Publish's combine.
  'WORK_UPDATE_HAS_CLASHES',
  // F14i connect an existing project (§5.2, all refused before any row is
  // written). `GITLAB_CONNECT_ALREADY_GITLAB` (409), `GITLAB_CONNECT_IMPORTED_FOLDER`
  // (409: an imported folder's history is the user's own repository),
  // `GITLAB_CONNECT_HISTORY_INVALID` (409; `details.reason` 'invalid' |
  // 'read-only' | 'outside'), `GITLAB_CONNECT_NOT_OWNER_COPY` (409: a member's
  // mirror / placeholder / revoked copy is not content authority),
  // `GITLAB_CONNECT_FORBIDDEN` (403: not the owner and not a workspace admin).
  'GITLAB_CONNECT_ALREADY_GITLAB',
  'GITLAB_CONNECT_IMPORTED_FOLDER',
  'GITLAB_CONNECT_HISTORY_INVALID',
  'GITLAB_CONNECT_NOT_OWNER_COPY',
  'GITLAB_CONNECT_FORBIDDEN',
  'GITLAB_ASSOCIATION_CONFLICTS',
  'GITLAB_ASSOCIATION_UNSUPPORTED',
  'GITLAB_ASSOCIATION_REF_MOVED',
  'GITLAB_REPOSITORY_ALREADY_LINKED',
  // F14f review actions. `REVIEW_SELF_APPROVAL` (403): the author may not
  // approve their own work (refused before any GitLab call). `REVIEW_NOT_FOUND`
  // (404): no such review / not a Design Loom work line. `REVIEW_ALREADY_APPROVED`
  // / `REVIEW_NOT_APPROVED_BY_YOU` (409). `GITLAB_MERGE_BLOCKED.details.reason`
  // gains 'conflicts' (with `paths[]`).
  'REVIEW_SELF_APPROVAL',
  'REVIEW_NOT_FOUND',
  'REVIEW_ALREADY_APPROVED',
  'REVIEW_NOT_APPROVED_BY_YOU',
  // F14g clash resolver. `RESOLVE_NO_SESSION` (404), `RESOLVE_NO_CLASHES`
  // (409: the trees combine cleanly), `RESOLVE_INCOMPLETE` (409, `details.unresolved[]`),
  // `RESOLVE_PICK_UNSUPPORTED` (409: Combine only for non-binary pages),
  // `RESOLVE_RUN_ACTIVE` (409), `RESOLVE_TEAM_MOVED` (409: the fresh fetch moved
  // the team head; session `stale`), `RESOLVE_UNSAVED_EDITS` (409, `details.paths[]`),
  // `RESOLVE_ALREADY_ACCEPTED` (409), `RESOLVE_ENGINE_INVARIANT` (500: K1 scan hit).
  'RESOLVE_NO_SESSION',
  'RESOLVE_NO_CLASHES',
  'RESOLVE_INCOMPLETE',
  'RESOLVE_PICK_UNSUPPORTED',
  'RESOLVE_RUN_ACTIVE',
  'RESOLVE_TEAM_MOVED',
  'RESOLVE_UNSAVED_EDITS',
  'RESOLVE_ALREADY_ACCEPTED',
  'RESOLVE_ENGINE_INVARIANT',
  'SCAFFOLD_FAILED',
  // F14h design systems in GitLab. `DS_VERSION_INVALID` (400): not
  // `<major>.<minor>.<patch>`. `DS_VERSION_NOT_INCREASING` (400): not above the
  // latest version. `DS_VERSION_PROPOSAL_EXISTS` (409): an open/merged proposal
  // already names the version. `DS_VERSION_HEAD_MISMATCH` (409): the team
  // version's latest change does not carry `OD-DS-Version: <v>` (H1; the
  // proposal stays where it was). `DS_VERSION_TAG_EXISTS` (409): the version
  // already exists at other content (H2; never re-pointed). `DS_PACKAGE_INVALID`
  // (400): the package audit failed; `details.issues`. `DS_UPGRADE_NEEDS_REGENERATION`
  // (409): apply requested on a row only the agent can finish. `DS_NOT_GITLAB`
  // (409): the design system does not live in GitLab. `DS_CATALOGUE_STALE`
  // (409, not retryable as-is): the edit was prepared against an older copy of
  // the design system than the requester's work line (a three-way merge
  // conflict, or a catalogue that never recorded its team version); refresh
  // from the team (`POST /api/design-systems/:id/gitlab/catalogue/refresh`,
  // `od ds refresh`) and redo the edit. `DS_GITLAB_SYNC_FAILED` (503,
  // `retryable`): the edit could not be recorded on the requester's work line.
  // F16 `DS_VERSION_RETRACTED` (409): the version tag was removed or moved in
  // GitLab after it was recorded; the version identity is never reused and a
  // lock never resolves to the tag's new target.
  'DS_VERSION_INVALID',
  'DS_VERSION_RETRACTED',
  'DS_VERSION_NOT_INCREASING',
  'DS_VERSION_PROPOSAL_EXISTS',
  'DS_VERSION_HEAD_MISMATCH',
  'DS_VERSION_TAG_EXISTS',
  'DS_PACKAGE_INVALID',
  'DS_UPGRADE_NEEDS_REGENERATION',
  'DS_NOT_GITLAB',
  'DS_CATALOGUE_STALE',
  // #65: `POST …/repair` on a design system whose team version has no damaged binary file.
  'DS_NOTHING_TO_REPAIR',
  // #65: the requester's own line already carries unpublished work; a repair would publish it too.
  'DS_REPAIR_HAS_UNPUBLISHED_WORK',
  'DS_GITLAB_SYNC_FAILED',
  'DAEMON_RESTARTED',
  // Provider runtime (P2): Copilot / custom gateway. AUTH_FAILED = the account
  // or key was refused; UNREACHABLE = upstream outage or timeout (retryable);
  // CREDENTIAL_UNUSABLE = no usable stored secret; MODEL_UNAVAILABLE = a mapped
  // slot is not in the account catalog; ENDPOINT_REJECTED = custom endpoint is
  // malformed or points at a loopback/link-local address; UNSUPPORTED = the
  // provider/method cannot drive the requested runner.
  'PROVIDER_AUTH_FAILED',
  'PROVIDER_UNREACHABLE',
  'PROVIDER_CREDENTIAL_UNUSABLE',
  'PROVIDER_MODEL_UNAVAILABLE',
  'PROVIDER_ENDPOINT_REJECTED',
  'PROVIDER_UNSUPPORTED',
  // #27 agent read-only GitLab access (`/api/gitlab/*`, `od gitlab …`); see
  // `GITLAB_READ_ERROR_CODES` in api/gitlab-read.ts. GitLab's 403 and 404 both
  // become `GITLAB_REPO_UNAVAILABLE` with one body, so existence never leaks.
  'GITLAB_READ_DISABLED',
  'GITLAB_READ_NOT_CONFIGURED',
  'GITLAB_HOST_NOT_CONFIGURED',
  'GITLAB_REPO_UNAVAILABLE',
  'GITLAB_REF_NOT_FOUND',
  'GITLAB_REF_AMBIGUOUS',
  'GITLAB_READ_TOO_LARGE',
  'GITLAB_READ_RATE_LIMITED',
  'GITLAB_READ_RUN_REQUIRED',
  // G3: `od gitlab config` / the local read source exist on a single-user daemon only.
  'GITLAB_READ_CONFIG_LOCAL_ONLY',
  // docs/next/feishu.md: Feishu account linking (`/api/user/feishu*`,
  // `od feishu …`); see `FEISHU_LINK_ERROR_CODES` in api/feishu.ts.
  'FEISHU_NOT_CONFIGURED',
  'FEISHU_STATE_INVALID',
  'FEISHU_DENIED',
  'FEISHU_ACCOUNT_LINKED_ELSEWHERE',
  'FEISHU_EXCHANGE_FAILED',
  'FEISHU_UNAVAILABLE',
  'FEISHU_ONBOARD_NOT_FOUND',
  'FEISHU_ALREADY_LINKED',
  // specs/current/feishu-requirements.md: user authorization + document
  // operations (`/api/user/feishu/authorize*`, `/api/user/feishu/docs/:op`);
  // see `FEISHU_DOC_ERROR_CODES` in api/feishu-docs.ts.
  'FEISHU_NOT_LINKED',
  'FEISHU_NEEDS_AUTH',
  'FEISHU_NOT_APP_LINK',
  'FEISHU_DOC_NOT_FOUND',
  'FEISHU_DOC_FORBIDDEN',
  'FEISHU_RATE_LIMITED',
  'FEISHU_INVALID_REQUEST',
  'FEISHU_DOC_TOO_LARGE',
  // specs/current/feishu-requirements.md §3a: hard write guards.
  'FEISHU_WRITE_NOT_ALLOWED',
  'FEISHU_PROJECT_TARGET_MISSING',
  // Design Loom workbench domain errors.
  'FEATURE_GROUP_NOT_FOUND',
  'WORKBENCH_CHECKPOINT_NOT_FOUND',
  'WORKBENCH_PIN_NOT_FOUND',
  'SHARE_LINK_NOT_FOUND',
  'SHARE_LINK_EXPIRED',
  // External integrations (dev tickets & Feishu bot / task bridge).
  'DEV_TICKET_NOT_FOUND',
  'GITLAB_ISSUE_NOT_FOUND',
  'FEISHU_BOT_UNCONFIGURED',
  'FEISHU_BOT_INVALID_WEBHOOK',
  'FEISHU_BOT_MISSING_SCOPE',
  'FEISHU_TICKET_UNCONFIGURED',
  'INTERNAL_ERROR',
] as const;

export type ApiErrorCode = (typeof API_ERROR_CODES)[number];

export interface ApiError {
  code: ApiErrorCode;
  message: string;
  details?: JsonValue;
  retryable?: boolean;
  requestId?: string;
  taskId?: string;
}

export interface ApiErrorResponse {
  error: ApiError;
}

export type ApiValidationIssue = {
  /** Dot/bracket path, JSON pointer, or form field name that failed validation. */
  path: string;
  message: string;
  code?: string;
};

export type ApiValidationErrorDetails = {
  kind: 'validation';
  issues: ApiValidationIssue[];
};

/** Success payload or shared error envelope for agent-facing daemon tool endpoints. */
export type AgentToolApiResponse<TSuccess> = TSuccess | ApiErrorResponse;

export type LegacyErrorResponse =
  | { error: string }
  | { code: string; error: string };

export type CompatibleErrorResponse = ApiErrorResponse | LegacyErrorResponse;

export interface SseErrorPayload {
  message: string;
  error?: ApiError;
  /**
   * Bounded, secret-redacted tail of what the agent process printed to stderr
   * during this run — the ORIGINAL cause behind a failure whose `message` is
   * necessarily generic (e.g. "…exited without a terminal result").
   *
   * Produced daemon-side by `failureCardStderrTail`, so the bound (a tail of
   * lines, capped in bytes) and the redaction both happen before the text
   * crosses the process boundary. Absent when the run wrote no stderr —
   * consumers must render nothing rather than an empty section.
   */
  stderrTail?: string;
}

export function createApiError(code: ApiErrorCode, message: string, init: Omit<ApiError, 'code' | 'message'> = {}): ApiError {
  return { code, message, ...init };
}

export function createApiErrorResponse(error: ApiError): ApiErrorResponse {
  return { error };
}
