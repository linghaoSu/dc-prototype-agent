# F13d — Secret rewrap and Native Hub audit

Status: current operator contract.

## Secret rewrap

`od-hub admin rewrap` opens the existing Hub SQLite database and migrates
`user_secrets` envelopes from loadable retired key ids to the current
`TOKEN_ENC_KEY`.

Each row is decrypted with its recorded key, encrypted with the current key and
replaced with CAS on `(key_id, value_enc)`. Concurrent updates/deletes are
reported and preserved. Dry-run writes nothing. A malformed or unloadable row
is reported without exposing its value and does not prevent independent rows
from progressing.

The command is resumable and exits nonzero while rows remain under requested
retired keys. Operators remove an old decryption key only after the report and
a reveal verification show no dependent rows. Hub SQLite and blob backups are
taken before rotation.

OAuth grants are reported separately; rewrap never guesses their lifecycle or
silently revokes users.

## Audit HTTP API

`GET /api/v1/admin/audit` supports bounded filters for time, actor, action,
daemon, run, limit and opaque cursor. Results are oldest-first for stable
pagination. A Native Hub control key is required.

- A configured Hub operator may view all rows.
- A workspace owner/admin sees only the workspaces they administer plus their
  own actor events.
- Runtime keys and non-admin users are rejected before result enumeration.

The browser console uses the same query parser and authorization logic as the
HTTP API. There is no separate command transport.

## Audit contents

Audit records are reconstruction metadata: actor ids, workspace, action,
target, key id, secret name/tail, purpose, run/daemon id and outcome. They never
contain secret values, Hub bearer keys, cookies, GitLab OAuth tokens, request
bodies or file content.

Rewrap records aggregate success and per-row value-free failures. Querying the
audit log does not itself reveal secret values.

## Operations

1. Record current/previous encryption key ids and take a verified backup.
2. Run dry-run for the selected retired id.
3. Run bounded batches until no loadable row remains.
4. Inspect failures/concurrent changes and rerun as needed.
5. Restart with the retired key removed only after verification.
6. Confirm user settings/reveal and Native Hub login still work.

Encryption key bytes belong in secret-managed environment/configuration, never
argv, logs or the runbook evidence.

## Verification

Tests cover mixed key ids, batches, dry-run, tamper/auth failures, concurrent
write/delete CAS, resumability, old-key removal, value-free logs/audit, operator
versus workspace-admin visibility, cursor/filter validation and runtime-key
rejection.
