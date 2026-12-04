# Agent access on `next` — three agents, each user's own credentials

Status: done 2026-11-18 — the plan below, then "Final state".
Owner decisions this follows: a **fixed** agent list (Codex, Claude, Cursor),
each user brings their own credential / gateway / model; no OpenCode; no
custom agents; interactive login reuses the existing flow; a user with no
usable agent must integrate first but the product stays readable.

Reference model: fe-agent (`fe-infra/cli/ci-agent`), read-only.

## Before (what `next` inherited)

26 shipped runtime definitions (`apps/daemon/src/runtimes/defs/`) plus local
profiles read from `agents.local.json` at module load.

| | Codex | Claude | Cursor |
|---|---|---|---|
| API key (`native-api-key`) | `OPENAI_API_KEY` / `CODEX_API_KEY` | `ANTHROPIC_API_KEY` (+ OAuth token env) | **missing** — only `CURSOR_AGENT_BIN` |
| Login file (F15) | `CODEX_HOME/auth.json` | `CLAUDE_CONFIG_DIR/.credentials.json` | **missing** |
| Interactive login | `codex login --device-auth` | **missing** | **missing** |
| Custom gateway (P2 `custom-provider`) | `openai-responses` | `anthropic-messages` | not supported (as fe-agent) |
| Model list | `listModels` | `listModels` (+ MMD routes) | `cursor-agent models` |
| Auth check | `login status` | `auth status` | `status` — **wrong**: exits 0 when logged out and ignores `CURSOR_API_KEY` |
| In agent image | yes | yes | **no** — hidden from `/api/agents` in container mode |

Other gaps: the "custom gateway" for agent runs rode `byok-opencode` (an
OpenCode adapter fed a hub BYOK profile); an expired Codex login
(`refresh_token_reused`) surfaced as a generic run failure; there was no
single answer to "can this user run anything at all".

## Verified Cursor CLI facts (package `2026.11.17-f532c45`, linux/x64)

- Login state on Linux is a file: `$XDG_CONFIG_HOME/cursor/auth.json`, default
  `~/.config/cursor/auth.json` (`AGENT_CLI_CREDENTIAL_STORE` unset → file store
  on non-darwin). Shape: `{ "accessToken", "refreshToken", "apiKey"?, "bedrockCredentials"? }`.
- `cursor-agent login` with `NO_OPEN_BROWSER=1` prints a login URL and polls;
  it needs neither a TTY nor stdin.
- `cursor-agent models` exits 1 when not authenticated and honours
  `CURSOR_API_KEY`; `status` is a repository-status command, not auth.
- Distribution: `https://downloads.cursor.com/lab/<version>/linux/<x64|arm64>/agent-cli-package.tar.gz` (≈176 MB), top-level `dist-package/`, entry `dist-package/cursor-agent`.

## Steps

### Step 1 — three agents only
- Registry ships exactly `claude`, `codex`, `cursor-agent`. Every other def,
  its stream format / parser branch, agent-specific modules (OpenCode, Qoder,
  Qwen, Copilot CLI, Pi, ACP family, DSH, plain), CLI flags, web entries,
  mocks and tests are removed. Local agent profiles (`agents.local.json`) are
  removed too: they were a custom-agent mechanism.
- Custom gateway: the agent route for a gateway is the existing P2
  `custom-provider` credential — `openai-responses` runs on Codex,
  `anthropic-messages` on Claude. `byok-opencode` and run-level
  `byokProvider` / `byokProfileId` are gone. **Not servable by Codex or
  Claude:** `openai-chat` (Chat Completions — Codex removed `wire_api = "chat"`),
  and the BYOK protocols `azure`, `google`, `ollama`, `senseaudio`,
  `aihubmix` unless the gateway also speaks Responses or Anthropic Messages.
  Hub BYOK profiles still serve the non-agent paths (memory LLM, chat proxy).
- The Copilot *credential* kind (subscription driving Codex/Claude) stays.

### Step 2 — Cursor credentials and interactive login
- API key: `CURSOR_API_KEY` becomes Cursor's credential env name, so
  `native-api-key` credentials fit the `cursor-agent` runner.
- Login file: `cursor` / `auth.json` row (`oauth_file`) in the daemon, contracts
  and hub tables; subject path `HOME/.config/cursor/auth.json`; present = an
  `accessToken` or `apiKey` string.
- Interactive login: `AGENT_LOGIN_AGENTS = codex | claude | cursor`, same
  service, routes, CLI and dialog. Commands: `codex login --device-auth`,
  `claude auth login` under `script` (it is an Ink TUI that asks for the pasted
  code), `NO_OPEN_BROWSER=1 cursor-agent login`.
- Auth check: Cursor probes with `models`.
- `login_expired`: a login file the agent rejects (Codex `refresh_token_reused`,
  revoked/expired refresh tokens, Claude/Cursor 401 on a stored login) is a
  distinct state, not a generic failure.

### Step 3 — "agent required" state
- `GET /api/agents/access` (contract `AgentAccessResponse`, `od agent access --json`):
  for the current user, each of the three agents with
  `state: not_connected | connected | login_expired` and `via`
  (`api_key | login | provider | shared | local`), plus a top-level `usable` flag.
- Starting a run when no agent is usable fails with HTTP 424
  `AGENT_NOT_CONNECTED` (`details.integratePath`); read-only endpoints are
  unaffected.

### Step 4 — agent image
- Cursor CLI tarball stage (pinned version, arch map, unsafe-path check) in
  `deploy/agent-image/Dockerfile`; opencode / qwen / copilot binaries dropped
  from `versions.env`; Cursor API hosts added to the egress allow-list.

## Final state (2026-11-18)

| | Codex | Claude | Cursor |
|---|---|---|---|
| Runtime id | `codex` | `claude` | `cursor-agent` |
| API key (hub secret or `native-api-key` credential) | `OPENAI_API_KEY` / `CODEX_API_KEY` | `ANTHROPIC_API_KEY` / `ANTHROPIC_AUTH_TOKEN` | `CURSOR_API_KEY` |
| Login file (hub table agent / fileKey) | `codex` / `auth.json` → `CODEX_HOME/auth.json` | `claude` / `.credentials.json` → `CLAUDE_CONFIG_DIR/.credentials.json` | `cursor-agent` / `auth.json` → `HOME/.config/cursor/auth.json` |
| Interactive login (`od auth agent-login`, Account & keys → Sign in) | `codex login --device-auth` | `claude auth login` in a pty | `cursor-agent login` (`NO_OPEN_BROWSER=1`) |
| Custom gateway (`custom-provider` credential) | `openai-responses` | `anthropic-messages` | — |
| Auth check | `login status` | `auth status` | `models` |
| Agent image | npm `@openai/codex@latest` | npm `@anthropic-ai/claude-code@latest` | tarball `CURSOR_CLI_VERSION` |

- Registry: `apps/daemon/src/runtimes/registry.ts` ships exactly these three;
  local agent profiles are gone. Saved preferences naming a removed agent are
  dropped on read (`RETIRED_AGENT_IDS` in `app-config.ts`).
- Gateways: an agent run never uses a hub BYOK profile any more; BYOK profiles
  still serve memory extraction and the API-mode chat proxy. Gateways that
  only speak OpenAI Chat Completions (and BYOK protocols azure, google,
  ollama, senseaudio, aihubmix) cannot drive an agent — Codex dropped
  `wire_api = "chat"` and Claude speaks Anthropic Messages only.
- Login expiry: a run refused on a stored login ends with
  `LOGIN_EXPIRED:<agent>` (the CLI said the token was reused, revoked or
  expired) or `LOGIN_INVALID:<agent>`; the daemon keeps the verdict for the
  login's OWNER and agent (`agent_login_health` in the daemon SQLite; a
  teammate's shared login is the teammate's verdict, a stored login
  credential records none) until a run with that login succeeds or a new
  login is stored. A login whose fingerprint changed is treated as new.
- Access: `GET /api/agents/access[?projectId=]` → `AgentAccessResponse`
  (`packages/contracts/src/api/agent-access.ts`), `od agent access [--json]`
  (exit 3 when nothing is usable; sends the run's `OD_TOOL_TOKEN` inside a
  run, else the resolved control key). `?projectId=` needs read access to the
  project (the same project authorization as every project route); the
  daemon resolves the project's workspace, so the project's AND its team's
  credential bindings count (the hub layers project and workspace bindings
  only when the workspace is named). Inside a run the route is on the tool
  allow-list, the answer is the run actor's (read with its runtime key), and
  only the run's own project may be named (it is the default).
- Run gate: every user-requested run start resolves its agent through one
  rule (`selectRunAgent` in `services/agent-access.ts`): `POST /api/runs`,
  the chat route, a routine's "Run now", and the daemon-started
  requirement-spec, page-state and combine-pages runs. An explicit agent must
  be `connected` for the requester; a default falls back to a connected
  agent; an id of a removed agent from stale settings counts as no request.
  Defaults follow `POST /api/runs` everywhere: team run preference (project,
  then workspace), the requester's personal default, the daemon config, the
  first detected CLI; a requirement-spec retry prefers the source run's agent.
  Otherwise HTTP 424 `AGENT_NOT_CONNECTED`, `details` =
  `{agent, integratePath: '/settings/agents', agents}`, before any lock,
  conversation row or run (conversation ownership is checked first). The
  bindings of the run's project and of its workspace count, so a member who
  relies only on a team binding is admitted (also in `enforce` mode). When
  the credential route refuses an agent (any refused layer, or no binding
  under `enforce`) the entry is `not_connected` with `routeRefusal`
  (`reason`, `hintKey`) — a refused layer never falls through to personal
  keys — and the gate does not answer 424 for it: the run starts and the
  route fails it as `BLOCKED_CREDENTIAL_SCOPE:<reason>` with its hint and
  `credential_denied` audit row, which tell the user what to ask for (a
  binding) better than "connect an agent". A connected agent still wins for
  a default. An
  unreadable answer (hub down) never blocks. Cached answers are dropped when
  credentials, bindings, providers or logins change. The gate applies on
  multi-user daemons (the deployment); a single-user developer daemon keeps
  failing the run itself (`AGENT_UNAVAILABLE`, auth codes), and its
  `GET /api/agents/access` reports detected CLIs as `connected` (detection
  cached for 30 s). Scheduled automation slots are not gated; a stored removed
  agent is refused with a clear message, and missing credentials still fail
  as `LOGIN_MISSING` / `SECRET_MISSING`. A clarification answer stays on the
  agent that asked (it resumes that agent's own session); when that agent was
  removed the answer is refused with 409 `AGENT_UNAVAILABLE` and a new message
  starts a new task on a connected agent.
- Hub: migration `0004_cursor_login_files.sql` adds `cursor-agent` to the
  login-file table, drops stored OpenCode login files (their owners could no
  longer delete them, and `opencode.json` can hold provider keys), stored
  `native-login-json` credentials tagged for OpenCode with their bindings, and
  `opencode` bindings. `CURSOR_API_KEY` is a fixed hub secret name. **The
  next-line hub must use its own database; never point it at the legacy hub's
  database** — this migration would delete the legacy users' OpenCode data.
- Agent image: the Cursor tarball is verified against a sha256 pinned per
  architecture before it is listed or extracted, mirror or not.
- Egress: `api2.cursor.sh`, `api3.cursor.sh` and `platform.claude.com`
  (Claude OAuth exchange/refresh) were added. `repo42.cursor.sh` (Cursor's
  codebase indexing, "codebase synchronization") is deliberately not allowed
  and runs pass `--disable-indexing`, so project content is not uploaded to
  Cursor's repository service. `--disable-indexing` and
  `--disable-auto-update` are hidden switches, so detection probes each as
  `cursor-agent <switch> --version` and passes it only where the build
  accepts it (a build without them would reject every run).

### Not verified without live accounts
- Cursor login and runs end to end (the auth file path, shape, `models`
  probe and `login` behaviour were read from the CLI bundle, not exercised
  against Cursor's servers); whether Cursor rotates its refresh token (it is
  treated as rotating); whether a Cursor run needs hosts beyond the two
  added (in particular that nothing breaks without `repo42.cursor.sh`).
- That `cursor-agent <switch> --version` exits 0 on the pinned build (read
  from the bundle: the switches are root options and `--version` is a root
  option; not executed — the darwin host cannot run the linux bundle).
- `claude auth login` inside the login Pod (pty and pasted code), and that
  Claude 2.1.310 writes `.credentials.json` on Linux after it.
- The exact Codex/Claude/Cursor error text for an expired login beyond the
  patterns matched (`refresh token … already used/expired/invalid/revoked`,
  `refresh_token_reused`).

### Left for later
- The legacy web still carries UI for removed agents (DeepSeek Harness setup,
  Antigravity sign-in, BYOK OpenCode selection); their endpoints are gone. The
  new web app replaces it.
- Tests that used OpenCode or another removed agent as a stub for generic
  behaviour were mostly removed with it; the produced-file, requirement-spec
  and page-state suites were ported to a Cursor fake. Playwright UI specs
  outside CI (`e2e/ui/real-daemon-run`, `settings-api-protocol`,
  `project-management-flows`, `project-spec-panel`, `api-empty-response`,
  `entry-chrome-flows`, `settings-mcp-snippet-chip`) and the e2e Vitest
  `dialog/tool-argument-stream` and `tools-dev/sandbox-mode` still drive
  OpenCode / BYOK OpenCode against the legacy web and will fail until they
  are rewritten for the new web app.
- The `text_artifact` execution profile (agents that cannot write files) has
  no agent behind it now; its prompt and merge code paths remain.
- `tests/project-spec/spec-run.test.ts`: 4 cases fail on `58e38db46a` too
  (before this work, with the original OpenCode mock) — the flow section is
  reported stale right after a full generation (`flow-changed` digest);
  pre-existing, not fixed here.
- `versionPolicy` / `compatibilityProbe` in the runtime types have no user now.
