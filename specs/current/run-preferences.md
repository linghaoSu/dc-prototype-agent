# Run preferences

Status: current. Companion of `specs/current/credential-scopes.md` (P1):
credentials decide **who pays / which key**, run preferences decide **which
runner, which model, which reasoning effort**. Modelled on ci-agent's
"运行偏好" (`docs/guide/credentials.md` there).

## Model

A preference layer is

```ts
{ runner?: string; agents?: { [runner]: { model?: string; reasoningEffort?: string } } }
```

Model and reasoning are keyed by runner because a model id means nothing to
another runner; the layer's `runner` picks which runner a run uses when the
request does not. Empty / null / `""` means "inherit".

## Chain

Each field resolves on its own, nearest layer first:

```
explicit (request) > project > workspace > personal > system
```

| layer | stored in | edited by |
| --- | --- | --- |
| explicit | the run request (`agentId`, `model`, `reasoning`) | the caller |
| project | daemon SQLite `run_preferences`, scope `project:<id>` | Developer+ (binding rule) |
| workspace | daemon SQLite `run_preferences`, scope `workspace:<id>` | Developer+ in the GitLab group (hub `canBind`) |
| personal | multi-user: hub user settings (`defaultAgentId`, `agentModels`) | the user (`od settings`, Settings → Runners & models → Personal) |
| system | daemon app-config (`agentId`, `agentModels[agent].model / .reasoning`) | `OD_ADMIN_USERS`; single-user: the machine owner |

Single-user: personal and system are the same app-config, so the chain is
`explicit > project > system`; there are no workspaces.

Multi-user, the two never share storage. The web's Personal panel writes the
hub user settings (`runtime/run-preferences/personal-sync.ts`) and overlays
them on the system values it reads from app-config; its app-config sync leaves
`agentId` / `agentModels` out. `PUT /api/app-config` answers `403 FORBIDDEN`
(`details.keys`) when a caller who is not `OD_ADMIN_USERS` would change
`agentId` or `agentModels`; an unchanged echo and every other key still
write, because the remaining app-config keys have no per-user home yet.

`personal` sits above `system` because that is how the hub settings already
overlaid app-config before this change: with no project / workspace layer set,
every run resolves exactly as before.

### Provider routes

When the credential route for the effective runner is a Copilot or
custom-provider binding, the binding's model mapping decides the model: the
effective answer reports `model.source = 'provider-mapping'` and the run passes
no `--model` (`providerRouted` in `server.ts`). Reasoning still follows the
chain.

## Where runs consume it

- `POST /api/runs` without `agentId`: the project / workspace `runner`, then
  (multi-user) the caller's personal runner from hub settings, is used before
  the existing app-config / first-available fallback (`routes/runs.ts`,
  `teamRunner`, `personalRunner`).
- Run start (`server.ts`, `runPreferenceChain`): `model` and `reasoning` the
  request leaves empty come from project, then workspace, then the actor's
  agentModels (hub settings over app-config). Reasoning previously had no
  fallback at all; it now inherits like the model.
- The web composer (project view) shows the effective answer
  (`GET /api/run-preferences/effective?projectId=`) with its sources —
  "runner from Project · model from Workspace" — and a run leaves `agentId`,
  `model` and `reasoning` out, so the chain decides. Only when the user picks a
  runner / model in that composer is the pick sent explicitly; the picker then
  says it overrides the defaults and offers "Use defaults"
  (`runtime/run-preferences/composer-selection.ts`). Single-user, the pick is
  also saved as the default (app-config) exactly as before; multi-user, the
  default lives in Settings → Personal and the pick is only the override. A provider route still
  locks the model. The BYOK OpenCode path always sends its own runner.

## Surfaces

| HTTP | CLI |
| --- | --- |
| `GET /api/run-preferences?scope=` → `{scope, preferences, canEdit, updatedAt, updatedBy}` | `od prefs get --scope <scope>` |
| `PUT /api/run-preferences {scope, preferences}` (replaces the layer) | `od prefs set --scope <scope> [--runner] [--agent --model --reasoning] \| --clear` |
| `GET /api/run-preferences/effective?projectId=&agent=` → per-field `{value, source}` + `providerRoute` | `od prefs get --effective [--project] [--agent]` |

DTOs and the pure resolver `resolveRunPreferences`:
`packages/contracts/src/api/run-preferences.ts`. Routes:
`apps/daemon/src/routes/run-preferences.ts`; store / app-config translation:
`apps/daemon/src/services/run-preferences.ts`.

Read: project read authority; workspace members; system: every signed-in user.
Write: as binding a credential at that scope. A single-user write needs a
same-origin request.

## BYOK (API providers) folded into custom providers

The "API providers" tab was a second credential system. Where it lives decides
what happens to it:

| deployment | where BYOK lived | now |
| --- | --- | --- |
| multi-user | hub `byokProfiles[]` + `BYOK_API_KEY:<id>` | migrated into custom-provider credentials; the tab is hidden and points to My credentials |
| single-user + native Hub | same hub rows | migrated the same way (credentials are listed, but a single-user daemon never routes them); the tab stays |
| single-user, no hub | browser localStorage (`mode: 'api'`) | unchanged: the tab stays, labelled "single-machine mode: enter an endpoint and key directly". There is no credential store to migrate into (known gap, `credential-scopes.md`) |

Hub migration (`tools/od-hub/src/server/byok-migration.ts`): lazy and
idempotent, run when the user reads their credentials. Each keyed profile
becomes one custom-provider credential the user owns, `settings.migratedFrom =
'byok:<profileId>'` (+ `byokModel`, `apiVersion`), protocol `anthropic` →
`anthropic-messages`, `openai` → `openai-chat`, `openai-responses` →
`openai-responses`; profiles without a key are skipped. **Nothing is bound**: a
system binding would make one person's key pay for everyone's runs. My
credentials shows a "migrated, not bound yet" banner with a "Bind to…"
shortcut; `openai-chat` credentials say that no runner can use them (Codex
dropped chat gateways, `CUSTOM_PROVIDER_RUNNERS['openai-chat'] = []`). The old
profile stays readable until the credential's first binding, which removes the
profile, its default pointer and its secret and stamps
`settings.byokRetiredAt`; from then on runs reach that gateway only through the
P1 route.
