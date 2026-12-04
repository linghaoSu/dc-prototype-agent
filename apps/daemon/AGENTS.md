# apps/daemon/AGENTS.md

Follow the root `AGENTS.md` and `apps/AGENTS.md` first. This file records daemon-specific code organization and editing rules.

## Role

`apps/daemon` is the local Express + SQLite daemon and owns:

- `/api/*` HTTP routes and SSE streams.
- The `od` CLI entrypoint in `src/cli.ts`.
- Project persistence, generated files, artifacts, media, skills, design systems, plugins, MCP, automation state, agent spawning, and static serving.
- The daemon sidecar entry under `sidecar/`.

The daemon is not a shared library for the web app. Do not import daemon private `src/` modules from `apps/web`; shared web/daemon contracts belong in `packages/contracts`.

## Source Layout

- `src/server.ts` is the composition root: create process-wide services, build dependency objects, install middleware, and register route modules. Keep request/domain logic out of `server.ts` unless the route is genuinely bootstrap-wide.
- `src/server/compose-*.ts` are the type-checked clusters of that root (#24b step 4), called from `startServer` in this order: `compose-design-systems.ts` → `composeDesignSystemCatalog` (the early catalogue read model over built-in / user / workspace design systems, skills and templates; `designSystemGitLabRef`), `compose-workspace-authority.ts` (active workspace, workspace types and authorities, directory / exact-context caches, the `verify*WorkspaceRequest*` family, design-system workspace context, hub collab client and team-project catalogs, the workspace context provider), `compose-collab.ts` (GitLab own-line refs and access checks, `collab` runtime, team shares reconcile, team projects lister / display cache, presence and collab-sync routes, proactive content pull, digest faces, per-request hub client, collab-context routes, invalidation pollers, authority health, event refresh coordinators, the hub subscriber), `compose-team-resources.ts` (team resource scopes, the three `syncSharedTeam*`, shared-resource commands and pull batchers, the design-system / plugin / skill team shares and their routes, legacy binding adoption, reconciliation, the event coordinator and poll timer), `compose-isolation.ts` (F13c: the `ExecutionIsolation` construction through the injected factory, its multi-user preflight, the probe transport, admin set and isolation summary; `executionIsolation` is the root's `let`, assigned through the setter), `compose-runs.ts` (run service and observers, usage ledger, run preferences, task observation, run analytics lifecycle, `internalRunCreation`, the credential and media-credential seams), `compose-gitlab.ts` (F14c–F14h / G2 services, project-history GitLab hooks, the refs the project routes read lazily), `compose-project-docs.ts` (spec snapshots, Flow, the H4 spec service, the H6 handoff, their routes) `compose-design-systems.ts` → `composeDesignSystems` (static resource catalogue, design-system routes, GitLab copy / refresh / authority + routes, brand routes, the H1 conformance loader and service, the H3 template-page loader) and, after the run routes, `compose-routines.ts` (F13b: the routine owner's actor resolver and scheduled-run gate, the owner-key-rejected handler, the execution-selection resolver, `registerRoutineRoutes`; the run handler `routineService.setRunHandler(...)` stays in `server.ts` with `startChatRun`, which it calls). Each exports `compose<Area>(host)` → `<Area>Services` and returns every value under its original `startServer` name; `startServer` destructures them, and assigns the few it owns as mutable state (`proxyUsageSink`, `runActorLookup`, `loginFileWriteBacks`) from the result. Rules for adding to one: a value the root assigns later is a **getter** on the host; a root `let` a cluster assigns is a **get/set pair** (`evictWorkspaceAuthority`, `workspaceSelectorMiddleware`, `workspaceHubSubscriptions`), and a `let` that another cluster or the root reads after the declaring cluster returned is declared in `startServer`'s header, never inside a cluster (a returned copy goes stale — `workspaceHubSubscriptions`, `workspaceAnalyticsService`); the host parameter is `host`, never a name a callback in the range also uses (the GitLab range has callbacks whose parameter is `ctx`); a service from a `@ts-nocheck` module gets a declared parameter type (`ChatRunServiceDeps` on `createChatRunService`) or is typed by what its typed consumers require with one cast at the factory call (`RunsRegistry`, `DesignSystemCatalog`), not loosened call sites. Remaining: the auth/session `let` group (3244–3300, the getter source of most clusters) and `startChatRun` itself with the routine run handler (step 5). `tests/server/compose-roots-seam.test.ts` pins the seam; `tests/collab/workspace-projects-hub-wiring.test.ts` and `hub-workspace-context-changed-poll.test.ts` read the clusters in root order with the `host.` prefix dropped.
- `src/cli.ts` is the CLI composition root: parse top-level commands, dispatch subcommands, and format process output. Keep substantial command implementation in domain modules or focused `*-cli.ts` helpers.
- `src/server-context.ts`, `src/route-context-contract.ts`, `src/route-registration-guard.ts`, and small root constants/startup helpers may stay at the top level because they describe daemon-wide wiring.
- `src/routes/` contains domain route registrars that were split out of `server.ts`. New daemon domain endpoints should normally land here.
- Legacy route files still at `src/*-routes.ts` may remain until touched. When making meaningful changes in one, prefer moving it to `src/routes/<domain>.ts` if the move is small and mechanically safe.
- `src/http/` owns shared HTTP helpers, error/result adapters, origin checks, and route mounting utilities.
- `src/services/` owns reusable daemon services that are not tied to Express request/response objects.
- `src/runtimes/` owns agent runtime definitions, spawning, parser integration, executable discovery, and runtime environment shaping. Agent argument definitions belong in `src/runtimes/defs/`.
- `src/prompts/` owns daemon-side prompt construction. Keep mirrored BYOK/API wording in `packages/contracts/src/prompts/` when the same text is exposed outside the daemon.
- `src/plugins/`, `src/registry/`, `src/research/`, `src/media-adapters/`, `src/live-artifacts/`, `src/storage/`, and `src/critique/` own their named domains. Prefer adding code inside the existing domain folder before creating a new top-level folder.
- Team resources use the native Hub HTTP client in `@design-loom/hub-client`, with explicit per-principal credentials and workspace authority. Reuse its CAS/manifest/materialization implementation and existing GitLab IAM and repository data model; do not create another IAM, resource store, or daemon-wide identity. `od resource` shares this native transport through the daemon boundary.
- `tests/` contains daemon tests. Keep test paths roughly parallel to `src/` when useful.

Do not edit generated `dist/` output.

## Top-Level `src/` Hygiene

Do not keep adding unrelated files directly under `src/`. The top level is currently crowded, so use these rules for new code and for touched legacy files:

- New domain code belongs in a domain folder, not in `src/<feature>.ts`, unless it is a daemon-wide primitive.
- New route code belongs in `src/routes/` or an existing route subfolder such as `src/routes/plugins/`.
- New runtime or stream-parser code belongs in `src/runtimes/`, with runtime definitions in `src/runtimes/defs/`.
- New provider/integration client code belongs in the existing domain folder when one exists, or under `src/integrations/<provider>.ts` for provider-specific glue.
- New persistence/storage abstractions belong in `src/storage/` unless they are tightly coupled to the legacy SQLite facade in `src/db.ts`.
- New prompt construction belongs in `src/prompts/`.
- New plugin, registry, research, media adapter, live-artifact, critique, metrics, logging, QA, or GenUI code belongs in the matching existing folder.
- New general-purpose helpers should be avoided. If a helper has a real owner, put it with that owner. If it is daemon-wide infrastructure, use a focused folder such as `src/http/`, `src/services/`, `src/storage/`, or `src/runtimes/` instead of creating another top-level utility file.

When touching a legacy top-level file:

- Prefer a small, safe move into an existing domain folder when imports are straightforward and the change is already about that domain.
- Do not mix a broad mechanical move with behavior changes unless the move is required to make the behavior change understandable.
- If a file is split, keep the public function names stable at call sites where possible and move tests with the behavior they cover.
- Use temporary root-level compatibility exports only when they materially reduce churn; remove them in the same PR if the diff stays small.

Suggested ownership for common legacy top-level families:

- `project-routes.ts`, `import-export-routes.ts`, `mcp-routes.ts` -> `src/routes/`. (Route modules already split out, such as `routes/chat.ts`, `routes/terminal.ts`, and `routes/social-share.ts`, are done; do not list them here.)
- `copilot-stream.ts`, `acp.ts`, `agents.ts`, `run-*`, `agent-*`, `*-diagnostics.ts` -> usually `src/runtimes/` or a future `src/runs/` folder, depending on ownership. (`claude-stream.ts`, `qoder-stream.ts`, `json-event-stream.ts`, and `runs.ts` already live under `src/runtimes/`.)
- `design-systems-cli-help.ts`, `tools-design-systems-cli.ts`, `claude-design-import.ts` when used only there -> `src/design-systems/`. (Core design-system modules, design tokens, `swift-colors.ts`, and `frontmatter.ts` are already under `src/design-systems/`.)
- `inline-assets.ts`, `lint-artifact.ts`, `pdf-export.ts`, `document-preview.ts`, `static-spa.ts` -> `src/artifacts/` or the existing artifact owner. (The `artifact-*` family already moved under `src/artifacts/`.)
- `memory*.ts`, `automation-*.ts`, `routines.ts`, `prompt-*`, `handoff-*`, `finalize-design.ts` -> keep with their domain; introduce folders when touching multiple related files.

The `media-*` family has already moved into `src/media/`; no media modules remain at the top level.

These are migration targets, not permission to do a large cleanup PR. Move only what helps the current change or removes active ambiguity.

## Route Structure

Route modules should follow this shape:

```ts
import type { Express } from 'express';
import type { RouteDeps } from '../server-context.js';

export interface RegisterExampleRoutesDeps extends RouteDeps<'http' | 'paths'> {
  example: ExampleService;
}

export function registerExampleRoutes(app: Express, ctx: RegisterExampleRoutesDeps): void {
  // app.get/post/patch/delete(...)
}
```

Guidelines:

- Keep one exported registrar per domain, except where the existing file already has a small family of closely related registrars.
- Declare a narrow `Register*RoutesDeps` type. Pick only the `ServerContext` keys the route uses, and add explicit service interfaces for domain-specific dependencies.
- Add the registrar dependency type to `src/route-context-contract.ts` when it should be covered by the server context assertion.
- Register the route from the matching semantic section in `src/server.ts`.
- Use existing route helpers from `src/http/` when they fit. Do not invent another error envelope if a contract already exists.
- Keep parsing/validation near the route boundary and push reusable behavior into named helpers or services.
- Do not add new route handlers directly to `server.ts` unless they are bootstrap-wide process metadata such as health/version.

## Dependency Boundaries

- `src/server-context.ts` is the route dependency map. If a route needs a new cross-route dependency, add it there deliberately and keep its type narrow.
- Prefer explicit domain service interfaces in route files over `any` or `unknown`.
- Use types from the implementation module or `packages/contracts` instead of restating response shapes by hand.
- Keep `packages/contracts` pure. Do not move daemon-only Node, SQLite, Express, filesystem, or process types into contracts.
- Daemon data paths must follow the root **Daemon data directory contract**. Route all daemon-owned data through `RUNTIME_DATA_DIR` or constants derived from it.

## CLI and Surface Parity

User-facing capabilities must be reachable through both:

- Web/API routes in the daemon.
- `od` CLI subcommands in `src/cli.ts`.

When adding a user-facing capability, close the loop in one change: contract type, daemon route, web surface if applicable, and CLI command with `--json` plus `--prompt-file <path|->` for long prompts where relevant.

### Requirement spec runs (H4)

`services/project-spec/` owns `docs/project.spec.json` (slice A: read, outdated, render, merge, manual edits; slice B: `prepareUpdate`, the `od-spec/draft.lock` lock, `cleanupAfterRun`, `od-spec/last-merge.json`). A generation is always a Run with `deliveryIntent: 'project-document'` and `run.specRequest`; `POST /api/projects/:id/spec/update` (`routes/project/spec.ts`) composes the user message through contracts `buildProjectSpecRequestPrompt` and starts it via `startProjectSpecRun` in `server.ts` (one choke point, requester's actor). The run-end chain (hooks in `runtimes/run-end-hooks.ts`, called from `runtimes/run-termination.ts`) is `mergeProjectSpecBeforeSuccess` → `guardProjectSpecWritesBeforeSuccess` → `commitRunVersionBeforeSuccess` → `refreshProjectSpecOutdatedAfterCommit`, then `projectSpecService.cleanupAfterRun` once the run's final terminal state is reached (`startProjectSpecRun` in `server.ts`); the failed/canceled branch runs the guard and the cleanup. The verdict is `run.projectDocumentDelivery` (`delivered | partial | incomplete` plus per-section outcomes). A document run is routed `not_applicable` for OD Next in `routes/runs.ts`. Hooks on this chain need a real-run test (`tests/project-spec/spec-run.test.ts` drives the synthetic traces under `mocks/fixtures/spec` with `OD_MOCKS_APPLY_WRITES=1`) and must emit a diagnostic from their `catch`.

## Runtime and Agent Changes

- Parser changes belong beside the matching runtime stream helper and should include focused parser tests.
- Runtime definition changes belong in `src/runtimes/defs/`.
- The cache-stable prompt head of a chat run (design-system selection, template page, skills, craft, memory, media, spec and GitLab blocks, the OD Next recipe freeze) belongs in `src/runtimes/chat-run-prompt.ts` (`createChatRunPromptComposer(deps)`); run-end hooks (artifact outcome, H2/H3 backfills, chat-artifact capture, HTML version snapshot, H4 merge/guard/refresh, F13e version commit) belong in `src/runtimes/run-end-hooks.ts` (`createRunEndHooks(deps)`); how an attempt ends — the child close handler, `finishWithRetryDecision`, the continuation hand-off — belongs in `src/runtimes/run-termination.ts` (`createRunTermination(ctx)` over `RunAttemptContext`). All three are type-checked; `server.ts` builds their inputs and calls them. See `apps/AGENTS.md` → "Run lifecycle (chat runs)".
- For agent-stream/parser changes, replay a mock CLI trace from `mocks/` when practical instead of burning provider budget.
- Preserve Claude stream-json bookkeeping in `src/runtimes/claude-stream.ts` and `src/server.ts`; do not close stdin on `tool_use` stop reasons.

## Tests

- Tests belong under `apps/daemon/tests/`, not under `src/`.
- Use the cheapest layer that can observe the behavior: pure helper test, route-level Vitest with `startServer`, then broader integration only when necessary.
- For bug fixes, prefer a red spec that fails before the fix.
- If a test depends on native modules such as `better-sqlite3`, make sure local dependencies were built for the active Node version before blaming the code.

## Commands

Common daemon checks:

```bash
pnpm --filter @open-design/daemon typecheck
pnpm --filter @open-design/daemon test
pnpm --filter @open-design/daemon build
```

Focused tests from `apps/daemon`:

```bash
pnpm exec vitest run -c vitest.config.ts tests/<file>.test.ts
```

For local runtime validation, start through the repo control plane, not daemon package lifecycle aliases:

```bash
pnpm tools-dev run web --daemon-port <port> --web-port <port>
```

## Review Checklist

Before handing off daemon changes, check:

- Route logic is in a route module, not newly embedded in `server.ts`.
- New route deps are explicit and covered by `route-context-contract.ts` where appropriate.
- Shared DTOs or error shapes live in `packages/contracts` when the web or CLI consumes them.
- CLI parity is handled or explicitly not applicable.
- Daemon data paths derive from the resolved daemon data root.
- Tests are under `tests/` and relevant checks were run.
