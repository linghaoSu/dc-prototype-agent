# Credential scopes (P1)

Status: current. Owner slot P1 of the provider-access plan; P2 (provider
runtime) and P3 (web UI) build on the interfaces below. Modelled on ci-agent's
credential scopes (`docs/guide/credentials.md` there), re-implemented inside
this repository's boundaries.

## Why

Before P1 a multi-user run could only use the run actor's own hub secrets
(F11) or login files (F15). A member without either failed every run, and a
team had no way to share a key with a project, no routing and no audit. P1
adds credential entities that their owner binds to a project, a workspace
(GitLab group) or the system scope, and a single route resolution that every
run goes through.

## Model

### Credential (hub table `credentials`)

| field | meaning |
| --- | --- |
| `id` | `cred_<random>` for stored rows; migration-view ids below |
| `ownerHubUserId` | the only user who can edit, verify, delete or bind it |
| `name` | label, ≤ 80 chars |
| `kind` | `native-api-key` · `native-login-json` · `copilot` · `custom-provider` |
| `agents` | runners a native credential serves; empty for copilot / custom (not pre-assigned) |
| `envName` | native-api-key only: env var it is injected as (default: the runner's primary credential env) |
| `settings` | non-secret provider settings (custom endpoint / protocol …); credential-shaped keys refused |
| `status` | `active` · `disabled` (`disabledReason` = `owner`, …) |
| `verification` | `{lastVerifiedAt, ok, error, models?}` of the last verify |
| `createdAt` / `updatedAt` | |

The secret is sealed with the hub token cipher (AAD `cred:<owner>:<id>`); the
hub stores a 4-char tail and a sha256 fingerprint, never returns the value on
a management route, and accepts it only on create / rotate (`odc_` key).

### Migration view (no rewrite of old tables)

`GET /api/v1/me/credentials` also lists, read-only:

- `legacy:secret:<user>:<NAME>` — each fixed agent env secret of F11
  (`OPENAI_API_KEY`, `CODEX_API_KEY`, `ANTHROPIC_API_KEY`,
  `ANTHROPIC_AUTH_TOKEN`) as a `native-api-key` (the daemon derives `agents`
  from the env name);
- `legacy:file:<user>:<agent>` — each F15 agent with an `oauth_file` row as a
  `native-login-json`.

They can be bound and routed exactly like stored rows; renaming, disabling or
deleting them answers `409 credential_read_only` (manage them through
`od secret` / `od auth files` as before). Their reveal reads the original F11 /
F15 rows; a routed login refresh writes back to the F15 row with its revision
CAS.

### Binding (hub table `credential_bindings`)

`(scope, runner, credentialId, order, createdBy, modelMapping?)` with scope
`project:<id>` · `workspace:<id>` · `system`. A project binding also stores
the workspace that governs it. Re-selecting a credential moves it before every
other binding of its (scope, runner): the first binding is the one that routes.

| action | who |
| --- | --- |
| bind | your **own** credential; project / workspace: GitLab Developer+ (30) in the governing workspace (hub) and on a GitLab-backed project (daemon, `gitlab-own-line-authority`); system: `OD_ADMIN_USERS` (daemon) **and** `HUB_ADMIN_USERS` (hub) |
| unbind | the binding's creator; a Maintainer+ (40) of its workspace; a hub admin |
| edit model mapping | same as unbind (the mapping names models, never the secret; a non-owner's save skips the catalog check with a warning) |
| list | members of the governing workspace; system bindings: every signed-in user |

Deleting a credential removes all its bindings in the same transaction.

## Route resolution

`resolveRunCredential({actor, projectId, workspaceId, agent, explicitCredentialId?})`
is `POST /api/v1/credential-route` on the hub, called through
`apps/daemon/src/services/credentials/router.ts`:

```
explicit > project > workspace > system > fail
```

- **explicit** (`chatBody.credentialId`, verify probes): only the caller's own
  credential, else `explicit_not_allowed`.
- the **first layer that holds a binding decides**; its top binding is checked
  and either routes or the run fails with `BLOCKED_CREDENTIAL_SCOPE`. A refused
  binding never falls through to a wider layer.
- only bindings count, not who triggers: a member's run in a project uses the
  project's binding even if the member has their own key.

Checks on the chosen binding, in order, with reason codes:

| reason | meaning |
| --- | --- |
| `no_binding` | no layer holds a binding for this runner |
| `credential_missing` | the credential (or its F11/F15 row) is gone or unreadable |
| `credential_disabled` | owner disabled it, or the hub disabled the owner's login |
| `runner_mismatch` | the credential cannot drive this agent (daemon also checks env-name fit) |
| `owner_not_member` | project/workspace: the owner is below Developer in the governing workspace |
| `owner_not_manager` | system: the owner is not a hub admin |
| `actor_not_member` | project/workspace: the run actor is below Developer there |
| `explicit_not_allowed` | the explicit credential is not the actor's |
| `route_unavailable` | the hub has no credential scopes under `enforce` (retryable) |

Membership comes from the hub's directory mirror (`workspace_members.gitlab_access_level`).

### Switch: `OD_CREDENTIAL_SCOPES` (daemon env)

| value | behaviour |
| --- | --- |
| `off` | the route is never asked; runs behave exactly as before P1 |
| `prefer` (default) | a binding decides; `no_binding` (or a hub without the route endpoint) falls back to the actor's own F11 secrets / F15 login files |
| `enforce` | `no_binding` fails the run too |

A value outside the three fails daemon boot (a security switch never degrades
silently). Single-user daemons (`local` policy) never route: their behaviour
and env are byte-identical to before.

## Injection (the only entry)

`services/run-credentials.ts` (strict, and fallback when configured) asks the
router for `run` and `routine` purposes when the caller passes `ctx.route`
(`server.ts` passes the run's pinned `workspaceScope`). A routed credential
replaces the actor's own keys and login files entirely:

- `native-api-key` → the value under its env name; nothing else;
- `native-login-json` → materialized into the **actor's** per-user HOME through
  `materializeLoginFiles` (credentialRef kept on the record); a CLI refresh is
  written back through `PUT /api/v1/credentials/:id/login-file`, where the hub
  re-resolves the route before the CAS write;
- `copilot` / `custom-provider` → the value goes into the in-memory vault
  (`services/credentials/secret-vault.ts`, stable ref per credential + value,
  reference-counted), P2's `providerServices.runtime.prepare` gets the opaque
  `secretRef`, `materializeProviderHandle` writes its files under the actor's
  own `CODEX_HOME` / `CLAUDE_CONFIG_DIR` (uid: handed to the leased uid via
  `ownFile`), credential names in its env count as hub names for the C2
  post-condition and the rest (base URL, model slots, the per-credential
  `CODEX_HOME`) overrides the per-user defaults. The run passes no `--model`
  (the binding's mapping decides). `release()` revokes the one-time proxy
  token once the attempt ends (finish, fail, or child close).
  Details: `specs/current/provider-runtime.md` §8.

`stripCredentialEnv`, the C2 post-condition and `pnpm guard`'s "credential env
readers" check are unchanged. Values never reach logs, argv, SSE or `run.*`:
the run carries `credentialRoute` (`credentialId, kind, layer, scope,
bindingId, ownerHubUserId`) and the `credential_source` diagnostic gains the
same `route` block.

Sharing a login JSON or key with a scope shares it with every Developer+ of
that scope's runs: the agent process can read what it is given. That is the
point of binding; bind accordingly.

### A shared sign-in login serves one run at a time (#89)

A codex / claude `native-login-json` is an OAuth login whose refresh token is
**single-use**: each refresh returns a new one and retires the old. Two live
copies of one login in two homes therefore cannot both stay valid — the second
refresh replays a token the first already rotated, and the provider (OpenAI
`refresh_token_reused` / `token_revoked`) revokes the whole token family,
signing the owner out everywhere. So binding such a login at project,
workspace or system scope **serializes runs across users**:

- **Admission.** Before materializing a rotating login, `run-credentials`
  asks `claimLoginFile(subject)` (`login-file-writeback.ts` `claim`). The
  subject is the login itself (`loginFileLockSubject`: a
  `legacy:file:<owner>:<agent>` credential is the owner's own F15 row;
  another credential is its id). While a run in **another** home holds it —
  queued/running, or its child exited and the write-back is still owed (bounded
  by `LOGIN_CLAIM_OWED_MAX_MS`) — the run fails before anything is written
  with `CREDENTIAL_LOGIN_IN_USE:<agent>` (`rate_limit` / `credential_in_use`,
  retryable). This holds both ways: the owner waits for a borrower too. Runs in
  the **same** home (the owner's own concurrent runs) share one file and are
  admitted. opencode's login does not rotate and is not gated.
- **Lock.** Materialize, read-back and the hub write-back of one login take one
  process-wide lock keyed on that subject (`loginFileLockKey(subject, spec)`),
  not on the actor, so a borrower's materialize waits for the owner's in-flight
  write-back and vice versa.
- **Write-back.** Every attempt that materialized an oauth file reports one
  `login_writeback` diagnostic (`ok`, `conflict`, `unavailable`, `deferred`,
  `invalid`, `skipped`, `unchanged`, `missing`). It is emitted after the
  isolation release, i.e. after the run's log closed; `runs.ts` appends such a
  late diagnostic to `events.jsonl` once the final flush settled.
- **No leftover copy.** A borrowed login (routed from another owner) is
  removed from the borrower's home once its write-back settled (kept only while
  the hub was unreachable, for the flush). A copy left behind is a live holder
  of the owner's token that any later CLI in that home — the next run, an
  interactive `codex login` — would refresh or revoke behind the owner's back.

`PUT /api/credential-bindings` answers `warning: 'shared_login_serialized'`
for such a binding; the Runner credentials row and `od credential bind` show
it in one line. Prefer one login per user (personal F15 row or an `explicit`
own credential) for anyone who runs often; a shared login suits occasional use.

## Failure shape

A refused route fails the run with `run.errorCode =
BLOCKED_CREDENTIAL_SCOPE:<reason>`; the SSE `error` / status details carry
`code: 'BLOCKED_CREDENTIAL_SCOPE'`, `reason` and `hintKey`
(`CREDENTIAL_ROUTE_HINT_KEYS[reason]`, i18n `credentialRoute.hint.*` in all 19
locales). The persisted `status:error` event keeps `hintKey`, so a reloaded
conversation renders the same hint; the web never re-derives it from the
reason suffix (an event without one shows `credentialRoute.hint.unknown`).
`PROVIDER_RUNTIME_UNAVAILABLE` names a copilot / custom route on a daemon
without P2. Only `route_unavailable` is retryable.

## Audit

Hub `audit_log` rows with `target = credentialId`: `credential_created`,
`credential_updated`, `credential_rotated`, `credential_disabled`,
`credential_enabled`, `credential_deleted`, `credential_verified`,
`credential_bound`, `credential_unbound`, `credential_mapping_set`,
`credential_used` (one per run reveal, with owner, layer, scope, runner,
runId), `credential_denied` (one per refused run route),
`credential_revoked_running` (a live run's grant was found revoked and the
run stopped; see below).

## Owner standing (sweep)

A credential is only as good as its owner's standing. The hub disables every
active stored credential of an owner GitLab no longer lets in
(`disabledReason`: `owner_blocked` / `owner_deleted`, one system
`credential_disabled` row each with `via`):

- **event**: when GitLab refuses a user's grant on refresh the hub revokes
  the session (F15 already failed the login files closed); the same step now
  disables the owner's credentials (`via: session_revoked:<trigger>`). A fresh
  grant (sign-in or refresh) lifts `owner_blocked` again — never the owner's
  own `disabled` (`credential_enabled` with `previousReason`).
- **sweep** (ci-agent `credential-owner-sweep` parity): every
  `HUB_CREDENTIAL_OWNER_SWEEP_MS` (default one day, `0` = off) the hub asks
  for each credential owner: no hub user row → `owner_deleted`; GitLab
  refused the grant, answered 403 or a known inactive state (`blocked`,
  `blocked_pending_approval`, `deactivated`, `ldap_blocked`, `banned`) →
  `owner_blocked` (and the session ends as on a refused refresh). No grant,
  GitLab unreachable or an unknown state are skipped (fail-open: a wrong
  verdict would disable someone's credentials). `POST
  /api/v1/admin/credentials/owner-sweep` (hub admin) / `POST
  /api/admin/credentials/owner-sweep` (`OD_ADMIN_USERS`) / `od credential
  owner-sweep` run the same pass on demand.

Routes refuse a disabled credential at once (`credential_disabled`); the
daemon's revocation re-check stops its live runs (below). Migration-view F11
secrets have no row status of their own: their status is **derived** from the
owner's standing. Disabling an owner records it (hub table
`credential_owner_standing`, `owner_blocked` / `owner_deleted`) and a fresh
grant clears `owner_blocked`; while the record exists every
`legacy:secret:<owner>:…` lists as `disabled` with that `disabledReason`, routes
answer `credential_disabled` and reveal refuses it. The sweep's work list
includes owners named by a bound migration-view id, so an owner with only
legacy secrets is asked too.

## Revocation stops live runs

The agent child already holds what it was given, so revoking a credential
only takes it away by stopping the runs that use it. After the hub accepts a
disable, delete or unbind through the daemon, the daemon re-checks every live
run routed through that credential / binding
(`services/credentials/revocation.ts`), and re-checks every routed live run
every `OD_CREDENTIAL_REVOCATION_CHECK_MS` (default 5 min, `0` = off) to catch
revocations made elsewhere (another daemon, the hub's owner sweep).

The daemon never decides alone: it asks `POST /api/v1/credentials/:id/revoked-running`
as the run actor (`odr_`) with the run's route, `bindingId` and `runId`. The
hub re-checks the run's OWN grant — the binding it was routed through, or its
explicit pick — with the route's checks (`binding_removed`,
`credential_disabled`, `owner_not_member`, …). A newer binding that would send
a fresh run elsewhere does not revoke a live run. `{revoked:false}` writes
nothing; `{revoked:true, reason}` writes one `credential_revoked_running` row
(owner, runId, runner, bindingId, reason) and the daemon cancels the run
through the run service's ordinary cancel path (`cancelOrigin:
'credential_revoked'`, a `credential_revoked` diagnostic with the credential
id and reason). A hub that cannot answer leaves the run alone. `GET /api/v1/me/credentials/:id/audit` returns them to the
owner (or a hub admin); `od credential audit <id>`.

## Surfaces

| HTTP (daemon) | hub | CLI |
| --- | --- | --- |
| `GET/POST /api/credentials` | `GET/POST /api/v1/me/credentials` | `od credential list` / `add --secret-file` |
| `PATCH/DELETE /api/credentials/:id` | `PATCH/DELETE /api/v1/me/credentials/:id` | `disable` / `enable` / `rm` |
| `POST /api/credentials/:id/verify` | `PUT …/verification`, `POST …/reveal` (odr_) | `verify` |
| `GET /api/credentials/:id/audit` | `GET …/audit` | `audit` |
| `GET/PUT /api/credential-bindings`, `DELETE …/:id` | `/api/v1/credential-bindings` | `bindings` / `bind` / `unbind` |
| `GET /api/credential-route?projectId=&agent=` | `POST /api/v1/credential-route` | `route` (exit 3 when refused) |
| `GET /api/auth/capabilities` (`isSystemAdmin` = `OD_ADMIN_USERS` ∩ hub `admin`) | `GET /api/v1/me` → `admin` | `od auth capabilities` |
| `POST /api/admin/credentials/owner-sweep` | `POST /api/v1/admin/credentials/owner-sweep` | `owner-sweep` |

DTOs and error codes: `packages/contracts/src/api/credentials.ts`. Principal
rule identical to `/api/user/credential-files` (`hubTargetFor`). Verify: native
kinds run the agent connection probe with the credential as an explicit route;
copilot / custom call `ProviderRuntime.verify`. Migration-view results are
returned but not stored (`persisted: false`).

The agent connection test (`POST /api/test/connection {mode:'agent',
projectId?}`) resolves credentials exactly like a run in that place (project →
its workspace; no project → the system layer) and answers `credentialRoute`.
A copilot / custom route is checked with `ProviderRuntime.verify` on the
routed lease instead of spawning the agent; a refused route answers 424
`BLOCKED_CREDENTIAL_SCOPE:<reason>` with `details.reason` / `hintKey`.

## P2 interface (frozen) and wiring

`packages/contracts/src/api/providers.ts` holds the `ProviderRuntime`
interface exactly as the plan states (P2 owns the file and its superset). The
daemon runs P2's `providerServices.runtime`; `services/credentials/provider-runtime.ts`
keeps only `ProviderRuntimeUnavailableError` and a throwing test fixture.
P2's `SecretStore` is P1's `createRoutedProviderSecretStore`: a `vault_…` ref
reads a copilot credential's GitHub token, or a custom-provider credential's
`{method, endpoint}` settings plus its API key; anything P2 `put`s (device
flow, custom save) is staged in memory and immediately adopted into a hub
credential by the provider route. `modelMapping` lives on the binding and is
edited through `PATCH /api/v1/credential-bindings/:id` (hub) /
`PUT /api/providers/bindings/:bindingId/model-mapping` (daemon).

## P3 notes

UI reads `GET /api/credentials`, `GET /api/credential-bindings?scope=` (with
`canBind` / `canUnbind`, and `owner {hubUserId, name, username, avatarUrl}` —
the credential owner's hub display facts, never the email; the route answer
carries the same `owner`), `GET /api/credential-route?projectId=&agent=` for
the "currently effective" line (`fallback: 'personal'` under prefer;
`effectiveModelMapping` = the mapping a provider-routed run injects, computed
with the provider runtime's own `effectiveMapping` — stored slots over
suggestions, null for native routes), and renders
failures from `details.hintKey`. Copilot credentials come from the device flow
(`POST /api/providers/copilot/device/start` → `…/poll {flowId, name?}` →
`{status:'authorized', credentialId, credential}`), custom gateways from
`POST /api/providers/custom {method, endpoint, apiKey, name?}` → `{credentialId,
credential, models}`. Model mapping: `GET/PUT
/api/providers/bindings/:bindingId/model-mapping` (`PUT {mapping}`; response
`{bindingId, runner, credentialId, canEdit, mapping, effective, suggested,
warning?}`), or `PUT /api/credential-bindings` with `modelMapping` at bind time.
Catalog: `GET /api/providers/:credentialId/models` (own credentials only).

## Known gaps

- Single-user daemons without a hub keep BYOK (API providers) in browser
  localStorage; it is not migrated into credentials because there is no
  credential store there (`specs/current/run-preferences.md` §BYOK).

- The e2e fake collab hub (`e2e/lib/collab-hub-core/`) has no credential
  endpoints yet; daemon runs against it take the personal path (`prefer`).
- Interactive login sessions are not part of P1.
- Usage attribution per credential is P4.
