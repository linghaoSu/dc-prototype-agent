# apps/AGENTS.md

Follow the root `AGENTS.md` first. This file only records module-level boundaries for `apps/`.

## Active apps

- `apps/web`: Next.js 16 App Router + React 18 web runtime. Entrypoints live in `apps/web/app/`; the main client shell is `apps/web/src/App.tsx`. During local `tools-dev` web runs, `apps/web/next.config.ts` rewrites `/api/*`, `/artifacts/*`, and `/frames/*` to `OD_PORT`.
- `apps/daemon`: Express + SQLite local daemon and `od` bin. It owns REST/SSE APIs, agent CLI spawning, skills, design systems, artifact persistence, static serving, and daemon-managed data. Before describing or changing daemon data paths, read the root `AGENTS.md` section **Daemon data directory contract**; it is mandatory and must not be restated here.

## Daemon layout

- `apps/daemon/src/` contains only daemon app source.
- `apps/daemon/tests/` contains daemon tests.
- `apps/daemon/src/sidecar/` contains the daemon sidecar entry, loaded only under `tools-dev`. Production starts `node apps/daemon/dist/cli.js` (`deploy/Dockerfile`), so sidecar-only seams are inert in the Kubernetes deployment.
- CLI/agent argument definition changes belong in `apps/daemon/src/runtimes/defs/`; stdout parser changes belong with the matching runtime helpers and parser tests.

### User login files (F15)

- `services/login-files.ts` owns the fixed `(agent, fileKey)` table — `codex/auth.json`, `claude/.credentials.json` and `cursor-agent/auth.json` (all oauth_file; the shipped agents are listed in `docs/next/agent-access.md`) — their subject paths under the per-user homes, materialize (held-directory-fd parent walk, `O_EXCL|O_NOFOLLOW` staging with a random suffix, rename), fd-only read-back, the exact-grammar staging sweep, and the process-wide per-`(login, agent, fileKey)` lock (`loginFileLockSubject`: the owner's row or the credential id, never the borrowing actor — #89). It never logs, never imports the hub client, and only ever returns value-free metadata except `ReadBack.value`, which the write-back consumes and drops.
- `services/credentials/` (P1 credential scopes) owns the route client (`router.ts`: `OD_CREDENTIAL_SCOPES` off/prefer/enforce, hub route body parsing, no fall-through past a refused layer), the daemon-side runner ⇄ env-name fit (`agents.ts`), the in-memory, reference-counted `secretRef` vault (`secret-vault.ts`), P2's `SecretStore` backed by it (`provider-secrets.ts`) and the hub-backed credential/binding access for `routes/providers.ts` (`provider-access.ts`); copilot / custom routes run through P2's `providerServices.runtime` (`provider-runtime.ts` keeps only the unavailable error and a test fixture). Routed material is injected only by `run-credentials.ts`; routed login files carry a value-free `credentialRef` so their write-back goes through the route. `routes/credentials.ts` is the HTTP layer (`hubTargetFor` principal rule). Spec: `specs/current/credential-scopes.md`.
- `services/run-credentials.ts` reveals the bytes (strict policy + flag on, `purpose` run/routine only) and calls `materializeLoginFiles` before spawn; `OD_LOGIN_FILES=off` keeps the strict branch byte-identical (homes created after the satisfied-check, no XDG pin). `services/login-file-writeback.ts` runs after `release` at attempt end, keys pending records per attempt (identity-checked delete), keeps `deferred`/`unavailable` records for `flushPending`, which every isolation kind's `destroy` awaits first and the last `release` of a user re-arms (`afterLastRelease`). It also owns #89's admission (`claim` — one live home per rotating codex/claude login, `CREDENTIAL_LOGIN_IN_USE` otherwise; `expectWriteBack` keeps the claim from child exit to the settled write-back), reports `unchanged`/`missing` too, and removes a borrowed login from the borrower's home once settled. Spec: `specs/current/credential-scopes.md` "A shared sign-in login serves one run at a time".
- How the daemon may touch a user's home is `ExecutionIsolation.homeAccess` (§5.5): process and Kubernetes (the only kinds; `uid` was retired and `OD_EXECUTION_ISOLATION=uid` is refused at preflight with `ISOLATION_MODE_UNSUPPORTED`) are both daemon-owned. The `swap` / `liveRunElsewhere` / `ownFile` seams on `HomeAccess` served only the retired uid mode and are populated by no kind today; `reused_live` still requires a real file on disk.
- A terminal CLI auth failure on a run satisfied by a present login file is recoded `LOGIN_INVALID:<agent>` (`loginInvalidRecode`); a write-back `conflict` reaches the web Logins row through the `login_writeback` diagnostic (`runtime/account/run-credential-source.ts`).

### Daemon composition roots

- `apps/daemon/src/server/compose-*.ts` hold the type-checked service clusters `startServer` used to build inline (design-system catalogue and routes, workspace authority, collab, team resources, execution isolation, runs, GitLab, project documents, routines so far); `startServer` calls `compose<Area>(host)` and keeps every value under its original name. Before merging any branch that moves code out of `server.ts`: rebase onto the current mainline and run `pnpm exec tsx scripts/check-server-scope.ts` on the rebased tree — a reference someone added far away in the same file never conflicts textually with a hunk that removed or renamed its declaration (B1, 2026-11-05). Module details: `apps/daemon/AGENTS.md` → Source Layout.

### Run lifecycle (chat runs)

- `startChatRun` in `apps/daemon/src/server.ts` still owns run START (the per-turn prompt slice, the artifact baseline, spawn, the pre-spawn `failRun` paths). The cache-stable prompt head is composed in `apps/daemon/src/runtimes/chat-run-prompt.ts` (`createChatRunPromptComposer(deps)`: `composeDaemonSystemPrompt` — design-system selection, H3 template page, skills / craft / memory / media, H4 spec contract, #27 G2 GitLab block, the OD Next recipe freeze and the legacy-vs-OD-Next fork; `composeChatRunPrompt` — the intent signals and GitLab references `startChatRun` resolves before it). `startChatRun` and the OD Next bundle service compose through the same function; a block that cannot be composed is a `prompt_compose_degraded` diagnostic on the run, never a silently shorter prompt. Read `docs/prompt-composition.md` before changing anything it composes. How an attempt ENDS lives in `apps/daemon/src/runtimes/run-termination.ts`: `createRunTermination(ctx)` returns the `child.on('close')` handler (`onChildClose`: isolation exit reclassification, child evidence, auth / empty-output guards, plain-stream artifacts, deliverable finalization, the OD Next continuation, the run-end hook chain, the `finally` releases), `finishWithRetryDecision` (same-run retry, native-session continue, SECRET_INVALID local swap, resume-on-failure, failure classification stamped on the run), `startPendingContinuation` and `markRpcCloseReason`. `startChatRun` builds the `RunAttemptContext` once per attempt, right after `finishRun`: fixed values are plain properties, every `let` the spawn path assigns later (the child, stream tails, captured/attached session, stream-error flags…) is a getter read at call time, the three values termination writes back (`strategyProtocolResult`, `pendingStrategyContinuation`, `loginFileWriteBackDue`) are getter/setter pairs, and the closure helpers are passed by name. A new value the close handler needs goes on `RunAttemptContext` (as a getter if the spawn path assigns it), never back into a closure in `server.ts`. The run-END hooks the handler calls live in `apps/daemon/src/runtimes/run-end-hooks.ts`: `createRunEndHooks(deps)` is built once per attempt with explicit deps (the run, the request's fixed inputs, the daemon's services) and returns `resolveRunArtifactOutcomeBeforeFinish[Async]`, `annotateDesignComponentsBeforeSuccess` (H2), `recordDesignTemplateBasedOnBeforeSuccess` (H3), `captureChatArtifactsBeforeSuccess`, `snapshotAiHtmlVersionsBeforeSuccess`, `mergeProjectSpecBeforeSuccess` / `guardProjectSpecWritesBeforeSuccess` / `refreshProjectSpecOutdatedAfterCommit` (H4) and `commitRunVersionBeforeSuccess` (F13e/F14d). `run-termination.ts` calls them, in the order `runEndSuccessChainOrder` spells; the failed/canceled branch calls the spec write guard alone.
- All three files are type-checked (no `@ts-nocheck`): a hook may read only what `deps` carries, termination only what `RunAttemptContext` carries, the composer only its input and `ChatRunPromptDeps`, so a name that is not in scope is a compile error, not a `ReferenceError` swallowed by a catch at run end. Add a new run-end step to `run-end-hooks.ts` with its inputs on `RunEndHookDeps`, and a new terminal decision to `run-termination.ts`, rather than as a new closure in `server.ts`. `tests/runtimes/run-end-hooks-seam.test.ts`, `tests/runtimes/run-termination-seam.test.ts` and `tests/runtimes/chat-run-prompt-seam.test.ts` pin where the code lives.
- Only `snapshotAiHtmlVersionsBeforeSuccess` may throw (`AiHtmlVersionSnapshotError` fails the run at the caller). Every other `catch` in both files emits a `diagnostic` run event (`<feature>_failed` with `message`), sends an `error` frame, or rethrows; a probe whose catch IS its answer (`exists`/`readText` in `withRenderDependencies`, `realpath` fallbacks, an `ENOENT` on temp-file cleanup) is the one shape that stays silent. Cover a new hook with a real-run test (fake agent on `PATH` + `startServer`), as `tests/project-spec/run-end-hooks.test.ts`, `tests/design-components/run-end-annotate.test.ts`, `tests/design-templates/templates-run.test.ts` and `tests/project-history/server-hook.test.ts` do.

### Router layout

- Existing daemon domain endpoints belong in the matching daemon route file; avoid adding route handlers directly to `apps/daemon/src/server.ts` unless the route is bootstrap-wide or has no clear domain owner.
- New route registrars should be wired into the matching semantic section in `server.ts`; keep sections broad and reuse existing sections before adding a new one.
- Bootstrap-wide routes describe daemon availability or startup metadata shared by every domain. `/api/health` and `/api/version` stay in `server.ts` because they only report process-level status.
- Domain routes describe a product capability or data model. `/api/active` belongs in `apps/daemon/src/routes/active-context.ts` because transient UI focus is its own domain, while chat routes own persistent conversation and run state.
- Add endpoints to an existing route file when they share the same domain language and dependency set. Split a new module under `apps/daemon/src/routes/` when the endpoint introduces a distinct domain or has little dependency overlap with existing route modules.

## Test layout

- App tests live in each app's `tests/` directory, sibling to `src/`; preserve source-relative subpaths inside `tests/` when useful.
- Keep app `src/` directories source-only; do not add new `*.test.ts` or `*.test.tsx` files under `src/`.
- `apps/web/tests/` contains web-owned Vitest tests and uses `*.test.ts` / `*.test.tsx`.
- Playwright UI automation belongs in `e2e/ui/`; do not add Playwright suites or UI automation helper scripts under `apps/web`.

## Sidecar awareness

- App business layers must not import sidecar packages or branch on `runtime.mode`, `namespace`, `ipc`, or `source`.
- Keep sidecar awareness in `apps/<app>/sidecar`.

## Removed apps

- `apps/nextjs` and `apps/landing-page` have been removed; do not restore them.
- `apps/desktop`, `apps/packaged`, and `apps/closure` (the Electron distribution) have been removed; Design Loom ships only as the web + daemon + hub server stack.

## Common app commands

Test and build commands run in the GitLab pipeline; locally run `typecheck` (see root `AGENTS.md` → Validation strategy).

```bash
pnpm --filter @open-design/web typecheck
pnpm --filter @open-design/web test
pnpm --filter @open-design/daemon typecheck
pnpm --filter @open-design/daemon test
pnpm --filter @open-design/daemon build
```
