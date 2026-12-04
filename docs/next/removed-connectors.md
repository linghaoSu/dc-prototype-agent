# Removed: the third-party connector stack (branch `next`)

Owner decision 2026-11-19: Feishu is integrated natively (hub side), so the old
third-party connector stack goes away on `next` and there is a single
external-integration path. This file is the inventory taken **before** deletion
and the record of what was removed, what was kept and why.

"Connector stack" means: the Composio-backed connector catalogue and its
connect/disconnect/OAuth flow, the stored connector credentials and Composio
API key, the agent-facing connector tools (`od tools connectors list|execute`,
the `connectors_list` / `connectors_execute` MCP tools,
`/api/tools/connectors/*`), everything that only exists to feed those tools
(Orbit daily digests, connector memory extraction, connector-driven routine
self-evolution, `@connector` context in chat), and the web surfaces for them.

## Removed

| Item | Where | Reason |
|---|---|---|
| Connector catalogue, Composio provider, curation, descriptions, credential store, service, `/api/connectors/*` routes | `apps/daemon/src/connectors/` (7 files, ~4.6k lines) | The connector feature itself. |
| Agent connector tools `/api/tools/connectors/{list,execute}` | `apps/daemon/src/tools/connectors.ts`, registration in `server.ts`, tool-token allowlist in `tool-tokens.ts` | Third-party data access for agents; Feishu replaces it. |
| `od tools connectors list` / `execute`, `--require-connector`, the connector read path inside `github-design-context` | `apps/daemon/src/tools-connectors-cli.ts`, `cli.ts` help | Connector execution. `github-design-context` keeps its git-clone path (see Kept). |
| MCP tools `connectors_list`, `connectors_execute` | `apps/daemon/src/mcp-live-artifacts-server.ts` | Same tools over MCP. |
| Orbit (scheduled connector digest runs): service, agent summary, `/api/orbit/*`, `orbit` app-config key, Settings → Orbit, automation kind `orbit`, `orbit-*` design templates and plugins | `orbit.ts`, `orbit-agent-summary.ts`, `routes/media.ts`, `app-config.ts`, `packages/contracts/src/api/orbit.ts`, `design-templates/orbit-*`, `plugins/_official/examples/orbit-*`, registry entries | Orbit exists only to read connectors on a schedule. |
| Connector memory extraction `/api/memory/connectors/{suggest,extract}` | `memory-connectors.ts`, `routes/memory.ts`, contracts `ConnectorMemoryExtraction*` | Reads memory out of connectors. |
| Connector-driven routine self-evolution, routine `@connector` context forwarding, the `connector-digest-design-context` automation template | `automation-routine-evolution.ts`, `server.ts` routine runner, `automation-templates.ts` | Only meaningful with connectors. |
| `@connector` run context (`contextConnectors`, `connectorIds`) prompt sections | `prompts/system.ts`, `runtimes/chat-run-context.ts`, contracts `prompts/system.ts` | Prompt text telling the agent to call connector tools that no longer exist. |
| Codex `CONNECTOR_TOOL_NOT_FOUND` error translation | `runtimes/json-event-stream.ts` | Error code of the removed endpoint. |
| Live-artifact refresh source `connector_tool` (runtime) | `live-artifacts/refresh-service.ts`, `http-helpers.ts` | Refreshing from a connector. A stored artifact with that source now refreshes with a clear "connector sources are no longer supported" error. |
| Shared contracts `api/connectors.ts` | `packages/contracts` | DTOs of the removed routes. |
| Web: Connectors browser, Settings → Connectors / Composio / Orbit, connector logos and brand colours, GitHub-connector step in the design-system flow, `@connector` mentions and chips, connector memory section, connector i18n keys and CSS | `apps/web/src/**` | UI of the removed feature. |
| Legacy-import of `connectors/` and `composio/` | `migration/legacy-data-migrator.ts` | Never import third-party secrets into a new data root. |
| Live-artifact skill text that told agents to list/execute connectors (`SKILL.md` steps 1 and 6, `references/connector-policy.md`, the connector section of `references/refresh-contract.md`), the `connector-policy.md` preflight hint | `design-templates/live-artifact/`, `plugins/_official/examples/live-artifact/`, `packages/contracts/src/prompts/system.ts` | Prompt text naming removed commands. The skill body is sent verbatim on both prompt variants; the OD Next assets never mentioned connectors. |
| Plan-mode / chat-mode prompt wording "connectors" in the context list | `apps/daemon/src/prompts/system.ts` and its contracts mirror | Same text on the legacy and API/BYOK paths. |
| Error codes `CONNECTOR_*`, tool-token endpoints/operations for connectors, `checkConnectorAccess`, `checkConnectorTokenIssuance` | `packages/contracts/src/errors.ts`, `tool-tokens.ts`, `plugins/connector-gate.ts` | Only the removed execute endpoint used them. |
| `od automation create|update --connector`, `od automation source ingest --connector`, routine `context.connectorIds` | `cli.ts`, `routes/routine.ts`, `routines.ts` | Connector context for routines. Stored routines that still carry `connectorIds` are ignored. |
| Plugin-preview and marketplace entries of the Orbit plugins | `data/plugin-previews/manifest.json`, `plugins/registry/official/open-design-marketplace.json` | Their plugins are gone. |
| Connector-only plugins: spec examples `share-github-pr`, `deploy-vercel-static`; the `live-dashboard` design template and plugin (a Composio-backed Notion dashboard) | `plugins/spec/examples/`, `design-templates/live-dashboard/`, `plugins/_official/examples/live-dashboard/`, marketplace and preview entries | They existed only to call connectors. |
| The Figma connector requirement of `od-figma-migration` (`od.connectors`, `connector:figma`) and its "connect Figma in Settings → Connectors" instructions | `plugins/_official/scenarios/od-figma-migration/`, `plugins/_official/atoms/figma-extract/SKILL.md` | The scenario now asks for exported frames instead of authorizing against Figma. **Flagged:** without a token the Figma URL import cannot read private files; whether to keep the Figma migration flow at all is the owner's call. |
| Tests and e2e for all of the above | `apps/daemon/tests`, `apps/web/tests`, `e2e/**` | Test removed behaviour. None of them was in a CI fast lane. |

## Kept

| Item | Reason |
|---|---|
| The product's own MCP surface (`od mcp`, `mcp-live-artifacts-server.ts` live-artifact tools, project / requirement / comment tools) and the per-agent MCP config written for Codex / Claude / Cursor | It is how the three agents act on projects, requirements and comments. |
| User-configured external MCP servers (`/api/mcp/*`, `od mcp …`, Settings → MCP) | **Flagged for the owner.** Not Composio and not purely a connector feature (it also wires the product's own MCP for agents), so per the brief it stays. Remove separately if Feishu should be the only external path. |
| `od tools connectors github-design-context` (git clone only), `local-design-context`, `design-system-package-audit` | Design-system intake and audit, used by the design-system flow and `routes/project`; not connectors. Renamed to `od tools design-intake` on 2026-11-19; `od tools connectors` stays as a hidden alias for one release. |
| Plugin manifest field `od.connectors` and `plugins/connector-gate.ts` | Persisted plugin-manifest/snapshot schema; third-party plugins may still declare it. The probe knows no connector, so a declared one resolves as `unavailable`. No bundled plugin declares one any more (see Removed). |
| Persisted enum values that mention connectors (`AutomationSourceKind 'connector'`, memory source `'connector'`, `LiveArtifactSourceType 'connector_tool'`, analytics enums) | Stored data must stay parseable. No code produces them any more. |
| Memory, automations (routines), live artifacts, brand extraction | Owner keep-list. Only their connector hooks were cut. |
| GitLab integration, agent credential handling (`services/credentials`, `run-credentials.ts`), the message centre | Out of scope / required. |
| `design-systems/composio` brand `DESIGN.md` | A visual brand reference, not the connector. |
| Analytics enums `'orbit'` / `'composio'`, project kind `orbit` | Historical projects and events still carry them. |

## Stored data (migration)

Connector secrets lived in files under the daemon data root, not in SQLite:
`connectors/credentials.json` (per-connector OAuth / account material),
`connectors/composio-config.json` (the Composio API key) and
`connectors/composio-catalog-cache.json`. There were no SQLite tables.

`apps/daemon/src/migration/retired-connector-credentials.ts` runs at daemon
start (fire-and-forget, idempotent, never throws): it deletes those files and
the empty `connectors/` directory, and appends one audit record — timestamp,
which files were removed, how many connector accounts were in the credential
file; never any secret — to `retirements/connectors.jsonl` under the daemon
data root, plus a single log line. Orbit's `orbit/` state directory (run
summaries, no secrets) is removed by the same step.

## Routines that still carry connector context

Routines saved with `context.connectorIds` keep running without that context.
Each such run's summary (the routine's run history) ends with a note naming
the ignored connectors, and the daemon logs one warning line per run.

## Deploy

No egress allow-list host was specific to connectors in `deploy/k8s/base/runtime.yaml`
(the Composio backend was never allow-listed on `next`), so deploy is untouched.

# Removed: user-configured external MCP servers (owner decision 2026-11-19)

The owner decided the user-configured external MCP servers go too: they were
a second, user-managed external-integration path. Inventory taken before
deletion:

## Removed

| Item | Where | Reason |
|---|---|---|
| External server storage and spawn wiring: `mcp-config.json`, the server templates, `.mcp.json` writes into managed project cwds, the ACP merge, `RuntimeAgentDef.externalMcpInjection` | `mcp-config.ts` (all but `isManagedProjectCwd`, which project history and run delivery still use and which moves to its own module), `runtimes/chat-run-start.ts`, `runtimes/types.ts`, `runtimes/defs/*` | The feature itself. |
| OAuth for external servers: `/api/mcp/oauth/{start,callback,status,disconnect}`, the token store `mcp-tokens.json`, the per-run token refresh | `mcp-routes.ts`, `mcp-tokens.ts`, server wiring | Only external servers used them. `mcp-oauth.ts` stays: the xAI OAuth integration reuses its PKCE helpers. |
| `/api/mcp/servers` (GET/PUT) and its contracts | `mcp-routes.ts`, `packages/contracts/src/api/mcp.ts` | Server management. There was no `od` subcommand for it. |
| Per-run `toolBundle.mcpServers` (a client-supplied list of external servers for one run) | `run-tool-bundle.ts`, `routes/runs.ts`, contracts `api/chat.ts` | Same external servers, per run. A request that still sends one is accepted and the list ignored. |
| "Connected external MCP" prompt directive and the "Selected MCP servers" / `@ MCP` run context (`mcpServerIds`, `contextMcpServers`) | `prompts/system.ts`, `runtimes/chat-run-context.ts`, `runtimes/chat-run-start.ts`, `strategies/od-next/initial-prompt-bundle-service.ts`, routine runner | Every selectable MCP server was an external one. The OD Next bundle keeps its optional `connected_external_mcp` slot (always empty now) so the bundle shape and hashes do not move. |
| `od automation create|update --mcp`, routine `context.mcpServerIds` | `cli.ts`, `routes/routine.ts`, `routines.ts` | Routine context pointing at external servers. Stored routines that carry it run without it and say so in the run summary. |
| Web: Settings → MCP client section, Integrations → MCP tab, `@mcp` mentions and chips, MCP pickers in automations, `state/mcp.ts`, related i18n and CSS, tests | `apps/web/**` | UI of the feature. |

## Kept

| Item | Reason |
|---|---|
| The product's own MCP server: `od mcp` (stdio, project / requirement / comment / GitLab read tools), `od mcp live-artifacts`, `mcp.ts`, `mcp-live-artifacts-server.ts`, `mcp-gitlab-read.ts`, `mcp-brief.ts`, `mcp-workspace-context.ts` | It is how Codex / Claude / Cursor act on the product. |
| `od mcp install <agent>`, `/api/mcp/install-info`, `/api/mcp/install/codex*`, `mcp-agent-install.ts`, `mcp-install-info.ts`, Integrations → Use everywhere, Settings → Design Loom MCP snippet | Let a user register the product's own MCP server in an agent's own config. |
| `mcp-oauth.ts` | Generic PKCE helpers used by the xAI OAuth integration. |
| Plugin manifest `od.context.mcp` and snapshot `mcpServers` | Persisted plugin schema. Nothing delivers those servers to a run any more; no bundled plugin declares one. |
| Analytics `mcp_server_ids` | Historical events. |

## Stored data

`retired-connector-credentials.ts` now also deletes, at daemon start,
`mcp-config.json` (server list, may hold header / env secrets),
`mcp-tokens.json` (OAuth access and refresh tokens) and
`mcp-oauth-clients.json` (dynamically registered OAuth clients) from the data
root, and records them in the same audit file
(`retirements/connectors.jsonl`, event `external-mcp-retired`, with the
number of configured servers and stored tokens, never a secret). No other
credential is touched.

## Renamed

`od tools connectors` → `od tools design-intake` (`tools-design-intake-cli.ts`).
Every prompt the product composes now names the new command; the old name
is still accepted, undocumented, for one release so prompts already stored
in conversations keep working. Remove the alias in the release after.

## How agents reach the product on `next` (fact, not a change)

The daemon does **not** inject the product's own MCP server into each run.
`buildLiveArtifactsMcpServersForAgent` (`apps/daemon/src/runtimes/mcp.ts`)
returns `[]`: it only ever served ACP agents, and none of the three shipped
agents (Codex, Claude, Cursor) is one. During a run, agents act on projects,
requirements, comments and live artifacts through the `od` CLI
(`"$OD_NODE_BIN" "$OD_BIN" …`) authenticated by the run's tool token
(`OD_DAEMON_URL` + `OD_TOOL_TOKEN`). The stdio MCP server (`od mcp`) is for
agents a user registers themselves outside a run (`od mcp install <agent>`,
Use everywhere). Removing external MCP servers changed neither path.

Also cleaned at daemon start: a `.mcp.json` an earlier daemon wrote into a
managed project directory (`PROJECTS_DIR/<id>/`, never a symlinked or
imported workspace) is deleted when its only top-level key is `mcpServers`
— the shape the daemon wrote — and recorded as `project-mcp-json-retired`
(project ids only) in `retirements/connectors.jsonl`.
