# Many requirements per project

Status: implemented on `next` (2026-11-19). Supersedes the single-document
layout described in `requirements-doc-lifecycle.md`. That lifecycle still
applies (draft → confirm directly or through a review → frozen version →
pages flagged stale), but now it applies to each requirement on its own.

Hierarchy (owner decision 2026-11-19): 部门 (GitLab group = workspace) → 项目
(one product, one GitLab repo, one prototype) → 需求 (a feature: the unit of
review, confirmation and versioning). Finer requirement points are `##`
sections inside one requirement document.

## Data layout (in the project's git tree)

| What | Requirement `main` | Any other requirement `<reqId>` |
| --- | --- | --- |
| Working draft | `docs/requirements.md` | `docs/requirements/<reqId>/requirements.md` |
| Frozen version n | `docs/requirements/v<n>.md` | `docs/requirements/<reqId>/v<n>.md` |
| Metadata (title, group, order, archived) | `docs/requirements/main/requirement.json` (optional) | `docs/requirements/<reqId>/requirement.json` |

- A version file keeps the header `<!-- od-requirements-version {json} -->`.
  The record gains `reqId` (written on every new version, `main` included).
  A record without `reqId` belongs to `main`. A record whose `reqId` names
  another requirement is not a version of this one. Version numbers are per
  requirement.
- **Deviation from the baseline: no shared `index.json`.** Each requirement
  carries its own `requirement.json`. Two people who create requirements on
  their own work lines change different files, so the merge into the team
  version never conflicts. With one shared index, concurrent creation would
  conflict on every merge. Order is a number in each file. Ties sort by id.
- A requirement exists when its metadata file, its draft or any of its
  version files exists, on the requester's line or on the team version. A
  requirement with no metadata gets its title from the draft's first `# `
  heading. If the draft has none, the title is the id.
- `requirement.json` (schema 1): `{ schema, id, title, group?, order,
  createdAt, archived? }`. The `id` must equal the directory name.

## Id rules

- The pattern is `^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$`: lowercase letters,
  digits and single hyphens, at most 40 characters.
- These ids are refused:
  - ids of the form `v<digits>`, which look like a version file;
  - reserved words: `pages`, `index`, `new`, `list`, `rename`, `archive`,
    `unarchive`, `status`, `versions`, `show`, `confirm`, `withdraw`,
    `align`, `draft`, `write`, `design`, `sync`, `help`. They would collide
    with route segments or `od doc req` verbs.
- An id is chosen at creation and never changes. Renaming changes only
  `title`.
- `POST` without an `id` mints one: the ASCII part of the title (else `req`)
  plus a random 6-character suffix, for example `order-list-k3f9qa` or
  `req-7m2xpc`.
  - Two people create requirements on their own work lines without seeing
    each other's, so "first free `req-<n>`" handed both the same id. When
    the lines were combined, the two requirements were folded into one.
- `POST` with an explicit `id` is the caller's choice.
- Second guard, against a collision with any id:
  - `requirementIdCollisions` (`services/requirements-doc/line-versions.ts`)
    finds a `docs/requirements/<id>/` that is absent at the merge base and
    present, with different files, on both the requester's line and the
    team version.
  - Publish, update-from-team and the clash resolver refuse that with 409
    `REQ_ID_COLLISION` (`details: { requirements, action: 'reid' }`); the
    two are never combined.
  - The way out is `POST /api/projects/:id/requirements/<id>/reid`
    (`od doc req <id> reid`; the web publish sheet's "Move mine to a new
    id" button; a confirm when updating from the team). It moves the
    requester's requirement to a new id on their own line: draft, metadata,
    any other file in the directory, and the line's unpublished version
    files. A moved version's record names the new id; its text, hash, number
    and submitter stay. Page links designed from that requirement's text
    are remapped. The team's requirement under the old id is untouched.
  - The move covers files at any depth, up to 2,000 per requirement; above
    that `reid` is refused with 413.
  - Annotations on the moved files follow them, in every status, so their
    history stays with the file.
    - They move file by file, right after each file is moved. The move is
      idempotent, and a resumed call also catches up on files an earlier
      call moved.
    - Only the requester's own annotations move: their own work line, or
      every row on a project with a single shared line. A teammate's on the
      same path stays.
    - On a GitLab project of a multi-user daemon, a requester whose line
      cannot be determined moves none.
  - A directory with no readable `requirement.json` gets one, with the
    title taken from the draft.
  - **Resumable, never by accident.**
    - All new files are written first, under a record marked
      `renumbering: true` that also carries `renumberedFrom` and
      `renumberedAt`. If writing fails, the files already written are
      removed.
    - Then the old files are deleted, and finally the `renumbering` marker
      is removed. `renumberedFrom` and `renumberedAt` stay, as history used
      to resolve old ids.
    - `reid` resumes into the same new id (`resumed: true`) only when:
      - the target is still marked `renumbering`; and
      - the source is the requirement that was being moved. With a record,
        it has the same `createdAt`. Without one, every file left in the
        source is already in the target, byte for byte; a version file must
        have the same number and text.
    - A run that starts while files are being copied makes `reid` give up
      before deleting anything. The copies this call made are removed;
      earlier copies of a resumed call stay.
    - A finished renumbering is never resumed. Once the team's requirement
      with the old id has been taken in, `reid` on that id is checked like
      any other, and refused as `from-team`. Every refusal check runs in
      every mode.
  - **Old ids keep working.** `POST /api/runs` resolves a requested
    `reqId`:
    - When the id names no requirement, it goes to the requirement
      renumbered away from it.
    - When the id names a requirement that already existed at the time of
      the renumbering (the team's, taken in after a collision): a request
      from a conversation that started **before** the renumbering goes to
      the renumbered requirement. That conversation meant the requester's
      own requirement.
    - When the id names a requirement created under the old id after the
      renumbering, the request stays on that id, even from an older
      conversation.
    - A conversation started afterwards gets the id as it is now.
  - **At run end:** a run of an older conversation (for example an answer
    to an open question, whose frozen prompt still names the old path) may
    write under the old id. If no requirement uses that id any more, the
    writes are copied into the renumbered requirement, then put back in the
    old one. Nothing is ever copied over later work:
    - The draft is copied only while the target draft is unchanged since the
      renumbering (`renumberedDraftSha256` in its record).
    - Any other file is copied only where none exists yet, or where the
      target already holds the same bytes.
    - Nothing the agent wrote is lost. A write that would land on later
      work is kept beside the target as `<name>.conflict-<runId><ext>`, for
      example `docs/requirements/deep-x/requirements.conflict-<runId>.md`.
      It is committed with the run, and the user merges it by hand.
    - The conversation shows a localized status line
      (`requirements_writes_refused`, en and zh-CN). For each file it says
      why it was not applied (edited since the renumbering, or a different
      file is already there) and where the copy is kept.

    When the old id names a requirement again (the team's, taken in, or one
    created later), nothing is relocated: the writes belong to that
    requirement.
    - Files any run writes under a retired id are put back. A retired id is
      one renumbered away from with no `requirement.json` on the line.
  - **Runs and renumbering exclude each other.** A renumbering holds a lock
    on the work line while it runs: per user on a GitLab project of a
    multi-user daemon, otherwise one lock per project.
    - `POST /api/runs` refuses with 409 `REQ_REID_IN_PROGRESS` while the
      lock is held.
    - `reid` refuses while a run is in progress, checked once before writing
      and again before deleting. On a project whose line is shared, a
      teammate's run counts too.
  - The project event is `RequirementsChangedEvent` (contracts) with
    `outcome: 'renumbered'`, `reqId` = new id, `previousReqId` = old id.
  - **A version waiting in review** (a review is open on the requester's
    line) is not on the team version yet, so `reid` handles it rather than
    refusing:
    - the pending version moves with the requirement, under the new id;
    - the open review is updated by the next publish of the line, which
      GitLab may treat as new changes and reset approvals for;
    - from then on the review shows the new id.

    Refusing would leave a collided line with no way out: its review could
    never merge.
  - `reid` is refused:
    - for `main`;
    - while a run is in progress on the line (`reason: 'run'`), or another
      renumbering of the same line is running (`reason: 'busy'`);
    - when one of the requirement's versions is already on the team version;
    - when the requirement came from the team (same `createdAt` as the
      team's record, or, with no record on either side, a byte-identical
      file), so it is not a collision;
    - on a project without a team version, once it has versions.
- `main` cannot be created through `POST`. It always exists: status `none`
  until its draft is written, so a new project's first "write the
  requirements" run works. `PATCH /requirements/main` writes its metadata.
- Every route, run input and CLI argument validates the id before it is used
  to build a path. A path-traversal id is a 400 error and never reaches the
  filesystem.

## Migration: none — `main` is read in place, permanently

An existing project (`docs/requirements.md` + `docs/requirements/v<n>.md`)
is requirement `main`. Its files never move. Reasons:

- A project is a set of git work lines: one per person, plus the team
  version. A `git mv` on one line cannot be atomic across the other lines.
  - A teammate's pending review version `docs/requirements/v3.md` would merge
    in after the move and leave both layouts in one tree. The project would
    then be half-migrated, which the task forbids.
  - Reading in place has no moment at which the layout is mixed.
- The frozen versions are byte-identical by construction, and their file
  history (`git log --follow` and the "confirmed by" facts read from the
  team version) is untouched.
- The old web UI, the outline and history restore all keep working on
  `docs/requirements.md` without a translation step.

The cost is one special case in the path helpers (`main` → legacy paths).
It lives only in `packages/contracts/src/api/requirements-doc.ts`.

## API (all JSON; authorization is the capture-route policy, unchanged)

| Method | Path | What |
| --- | --- | --- |
| GET | `/api/projects/:id/requirements` | List: `RequirementsListResponse` (one `RequirementSummary` per requirement, archived included, flagged) |
| POST | `/api/projects/:id/requirements` | Create `{ title, id?, group?, order?, content? }` → summary |
| GET | `/api/projects/:id/requirements/pages` | Project-wide page links. `?file=<page>` answers "which requirements is this page linked to" |
| GET | `/api/projects/:id/requirements/:reqId` | Status of one requirement (the former single-document status, plus `reqId`, `title`) |
| PATCH | `/api/projects/:id/requirements/:reqId` | `{ title?, group?: string \| null, order?, archived? }` |
| GET | `/api/projects/:id/requirements/:reqId/versions/:n` | One version with its text |
| GET | `/api/projects/:id/requirements/:reqId/confirm-preview` | What a confirmation would do |
| POST | `/api/projects/:id/requirements/:reqId/confirm` | Confirm directly or through a review |
| POST | `/api/projects/:id/requirements/:reqId/withdraw` | Drop a pending version from the requester's line |
| POST | `/api/projects/:id/requirements/:reqId/draft` | Put version n's text back as the working draft |
| GET | `/api/projects/:id/requirements/:reqId/pages` | Pages linked to this requirement, current or stale |
| POST | `/api/projects/:id/requirements/:reqId/pages/align` | Mark a page as in line with this requirement's current version |

Removed: the un-scoped `/requirements/{versions,confirm-preview,confirm,withdraw,draft,pages/align}`.
Every caller on `next` is in this repository (web provider, `od doc req`,
MCP) and moves to `/requirements/main/…` or `/:reqId/…` in the same change,
so an alias would only keep dead surface alive. `GET /requirements` now
returns the list. The old web reads `/requirements/main`.

### Authorization

The authorization rules are unchanged; they apply per requirement:

- GETs need read access. Mutations need `writeFiles`.
- On a team project, `confirm`, `withdraw`, `draft` and `align` also need a
  signed-in GitLab identity at Developer or higher. This covers both confirm
  modes, exactly as before. Reporters stay read-only and cannot approve.
- Create and `PATCH` (rename, regroup, reorder, archive) edit metadata only.
  Like editing a draft, they need only `writeFiles`.

### No delete

There is no delete route. A requirement is archived. Archiving hides it from
default lists, keeps every file, and is reversible with
`PATCH { archived: false }`. Deleting a requirement that has a confirmed
version is never possible.

## Status and versions

`deriveRequirementsStatus` and `nextRequirementsVersion` are unchanged rules
applied to one requirement's files:

- Status is `none`, `draft`, `in-review` or `confirmed`. The other derived
  facts are `pending`, `teamAhead` and `changesSinceBase`.
- Confirm, preview, withdraw and draft restore all work per requirement.
- "Other unpublished changes" in a confirm preview now include other
  requirements' drafts and versions. Confirming publishes the whole work
  line, so they go along.
- A line that carries a pending review version of any requirement publishes
  through a review: `pendingReviewRequirementsVersions` scans every
  requirement.

## Page links

`metadata.designedFrom` in a page's `.artifact.json` sidecar is now:

```json
{ "version": 2, "requirements": { "<reqId>": { "reqId", "docVersion", "contentSha256", "sections", "titles", "scope", "at", "runId?", "alignedBy?" } } }
```

- A v1 record (the old single object) is read as `{ main: …, scope: 'all' }`.
  It is rewritten as v2 only when the page is next linked or aligned.
- `scope: 'used'`: the design run was told which sections to design
  (`targets[].sections`). Only those section hashes are recorded, and only a
  change or removal of one of them makes the page stale.
- `scope: 'all'`: which sections were used is unknown. Every section is
  recorded, and any changed, added or removed section makes the page stale.
- At run end each written page records one entry per requirement the run was
  designed from. Entries for other requirements are kept: the merge happens
  under the sidecar lock.
- Staleness is per page and per requirement. A new confirmed version of A
  flags only pages linked to A whose recorded sections changed. Each link
  reports `reqId`, `designedFrom.docVersion`, `latest` and `changedSections`.

## Runs

`ChatRequest.requirementsDoc` has these forms:

- `{ mode: 'author', reqId }`
- `{ mode: 'sync-from-pages', reqId }`
- `{ mode: 'design', reqId, version, sections?, also?: [{ reqId, version, sections? }] }`

Rules:

- `reqId` defaults to `main`. A design run may target up to 8 requirements.
- The prompt directive is the single shared renderer
  `renderRequirementsDocDirective`, used by classic, API/BYOK and OD Next.
  It names each target's id, title, version and path, and splits the prompt
  budget across targets.
- Write scope at run end, in addition to the existing protections:
  - An author or sync run for X keeps only X's draft. Pages and other
    requirements' drafts are reverted.
  - A design run reverts every requirements draft.
  - Version files and `requirement.json` files are daemon-owned on every
    path: file API, run-end revert, history restore, copy-page, clash
    resolution and folder delete.
  - Duplicating a project copies drafts and metadata, never versions.

## CLI and MCP

- Project-level: `od doc req list|new|rename|archive|unarchive`.
- Per requirement: `od doc req <reqId> status|versions|show|pages|confirm|withdraw|align|draft|write|design|sync`.
- `od doc req <verb>` without an id keeps addressing `main`, so existing
  scripts keep working.
- `od doc req pages` without an id lists the project-wide page links.
- Department level: `od doc req digest --workspace <id>`.
- MCP `list_requirements` returns the summaries. `get_requirements({ reqId? })`
  reads one requirement; without `reqId` it reads `main`.

## A new project's first requirement

Both paths work on an empty project:

- **`main`** always exists, with status `none` until written. The existing
  "write the requirements" button and the home page's "requirements first"
  turn send `{ mode: 'author' }` with no `reqId`, which is `main`, and work
  on an empty project.
- **The new product** creates every requirement with
  `POST /requirements`, so the first one is a suffixed id like the rest. It
  should not write `main`, which is kept for projects from before many
  requirements and for the old UI.

## Department digest

`GET /api/workspaces/:workspaceId/requirements/digest` returns every project
of the workspace the requester can see. Visibility is the project list's:
personal projects only for their creator. For each project it gives:

- `generating`: the number of runs in progress.
- `digest`: requirements that are not archived, requirements in review,
  requirements with pages needing an update, and those pages.

`generating` is the number of runs in progress. Each project passes the same
read authorization as reading its files, scoped to the workspace member the
route verified. A member whose GitLab access was revoked gets that project's
error code, never data from an old clone.

At most four projects are read at a time. The per-project digest skips "who
confirmed" lookups and times. It is cached for about 15 seconds per
requester, with at most 2,000 entries, and dropped on every requirements
change made through the service. A project whose requirements cannot be read for
the requester reports `digest: null` and an `error` code; for example, the
requester's copy of a team project is not set up yet. The digest never
creates that copy.

## Archived and unknown requirements in page links

- Every link carries the requirement's `title` and `archived` flag.
- An archived requirement's links still show their state, but they never
  make a page "needs update": the page state and `pagesNeedingUpdate` leave
  them out.
- A link to an id the project does not have is `unknown-requirement`, never
  silently current. That happens when the requirement was removed by hand or
  not yet taken in from the team.

## Times in the summary

None of these times comes from a file mtime.

- `createdAt`: the metadata's, written at creation. For a legacy `main`
  without metadata, the earliest of its first version's submission and the
  oldest commit of its draft.
- `updatedAt`: the newest of the draft's last commit on the line, the newest
  version's submission, and the metadata's `updatedAt` (written on rename or
  archive).
- `lastConfirmed`: the current version, when and by whom. That is the team
  merge on a team project and the submission locally.

## Which requirements a page really used

- A design run with one requirement links each page it wrote to it.
- With several requirements, the directive asks each page to declare the
  ones it implements in `<meta name="od-requirements" content="a b">`.
  - The page is linked only to those.
  - A page that declares none of the run's requirements is not linked.
  - A page that declares nothing is linked to all of them, marked
    `assumed: true`.

## Concurrent metadata edits

When two people rename or archive the same requirement, the clash resolver
lists the `requirement.json` clash. It starts on the team's copy, and the
requester may switch it to theirs; it is never combined. Version files still
always keep the team's copy.

## Write protection and folder delete

- A folder that holds any requirement's version file or `requirement.json`
  cannot be deleted.
- After a run, files the agent deleted (for example with `rm` in a shell)
  are put back like modified ones. Before, the run-end guard only saw written
  files.

## Rollback is one-way

Once a project has any requirement other than `main`, running the code from
before many requirements is unsafe:

- It does not know `docs/requirements/<id>/`. Its file API would let anyone
  overwrite those version and metadata files, and its folder delete would
  remove them.
- It reads the per-requirement `designedFrom` as unknown, so pages lose
  their stale flags.

Roll back only a deployment whose projects have nothing beyond `main`.

## What stays unchanged

- The version file format, apart from the added `reqId`.
- Immutability of frozen versions.
- Status derivation from git, the publish and review path, and member-level
  checks.
- Annotations, which stay keyed by file path. The open-annotation count is
  per draft path.
- Section parsing and diffing.
- The prompt variants' structure.
