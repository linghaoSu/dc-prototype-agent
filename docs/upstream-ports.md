# Upstream ports ledger

Design Loom's production line (GitLab `main`) shares **no git ancestry** with
upstream `nexu-io/open-design`. Its recorded upstream base is upstream commit
`3449fa6ffd` (2026-10-08): everything upstream landed up to that point is in
the fork, everything after it reaches the fork only through this ledger.

Policy: upstream changes are taken by **selective cherry-pick** (`git cherry-pick -x`),
one fork commit per upstream commit, so `git log --grep <upstream sha>` finds
each port. Code the fork moved (for example the `apps/daemon/src/server.ts`
split into `server/compose-*.ts` and `runtimes/*.ts`) is hand-ported to its
new home and the commit says so under "Fork port notes".

Never port: AMR/Vela billing, cloud collab/share, telemetry, desktop
packaging, or GitHub release CI. When an upstream commit touches those, the
fork keeps the deleted files deleted and drops the related tests.

## Ported

| Upstream | Upstream subject | Fork commit subject | Notes |
|---|---|---|---|
| `cc73b0e93f` | fix(daemon): retry transient OAuth refresh contention (#8160) | same | Clean. Dead Vela mock removed in a follow-up commit. |
| `93cfde4a4c` | fix(daemon): honor active workspace in MCP bridge (#7619) | same | Clean. |
| `78d5637cb4` | fix(daemon,web): forward pure plugin applies and honor persisted capability grants (#7597) | same | Partial: daemon trust/apply, contracts and `providers/daemon.ts` ported; the `ProjectView.tsx` call sites are deferred (see below). |
| `af53d83a99` | fix(upload): preserve same-batch duplicate filename order (#8742) | same | Clean (`server.ts` multer config still lives there). |
| `e0946f9423` | fix(od-next): recover planning replies that repeat the runtime state block (#8520) | same | Clean. |
| `b192c614df` | [OPEND-2702] fix(previews): 修复幻灯片封面烘焙成错误页 (#9216) | same | Clean. |
| `e38462fd50` | fix daemon skill roots missing from the run-scoped external_directory allowlist (#8178) | same | Hand-ported: `server.ts` call site → `runtimes/chat-run-start.ts`. |
| `42095ac60a` | [OPEND-3686] fix(daemon): keep the OD Next reply already streamed when a Run fails or is stopped (#8903) | same | Hand-ported → `runtimes/run-termination.ts`. The fork's older OD Next stream only withholds a trailing reserved-tag prefix, so the test reply ends in `<` to exercise the held tail. |
| `06de11676a` | [OPEND-4389] fix(daemon): let headless OpenCode runs use the system temp directory (#9077) | same | Hand-ported → `runtimes/chat-run-start.ts`, applied to the fork's config build without `9df742bd23`'s read-only grant. AMR-laden app-config test replaced by a focused OpenCode case. |
| `8145e9120b` | fix(daemon): keep ACP turns succeeded when the daemon force-closes the agent (#8514) | same | Hand-ported onto `ExecutionIsolation` (`runs.ts`, `execution-isolation/process.ts`), `chat-run-start.ts`, `run-termination.ts`. `fake-vela.mjs` stays deleted; AMR/Vela integration tests dropped. |
| `6bf7fa7912` | [OPEND-3302] fix(chat): stream large transcripts and clean up cancelled connections (#8771) | same | Partial: daemon NDJSON route, contracts, web sidecar proxy cancellation and `read-message-stream.ts` ported; web client wiring deferred (see below). |

## Deferred

- `6bf7fa7912` web client: wiring `read-message-stream.ts` into
  `apps/web/src/state/projects.ts` (`listMessages` Accept header + `onProgress`),
  the idle deadline in `state/load-conversation-transcript.ts`, and the tests
  that depend on them (`tests/state/message-stream.test.ts`,
  `load-conversation-transcript.test.ts`, seven ProjectView/chat component
  tests). Until then the web client asks for JSON and the daemon answers JSON.
- `78d5637cb4`: forwarding `meta.appliedPluginSnapshot.pluginId` / `inputs`
  from `ProjectView.tsx` into `streamViaDaemon`. Until then the
  `pluginId` / `pluginInputs` fallback in `providers/daemon.ts` is dormant.
- `9df742bd23` fix(daemon): grant verified task-profile access with OpenCode
  read-only rules (#9060): needs its own port. The fork's OD Next task profiles
  never render `{{SKILL_ROOT}}` / `{{SKILL_CATALOG}}`, so it only makes sense
  together with the upstream task-profile skill-catalog feature.
