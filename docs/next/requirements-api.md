# Requirements API for the new web app (`next`)

Status: final as of 2026-11-19.

The design and the rules behind these endpoints are in
`specs/current/multi-requirements.md`. Request and response types live in
`packages/contracts/src/api/requirements-doc.ts`. Every endpoint has an
`od doc req …` equivalent with `--json`.

## Model

The hierarchy is 部门 (department) → 项目 (project) → 需求 (requirement).

- A **department** is a workspace, backed by a GitLab group.
- A **project** is one product: one GitLab repository with one prototype.
- A **requirement** is a feature. It is the unit of review, confirmation and
  versioning.

Each requirement has:

- an editable draft at `draftPath`, edited through the ordinary project
  file API;
- frozen versions `v1`, `v2`, …, numbered per requirement;
- a status, and the pages linked to it.

The id `main` is the original `docs/requirements.md`. It exists in every
project, and the new app should not use it: create every requirement with
`POST /requirements`, which mints an unguessable id such as
`order-list-k3f9qa`.

## Endpoints

Paths below are relative to `/api/projects/:id/requirements` unless they
start with `/api/`.

| Method | Path | What it is for |
|---|---|---|
| GET | `/api/workspaces/:workspaceId/requirements/digest` | Department overview, one row per visible project: requirements, in review, requirements and pages needing an update, runs in progress (`generating`, a count). |
| GET | `` (the base path) | Every requirement of the project (`RequirementSummary`). |
| POST | `` (the base path) | Create a requirement: `{ title, group?, order?, content?, id? }` → 201 summary. |
| GET | `/pages[?file=<page>]` | Every linked page with its links to each requirement. With `file`: which requirements one page is linked to. |
| GET | `/:reqId` | One requirement's status: draft vs versions, sections, version history, permissions. |
| PATCH | `/:reqId` | Rename, regroup, reorder, archive or unarchive: `{ title?, group?, order?, archived? }`. |
| GET | `/:reqId/versions/:n` | One version with its text and who confirmed it. |
| GET | `/:reqId/confirm-preview` | What confirming would do: next number, open annotations, other unpublished changes, permission. |
| POST | `/:reqId/confirm` | Confirm the draft `{ mode: 'direct' \| 'review', expectedContentSha256, note?, includeOtherChanges? }`. Developer or higher on a team project. |
| POST | `/:reqId/withdraw` | Drop a pending version from your work: `{ version }`. |
| POST | `/:reqId/draft` | Start a new draft from version n: `{ fromVersion, expectedContentSha256? }`. |
| GET | `/:reqId/pages` | Pages linked to this requirement: current, stale (with changed sections), draft-based or unknown. |
| POST | `/:reqId/pages/align` | Mark a page as matching this requirement's current version: `{ file }`. |
| POST | `/:reqId/reid` | Move your requirement to a new id: `{ newId? }`. The way out of `REQ_ID_COLLISION`; it is resumable. |
| POST | `/api/runs` with `requirementsDoc` | Start a run (see below). |

`/api/runs` accepts these `requirementsDoc` forms:

- write the draft: `{ mode: 'author', reqId }`;
- rewrite the draft from the pages: `{ mode: 'sync-from-pages', reqId }`;
- design pages: `{ mode: 'design', reqId, version: n | 'draft', sections?, also?: [{ reqId, version, sections? }] }`.

## Errors the app should handle

| Code | When | What to show |
|---|---|---|
| `REQ_NOT_FOUND` (404) | Unknown requirement id. | Refresh the list. |
| `REQ_INVALID_ID` (400) | Malformed or reserved id, or `main` where not allowed. | — |
| `REQ_EXISTS` (409) | Create, or `reid` with an explicit id that is taken. | Pick another id, or omit it. |
| `REQ_DOC_CHANGED` (409) | The draft changed since it was read. | Reload, then confirm again. |
| `REQ_CONFIRM_FORBIDDEN` (403) | Confirm, withdraw, draft or align by a user below Developer. | "Needs Developer access". |
| `WORKSPACE_PROJECT_PERMISSION_DENIED` (403) | Create, PATCH or `reid` by a Reporter. | "Needs Developer access". |
| `REQ_TEAM_AHEAD` (409) | The team confirmed a newer version. | Update from the team first. |
| `REQ_OTHER_CHANGES` (409) | Confirming would publish other unpublished files. | List them (`otherChanges`) and ask. |
| `REQ_ID_COLLISION` (409) | Publish or update-from-team: another person created a different requirement with the same id (`details.requirements`). | Offer `reid` for each listed id. |
| `REQ_REID_REFUSED` (409; 413 when the directory is too large) | `reid` is not possible (`reason`). | Show the reason: `run` (wait for the running task), `busy` (another renumbering is running), `published`, `from-team`, or `confirmed`. |
| `REQ_REID_IN_PROGRESS` (409) | `POST /api/runs` while a renumbering is moving files on your work. | Retry in a moment (`retryable`). |

## Events

Every change emits `requirements-changed` on the project event stream
(`RequirementsChangedEvent`). Re-read the list or the requirement when it
arrives.

`outcome: 'renumbered'` carries the new `reqId` and the old `previousReqId`;
move any selection held under the old id.
