# F12a — Daemon user settings API and native CLI

Status: current daemon facade for Native Hub user data.

## Purpose

Web and `od` clients talk to the daemon on one same-origin API. The daemon
resolves the current principal, forwards to Native Hub with that actor's
credential, maps typed errors and performs no second settings/secret storage.

## Routes

| Daemon route | Native Hub operation |
| --- | --- |
| `GET /api/user/settings` | `GET /api/v1/me/settings` |
| `PUT /api/user/settings` | `PUT /api/v1/me/settings` |
| `PUT /api/user/secrets/:name` | matching Hub secret PUT |
| `DELETE /api/user/secrets/:name` | matching Hub secret DELETE |
| `GET /api/user/keys` | `GET /api/v1/me/keys` |
| `DELETE /api/user/keys/:id` | matching Hub key DELETE |

Multi-user requests require a user principal. Service principals receive a
typed forbidden response. Native Hub 401 invalidates only the credential that
produced it; Hub 5xx/network failures remain recoverable and do not sign the
user out.

Responses are `cache-control: no-store`. Secret PUT bodies use strict size
limits and are never logged. The daemon never exposes the runtime reveal route
to the browser.

## CLI

- `od settings get|set`
- `od secret list|set|rm`
- `od keys list|revoke`
- `od auth login|logout|whoami`

`od secret set` accepts a file or stdin and never accepts a plaintext argv
value. Settings set uses revision CAS and a bounded retry policy. Structured
errors distinguish usage, conflict, authentication, Hub unavailable and
daemon unavailable.

Self-revoking the current key clears the matching daemon session and tells the
user to run native `od auth login` again.

## Local single-user mode

Local mode keeps local app configuration and local secrets. The same CLI names
may report that account storage is unavailable and point to the existing local
configuration command.

## Verification

Route and CLI tests cover actor forwarding, no-store headers, size limits,
redaction, settings CAS/retry, stdin-only secret values, service refusal,
current-key revocation, 401 versus 503 handling, no browser reveal endpoint and
unchanged local single-user behavior.
