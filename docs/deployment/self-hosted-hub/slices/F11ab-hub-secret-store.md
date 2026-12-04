# F11a/F11b — Native Hub user settings and secret store

Status: current Hub storage and reveal contract.

## Invariants

1. Settings are revisioned, allowlisted and contain no credential values.
2. Secret values are encrypted at rest and never returned to a control key.
3. A runtime key may reveal only an allowlisted bounded set for a declared
   purpose.
4. Audit records contain names, safe tails, key ids and purpose metadata, never
   plaintext values.
5. GitLab OAuth grants remain a separate encrypted authority source; they are
   never user-editable secrets.
6. Native Hub HTTP and the daemon's `od` CLI are the only public management
   surfaces.

## Storage

`user_settings` stores one JSON document per user with `revision` and
`updated_at`. `user_secrets` stores `(user_id, name, value_enc, key_id, tail,
created_at, updated_at)`. The encrypted envelope binds its key id as
authenticated data. `tail` is the only plaintext-derived display field.

The fixed secret catalogue includes supported agent-provider keys. Dynamic `BYOK_API_KEY:<profileId>` and
`MEDIA_API_KEY:<providerId>` names use validated lowercase ids.

## HTTP API

| Route | Credential | Behavior |
| --- | --- | --- |
| `GET /api/v1/me/settings` | control/runtime | settings revision plus secret metadata |
| `PUT /api/v1/me/settings` | control | validated CAS update |
| `PUT /api/v1/me/secrets/:name` | control | encrypt and upsert one value |
| `DELETE /api/v1/me/secrets/:name` | control | idempotent removal |
| `POST /api/v1/me/secrets/reveal` | runtime | bounded values for a declared run purpose |
| `GET /api/v1/me/keys` | control | current user's live sessions/keys |
| `DELETE /api/v1/me/keys/:id` | control | revoke one own key/pair |

The settings validator rebuilds documents from known keys and rejects
credential-shaped properties, URL userinfo/query/fragment and unsupported
provider shapes. CAS conflict returns the current revision.

Reveal validates all requested names before reading any value, deduplicates and
sorts them, and records exactly one `secret_read` audit per successful request.
An unreadable envelope is reported as unavailable with a value-free
`secret_unavailable` audit; it does not revoke the user's session.

## Native CLI

The daemon exposes `od settings`, `od secret` and `od keys`. Secret values come
from `--value-file` or stdin, never a command-line value. The CLI calls daemon
routes, and the daemon forwards the authenticated actor to Native Hub.

## Encryption and rotation

`TOKEN_ENC_KEY` is mandatory in production. `TOKEN_ENC_KEYS_PREVIOUS` may hold
loadable retired keys during rotation. New writes always use the current key.
The offline `od-hub admin rewrap` command re-encrypts envelopes with per-row CAS
and reports rows that remain under unavailable keys. Removing an old key is
safe only after both the report and reveal verification show no dependent row.

## GitLab lease separation

The pseudo-name `GITLAB_ACCESS_TOKEN` cannot be stored, listed or deleted as a
user secret. A request-bound GitLab operation asks the Hub lease service to use
the actor's encrypted OAuth grant for that operation. Tokens do not reach the
browser or an agent child.

## Verification

Required tests cover store parity, CAS conflicts, validation, encryption and
tamper handling, runtime-key-only reveal, bounded name lists, value-free logs
and audit, self-revocation, rotation/resume/CAS races, GitLab lease separation
and strict cross-user isolation.
