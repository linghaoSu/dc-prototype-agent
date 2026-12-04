# Directory guide

## Independent fork identity

This repository is **Design Loom**, an independently maintained OpenDesign fork.
The canonical product identity is `DESIGN_LOOM_PRODUCT` in `packages/release`.
User-facing branding and the `od`/`designloom` CLI identity must consume that
identity. Existing `@open-design/*` package names and internal wire identifiers
remain compatibility boundaries, not public product branding. Design Loom ships
only as a web + daemon + hub server deployment; it must not claim an installed
OpenDesign's CLI shim or adopt its data. Keep persisted namespace paths
compatible. Keep upstream attribution and license notices. Work targets the user's fork;
do not open or merge an upstream pull request or push to the upstream project.

The canonical source is the main branch of github.com/linghaoSu/dc-prototype-agent.
Upstream nexu-io/open-design is fetch-only. The deployment project consumes
GitHub Release assets. Verify the remote URL before every push.

This file is the single source of truth for agents entering this repository. Read this file first; after entering `apps/`, `packages/`, `tools/`, or `e2e/`, read that layer's `AGENTS.md` for module-level details. Do not copy module details back into the root file; root stays focused on cross-repository boundaries, workflow, and commands.

## Core documentation index

- Product and onboarding: `README.md`, `docs/i18n/README.zh-CN.md`, `QUICKSTART.md`.
- Contribution and environment: `CONTRIBUTING.md`, `docs/i18n/CONTRIBUTING.zh-CN.md`.
- Architecture and protocols: `docs/architecture.md`, `docs/skills-protocol.md`, `docs/agent-adapters.md`, `docs/modes.md`.
- Design → development handoff: `docs/handoff-for-developers.md` (what `od handoff bundle`, the 开发交付包 export and the MCP `get_handoff` / `get_component_map` / `get_spec` tools give a coding agent, and how to read it — H6).
- Deployment and delivery: `deploy/README.md` (control plane), `deploy/k8s/` (the only deployment target), `deploy/ci/README.md` (GitHub Actions and images), `docs/deployment/multi-user.md`, `docs/deployment/self-hosted-hub.md`, `docs/deployment/self-hosted-hub/CURRENT-STATE.md` (consolidated multi-user + GitLab-native state), `specs/current/design-loom-selfhost-refactor.md` (product delivery status).
- Upstream intake: `docs/upstream-ports.md` (base commit, cherry-pick policy, ledger). See "Upstream ports" below.
- References and current plans: `docs/references.md`, `docs/code-review-guidelines.md`, `specs/current/maintainability-roadmap.md`, `specs/current/chat-panel-next.md` (ChatPanel 重构:基线、任务进度规格、决策记录、踩过的坑 — 改 chat 渲染管线/工具调用展示/执行记录前必读), `specs/current/chat-panel-next-plan.md` (交付计划与纠偏节点), `specs/current/credential-scopes.md` (credential entities, scope bindings, run route resolution, audit, P1 ⇄ P2 provider runtime seam — required before touching `run-credentials.ts` or `services/credentials/`).
- Directory-level agent guidance: `apps/AGENTS.md`, `packages/AGENTS.md`, `tools/AGENTS.md`, `e2e/AGENTS.md`, `apps/web/src/components/chat/AGENTS.md` (chat 组件分层、`--chat-*` 样式接缝、降级形态与测试规约).
- Prompt composition has two independent implementations behind a rollout switch: `docs/prompt-composition.md` (fork point, variant axes, host runtime contract table, worked examples — required before changing any prompt text, in `apps/daemon/src/prompts/`, `packages/contracts/src/prompts/`, or under `plugins/_official/scenarios/od-next-strategy/`). See "Prompt variants" below.

## Workspace directories

- Workspace packages come from `pnpm-workspace.yaml`: `apps/*`, `packages/*`, `tools/*`, and `e2e`.
- Top-level content directories: `skills/` (functional skills the agent invokes mid-task — utilities, briefs, packagers; see `skills/AGENTS.md`), `design-templates/` (rendering catalogue: decks, prototypes, image/video/audio templates; see `design-templates/AGENTS.md` and `specs/current/skills-and-design-templates.md`), `design-systems/` (brand `DESIGN.md` files), `craft/` (universal brand-agnostic craft rules a skill can opt into via `od.craft.requires`), `mocks/` (replay-based mock CLIs for the three shipped agents `claude`/`codex`/`cursor-agent`, built from anonymized Langfuse traces — PATH-overlay drop-in for tests and self-validation; see `mocks/README.md`).
- `apps/web` is the Next.js 16 App Router + React 18 web runtime; do not restore `apps/nextjs`.
- `apps/daemon` is the local privileged daemon and `od` bin. It owns `/api/*`, agent spawning, skills, design systems, artifacts, and static serving.
- `packages/contracts` is the pure TypeScript web/daemon app contract layer.
- `packages/sidecar-proto` owns business DTOs and action names; `packages/sidecar` owns the complete business-agnostic sidecar client boundary and protocol implementation; `packages/platform` owns generic OS process primitives.
- `tools/dev` is the local development lifecycle control plane.
- `e2e` owns user-level end-to-end smoke tests and Playwright UI automation; read `e2e/AGENTS.md` before editing its tests or commands.

## Inactive or placeholder directories

- `apps/nextjs`, `packages/shared`, and `apps/landing-page` have been removed; do not recreate or reference them.
- The Electron desktop distribution and its build/release tooling (`apps/desktop`, `apps/packaged`, `apps/closure`, `shells/`, `packages/standalone`, `packages/download`, `packages/launcher-proto`, `tools/pack`, `tools/release`, `tools/serve`) were removed: Design Loom ships only as the web + daemon + hub server stack. Do not recreate them. Daemon-side desktop seams (`apps/daemon/src/sidecar/server.ts` renderers, `desktop-auth.ts`, sidecar-proto `Desktop*` DTOs) are still present and inert in production; remove them as a unit, not piecemeal.
- `.github/` (GitHub Actions, issue/PR templates) and `tools/pr` (upstream PR-duty automation) were removed. Do not recreate them.
- Local runtime data, `.tmp/`, Playwright reports, and agent scratch directories must stay out of git. For daemon-managed data paths, read and follow **Daemon data directory contract** below; do not restate or improvise path conventions elsewhere.

# Development workflow

## Environment baseline

- Runtime target is Node `~24` and `pnpm@10.33.2`; use Corepack so the pnpm version pinned in `package.json` is selected.
- New project-owned entrypoints, modules, scripts, tests, reporters, and configs should default to TypeScript.
- Residual JavaScript is limited to generated output, vendored dependencies, explicitly documented compatibility build artifacts, and the allowlist in `scripts/guard.ts`.

## Supported platforms

- Production is Linux containers on Kubernetes (see "Deployment shape"). Development is supported on macOS and Linux; WSL2 works like Linux. Native Windows is not a target.
- `better-sqlite3` is compiled from source wherever no prebuilt binary matches Node 24; that needs a C/C++ toolchain and is not a version problem.

## Local lifecycle

- Use `pnpm tools-dev` as the only local development lifecycle entry point.
- Do not add or restore root lifecycle aliases: `pnpm dev`, `pnpm dev:all`, `pnpm daemon`, `pnpm preview`, or `pnpm start`.
- Ports are governed by `tools-dev` flags: `--daemon-port` and `--web-port`.
- `tools-dev` exports `OD_PORT` for the web proxy target and `OD_WEB_PORT` for the web listener; do not use `NEXT_PORT`.

## Daemon data directory contract

This section is the only repository-wide source of truth for daemon-managed
data paths. Every README, guide, deployment note, and operational handoff that
mentions daemon data paths must point here instead of restating the rules.

This boundary is strict. Do not introduce concrete filesystem examples for the
daemon data directory, recommended data directory, shared data directory,
deployment mount, or example data directory. If existing code exposes a legacy
fallback, treat it as implementation detail or a known escape candidate, not as
a documentation pattern to copy. If a change needs a data-path rule that is not
covered here, request a core-maintainer decision in the merge request instead of inventing
a new convention.

The daemon has one active data-root truth source:

- On daemon startup, `apps/daemon/src/server.ts` resolves `OD_DATA_DIR` into
  `RUNTIME_DATA_DIR`.
- All daemon-owned data paths must derive from `RUNTIME_DATA_DIR` or from a
  constant derived from it, such as `PROJECTS_DIR` or `ARTIFACTS_DIR`.
- `PROJECTS_DIR` is the managed-project root. Imported-folder projects are the
  explicit exception: they use `metadata.baseDir` for the user-selected
  external workspace.
- `ARTIFACTS_DIR`, SQLite, app config, memory, automation
  state, plugin state, generated files, logs owned by
  sandbox mode, agent runtime homes, and the per-user `users/<hubUserId>/`
  agent runtime homes a multi-user daemon creates are daemon data and must
  remain under the resolved daemon data root unless this file names a specific
  exception.
- Agent subprocesses receive the resolved daemon data root as `OD_DATA_DIR`.
  They must inherit the daemon's truth source instead of guessing their own
  data path.

Development propagation:

- `tools-dev` consumes sidecar launch/discovery/lifecycle atomics and owns only developer orchestration policy.
- `tools-dev --namespace <name>` does not, by itself, define daemon data
  isolation.
- A development run that needs an isolated daemon data root must pass
  `OD_DATA_DIR` into the daemon process environment. After that, the daemon
  resolves it once and all daemon data paths flow from `RUNTIME_DATA_DIR`.

Sanctioned exceptions:

- `OD_MEDIA_CONFIG_DIR` is a narrow override for `media-config.json` only. It
  is not a second daemon data root.
- `OD_LEGACY_DATA_DIR` is a migration source for legacy data import only. It is
  not an active daemon data root.
- External tool homes such as `CODEX_HOME` are integration inputs, not daemon
  data roots. The daemon must not describe them as OpenDesign runtime data.
- Agent/project-cwd skill staging aliases are not daemon data roots.
- Manifest metadata keys and CSS identifiers are semantic namespaces, not
  filesystem path conventions.
- **Execution-isolation child projection (F13c).** In `OD_MULTI_USER=1` with
  `OD_EXECUTION_ISOLATION=kubernetes`, agent subprocesses do **not**
  receive the daemon's `RUNTIME_DATA_DIR` as `OD_DATA_DIR`. The daemon still
  resolves every path from `RUNTIME_DATA_DIR` on its own side, then hands the
  child `OD_DATA_DIR` pointing at a **read-only projection** derived from
  `RUNTIME_DATA_DIR/users/<hubUserId>/od-data` (installation id and telemetry
  consent, a credential-masked `media-config.json`, and links to the
  user-installed skills, design-systems and design-templates roots). The
  projection is written only by
  `apps/daemon/src/services/execution-isolation/projection.ts`, is regenerated
  on every `prepare`, and never contains SQLite, `app-config.json`,
  `mcp-config`, tokens, `artifacts/`, `runs/`, or another user's data.
  Child-side `od` subcommands reach daemon data through `OD_DAEMON_URL` +
  `OD_TOOL_TOKEN`, not the filesystem. It is not a second data root: nothing
  may be written there by a child, daemon code must not read from it, and no
  file may be added to it without extending the deny-list test in
  `apps/daemon/tests/execution-isolation/projection.test.ts`.
  Kubernetes subjects mount validated subtrees of the daemon's existing PVC
  with `subPath`; `OD_K8S_DATA_PVC` names that volume, whose root is exactly
  the resolved `RUNTIME_DATA_DIR`. It does not define a second data root.
  Subjects run on the daemon's node, receive no service-account token, and
  never mount the volume root. In-tree project `.git` and the daemon's private
  design-system GitLab mirror subtree are masked by read-only empty volumes.
  Imported workspaces outside that PVC, or with a `.git` file, are refused by
  this backend; import their contents into a managed project first.
  Single-user mode never creates the projection.
- `RUNTIME_DATA_DIR/users/<hubUserId>/{home,claude,codex,run-tmp,run-inputs,od-data}`
  are per-user daemon data owned by `services/user-runtime-homes.ts` and
  `services/execution-isolation/`.
- **User login files (F15).** On a multi-user daemon with `OD_LOGIN_FILES=on`,
  a user's hub-stored agent login is materialized into, and read back from,
  the per-user trees above by `apps/daemon/src/services/login-files.ts`. Those
  files are per-user daemon data inside the existing trees — never a data root,
  never in the F13c `od-data` projection, never in argv, logs or SSE. That
  module is the only place their on-disk paths are spelled (`pnpm guard`'s
  `login file path literals` check); single-user daemons never create or read
  them. Module details live in `apps/AGENTS.md`.
- **Per-user GitLab clones (F14c).** On a multi-user daemon a GitLab-backed
  project (`metadata.gitlab`, daemon-written) keeps `PROJECTS_DIR/<id>/` for
  `project.json` only; each user's working copy is
  `RUNTIME_DATA_DIR/users/<hubUserId>/clones/<projectId>/` (the rw-mounted
  work tree, which carries **no `.git` entry**) with its git dir beside it at
  `users/<hubUserId>/clones/<projectId>.git/` (0700, daemon-only, never in a
  mount row). `resolveProjectDir(projectsRoot, id, metadata, { actor })`
  derives the clone from the requester's `actor.hubUserId` through the hook
  `server.ts` installs (`installGitLabCloneResolver`); `projects.ts` never
  learns a data root, and the hook is pure path math (no mkdir, no fetch). A
  clone is created/fetched only by `POST /api/projects/:id/gitlab/fetch`, run
  start, and project open (`services/gitlab/clone.ts`). The leased GitLab
  token exists only inside `withGitLabToken` and as `OD_GIT_CREDENTIAL` in a
  daemon-spawned git child's env (`services/project-history/git.ts`); it never
  reaches argv, a file, or an agent child. `od daemon isolation purge <user>`
  removes `clones/` with the other per-user trees. Single-user daemons and
  non-GitLab projects are byte-identical to before.
- **Clash resolution staging (F14g).** `refs/od-staging/<uuid>` and the
  private `od-index-resolve-*` index files are transient daemon data inside the
  per-user clone git dir (`users/<hubUserId>/clones/<projectId>.git/`): written
  only by `apps/daemon/src/services/gitlab/resolve.ts`, deleted on every
  terminal session state and by the maintenance sweeper, never pushed
  (`assertPushShape` accepts only own-line sources), never a data root, never
  in a mount row. The combine run's scratch tree is the run's own F13c dir,
  `executionIsolation.runTmpDir(handle, run.id).host + '/tree'`
  (`users/<hubUserId>/run-tmp/<runId>/tree`, keyed by the REAL run id — the Run
  is created before the tree is materialized), and it is removed only through
  `executionIsolation.release(handle, run.id)` at harvest. The process kind
  hands an actor-bearing run the same per-user, per-run dir (a no-actor run
  gets `os.tmpdir()/od-run-<runId>`, also removed by `release`), so no two
  runs or users ever share a scratch tree.
- **Agent GitLab read snapshots (#27 G2).** `od gitlab clone-ro` materialises a
  read-only, depth-1 snapshot (no `.git`) into the run's own scratch dir,
  `executionIsolation.runTmpDir(handle, run.id).host + '/gitlab/<repoId>-<sha12>'`,
  removed with the run by `release`; only `services/gitlab/agent-read/clone.ts`
  writes it. Its throwaway git dir lives in a daemon-private `os.tmpdir()`
  temp dir (never the agent-writable run dir) and is deleted before the
  request returns. Neither is a data root, nothing is cached across runs, and
  the F13c projection gains no file.
- **Design systems in GitLab (F14h).** A user design system that lives in a
  GitLab repository keeps its catalogue directory under
  `RUNTIME_DATA_DIR/design-systems/<dir>/` (the daemon's own copy) and is
  addressed by the F14c/F14d services as the hidden project row `ds-<id>`
  (`metadata.kind:'design-system'`, filtered out of every project listing).
  Each user's working copy is `RUNTIME_DATA_DIR/users/<hubUserId>/clones/ds-<id>/`
  with its git dir beside it (`clones/ds-<id>.git`) — the F14c layout verbatim,
  so mount rows, purge and `mapPath` need no new rule. A daemon-owned bare mirror
  `RUNTIME_DATA_DIR/design-systems/gitlab/<id>.git` (0700, never in a mount row,
  no work tree) holds the fetched team heads, `refs/tags/v*` (fetched with
  `--prune`) and daemon-only `refs/od-versions/<tag>` pins of every recorded
  version commit; `materializeVersion` recomputes a version's package from that
  tree on every dependency resolve. Versions are `v<semver>` or `v<n>` tags; the
  in-product flow pushes them only from `services/design-systems/gitlab/versions.ts`
  inside the merging requester's lease, and tags created in GitLab are discovered
  by `tag-discovery.ts` and recorded in SQLite (`design_system_versions`; a removed
  or moved tag is `retracted`, never re-pointed). A dependent's lock names the tag through
  `source.type:'gitlab'` and its `digest` is the tag tree's digest. Neither
  directory is a second data root, and the F13c child projection gains no file
  for them.
- **Project version history (F13e).** `PROJECTS_DIR/<id>/.git` is project data
  owned by `apps/daemon/src/services/project-history/` (a normal repository on
  branch `main`, driven only by the daemon, `.git` reserved so no file API can
  read or write inside it), and `RUNTIME_DATA_DIR/git-home/` is daemon data:
  the empty `HOME` every git child runs with, its `no-hooks/` directory and the
  no-op askpass stub. Neither is a second data root, and the F13c child
  projection gains no file for them. Imported-folder projects that are already
  a git work tree are read-only history; those that are not are off until
  `PUT /api/projects/:id/history/settings` opts them in.
- **Project outline curation.** `.od-outline/log/<ms>-<id>.json` inside a
  project's work tree (`PROJECTS_DIR/<id>/` or the requester's clone) is
  project content, versioned like any file: an append-only log of immutable
  files (one per editing burst; never rewritten after its version, never
  deleted), written only by `apps/daemon/src/services/project-outline/`
  (no-follow writes; the file API cannot create dot-named paths), hidden from
  listings, folded out of change lists, never written into an imported folder. It is not daemon data and
  not a data root; the F13c projection gains no file for it.
- **GitLab scaffold, own line, publish (F14d).** `.gitlab-ci.yml` in a
  GitLab-backed project is daemon-owned like the F13e dotfiles: written once
  in the bootstrap commit from the frozen constant in
  `apps/daemon/src/services/gitlab/pages-ci.ts`, refused on `POST /files`,
  filtered from agent writes. `refs/heads/<default>` is written by the daemon
  exactly once (the bootstrap push behind a single-use ticket); every later
  history write lands on the requester's `od/<gitlabId>-<username>/<slug>` line
  and reaches `main` only through a GitLab merge request the daemon merges
  with a `sha` precondition under the requester's token. `/api/v4` is spelled
  only in `services/gitlab/gitlab-api.ts`; `pnpm guard` enforces both seams.

Known escape candidates that must not be reused:

- Module-level defaults that point at a cwd-relative legacy data directory.
- Helper defaults such as `defaultRegistryRoots()` that recompute a data root
  from `process.env.OD_DATA_DIR` or a cwd fallback instead of receiving
  `RUNTIME_DATA_DIR`.
- `openDatabase(projectRoot)` calls that rely on its fallback instead of
  passing the resolved data root.
- Script help text or examples that suggest concrete legacy data directories.

Do not extend these escape patterns. When a fix is obvious, route the path
through `RUNTIME_DATA_DIR` or an explicit data-root argument. When it is not
obvious, block the merge request and request core-maintainer guidance.

Connecting an existing project (F14i). `POST /api/projects/:id/gitlab/connect`
writes **nothing new on disk**: one commit into the project's existing
in-tree `PROJECTS_DIR/<id>/.git` (F13e data), the requester's clone under
`users/<hubUserId>/clones/<projectId>{,.git}` (F14c layout), and
`project_gitlab_scaffold` / `metadata.gitlab` (F14d). After READY the in-tree
repo and work tree stay where they are, inert; no daemon path reads them for a
GitLab-backed project. Prelaunch shared-project data is unsupported and is
rejected before scaffold creation; connect never migrates or retires it.

## Root command boundary

- Keep root scripts reserved for true repo-level checks and tools control-plane entrypoints: `pnpm guard`, `pnpm typecheck`, `pnpm tools-dev`, and `pnpm tools-od-hub`.
- Do not add root aggregate `pnpm build` or `pnpm test` aliases. Build/test commands must stay package-scoped (`pnpm --filter <package> ...`) or tool-scoped (`pnpm tools-dev ...`).
- Do not add root e2e aliases; e2e package commands and ownership rules live in `e2e/AGENTS.md`.

## CI

GitHub Actions validates pull requests and main on GitHub-hosted runners.
The explicit lanes live in .github/scripts/validate.sh. Updates to a gated
test's path must update that lane in the same change. Read deploy/ci/README.md
for the validation and release contract. Keep builds and image smoke tests online.

## Deployment shape

- Design Loom is a multi-user web + daemon + Native Hub stack on Kubernetes.
  Use the templates in deploy/k8s and supply site-specific endpoints, credentials
  and storage through the deployment project. A release pins the daemon, Hub
  and agent images by digest from one GitHub Release.
- The container starts `node apps/daemon/dist/cli.js` (`deploy/Dockerfile`);
  the daemon sidecar entry is loaded only by `tools-dev`.
- GitLab is the identity, membership, visibility and project-storage
  authority (GitLab-backed projects, F14). Agent runs use
  `OD_EXECUTION_ISOLATION=kubernetes` subjects; data paths follow the
  daemon data directory contract above.

## Boundary constraints

- Tests under `apps/`, `packages/`, and `tools/` live in a package/app/tool-level `tests/` directory sibling to `src/`; keep `src/` source-only and do not add new `*.test.ts` or `*.test.tsx` files under `src/`. Playwright UI automation belongs to `e2e/ui/`, not app packages.
- App packages must not import another app's private `src/` or `tests/` implementation as a shared helper. In particular, `apps/web/**` must not import `apps/daemon/src/**`; web/daemon integration belongs behind HTTP APIs, `packages/contracts`, and app-local provider boundaries.
- Cross-app, cross-runtime, or repository-resource consistency checks belong in `e2e/tests/` when they need to observe more than one app/package boundary; promote reusable logic to a pure package instead of borrowing another app's private source.
- Agent child processes are spawned and signalled only through `apps/daemon/src/services/execution-isolation/`; `pnpm guard`'s `execution isolation kill path` check enforces that no other daemon module calls `process.kill(-pgid)` or spawns an agent child from `server.ts`.
- Project version history spawns `git` only through `apps/daemon/src/services/project-history/git.ts` (`execFile`, allowlisted subcommands, an env built from scratch, per-call `-c` neutralization, `--end-of-options` and `:(literal,top)` pathspecs, private index, CAS `update-ref`; never `add -A`, `commit --amend`, `reset`, `checkout`). Pre-existing unrelated git callers stay on the guard's allowlist. Contracts, CLI human output, and every `projectHistory.*` locale value speak of versions, runs, restore and compare — never sha/commit/branch/HEAD/revert/checkout. `pnpm guard`'s `project history git seam` and `project history vocabulary` checks enforce both (F13e).
- Media provider keys (image/video/audio renderers, ElevenLabs voices, Tavily research, xAI search, BYOK tool fallbacks, memory extraction) are resolved only through `apps/daemon/src/services/media-credentials.ts` (`MediaCredentialResolver.resolve(actor, providerId, ctx)`), which is the single importer of the unscoped reader `readProviderCredentialUnscoped` and of `readMaskedConfig`; the `media-config.json` literal may appear only there, in the execution-isolation projection and in the legacy migrator, and `cli.ts` never imports `./media/config.js`. `pnpm guard`'s `media provider config readers` check enforces this syntactically (F13a M1).
- Keep shared API DTOs, SSE event unions, error shapes, task shapes, and example payloads in `packages/contracts`; update contracts before wiring divergent web/daemon request or response shapes.
- Keep `packages/contracts` pure TypeScript and free of Next.js, Express, Node filesystem/process APIs, browser APIs, SQLite, daemon internals, and sidecar control-plane dependencies.
- Keep project-owned entrypoints, modules, scripts, tests, reporters, and configs TypeScript-first; generated `dist/*.js` is runtime output, and source edits belong in `.ts` files.
- New `.js`, `.mjs`, or `.cjs` files need an explicit generated/vendor/compatibility reason and must pass `pnpm guard`.
- App business logic must not know about sidecar/control-plane concepts. Keep sidecar awareness in `apps/<app>/sidecar`.
- Shared web/daemon app contracts belong in `packages/contracts`; that package must not depend on Next.js, Express, Node filesystem/process APIs, browser APIs, SQLite, daemon internals, or the sidecar control-plane protocol.
- Sidecar process stamps must have exactly five fields: `channel`, `namespace`, `source`, `mode`, and `app`. IPC is private implementation detail and is never a stamp field.
- Sidecar identity is argv-only. Do not create identity/state files derived from a stamp.
- Orchestration layers (`tools-dev`) must call `@open-design/sidecar` client/atomic primitives; do not expose argv assembly, IPC paths, or process scans.
- Default runtime files live under `<project-root>/.tmp/<source>/<namespace>/...`; private IPC endpoints are derived by `@open-design/sidecar` from the five-field stamp and the current OS principal. POSIX endpoints use a principal-scoped, hashed directory under the OS temporary directory; callers must treat the concrete path as opaque.

## Capability exposure (UI/CLI dual-track)

Every user-facing capability must be reachable through both the web UI **and** the `od` CLI (`apps/daemon/src/cli.ts`). Shipping a feature with only one of the two surfaces is a regression.

- The CLI is the embeddability contract. External agents (hermes-agent, openclaw, custom Slack/Discord bots, scripts invoked from another shell) drive OpenDesign through `od` subcommands — they do not render the web UI. If a capability is UI-only, it cannot be composed into those external agents.
- Both surfaces must call the same `/api/*` endpoints; do not let the CLI talk to one shape and the UI to another. The daemon HTTP layer is the single source of truth, with `packages/contracts` carrying the shared DTOs.
- The CLI form must support `--json` for machine-readable output and accept long-form prompts via `--prompt-file <path|->`, so jobs that pipe through `xargs`, `jq`, and `<heredoc` stay clean.
- Adding a new capability is a three-step closure: HTTP endpoint in `apps/daemon/src/*-routes.ts` (with a contract type in `packages/contracts/src/api/`), UI surface in `apps/web/src/`, and `od <capability>` subcommand in `apps/daemon/src/cli.ts` registered through `SUBCOMMAND_MAP`. Land all three in the same change; do not stage them across merge requests.
- Every subcommand file is imported at the top of `cli.ts`, so whatever a new subcommand imports is paid by every `od` call, including `od` inside agent runs. `apps/daemon/tests/cli-cold-start.test.ts` pins `od --help` to a daemon-module budget and a total-module budget (constants at the top of that test; rationale in `docs/adr/0001-centralize-daemon-startup.md`). Load heavy services lazily inside the handler; raising a budget is a deliberate, reviewed decision.
- The merge request template's Surface area checklist must reflect *both* surfaces. If you ticked UI, tick CLI too — and vice-versa — or explain in the description why the missing surface is genuinely not applicable (e.g. an internal-only daemon health probe). "I'll do the CLI later" is not a valid reason.
- Existing reference points: `od automation …` mirrors the Automations tab against `/api/routines`; `od plugin …`, `od project …`, `od media …`, `od mcp …`, `od research …` follow the same shape. Copy that pattern for new capabilities. `od project history|show|restore|compare` mirror the History panel, version viewer, compare view and restore dialog against `/api/projects/:id/history*` (F13e); `restore` without `--yes` prints the plan and exits 2 on a non-TTY. `od project work|view|copy-page` and `history --line` mirror the work switcher, read-only teammate viewing and the copy-pages sheet against `/api/projects/:id/work*` and `history?ref=` (F14e); `copy-page` without `--yes` exits 2 when someone is editing the source line. `od ds publish|publish-finish|dependents|upgrade|connect|updates` mirror the Propose version sheet, the DS team-version card and the Settings → Workspace → Design systems panel against `/api/design-systems/:id/{publish,publish/finish,dependents,upgrades,connect}` and `/api/design-systems/updates` (F14h); `upgrade --apply` moves only rows with no visual impact or changes handled automatically and exits 3 when a row needs a look. `od ds repair <id> [--check|--yes]` mirrors the team version card's "Damaged font or image files · Repair" entry against `GET|POST /api/design-systems/:id/repair` (#65): it writes original bytes back on the requester's own line and publishes through the ordinary merge path (Maintainer); `--check` exits 3 when files are damaged, and without `--yes` it prints the plan and exits 2 on a non-TTY.   `od doc spec show|outdated|update|remove-screen|question` mirror the requirement-spec viewer and its "generate / update selected" actions against `/api/projects/:id/spec*` (H4); `update` composes nothing itself — `POST /spec/update` builds the prompt and starts the run for both surfaces, and without `--yes` it prints the plan and exits 2 on a non-TTY. `od project connect` mirrors "Move to a team…" against `POST /api/projects/:id/gitlab/connect` (F14i); without `--yes` it prints the plan and exits 2 on a non-TTY. `od auth push` mirrors Account & keys → Logins Add against `PUT /api/user/credential-files/:agent/:fileKey` (F15b). `od credential list|add|verify|disable|enable|rm|audit|bindings|bind|unbind|route` mirrors My credentials and the Runner credential routing panels against `/api/credentials*`, `/api/credential-bindings*` and `/api/credential-route` (P1); secrets only via `--secret-file`, `route` exits 3 when the run would be refused. `od project visibility` and `od ds visibility` mirror the repository visibility editor (Design Files toolbar, DS team-version card) against `GET|PUT /api/projects/:id/gitlab/visibility` and `PUT /api/design-systems/:id/gitlab/visibility` (F16b); GitLab owns the value and the write runs on the requester's own token. `od doc req list|new|rename|archive|unarchive|pages` and `od doc req [<req>] status|versions|show|confirm|withdraw|draft|pages|align|write|design|sync` mirror the requirements entry and bar, its confirm sheet (preview, other-changes opt-in), version history (withdraw a pending version) and the page stale banner (mark as aligned) against `/api/projects/:id/requirements` (list / create), `/api/projects/:id/requirements/:reqId*` and `POST /api/runs { requirementsDoc }` — many requirements per project, `main` = the original `docs/requirements.md` read in place (document-first, `specs/current/requirements-doc-lifecycle.md`, `specs/current/multi-requirements.md`); `confirm` without `--yes` prints the plan and exits 2 on a non-TTY, and version files (`docs/requirements/v<n>.md`, `docs/requirements/<reqId>/v<n>.md`) and `requirement.json` are written only by the requirements service.

## Git commit policy

- Git commits must not include `Co-authored-by` trailers or any other co-author metadata.

## Pull request expectations

- Opening a pull request uses `.github/pull_request_template.md`; fill every section, not just the title.
- "Why" must answer both the author's use case (what made you write this change) and the pain being addressed (user problem, technical debt, prod issue, or unblocker), not just a one-line restatement of the title.
- "What users will see" describes the change from a user's perspective — what they click, what new thing appears, what default behavior changed — not from a code perspective.
- The Surface area checklist must reflect actual surfaces touched; check every box that applies, including extension points (`skills/`, `design-systems/`, `design-templates/`, `craft/`), CLI flags, env vars, i18n keys, and new root `package.json` dependencies.
- If any UI surface is checked, attach screenshots showing the entry point — where users discover the change — not just the feature in isolation; before/after is best for behavior changes.
- For bug fixes, name the red-spec test that reproduces the bug and show it red before the fix and green after it (in GitHub Actions), per the `Bug follow-up workflow` section below.
- `CONTRIBUTING.md` covers change scope and placement; `docs/code-review-guidelines.md` is the reviewer-facing complement.

## Code review guide

- Use `docs/code-review-guidelines.md` as the repository-wide review standard. That document is the operational guide; this `AGENTS.md` is the source of truth when the two disagree.
- Walk reviews top-down through `docs/code-review-guidelines.md`: Product relevance test → forbidden surfaces → ownership/scope → matching lane → checklist → comments → approval bar.
- Pick the matching review lane: default code/tests, contract and protocol changes, design-system additions, skill additions, or craft additions.
- Before reviewing changes under `apps/`, `packages/`, `tools/`, or `e2e/`, read that directory's `AGENTS.md` and apply its local boundaries.
- Blocking review feedback should focus on correctness, security/secrets, data integrity, repository boundary violations, contract/migration breakage, missing required validation, or high-risk maintainability issues.
- Only maintainers may close a merge request instead of requesting changes, and only when the change is not salvageable on the existing branch (wrong target product, foreign test harness, DOM/API assumptions absent from this repo, or scripts that conflict with lifecycle rules).

## Upstream ports

- The production line shares no git ancestry with upstream `nexu-io/open-design`. `docs/upstream-ports.md` records the upstream base commit and is the ledger for everything taken since.
- Upstream changes arrive only by selective `git cherry-pick -x`, one fork commit per upstream commit; code the fork moved is hand-ported to its new home and the commit says so. Every port, partial port and deferral gets a ledger row in the same change.
- Never port the categories that ledger lists as excluded (billing, cloud collab/share, telemetry, desktop packaging, GitHub release CI). When an upstream commit touches removed files, keep them deleted and drop the related tests.

## Prompt variants (two implementations, one switch)

A generation run is composed by ONE of two independent prompt implementations. `composeSystemPrompt` returns early at `apps/daemon/src/prompts/system.ts:905` when a run carries an OD Next recipe, so the entire legacy stack below that line is skipped. The API/BYOK mirror at `packages/contracts/src/prompts/system.ts:318` forks the same way. The two sides share no composition floor: a rule added to one holds only for the runs that take that side.

- **Legacy side**: `apps/daemon/src/prompts/` (mirrored for API/BYOK in `packages/contracts/src/prompts/`).
- **OD Next side**: `plugins/_official/scenarios/od-next-strategy/assets/**` (markdown sent to the model verbatim) plus TypeScript in `packages/contracts/src/prompts/od-next-strategy.ts`, which is where OD Next carries host runtime contracts such as `<question-form>` and the deck framework — not in the task profiles.
- **Switch**: Settings → Labs → Design Harness, app-config `odNextStrategyMode`, or `OD_NEXT_STRATEGY_ROLLOUT`. Eligibility is re-evaluated per run by `evaluateOdNextRollout` (`apps/daemon/src/strategies/od-next/rollout.ts:138`) and can be latched down mid-session by a runtime signal, so which side a run takes varies on one machine with the switch unchanged. Divergence between the sides therefore surfaces as an intermittent bug.

Before changing any prompt text — in any of those locations — read `docs/prompt-composition.md`. It carries the variant axes, a host runtime contract table naming which path carries each contract today, the asset roster and package-hash rules for the plugin side, and the known gaps. A host contract should have one source that every path consumes: `packages/contracts/src/prompts/deck-framework.ts` is the worked example, feeding classic, BYOK, and OD Next from one scaffold. Repository-maintenance notes must never be written into files under that plugin's `assets/`; they are sent to the model verbatim.

## Agent runtime conventions

- `RuntimeAgentDef.promptInputFormat` selects how the daemon writes the prompt to a child's stdin. The default `'text'` writes the composed prompt and ends stdin immediately. `'stream-json'` wraps the prompt as one JSONL `user` message and KEEPS stdin open so the daemon can stream further user messages back in mid-turn. Claude (`apps/daemon/src/runtimes/defs/claude.ts`) ships `'stream-json'` together with `--input-format stream-json` as generic mid-turn input infrastructure; the daemon closes stdin once the turn terminates cleanly. Every other agent stays on `'text'`.
- `apps/daemon/src/server.ts` tracks `run.stdinOpen` on the run object. `applyClaudeStreamJsonRunBookkeeping` closes stdin (and records `turnCompletedCleanly`) when a `turn_end` (or `usage`) event arrives with a non `tool_use` `stop_reason`. The `tool_use` stop reason means the model paused mid tool (waiting on claude-code's internal runner); closing stdin there would truncate the follow up response.
- `claude-stream.ts` reads the turn's `stop_reason` from **three** frames, because Claude Code moved the field and the daemon does not control which build a user has installed. In order of precedence per message: (1) `stream_event` → `message_delta` → `delta.stop_reason`, the only place Claude Code 2.1.259 carries it, available only when `--include-partial-messages` is negotiated; (2) `assistant` → `message.stop_reason`, the legacy shape, which 2.1.259 leaves `null` on every frame but which older CLIs and argv-compatible forks still populate; (3) the terminal `result` frame, surfaced as `usage`, present on every build and flag combination. `emitTurnEndOnce` dedupes them by assistant message id so a build that fills both (1) and (2) announces one turn once. There is deliberately no version gate — nothing tells us which release stopped filling the legacy field, and forks version themselves independently.
- Whichever source fires, `turn_end` is emitted AFTER every tool_use of the message has been emitted, so the daemon never closes stdin before it has seen the turn's tool calls. Only a main-turn frame may fire it: a forwarded Task sub-agent frame carries a non-null top-level `parent_tool_use_id` and is refused (#5487).
- A `result` frame ends one **user turn**, not the CLI process: a stream-json session whose stdin stays open emits one `result` per turn and keeps reading. That makes it a valid per-turn reset point for `claude-stream.ts`'s artifact-echo dedup, and on a build with no in-stream boundary at all it is the only one.
- Verbatim CLI recordings backing all of the above live in `apps/daemon/tests/fixtures/claude-cli-recordings/` (see its `README.md`). Assert new turn-boundary behavior against those, **not** against the older hand-built Claude fixtures elsewhere in `apps/daemon/tests/` — those put `stop_reason` on the `assistant` wrapper and describe a stream the current CLI no longer produces.
- The host asks the user clarifying questions through the `<question-form>` artifact (see "Asking the user questions" below), NOT through a stdin-injected `tool_result`. There is no `AskUserQuestion` tool wiring, no `/api/runs/:id/tool-result` endpoint, and no host-answer return path. The stream-json input skeleton is generic infrastructure, and its one product consumer is `POST /api/runs/:id/steer` (「引导对话」, B11): the USER pushes a further message into a turn that is still running, which is the opposite direction from `<question-form>`. Admissibility lives in `apps/daemon/src/runtimes/run-steering.ts` (`classifyRunSteering`) — do not re-derive it at a call site, and do not extend it into a host-question path.

## Starting a physical Run

- Every physical Run is started through `internalRunCreation.start(run, analytics, starter, actor)` (`apps/daemon/src/services/internal-run-service.ts`). Calling the run registry's `start` directly bypasses the Run analytics lifecycle, so the Run reports no `run_created` and no `run_finished` and nothing says so. `pnpm guard`'s "run start choke point" check enforces this; the only allowed caller of `.runs.start(` is the service itself.
- The 4th `actor` argument (`RunActor | null`) is required on purpose and is the ONLY place `run.actor` is set: the same actor serves the initial attempt, every same-run retry, and (by inheritance) continuation/repair children. A multi-user daemon refuses `null` with `RUN_ACTOR_REQUIRED` before anything starts; single-user passes the machine owner's implicit hub login or `null`. HTTP callers derive it per request (`runActorForRequest`), daemon-created children pass the parent's `run.actor` and routines (F13b) pass the routine OWNER's most recent valid daemon-session actor from `services/routine-owner-actor.ts` for scheduled slots (a missing/signed-out owner is a persisted skip, never a run) and `runActorForRequest` for manual "Run now". `OD_ADMIN_USERS` also grants routine DELETE.
- The credential route (`apps/daemon/src/services/credentials/router.ts`, hub `POST /api/v1/credential-route`: explicit > project > workspace > system, a refused layer never falls through) is the only entry for scoped credentials: `run-credentials.ts` consults it before the actor's own keys whenever a run passes `ctx.route`, and nothing else may reveal or inject a bound credential. Model, `OD_CREDENTIAL_SCOPES` switch and the P2 `ProviderRuntime` seam: `specs/current/credential-scopes.md`.
- The only code that turns an agent id into credential-bearing child env is `apps/daemon/src/services/run-credentials.ts`. Every other `agentCliEnvForAgent(` read outside `app-config.ts` / `cli.ts` / tests must be wrapped on the same line by `stripCredentialEnv(`; `pnpm guard`'s "credential env readers" check enforces this syntactically.
- The `analytics` argument is required on purpose. A caller with no identity to attribute the Run to — a scheduled Automation, a background refresh — passes `requestAnalyticsContext: null` explicitly; the lifecycle then stays silent instead of inventing one. Stating "no identity" is a decision the code has to record, not a step a caller can skip.
- Terminating a physical Run: every signal goes through `ExecutionIsolation.signal/isAlive/waitForExit` (`apps/daemon/src/services/execution-isolation/`, injected into `createChatRunService({ isolation })`); `run.processGroupId` is an opaque ownership token (`encodeOwnership`: a host pgid for process, `od-pod:<subject>:<podUid>:<runId>:<attempt>` for Kubernetes) that callers snapshot per attempt and never interpret. Pod signals and deletion verify immutable Pod identity; retired `od-exec:` tokens cannot authorize a Pod operation.
- A daemon-created Run that continues an existing task inherits its analytics identity and lineage from the Run that caused it, via `inheritedRunLineageHints` (`apps/daemon/src/services/run-analytics-lifecycle.ts`). Resolve lineage through that helper rather than from the source Run's `analyticsRecovery`: the lifecycle re-reads host facts before it captures, so a short Run can hand off before its own recovery record exists.

## Asking the user questions

- There is exactly one mechanism for clarifying user intent: the `<question-form>` markdown artifact the model emits inline. `AssistantMessage.tsx` renders `QuestionFormView` directly inside the originating assistant message, and answers flow back as the next user message (`formatFormAnswers` in `apps/web/src/artifacts/question-form.ts` → `POST /api/chat`). There is no separate Questions tab or native tool card.
- `<question-form>` is valid on ANY turn, not just turn-1 discovery. Use it for turn-1 discovery briefs AND for mid-conversation clarification (e.g. an ambiguous annotation). The system-prompt guidance lives in `apps/daemon/src/prompts/system.ts` and `discovery.ts`; the API/BYOK-mode wording is mirrored through `packages/contracts/src/prompts/system.ts`.
- `run-artifacts.ts:runAskedUserQuestion` powers the `run_finished.asked_user_question` analytics signal by scanning the run's streamed text for a `<question-form` marker (reassembled across `text_delta` chunks), not by detecting any tool call.

## Chat UI conventions

- `apps/web/src/components/file-viewer-render-mode.ts` decides URL-load vs srcDoc for HTML previews. Bridges (deck, comment/inspect selection, palette, edit, tweaks) can ONLY inject through the srcDoc path. Add a new disqualifier to `UrlLoadDecision` whenever a feature needs a srcDoc-only bridge; pass it from `FileViewer.tsx` based on a source-content heuristic where appropriate (e.g. `hasTweaksTemplate`). The host keeps both iframes mounted simultaneously and swaps CSS visibility so toggling render mode does not cause an iframe reload flash; `iframeRef.current` stays aligned with the active iframe via `useEffect`. Receive filters use `isOurIframe(ev.source)` to accept messages from either iframe but signals that should ONLY come from the active iframe (e.g. `od:tweaks-available`) re-check `ev.source === iframeRef.current?.contentWindow`.
- TodoWrite has **no pinned card above the composer**. The task list appears in full exactly once, inside the turn's execution record, as `执行计划 · N 步` plus one drawer per step (`components/chat/ExecutionShell.tsx`, decisions D29 / B17 in `specs/current/chat-panel-next.md`). The old `PinnedTodoSlot` in `ChatPane.tsx` was removed when the new execution record landed; do not reintroduce it.
- What *is* pinned above the composer is the **Plan pill** (`components/chat/PlanPill.tsx`, delivered-matrix cell #71): a one-line `第 N / M 步` capsule, with the whole list in a hover-only popover that opens **upward**. It is a second view of the same TodoWrite snapshot, not a second copy of the card — `N` is *which step is running now* (not `{done}/{total}`), and the pill disappears entirely once the run ends or nothing in the list is unfinished. Visibility, `N`/`M`, and the per-step mark all live in the pure `runtime/chat/plan-pill.ts`; the component only draws. The expanded standalone Plan card (cell #70) stays **not built** (D33 / S9).
- Because the pill sits **outside** the `.chat-log` scroll container, it is wired into the same auto-scroll plumbing as `QueuedSendStrip`: it takes a `containerRef`, `ChatPane`'s `ResizeObserver` observes that element, and the pane-level `MutationObserver` re-attaches the observation whenever it mounts or unmounts. Any future pinned element there needs the same three pieces or new messages stop scrolling into view. The pill renders **before** `QueuedSendStrip` in DOM order so a growing queue pushes it up instead of overlapping it.
- `latestTodoWriteInputFromMessages` is the conversation-level discovery link (used by the pill); `unfinishedTodosFromEvents` (the daemon's own criterion) is untouched.
- One capability travelled on that pinned card and has **not** been re-homed yet: continuing a turn's remaining tasks (`onContinueRemainingTasks`). The delivered design never drew it, so where it goes is an open product decision (T33). `AssistantMessage` still accepts the prop; nothing renders it today.
- Clarifying questions render through the `<question-form>` artifact directly inside the chat — see "Asking the user questions" above.
- Tool group rendering uses `dedupeSnapshotToolRetries` to collapse `TodoWrite` snapshots (only the most recent call survives, since each call is a state replace). `SNAPSHOT_TOOL_NAMES` lists the snapshot-style tools; non-snapshot tools pass through untouched.

## Web CSS ownership

- `apps/web/src/index.css` is an import-only cascade entrypoint. Do not add selectors or declarations there; add imports only when a truly global stylesheet is needed, and keep import order intentional.
- Shared global styles belong in `apps/web/src/styles/`: design tokens, base/reset rules, primitives, app-shell layout, and legacy cross-component selectors that cannot safely be scoped yet. Keep domain-level global files grouped by owner (for example `styles/viewer/` and `styles/workspace/`) instead of adding more large files directly under `styles/`.
- New component-owned UI styles should default to CSS Modules next to the component (`Component.module.css`) instead of expanding global stylesheets. This is preferred for isolated components, panels, menus, drawers, toolbars, cards, and form sections.
- When touching an existing component with nearby global styles, prefer migrating that component's local selectors to a CSS Module as part of the change if it is small and testable. Do not mix a large mechanical move with behavior/styling changes in the same patch.
- Keep global class names only for deliberate shared contracts: reusable primitives, theme hooks, third-party/content styling, cross-component layout, or selectors that rely on global cascade/specificity. Document any new global selector group with its owning feature.
- CSS refactors must preserve cascade semantics. For mechanical splits, verify expanded import content/order matches the previous stylesheet; for CSS Module migrations, validate the affected UI path with `pnpm --filter @open-design/web typecheck` and a focused build/test or visual check when practical.

## Web component reuse

- New `apps/web` UI should reuse shared primitives from `@open-design/components` when one exists instead of styling plain HTML elements directly. For example, use `Button` for app buttons and `VisuallyHidden` for screen-reader-only text/status content.
- Do not add new raw primitive classes such as `primary`, `primary-ghost`, `ghost`, `subtle`, `icon-btn`, or `sr-only` for new UI. Those classes are legacy compatibility surface for existing markup until it is migrated.
- If a needed primitive is missing, prefer adding a small focused primitive to `packages/components` with colocated CSS Modules, then consume it from the app. Keep product-specific layout and workflow styling in the app, not in `packages/components`.
- Keep semantic plain HTML when it is content markup or a specialized control that the shared package does not model yet; do not force a migration that would hide native behavior or make a custom widget harder to reason about.
- `apps/web` transpiles `@open-design/components` from source during dev, so component and CSS Module edits should work through the normal web dev loop without rebuilding the package.

## i18n keys

- The web UI ships exactly two locales, `en` and `zh-CN` (owner decision 2026-11-12); do not add others. `apps/web/src/i18n/types.ts` is the typed `Dict`; every key must be defined in both `apps/web/src/i18n/locales/en.ts` and `apps/web/src/i18n/locales/zh-CN.ts` with real Simplified Chinese copy, not an English placeholder. Add the key to `types.ts` first; a missing translation is a typecheck error. Any other browser or saved language resolves to `zh-CN` for Chinese tags and `en` otherwise (`resolveSystemLocale` in `apps/web/src/i18n/index.tsx`).

## UI animation philosophy

- Default ease-out for UI transitions: `cubic-bezier(0.23, 1, 0.32, 1)`. Built-in `ease` is too weak; `ease-in` is forbidden for UI elements because it feels sluggish.
- Asymmetric durations: enter around 200ms, exit around 140ms. Exit reads as decisive because the user has already chosen to dismiss.
- Accordion expand and collapse uses `grid-template-rows: 0fr -> 1fr` (modern auto height pattern). Pair with opacity fade and the easing above. The shared `.accordion-collapsible` + `.accordion-collapsible-inner` class pair (defined in `apps/web/src/index.css`) is the canonical implementation; reuse it for new disclosure UI.
- Never animate from `transform: scale(0)`. Start from `scale(0.9)` or higher with `opacity: 0`.
- For elements that show conditionally, keep them mounted and toggle a CSS class (e.g. `.chat-jump-btn-active`). React unmounts skip the exit transition entirely.

## Validation strategy

- Before adding, repairing, or optimizing tests, follow
  [`docs/testing/test-efficiency.zh-CN.md`](docs/testing/test-efficiency.zh-CN.md)
  for completion signals, virtual-clock usage, isolation, and performance
  validation.
- After package, workspace, or command-entry changes, run `pnpm install` so workspace links and generated dist entries stay fresh.
- For agent-stream / parser changes (`apps/daemon/src/runtimes/claude-stream.ts`, `json-event-stream.ts`, etc.), replay a recorded session through the mock CLIs in `mocks/` to verify event shapes round-trip without burning provider budget. PATH-overlay activation: `export PATH="$PWD/mocks/bin:$PATH" OD_MOCKS_TRACE=<8-char-id> OD_MOCKS_NO_DELAY=1`. See `mocks/README.md` for the trace catalog and selection knobs.
- Package tests and builds run in GitHub Actions, not on the developer machine. Use the matching CI lane for checks and builds, and add any test that must gate to that lane. Do not use or add root `pnpm test`/`pnpm build` aliases.
- For local web runtime loops, prefer `pnpm tools-dev run web --daemon-port <port> --web-port <port>`.
- For e2e tests that need a tools-dev daemon/web runtime, use the shared tools-dev harness under `e2e/lib/tools-dev/` and the framework suite adapters (`e2e/lib/playwright/suite.ts`, `e2e/lib/vitest/suite.ts`). Do not hand-spawn `tools-dev` from test cases or duplicate lifecycle helpers under framework-specific folders.
- Playwright UI tests must import `test`/`expect` from `@/playwright/suite`, not directly from `@playwright/test`; type-only imports from `@playwright/test` remain fine. The suite owns one isolated tools-dev daemon/web/data root per Playwright worker. Do not add a shared-runtime fallback; set Playwright workers to `1` when constrained.
- Playwright suite code must not own workspace prebuild policy. CI and callers keep the existing prebuild steps; `tools-dev` daemon freshness checks are only a fallback guard.
- Stamp/namespace changes must validate two concurrent namespaces and run `pnpm tools-dev status --namespace <name> --json` for each namespace.
- Path/log changes must run `pnpm tools-dev logs --namespace <name> --json` and confirm log paths are under `.tmp/tools-dev/<namespace>/...`.

## Bug follow-up workflow

The following is a working playbook for routine bug follow-ups, distilled from recent practice. Treat it as a default action shape, not a contract — production reality always has edges these bullets can't anticipate, so use judgment when the situation doesn't fit cleanly.

- **Lead with a red spec.** Default to encoding the bug as a falsifiable test that goes red before any source change, so the fix is anchored in observable behavior rather than source-code intuition. If a red spec can't be written cheaply, that's usually a signal to clarify scope rather than push forward on a guess.
- **Try the cheapest layer first.** Reach for the lightest test layer that can still see the symptom (e2e Vitest at the daemon HTTP boundary → app-local Vitest → Playwright UI → platform-native harnesses), and drop down only when the cheaper layer can't.
- **Hold the spec's scope.** Defects discovered outside the bug's described boundary belong in a follow-up — their own red spec, their own change — not in this fix. List them in the merge request's "Adjacent issues" section with the rationale and move on.
- **Let the fix read as an invariant.** Prefer a named helper whose docblock describes what must hold over a bolt-on `if` guard with apologetic history-comments. The call site should read as intent.
- **Diff against the baseline.** When neighboring suites have pre-existing failures, compare with the pipeline of the base commit before claiming "no new failures."
- **Link the issue from the pull request.** Use `Closes #N` so the GitHub issue closes on merge and the fix can be traced back from the issue. Delete the template prompt when the change genuinely closes nothing.
- **Stage human verification for visible bugs.** When the symptom needs an eye to confirm — UI, platform-native behavior, animations, race conditions a unit test can't see — green specs alone aren't acceptance. Stand up a buggy-vs-fix comparison the reviewer can drive themselves (typical shape: two namespaced runtimes, one on `main`, one on the fix branch), and seed any required data only through production HTTP APIs; source-level test backdoors invalidate the verification because they prove a fake flow rather than the real one.

For a worked example of one full loop (red e2e spec → fix → green), see `e2e/tests/dialog/stop-reconciles-message.test.ts` (issue #135).

# Common commands

```bash
pnpm install
pnpm tools-dev
pnpm tools-dev start web
pnpm tools-dev run web --daemon-port 17456 --web-port 17573
pnpm tools-dev status --json
pnpm tools-dev logs --json
pnpm tools-dev stop
pnpm tools-dev check
```

```bash
pnpm guard
pnpm typecheck
```

Package-scoped commands (the `test` and `build` lines are what the GitHub Actions lanes run; see "Validation strategy"):

```bash
pnpm --filter @open-design/web typecheck
pnpm --filter @open-design/web test
pnpm --filter @open-design/web build
pnpm --filter @open-design/daemon test
pnpm --filter @open-design/daemon build
pnpm --filter @open-design/tools-dev build
```

# FAQ

## Why is there no root `pnpm dev` / `pnpm start`?

To avoid starting daemon and web through inconsistent env, port, namespace, or log paths. All local lifecycle flows must go through `pnpm tools-dev`.

## Why should `apps/nextjs` not be restored?

The current web runtime is `apps/web`. The historical `apps/nextjs` layout has been removed from the active repo shape; restoring it would reintroduce duplicate app boundaries and stale scripts.

## How are sidecar-proto, sidecar, and platform split?

`@open-design/sidecar-proto` owns OpenDesign business action names and DTO/status shapes. `@open-design/sidecar` is the unique truth source for five-field argv stamps, private IPC, OS resources, process discovery, launch, invocation, and terminal lifecycle. `@open-design/platform` provides generic OS process primitives beneath sidecar and must not leak those implementation details into apps or orchestrators.

## When is `pnpm install` required?

Run `pnpm install` after changing package manifests, workspace layout, command entrypoints, bin/link-related content, or after adding/removing workspace packages.

## Can I use Node 22 instead of Node 24?

No. `package.json#engines` specifies `node: "~24"`, which is the only supported runtime. The current lockfile pins `better-sqlite3@11.10.0`; where no prebuilt binary matches it is built from source via node-gyp (see "Supported platforms"). Older Node versions are not tested and may hit lockfile or dependency incompatibilities.
