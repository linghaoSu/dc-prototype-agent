# F15c — Login files in agent test and status

**Status:** approved for implementation (2026-09-20)  
**Parent:** [F15 — User-owned agent credential files](F15-user-credential-files.md)  
**Predecessor:** [F15b — Browser login upload](F15b-browser-login-upload.md)

## 1. Goal and user contract

F15b lets a hub user upload an exported Codex, Claude, or OpenCode login JSON,
but Models & providers still behaves as if only API-key secrets exist. The
result is contradictory UI: Account & keys lists the login while the agent
card says the key is missing, its host-level auth probe may say authentication
is unknown, and Test connection fails before the user's login file reaches the
CLI.

F15c closes that presentation and test gap:

- a names-only `credentialFiles` snapshot can satisfy the agent card's
  "From hub" badge for Codex, Claude, and OpenCode;
- a multi-user agent connection test uses the same strict
  `RunCredentialSource.resolve()` and login-file materialization path as a
  real run, in the caller's existing execution-isolation subject;
- a materialized, shape-present OAuth file bypasses the generic host auth
  preflight, then the existing smoke command is the proof that the login works;
- credential-resolution failures remain HTTP failures but decode into typed
  connection-test results instead of `kind: 'unknown'`;
- `/api/agents` on a multi-user daemon stops presenting a daemon-host auth
  probe as the signed-in status of the requesting user.

This slice does **not** enable login files. `OD_LOGIN_FILES=on` remains the
operator rollout gate. With the flag off, a keyless test still reports the
typed missing-secret result. With the flag on, the uploaded login participates
in Test connection and real runs.

## 2. Non-negotiable boundaries

1. **No API-key extraction.** Never parse `CODEX_API_KEY`, `OPENAI_API_KEY`,
   `ANTHROPIC_API_KEY`, or `ANTHROPIC_AUTH_TOKEN` out of a login JSON. The CLI
   reads its own materialized file through `CODEX_HOME`, `CLAUDE_CONFIG_DIR`,
   `HOME`, and the existing XDG pins.
2. **One materialization path.** Test connection calls
   `RunCredentialSource.resolve()` with `purpose: 'run'`, a probe run id, and
   isolation `homeAccess`. It must not reveal, write, or copy login bytes by a
   second path.
3. **One user subject.** Isolation preparation happens before credential
   resolution. Materialization and the smoke child use the same handle; one
   `finally` release covers resolve failures, auth/model preflight failures,
   aborts, and completed smoke children.
4. **Read-only test semantics.** The smoke test does not register a chat run or
   perform login-file CAS write-back. A CLI refresh during a test is disposable
   and the hub remains authoritative.
5. **No fake verification.** This is still Settings Test connection, not the
   deferred F15 owner-triggered `verify` probe and not Account Logins
   `Re-check` (which remains a refetch).
6. **No host identity claim.** Multi-user `/api/agents` may probe binary,
   version, capabilities, and models, but it must omit per-user `authStatus`
   instead of executing `codex login status` / `claude auth status` against the
   daemon host's home.
7. **Names only in web state and errors.** UI decisions consume
   `HubCredentialFileMeta` (`agent`, `fileKey`, `method`, tails/revision) and
   credential error codes/names. No login-file value crosses the snapshot,
   connection-test response, logs, diagnostics, or DOM.
8. **No new CLI surface.** Existing `od auth push`, `od auth files list|rm`,
   and `PUT /api/user/credential-files/:agent/:fileKey` remain the dual-track
   surfaces. F15c adds no command or route.

## 3. Agent coverage and badge semantics

Only a names-only row with `method: 'oauth_file'` satisfies an agent card.
Config-only `opencode/opencode.json` never does.

| Agent card | Accepted login metadata | Badge name |
| --- | --- | --- |
| `codex` | `codex/auth.json`, `oauth_file` | `auth.json` |
| `claude` | `claude/.credentials.json`, `oauth_file` | `.credentials.json` |
| `opencode` | `opencode/auth.json`, `oauth_file` | `auth.json` |
| `byok-opencode` | `opencode/auth.json`, `oauth_file` | `auth.json` |

`credentialBadgeFor` keeps its existing precedence:

1. last run origin;
2. invalid secret health;
3. stored hub secret;
4. stored hub OAuth file;
5. local fallback / process env;
6. missing in multi-user mode.

The login row is considered *configured*, not verified. Expiry and upstream
revocation are still discovered by Test connection or a real run. OpenCode now
gets a badge even though it has no mandatory environment-key set.

## 4. Prepared connection-test subject

Replace the route's late, spawn-only subject factory with one prepared context:

```ts
interface PreparedConnectionTestSubject {
  runId: string;
  homeAccess?: HomeAccess;
  executionSubject: ConnectionTestExecutionSubject | null;
  release(): Promise<void>;
}
```

On a multi-user daemon the server factory:

1. creates `conn-test-<uuid>`;
2. calls `executionIsolation.prepare({ actor, projectId: null,
   projectDir: null, extraRoots: [], reason: 'probe' })`;
3. supplies `executionIsolation.homeAccess(actor.hubUserId, runId)`;
4. supplies the existing subject spawn adapter for container/uid, or `null`
   for process isolation so its historical host spawn stays unchanged;
5. releases the handle exactly once from the route `finally` block.

The route prepares this context before calling:

```ts
ctx.credentials.resolve(actor, agentId, {
  purpose: 'run',
  runId: prepared.runId,
  attempt: 1,
  homeAccess: prepared.homeAccess,
})
```

The returned `agentCliEnv` already contains the user-home pins. It is passed to
`testAgentConnection` unchanged. If `resolution.loginFiles` contains a
shape-present `oauth_file`, the connection test skips `probeAgentAuthStatus`:
the following smoke command runs in the same subject and is the authoritative
test. API-key-only and local-mode tests retain the existing auth preflight.

OpenCode has no mandatory secret and no auth preflight; the same resolve call
still materializes `auth.json` / `opencode.json` and the smoke child sees the
existing HOME/XDG pins.

## 5. Typed credential failures

The daemon keeps the error envelope and uses **HTTP 424** for all user-fixable
credential absence/invalidity codes:

- `SECRET_MISSING`
- `LOGIN_MISSING`
- `LOGIN_INVALID`
- `LOGIN_FILE_INVALID`
- `LOGIN_FILE_TAMPERED`
- `LOGIN_DISABLED`

`HUB_UNAVAILABLE` remains 503 and unrelated authorization/isolation errors keep
their current status. Every envelope carries names only.

The web connection-test provider decodes a 424 envelope into the additive
contract kind `agent_credential_required` and preserves:

```ts
credentialError?: {
  code:
    | 'SECRET_MISSING'
    | 'LOGIN_MISSING'
    | 'LOGIN_INVALID'
    | 'LOGIN_FILE_INVALID'
    | 'LOGIN_FILE_TAMPERED'
    | 'LOGIN_DISABLED';
  names: string[];
}
```

The Settings result renders the daemon's redacted detail and treats the kind
as an error. Analytics receives `agent_credential_required`, not `unknown`.
Other non-200 responses preserve today's `unknown` fallback.

## 6. Multi-user agent detection

Add an optional detection policy (`probeAuth !== false`, default true) to the
batch and streaming agent detection entry points. `GET /api/agents` passes
`probeAuth: false` only when its existing multi-user detection seam is active.
Single-user calls and every existing direct caller retain auth probing by
default.

When auth probing is disabled, detected agents omit `authStatus` and
`authMessage`; they do not synthesize `ok`, `missing`, or `unknown` from the
credential-file snapshot. The web's names-only credential badge is the honest
"configured in hub" signal. A successful Test connection is transient UI
feedback, not a persisted verification timestamp.

## 7. Files and ownership

Expected implementation surface:

- `packages/contracts/src/api/connectionTest.ts` — typed credential result.
- `apps/daemon/src/routes/chat.ts` — prepare/resolve/test/release order and 424
  status mapping.
- `apps/daemon/src/server.ts` — prepared subject factory.
- `apps/daemon/src/connectionTest.ts` — skip the generic auth preflight only
  for a shape-present materialized OAuth login.
- `apps/daemon/src/runtimes/detection.ts` and
  `apps/daemon/src/routes/static-resource.ts` — multi-user host-auth probe
  suppression.
- `apps/web/src/providers/connection-test.ts` — structured 424 decoding.
- `apps/web/src/runtime/account/credential-badge.ts` and
  `apps/web/src/components/SettingsDialog.tsx` — login metadata badge input.
- focused tests under package/app `tests/`; the existing F15 e2e receives the
  user-level connection-test acceptance case.

No edit is expected in the hub, login-file table, browser upload sheet, CLI,
prompt composition, or chat rendering pipeline.

## 8. Red specifications

| ID | Layer | Failing assertion before F15c |
| --- | --- | --- |
| **T1 badge** | web pure test | Codex/Claude/OpenCode/byok-opencode with their OAuth metadata return `{ variant: 'hub', name: fileKey }`; config-only OpenCode does not. |
| **T2 typed 424** | web provider test | 424 `SECRET_MISSING` and every `LOGIN_*` code decode as `agent_credential_required` with code/names/detail; an unrelated 500 remains `unknown`. |
| **T3 status copy** | web Settings helper | `agent_credential_required` renders the redacted daemon detail and has error styling. |
| **T4 detection** | daemon static-resource test | multi-user batch and SSE detection receive `probeAuth:false`; single-user keeps the default. |
| **T5 route status** | daemon route/e2e | keyless user without a file gets HTTP 424 `LOGIN_MISSING` (not 403); flag-off keyless user gets 424 `SECRET_MISSING`. |
| **T6 login test** | existing F15 e2e | with `OD_LOGIN_FILES=on`, Codex Test connection succeeds from uploaded `auth.json`, exposes no key/token, uses the user's `CODEX_HOME`, and records no write-back. |
| **T7 isolation cleanup** | daemon focused test | resolve failure and pre-spawn return both release the prepared subject exactly once. |
| **T8 no host auth** | daemon detection test | a multi-user `/api/agents` response does not contain daemon-host `authStatus` / `authMessage`; local detection is unchanged. |
| **T9 no extraction** | e2e dump | login-file-backed Codex test has neither `CODEX_API_KEY` nor `OPENAI_API_KEY` in the child env. |

The cheapest owning test should carry each invariant. T6/T9 extend the existing
`e2e/tests/auth/multi-user-login-files.test.ts` chain because that harness
already owns the fake hub, browser session, strict policy, fake Codex, and
value-leak canary; do not create a second multi-user hub harness.

## 9. Implementation order and gates

1. Add red contract/web tests for typed 424 decoding and login-file badges.
2. Add red daemon tests for detection policy and prepared-subject lifecycle.
3. Implement the additive contract and web provider decode.
4. Wire prepared subject → credential resolve → smoke → release.
5. Suppress daemon-host auth probing for multi-user `/api/agents`.
6. Extend the existing F15 e2e acceptance chain.

Required validation:

```bash
pnpm --filter @open-design/contracts build
pnpm --filter @open-design/contracts test
pnpm --filter @open-design/daemon test
pnpm --filter @open-design/web test
pnpm --filter @open-design/e2e exec vitest run tests/auth/multi-user-login-files.test.ts
pnpm guard
pnpm typecheck
```

Package-focused commands may be used during iteration. Do not use root
`pnpm test` or `pnpm build`.

## 10. Out of scope and residuals

- Enabling `OD_LOGIN_FILES` in any deployment.
- Account Logins verify / `verified_at` / `od auth files verify`.
- Interactive browser or terminal OAuth login.
- Persisting a successful Test connection as verified status.
- Supporting login files outside the fixed F15 table.
- Copilot file auth or `COPILOT_GITHUB_TOKEN`.
- Writing back a token refreshed during Test connection.

Until an operator enables the rollout flag, an uploaded file is shown honestly
as stored in the hub but does not satisfy Test connection or a real run. That
is deliberate rollout state, not a second interpretation of the file.

## 11. Decisions

| # | Decision | Resolution |
| --- | --- | --- |
| D1 | Test vs deferred verify | Test runs the normal smoke; it does not set verification state. |
| D2 | Auth proof with login file | Skip the generic host auth preflight only after strict resolve materialized a shape-present OAuth file; the subject smoke is proof. |
| D3 | Invalid/missing HTTP status | All user-fixable secret/login absence and invalidity errors are 424 with names only. |
| D4 | Agent-card wording | Reuse `From hub` and name the file key; this means stored/configured, not verified. |
| D5 | Multi-user detection | Omit auth status instead of probing the daemon host or guessing from metadata. |
| D6 | Rollout flag | Remains default-off; F15c does not change deployment configuration. |
| D7 | OpenCode | OAuth metadata satisfies the badge; existing HOME/XDG materialization feeds the smoke. Config-only metadata does not imply auth. |
| D8 | Write-back | Test connection never CAS-writes a refreshed file. |
