# F16 — GitLab sharing, versions and visibility

Status: current sharing design.

## Decisions

1. GitLab repositories are the only team-sharing channel for projects, design
   systems, plugins and skills.
2. GitLab owns repository and group visibility. Design Loom displays and edits
   that value through the current user's GitLab authority.
3. An object without a linked repository is private and cannot change
   visibility until it is connected.
4. Versions are immutable Git tags. Design Loom never rewrites or silently
   moves an existing version tag.
5. Anonymous Design Loom sharing is a separate, explicit immutable snapshot.
   Repository visibility alone does not create an anonymous snapshot.

## Share and connect

An existing local object is shared by connecting or copying it into a GitLab
repository in a namespace the current user can write. The operation:

1. resolves the selected personal/group namespace from the Native Hub
   directory;
2. leases the current actor's GitLab OAuth token;
3. creates or validates the target repository;
4. bootstraps the current files without discarding history;
5. applies the protected `main` and version-tag policy;
6. creates the user's isolated clone and updates the catalogue only after
   GitLab confirms the repository state.

Failure before completion leaves the source object usable and records a
resumable lifecycle state. A retry is idempotent and cannot create duplicate
repositories or catalogue rows.

Group-to-group **copy** creates a new repository with an independent lifecycle.
**Move** changes the authoritative GitLab namespace; the Hub catalogue converges
only after GitLab reports the new location. A failed move cannot publish both
the old and target paths as current.

## Version contract

Design-system versions use annotated `v<n>` or supported semantic version tags.
The in-product publish flow creates the next immutable tag after the required
review/merge. Tags created directly in GitLab are discovered and treated by the
same validation rules.

A removed or moved remote tag is marked retracted. A consumer already pinned
to its recorded digest keeps that digest and receives a warning; it never
silently resolves to a different tree. Selecting an older version creates or
pins a new reference and does not mutate history.

Implementation (design systems in GitLab, `apps/daemon/src/services/design-systems/gitlab/tag-discovery.ts`):

- One total order: `v<n>` (n ≥ 1) ranks as `<n>.0.0`; the canonical version
  identity is always the semver string, the tag is its spelling. When two tags
  name the same version (`v2`, `v2.0.0`), the one discovered later is
  `invalid: duplicate` and never chosen (in one pass, ref-name order decides).
- Every tag fetch (`+refs/tags/v*` with `--prune`, into the mirror or a
  requester's clone) runs discovery. A new tag, annotated or lightweight, is
  `current` when it peels to a commit reachable from the team version and its
  tree builds a valid package (the package takes the tag's version); otherwise
  `invalid` (`not-on-team-version`, `package-invalid`, `not-a-commit`).
  `latest_*` is the highest `current` version, so dependents see
  `updateAvailable` for tags created directly in GitLab.
- A known `current` tag that is gone or peels elsewhere becomes `retracted`;
  the row keeps the commit and digest first recorded. The mirror pins recorded
  commits under `refs/od-versions/<tag>`, so a lock pinned to a retracted
  version keeps resolving that digest (dependents/upgrades carry
  `warning: version-retracted`) or, once the objects are gone, reports
  `version-unavailable`. A retracted identity is never published again
  (`DS_VERSION_RETRACTED`).
- A scan may only retract versions it could have observed. Every caller hands
  discovery the time the fetch behind the scanned refs began (the clone
  service's after-fetch hook passes `fetch.startedAt`; the publish, refresh and
  mirror paths read the clock before their fetch). A row recorded or updated
  at or after that moment is never retracted by that scan: a fetch in another
  user's clone may have pruned `refs/tags/v*` before the publishing request
  pushed the tag, then scanned after the row was written. The next fetch
  judges it.
- A version retracted as `deleted` whose tag is present again and peels to the
  same recorded commit becomes `current` again and `latest_*` is recomputed
  (same commit, same tree, same digest; pinned consumers are unaffected). This
  heals a false `deleted` from any fetch race the rule above cannot see, such
  as an unlocked concurrent fetch into the same clone. `moved` stays
  retracted, and a tag that comes back at a different commit stays refused.
- The in-product publish flow keeps creating `v<semver>` tags unless the
  design system's latest version is a `v<n>` tag; then it takes whole numbers
  and creates `v<n>`.
- One approval: the version commit rides in the same review as the content
  (the Publish sheet's "publish as version" option); a version the team
  version already carries is only tagged, never sent for a second review
  (F14h §3.3).
- Surfaces: `GET /api/design-systems/:id/versions`, `od ds versions <id>
  [--refresh] [--json]`, and the warning line on the Team version card's
  dependents rows.

## Visibility contract

| Object | Visibility source |
| --- | --- |
| GitLab-backed project/design system/plugin/skill | backing repository |
| Group workspace | backing GitLab group (displayed read-only in Design Loom) |
| Personal workspace | private |
| Unlinked object | private, fixed |

A visibility write calls GitLab with the current actor's token. GitLab enforces
namespace caps, instance policy and role requirements. Design Loom caches the
reported value only for display and refresh; it does not grant access from that
cache.

Changes made directly in GitLab converge on project open/list refresh and,
when configured, a verified GitLab webhook. Access checks use the requester's
current GitLab read result.

## Anonymous snapshots

Publishing an anonymous snapshot freezes one reviewed version, file manifest
and content digest under a random public id. Public file routes are read-only,
path-normalized and send strict content headers. Revocation makes the public id
return 404 while preserving the private audit record.

No anonymous request receives a Hub session, GitLab token, user settings,
unpublished files or mutable repository access.

## Permissions

- GitLab decides who may create repositories, change visibility, move a
  project, push a branch or merge.
- The Native Hub requires the current workspace membership before exposing
  collaboration state.
- Authors manage their own resources; workspace owners/maintainers may manage
  resources only where GitLab grants the matching repository permission.
- No Hub administrator identity is substituted for the current actor.

## Acceptance

Use two real users and two groups, including a subgroup:

- connect an existing design system and verify the initial tree;
- publish two versions and resolve them from the second user;
- discover a valid tag created directly in GitLab;
- copy and move into the subgroup, including conflict and permission failures;
- change repository visibility in GitLab and through Design Loom and observe
  convergence;
- prove an unlinked object stays private;
- create, open and revoke an anonymous snapshot;
- remove the second user's GitLab access and confirm reads/writes fail after
  authority refresh;
- confirm no duplicate repositories, tags or catalogue rows after retries.
