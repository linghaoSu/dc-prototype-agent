# Workspace scope model

Status: current Native Hub and GitLab authority model.

## Scope identities

Design Loom exposes two workspace forms:

- `u<gitlabUserId>`: the signed-in user's personal workspace.
- `g<gitlabGroupId>`: a GitLab group or subgroup returned for that user.

The ids are stable projections of GitLab ids. Display names, hierarchy,
visibility, membership, role and lifecycle are refreshed attributes, not parts
of the primary key.

## Authority

GitLab is authoritative for users, groups, nested groups, direct membership and
repository access. The Native Hub mirrors only the rows needed by Design Loom,
adds product permissions derived from those rows and emits invalidation events.

A repository/group set to `public` becomes readable according to GitLab's
visibility rules; it does not create group membership and does not by itself
place the group in a signed-in user's workspace switcher. The directory query
must return the group for the current user. With
`GITLAB_WORKSPACE_GROUP_MODE=include-subgroups`, accessible nested groups are
included.

## Roles

Direct member management supports these GitLab access levels:

| Product role | GitLab access level |
| --- | --- |
| Reporter | 20 |
| Developer | 30 |
| Maintainer | 40 |

Owner is never assigned by Design Loom. An existing GitLab Owner uses the
Native Hub member endpoint with the target username; GitLab enforces whether
the write is allowed. After success, the Hub refreshes its directory before the
new role is presented as current.

## Selection and authorization

The browser selects a workspace by id. The daemon resolves that selector
against the current principal's directory, then injects the authoritative
member id, role, lifecycle and permission fields for downstream routes.

Selection never grants access. A stale or forged selector is rejected. A
headerless authenticated request selects the user's personal workspace; an
anonymous/service request does not inherit a user selection.

Active selection is stored per principal and per client where needed. It is
not a process-global singleton.

## Projects and branches

A GitLab-backed project belongs to the workspace matching its repository
namespace. The protected team branch is `main`. Each user works on
`od/<gitlabId>-<username>/<slug>`; a merge request and the repository's policy
move reviewed work into `main`.

Project copy into another workspace creates a new GitLab repository and
independent history. Project move changes the GitLab namespace. In both cases
the current actor's GitLab permissions decide the result and the Hub catalogue
updates only after the remote operation succeeds.

## Resources and public access

Team design systems, plugins and skills are shared through GitLab repositories
in the selected workspace. Version tags identify immutable releases.

An anonymous Design Loom view uses an explicitly published immutable snapshot.
Workspace/repository `public` visibility and snapshot publication are separate
states, so changing one cannot accidentally expose unpublished content.

## Event model

The Native Hub event stream is scoped to the authenticated principal and
workspace. Events invalidate directory, project, member, comment, presence or
resource faces; clients refetch their current HTTP state. Removal or revocation
takes precedence over an older event or cached row.

## Required tests

- personal and nested-group directory mapping;
- public group without membership does not become implicit membership;
- two principals keep independent selections and caches;
- forged/stale selectors fail closed;
- direct Reporter/Developer/Maintainer membership converges from GitLab;
- branch and namespace mapping for project create/copy/move;
- access removal invalidates project/resource/event access;
- anonymous snapshot access is independent from GitLab visibility.
