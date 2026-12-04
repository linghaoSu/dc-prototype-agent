# F10d — Per-principal Native Hub directory and selector

Status: current multi-user authority contract. Repository paths are relative to
`apps/daemon/src/` unless otherwise noted.

## Purpose

Every workspace read and mutation must be resolved for the authenticated
person who made the request. The daemon must not reuse one process-wide
identity, directory snapshot, active workspace, GitLab grant or collaboration
connection across users.

The Native Hub owns the request-bound directory. GitLab remains authoritative
for users, groups, nested groups, direct membership and access levels.

## Invariants

1. **Partition by principal.** Caches, active-workspace selection, directory
   refreshes and live connections are keyed by the authenticated principal's
   stable identity key. `hubUserId` alone is not a credential partition.
2. **No ambient collaboration credential.** A multi-user daemon never reads a
   process-wide control key for workspace or collaboration work. Each request
   presents its own Hub session; GitLab writes lease that actor's OAuth token.
3. **GitLab decides membership.** A group workspace is `g<gitlabGroupId>` and a
   personal workspace is `u<gitlabUserId>`. Role, lifecycle and visibility are
   refreshed from GitLab. Hub cache data cannot grant access GitLab denied.
4. **Headers select; they do not authorize.** Clients may select a workspace
   and member row. The daemon replaces derived role, lifecycle, permission and
   app-user fields with the authoritative directory values before routing.
5. **Headerless user requests select personal.** An authenticated user without
   a workspace selector receives their personal workspace. Anonymous and
   service principals never inherit another user's selection.
6. **Nested groups are first-class.** `include-subgroups` returns every group
   the current GitLab user may access, including nested groups. A public group
   is not automatically a member workspace.
7. **Fail closed.** Missing, stale, removed or conflicting selectors return a
   typed authorization error. GitLab or Hub outages never fall back to a more
   permissive cached role.
8. **Single-user behavior stays explicit.** Local single-user mode may use its
   configured local authority, but must not enter the multi-user registry or
   create a synthetic Hub user.
9. **Logs contain no secrets.** Authority logs may include workspace id,
   `hubUserId`, GitLab numeric id and a truncated identity-key digest. They
   never include bearer keys, OAuth tokens, cookies or directory payloads.

## Request flow

```text
HTTP request
  -> resolve authenticated principal
  -> get/create the principal-scoped authority bundle
  -> load Native Hub workspace directory
  -> validate or inject workspace selector
  -> resolve project/resource/member authority
  -> execute route with the same principal
```

The authority bundle owns only data that may safely live for the bundle's
bounded lifetime:

- an exact workspace-context cache;
- the Native Hub directory broker and freshness metadata;
- the selected workspace for that principal;
- principal-scoped event/poll state;
- request-bound GitLab lease helpers.

Eviction stops live work and clears all cache entries before the bundle can be
reused. Revocation and logout evict the matching partition immediately.

## Selector contract

Native callers send `x-design-loom-workspace-id`. No agent-runtime header or
profile is accepted as a workspace selector or authorization source.

After selector middleware succeeds, downstream code sees headers written from
the authoritative row:

- workspace id and member id;
- workspace type, lifecycle and role;
- permission flags;
- current application user id.

A route that needs a fresh permission decision asks the authority bundle again
instead of trusting the copied headers indefinitely.

## Direct member management

Member management uses Native Hub HTTP. An Owner supplies a GitLab username
and one of `reporter`, `developer` or `maintainer` to
`POST /api/v1/workspaces/:workspaceId/members`. The Hub uses the current
operator's GitLab OAuth `api` token, lets GitLab enforce Owner authority, then
refreshes the directory and emits the member-change event. No local-only member
row is created if GitLab rejects the write.

## Background work

Background work may run only when it carries an explicit actor or a previously
persisted owner reference that can be resolved to a live principal. Timers,
pollers and startup reconciliation with no actor receive an empty authority and
must remain inert. They may record a rate-limited diagnostic; they may not
borrow the most recently active user's bundle.

## Verification

Required tests cover:

- two principals selecting different groups concurrently without cache,
  selection or event leakage;
- a personal default for a headerless authenticated request;
- nested-group discovery under `include-subgroups`;
- rejection of forged role/member/lifecycle headers;
- revocation and group removal clearing the matching authority;
- GitLab outage and stale-directory behavior failing closed;
- background work with no actor remaining inert;
- identical local single-user behavior;
- direct member add/update followed by an authoritative directory refresh.

Run the focused daemon directory/context tests, the Native Hub directory and
member endpoint tests, typecheck, and the repository guard before landing a
change to this boundary.
