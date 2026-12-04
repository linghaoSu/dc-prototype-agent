# F10c — Daemon principal and native login layer

Status: current multi-user authentication contract.

## Purpose

Every daemon request must carry an explicit principal before it can select a
workspace, read user settings, lease a GitLab token or start work. Multi-user
mode never treats loopback, a process environment key or the last active user
as authenticated.

## Principal types

```ts
type Principal =
  | { kind: 'user'; hubUserId: string; username: string; sessionId?: string }
  | { kind: 'service' }
  | { kind: 'local-implicit' };
```

The stored internal form may also hold sealed control/runtime credentials and a
stable identity-key digest. Secrets are excluded from request logs, run rows,
SSE payloads and API responses.

- `user` comes from a Native Hub bearer or encrypted daemon browser session.
- `service` is an explicitly configured machine token with no personal
  workspace, user secrets or GitLab grant.
- `local-implicit` exists only in single-user mode and cannot enter the central
  multi-user authority registry.

## Browser login

`GET /api/auth/login` starts a Native Hub authorization-code + PKCE flow. The
daemon creates its own verifier/state and the Hub validates the exact
`redirect_uri` against `HUB_ALLOWED_DAEMON_REDIRECTS`. The callback exchanges a
single-use code server-to-server, encrypts the returned Hub credentials in the
daemon session store and sets an HttpOnly, SameSite=Lax cookie.

The code is burned on first exchange attempt. Redirect or verifier mismatch,
expiration and reuse fail without revealing which check failed. Cookies never
authenticate Native Hub `/api/v1/*` directly.

Native user surfaces are:

- `GET /api/auth/me`
- `GET /api/auth/login`
- `GET /api/auth/callback`
- `POST /api/auth/logout`
- `od auth login|logout|whoami`

The CLI uses the daemon's native auth endpoints.

## Middleware order

1. Health, version and the anonymous GitLab-public project projection take
   their documented public path. The projection revalidates GitLab visibility
   and namespace binding on every request.
2. Run-scoped tool tokens resolve only to the actor pinned to that run.
3. API bearer/cookie authentication resolves a user or service principal.
4. Missing principal returns `401 PRINCIPAL_REQUIRED` in multi-user mode.
5. Workspace selector middleware runs with the resolved principal.
6. Routes receive a symbol-bound principal that request headers cannot forge.

## Session lifecycle

Daemon sessions are encrypted at rest under `OD_SESSION_ENC_KEY`. Multi-user
startup fails if the key is missing. Sessions have bounded idle/absolute
lifetimes and are invalidated on logout, current-key revocation or a definitive
Hub authorization rejection. Hub network/5xx failures return a recoverable
error and do not destroy a valid session.

Logout also evicts the matching directory/cache partition and stops its live
event stream. Per-user runtime homes follow the root `AGENTS.md` data-root
contract and are retained/purged by the isolation lifecycle, not by cookies.

## Security requirements

- CSRF checks use the configured public origin; proxy headers never establish
  identity.
- Login `next` targets stay same-origin and path-only.
- Keys never appear in argv, URLs, logs or browser-readable storage.
- A service principal cannot read user settings/secrets or act in a group.
- A user principal cannot be reconstructed from only `hubUserId`; the sealed
  session identity remains the partition key.

## Verification

Tests cover PKCE/state/redirect validation, single-use code exchange, cookie
flags, session encryption, logout and self-revoke, Hub outage versus definitive
rejection, service restrictions, tool-token actor binding, forged-header
resistance, cache eviction and byte-identical single-user behavior.
