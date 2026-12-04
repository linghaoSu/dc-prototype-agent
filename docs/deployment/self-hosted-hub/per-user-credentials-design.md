# Per-user credentials in a Native Hub deployment

This document defines the credential boundary for a central multi-user Design
Loom daemon. Native Hub HTTP is the control plane; GitLab is the identity,
group-membership and repository authority.

## Goals

- Every browser request and background run executes as one explicit user.
- GitLab operations use that user's OAuth grant and GitLab's real permissions.
- Model/provider secrets belong to the user and are revealed only to the
  isolated process that needs them.
- Logs, SQLite rows visible to ordinary code, SSE payloads and run records never
  contain plaintext credentials.
- Local single-user mode keeps its existing local credential behavior.

## Credential classes

| Credential | Owner | Where it may be used |
| --- | --- | --- |
| Hub control session | user/browser | Native Hub settings, workspace and collaboration requests |
| Hub runtime key | user/daemon | narrowly scoped secret reveal for a declared run purpose |
| GitLab OAuth grant | user/Hub | request-bound group and repository operations after GitLab authorization |
| Provider/API secret | user/Hub secret store | one isolated agent, media or routine execution |
| Daemon tool token | one run | child-to-daemon calls for that run; never a user login |

No process-wide key may stand in for a user in multi-user mode.

## Native Hub storage

The Hub stores:

- hashes of control/runtime keys;
- encrypted GitLab grants;
- encrypted user secrets with key id, safe tail and timestamps;
- a secret-free user settings document with optimistic revision;
- value-free audit records.

Encryption uses the Hub's configured envelope key. Rotation rewraps stored
envelopes without exposing plaintext through public APIs. Backup and restore
must keep the Hub database, blob store and encryption-key material aligned.

## User settings and secrets

Native consumers use these HTTP resources:

- `GET /api/v1/me/settings`
- `PUT /api/v1/me/settings`
- `PUT /api/v1/me/secrets/:name`
- `DELETE /api/v1/me/secrets/:name`
- `POST /api/v1/me/secrets/reveal` with a runtime key and declared purpose
- `GET /api/v1/me/keys`
- `DELETE /api/v1/me/keys/:id`

Settings are allowlisted, revisioned and secret-free. Secret names use the
fixed/provider profile catalogue. Values are never returned to a control
session; the reveal route accepts only a runtime key and a bounded allowlist.
Audit records contain names, safe tails, purpose and actor metadata, never
values.

The public user CLI is the daemon's native `od auth`, `od settings`,
`od secret` and `od keys` surface.

## GitLab grant use

The Hub receives a GitLab OAuth grant at login and keeps it encrypted. For a
GitLab operation the daemon requests a short-lived lease bound to:

- the current principal;
- an allowed operation such as groups, clone, fetch, push, merge, relocate or
  direct member management;
- the relevant project/workspace context.

The token is placed only in a daemon-spawned Git child's environment or in an
in-process GitLab API request. It never appears in argv, a project file, a
child-agent environment, logs or an API response to the browser. GitLab 401
may trigger one refresh; a network/5xx failure remains a recoverable outage and
does not revoke a valid user session.

Direct group membership uses the same request-bound grant. The current Owner
adds a GitLab username as Reporter, Developer or Maintainer, and the Hub
refreshes its directory only after GitLab confirms the change.

## Run credential resolution

At run creation the daemon pins an actor. Retries, resume operations, repair
children and routine executions inherit that actor. `RunCredentialSource`
loads the actor's settings, reveals only the required secrets, then constructs
the execution environment.

Multi-user mode is strict: missing or unavailable required secrets fail with a
typed user-facing error. It never falls back to another user's or a process
credential. Local single-user mode may retain its documented local fallback.

Before spawn, execution isolation strips every credential from the daemon base
environment and adds only the resolved actor values. Kubernetes/uid isolation
uses the per-user read-only projection and per-run temporary paths described in
the root `AGENTS.md` data-directory contract.

## Failure behavior

- Missing user session: `401` and a fresh native browser login.
- Insufficient GitLab permission: `403` from the GitLab-authorized operation.
- Missing provider secret: typed `SECRET_MISSING` before spawn.
- Stored envelope cannot be opened: secret reported unavailable, session stays
  valid, audit records the key id and failure class.
- Hub/GitLab network outage: recoverable `503`; no credential downgrade and no
  cross-user fallback.
- Actor mismatch on replay/resume: reject rather than reuse the stored run.

## Verification

Tests must prove cross-user isolation, request-bound GitLab use, encrypted
storage, value-free logs/audit, runtime-key-only reveal, actor inheritance,
credential stripping before spawn, revoked-key behavior, and byte-identical
single-user operation. Run the focused Hub store/settings/secret tests, daemon
principal/run-credential tests, isolation tests, typecheck and repository
guard for changes to this boundary.
