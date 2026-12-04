# Connecting Design Loom to a self-hosted Native Hub

This guide covers the client side of a self-hosted Design Loom deployment.
Hub server flags, endpoints and storage rules are documented in
[`tools/od-hub/README.md`](../../tools/od-hub/README.md); the Kubernetes
deployment is documented in [`multi-user.md`](./multi-user.md).

The Native Hub owns GitLab OAuth sessions, the GitLab-backed workspace
directory, member management, shared projects and resources, comments,
presence and audit records. GitLab repository visibility is the sole public
sharing authority. The Hub does not host agent models or anonymous publication
copies.

## Architecture and compatibility boundary

```text
Design Loom web / od
              │
              ▼
       Design Loom daemon ──native Hub HTTP──▶ od-hub ──▶ GitLab
```

Workspace and collaboration traffic uses Native Hub HTTP with the current
request's Hub credential. A multi-user daemon never borrows one process-wide
operator key for all users. The workspace header is
`x-design-loom-workspace-id`.

## Native client configuration

Use the Hub origin directly:

```dotenv
OD_HUB_URL=https://hub.example.com
OD_WORKSPACE_CONTEXT_SOURCE=hub
OD_TEAM_PROJECTS_TRANSPORT=hub
OD_COLLAB_TRANSPORT=hub
OD_RESOURCE_TRANSPORT=hub
```

`OD_HUB_URL` must be an origin: no credentials, path, query or fragment. Use
HTTPS outside loopback development. The daemon discovers
`GET /api/v1/capabilities` and fails closed when the endpoint does not advertise
the native `design-loom-hub` protocol.

The explicit transport variables make a development setup easy to inspect.
`OD_HUB_URL` or `OD_MULTI_USER=1` already selects the native workspace-context
source.

For a single-user `--seed-dev` Hub, the seeded control key may be supplied as
`OD_HUB_CONTROL_KEY`. Treat it as a local test credential:

```dotenv
OD_HUB_URL=http://127.0.0.1:18790
OD_HUB_CONTROL_KEY=odc_replace_with_the_seeded_key
```

Never put `OD_HUB_CONTROL_KEY` in a multi-user daemon environment. Each browser
session owns its own encrypted Hub credentials there.

## Development checkout

`tools-dev` reads `.env.development.local`, `.env.local`, `.env.development`
and `.env` from the repository root, with earlier files winning. Put the native
variables in `.env.development.local`, then start the runtime with the supported
control-plane command:

```bash
pnpm tools-dev run web --daemon-port 17456 --web-port 17573
```

For a real GitLab-backed Hub, sign in through Design Loom. The Hub's browser
OAuth redirect is `<HUB_CONSOLE_URL>/console/oauth/callback`; register that URI
on the GitLab OAuth application. Daemon browser login additionally requires the
daemon's exact public origin in `HUB_ALLOWED_DAEMON_REDIRECTS`.

For an in-memory development Hub started with `--seed-dev`, use the seeded
control key instead of OAuth. Seed credentials and plain HTTP are for local
tests only.

## Multi-user deployments

For a multi-user deployment, follow
[`docs/deployment/multi-user.md`](./multi-user.md). At minimum it needs
`OD_MULTI_USER=1`, `OD_HUB_URL`, `OD_PUBLIC_ORIGIN`, `OD_SESSION_ENC_KEY` and
the isolation settings required by that guide. The externally reachable Hub
origin must match `HUB_PUBLIC_URL`; the Hub's redirect allowlist must contain
the daemon's exact public origin. Do not substitute a cluster-only service name
for browser login.

## GitLab workspace and member authority

The Hub projects GitLab users and groups into Design Loom workspaces:

- a personal workspace is `u<gitlabUserId>`;
- a group workspace is `g<gitlabGroupId>`;
- group role and lifecycle come from a fresh GitLab-backed directory read;
- `GITLAB_WORKSPACE_GROUP_MODE=include-subgroups` includes nested groups (the
  default); `top-level` intentionally hides them.

Setting a repository or group to `public` does not create a Hub membership by
itself. The signed-in GitLab user must be returned by the Hub's group-directory
query at or above `GITLAB_MIN_ACCESS_LEVEL`.

Design Loom adds the selected GitLab user to the backing GitLab group
immediately. The operator chooses one of GitLab's group access levels:

- Reporter (`20`)
- Developer (`30`)
- Maintainer (`40`)

The native endpoint is `POST /api/v1/workspaces/:workspaceId/members`; it
accepts a GitLab username plus `reporter`, `developer` or `maintainer`. The Hub
leases the current operator's GitLab OAuth token with `api` scope, and GitLab
requires that user to be an Owner of the selected group or subgroup. The Hub
writes the GitLab membership first, then refreshes the workspace directory. A
failed GitLab write fails the operation; it must not create a Hub-only member
that disappears on the next refresh.

## Verification

Check the native protocol before testing the UI:

```bash
curl -fsS https://hub.example.com/api/v1/capabilities | jq '{protocol, schemaVersion, capabilities}'
curl -fsS https://hub.example.com/healthz | jq
```

From a signed-in daemon, verify the request-bound directory:

```bash
curl -fsS http://127.0.0.1:17456/api/workspace/directory | jq
```

Then verify the complete user flow:

1. Sign in with two different GitLab users.
2. Confirm each user sees only the personal and group workspaces GitLab grants.
3. Add the second user to a test group as Reporter, Developer and Maintainer in
   separate checks; confirm GitLab and Design Loom show the same access level.
4. Move or copy a project between two visible group workspaces and verify the
   GitLab namespace and Design Loom catalogue converge.
5. Set the backing GitLab repository to `public`, then open
   `/api/public/gitlab/projects/<project-id>` without an authenticated daemon
   session. Confirm the public page and repository files render, and confirm
   the anonymous browser sends no comment-list request. Sign in through Native
   Hub and complete comment list/create/edit/delete; every comment request must
   revalidate the same public GitLab repository and namespace binding. Change
   the repository back to `private` and confirm the same page, file and comment
   endpoints immediately return `404`. Moving the repository outside its bound
   GitLab namespace must also return `404` until an authorized Design Loom move
   rebinds it.

## Known limitations

- **No model hosting.** The Hub does not provide image, video or agent model
  inference. Configure BYOK or local agents separately.
- **Single SQLite writer.** Run one Hub writer against a local filesystem. Back
  up the SQLite database and blob store together; do not place either on
  NFS/SMB or share one data directory between replicas.
- **Presence is process-local.** A Hub restart clears the in-memory roster;
  clients rebuild it with subsequent heartbeats. Multiple replicas split
  presence unless a future shared roster service is added.
- **GitLab is membership authority.** A GitLab outage can make a fresh
  workspace or member operation unavailable. The Hub must not infer or retain a
  more permissive membership than GitLab reports.
