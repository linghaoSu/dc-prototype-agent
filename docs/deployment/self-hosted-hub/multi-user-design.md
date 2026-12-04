# Multi-user Native Hub design

Status: current architecture for Design Loom central deployments.

## Architecture

```text
browser / desktop
       │ user session
       ▼
Design Loom daemon ──Native Hub HTTP──▶ od-hub ──request-bound OAuth──▶ GitLab
       │
       └──isolated agent process (local CLI or BYOK)
```

The Native Hub owns login sessions, per-user settings/secrets, workspace
directory projection, collaboration state and audit. GitLab owns users,
groups, nested groups, direct memberships, access levels, repositories,
branches, merge requests and repository visibility. Repository visibility is
the only public-sharing authority; the Hub stores no anonymous publication
copy.

## Identity and sessions

GitLab OAuth browser login establishes one Native Hub user and a paired control
and runtime credential. The daemon stores its encrypted session record and
resolves every `/api` request to an explicit principal. Cookie sessions never
authenticate Hub `/api/v1/*` directly; the daemon uses the actor's bearer key.

A multi-user daemon has no ambient collaboration identity. Startup rejects
shared process credentials that could make users indistinguishable. Logout,
key revocation and access removal clear the matching per-principal caches and
live connections.

## Workspace authority

- Personal workspace: `u<gitlabUserId>`.
- Group workspace: `g<gitlabGroupId>`.
- Nested groups are returned when
  `GITLAB_WORKSPACE_GROUP_MODE=include-subgroups` (the default).
- A public GitLab group/repository is a visibility property, not implicit Hub
  membership.
- Roles and permissions are derived from current GitLab access and fail closed
  when fresh authority cannot be established.

The daemon partitions directory state by principal. A header may select a row
but never supply role, lifecycle or permission facts.

## Direct group membership

The product's member action writes a GitLab group membership immediately. An
Owner enters a GitLab username and chooses Reporter, Developer or Maintainer.
The Hub uses that Owner's current GitLab OAuth `api` token, performs the GitLab
write, then refreshes the workspace directory and emits an update. GitLab
errors are returned without creating a parallel Hub-only member.

## Project lifecycle

GitLab-backed projects are the collaboration unit. Creation/scaffold, clone,
fetch, own-line push, merge request, merge, copy, move and delete all execute
with the current actor's GitLab authority. The protected team branch is
`main`; personal work lands on `od/<gitlabId>-<username>/<slug>` and reaches
`main` through the repository's review policy.

Each user has an isolated work tree and adjacent daemon-owned git directory
under the single daemon data root. Agent subjects see only the permitted work
tree, never Git credentials or another user's clone. Group-to-group copy makes
a new repository lifecycle. Move changes the authoritative GitLab namespace
and converges the Hub catalogue; it cannot leave two current locations.

## Design systems and public sharing

Team design systems live in GitLab repositories and use immutable version
tags. The daemon keeps its catalogue copy, per-user clones and a private bare
mirror under the data-root rules in the root `AGENTS.md`.

Anonymous sharing reads the GitLab-backed project through the stable Design
Loom project id. Every request performs a fresh anonymous GitLab lookup:
`public` is readable, `private` or missing is `404`, and an unavailable GitLab
is `503`. A namespace that no longer matches the local group binding fails
closed until an authorized Design Loom move rebinds it. Anonymous routes are
read-only and never receive user, Hub or GitLab credentials.

## Collaboration events

Comments, presence, directory changes, access revocation and project/resource
change notifications use Native Hub HTTP/SSE. Events are thin invalidations;
clients refetch the authoritative HTTP resource before applying state. Event
sequence and listener epoch detect gaps and restarts.

Presence is lease-based and non-authoritative. Membership removal takes
priority over cached presence or comments.

## Settings and run credentials

Each user owns a revisioned, secret-free settings document and encrypted
provider secrets. A runtime key may reveal only a bounded list for a declared
run purpose. Run creation pins the actor, and every retry/continuation/repair
inherits that actor. Multi-user execution never falls back to process-wide
credentials.

The daemon removes credentials from its base environment, then injects only
the actor's resolved values into an isolated subject. Read-only user
projections and per-run temporary directories follow the root data-directory
contract.

## Isolation and storage

Central deployment requires Kubernetes or uid isolation. Agent subjects:

- run on the daemon's node when PVC `subPath` mounts require it;
- receive no Kubernetes service-account token;
- mount only validated project and user-runtime subtrees;
- never mount the daemon data-root or daemon-owned git directories;
- cannot read SQLite, Hub sessions, OAuth grants or another user's files.

The Hub SQLite database and blob store form one backup unit. Only one SQLite
writer may use a local filesystem at a time. The daemon and Hub each resolve
their data roots once; no module invents an alternate path.

## Operational invariants

1. Native capability discovery must report `protocol: "design-loom-hub"`.
2. GitLab OAuth scope includes `api` for member and repository writes.
3. All mutable operations are actor-bound and audited without secrets.
4. GitLab and Hub disagreement fails closed and triggers refresh/reconciliation.
5. No user request can read another user's clone, settings, secrets, event
   stream or execution subject.
6. Probe/subject counts remain bounded and every child is owned by the current
   daemon UID.
7. Local single-user behavior stays available without a Hub.

## Validation

Use two real GitLab users and two groups (including a subgroup) to verify:

- login, directory and role projection;
- direct Reporter/Developer/Maintainer membership changes;
- project create, sync, review, copy and move across groups;
- design-system version resolution and anonymous snapshot revocation;
- comments, presence and access revocation without manual reload;
- per-user secrets and isolated runs with no cross-user leakage;
- long-session UI latency and bounded Kubernetes children;
- Hub/GitLab outage behavior and rollback.

The detailed deployment procedure and stop conditions live in
[`../workspace-team-rollout.md`](../workspace-team-rollout.md).
