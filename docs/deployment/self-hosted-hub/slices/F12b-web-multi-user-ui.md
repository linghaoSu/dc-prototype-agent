# F12b — Multi-user account and workspace UI

Status: current web product contract.

## One mode source

The web app reads daemon auth/capability state and renders either local
single-user controls or Native Hub account/workspace controls. Components do
not infer mode from hostname or environment strings.

## Account surface

The account panel shows:

- GitLab identity and Hub origin;
- encrypted user secrets by label and last-four tail;
- active browser/runtime sessions with revoke actions;
- sign-out and native sign-in recovery;
- clear unavailable/conflict states without displaying stale permissions as
  authoritative.

Secret values are write-only. Forms never prefill a saved value, never persist
it in local storage and clear it after submission. A settings CAS conflict
requires a reload/merge decision rather than replaying the write silently.

## Workspace switcher

The switcher lists the personal workspace plus every GitLab group/subgroup in
the current user's Native Hub directory. It preserves hierarchy and full path
where duplicate names would be ambiguous. `include-subgroups` is the default;
operators may intentionally choose a narrower server mode.

A public GitLab group is not implicit membership. If a user cannot see a group,
the UI must surface directory refresh/auth evidence rather than claim the group
or project was deleted.

## Team members

The member sheet accepts a GitLab username and one access role: Reporter,
Developer or Maintainer. Submitting calls the daemon's native member facade,
which performs the GitLab group write as the current Owner and returns
`added`, `updated` or `unchanged`.

The UI does not ask for an email, create a link or display a pending state.
GitLab permission, unknown-user, locked-workspace and synchronization errors
remain distinct so the operator can correct the real cause.

## Project and design-system movement

Move/copy sheets list writable personal/group namespaces from the same
directory. Copy creates a new lifecycle; move changes the authoritative GitLab
namespace. Progress and failure states show one remote source of truth and
never fabricate a local success.

GitLab visibility controls and Design Loom anonymous snapshot controls are
separate. The former changes the backing repository; the latter publishes one
immutable reviewed version.

## Run credential feedback

When a run needs a missing/rejected provider secret, the error card links to
the native Account panel. The UI displays which provider/profile needs action
without displaying the value.

## Accessibility and states

- Dialogs trap focus, restore it on close and expose labelled inputs/errors.
- Loading, empty, unavailable, permission-denied and stale states are
  distinguishable.
- Destructive session actions require confirmation.
- Role options use their GitLab names and explain their effect.
- Long lists virtualize or paginate without losing keyboard selection.

## Verification

Tests cover local versus multi-user mode, nested-group display, duplicate full
paths, direct member add/update/error states, secrets never persisted or
redisplayed, settings conflicts, session revoke/sign-out, copy/move namespace
selection, fresh GitLab public/private transitions, provider outage and
namespace-transfer fail-closed behavior, missing-secret recovery,
keyboard/focus behavior and two-user isolation.
