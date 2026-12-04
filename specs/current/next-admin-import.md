# Admin project import into the `next` environment — design (2026-11-18)

Requirement: 独立的数据，但支持管理员导入项目. The `next` environment
(namespace `design-loom-next`, runbook `deploy/k8s/README-next.md` on branch
`next`) starts empty: its own daemon SQLite, its own Hub, no rows. An
administrator imports projects from the legacy world. Projects are
GitLab-backed (F14), so **the GitLab repository is the unit of import**. We do
not copy the legacy daemon database or volumes.

**What "independent data" means here.** The environment's own state —
SQLite, Hub, keys, volumes, conversations, runs — is fully independent. The
project content of an imported project is **not**: in the default (shared)
mode both environments point at the same GitLab repository and its `main`.
A version merged from next is on `main` for legacy too, and vice versa. If
the owner wants imported projects fully separate as well, use **copy mode**
(below): the import forks the repository into the next workspace group, and
next works on the fork only.

Status: design and slice plan only. **Nothing is implemented.** What is
missing is a new scaffold mode, not a thin endpoint (see "Why not now").

## What exists today (paths on `next` = 58e38db46a)

- **New GitLab project.** `POST /api/projects` with `gitlab:{namespace,slug}`
  (`routes/project/index.ts:3710`, 3798–3829) inserts the row, then
  `ensureWorkspaceProject`, then the scaffold machine
  (`services/gitlab/scaffold.ts:193`). Steps: `verify_access, create_repo,
  bootstrap, protect, protect_tags, own_line, probe_pages, inspect_repo,
  import_history, prepare_work_line` (`contracts/src/api/project-gitlab.ts:24`).
  `metadata.gitlab` is daemon-owned; clients cannot set it.
- **Connect a local project (F14i, `od project connect`).**
  `POST /api/projects/:id/gitlab/connect` (`routes/project/gitlab-connect.ts:139`).
  - It either creates a new repository, or (R3a, `services/gitlab/associate.ts`)
    associates an existing one.
  - R3a requires a local row with committed history.
  - R3a refuses: empty or archived repos; `default_branch ≠ main`;
    `merge_method ≠ merge`; `squash_option ≠ never`; a CI path other than
    `.gitlab-ci.yml`; a non-managed `.gitlab-ci.yml`; a repo already linked to
    another row (`GITLAB_REPOSITORY_ALREADY_LINKED`, which applies per daemon
    DB, so another environment's link does not block it).
  - It creates a fresh `od/<gitlabId>-<username>/associate-<seed>` line and
    ignores existing `od/*` lines.
- **No adoption route.** Nothing turns an existing remote repository into a
  new row: there is no "open by URL", and no hub discovery that creates rows.
  - Workspace listing (`GET /api/workspaces/:id/projects`,
    `routes/project/index.ts:3180`) reads only local SQLite, so a GitLab
    project with no daemon row is invisible.
  - `/api/public/gitlab/projects/:id` takes a daemon project id and is read-only.
  - `od gitlab read|clone-ro` are agent read snapshots.
- **Workspaces are GitLab groups.**
  - Workspace id `g<groupId>` (`od-hub/src/server/directory-service.ts:47`).
  - `GITLAB_WORKSPACE_GROUP_MODE=include-subgroups` in both environments.
  - `adopted_groups` (hub) only matters for the `in-use-subgroups` mode.
  - A fresh Hub sees the same groups as soon as a user logs in, because
    membership comes live from GitLab.
- **Admin.**
  - Daemon: `isAdminUser` (`server/compose-isolation.ts:106`, `OD_ADMIN_USERS`).
  - Hub: `CredentialsService.isAdmin` (`HUB_ADMIN_USERS`).
  - System admin is both (`GET /api/auth/capabilities`, `od auth capabilities`).
  - Pattern to copy for an admin route + verb:
    `/api/admin/credentials/owner-sweep` (`routes/credentials.ts:417–438`,
    `cli.ts:13728`).

## Proposed design

### Who is an admin

A **system administrator of the next environment**: listed in both
`OD_ADMIN_USERS` and `HUB_ADMIN_USERS` (Secrets, runbook). The admin must
**also** hold GitLab Maintainer+ on each repository imported. Every GitLab
call runs with the requester's own leased token, and the scaffold already
needs Maintainer to set branch protection and CI policy. So a GitLab group
Owner/Maintainer who is not on the admin list cannot import; they can still
create new projects as today. Nobody gets GitLab authority from the admin
list.

### Flow (UI: admin-only "导入项目" in the new web app's workspace view)

1. **Pick a workspace (GitLab group).** A list of the admin's visible
   workspaces, as today.
2. **Pick repositories.** One entry point, two ways to fill it:
   - **Candidates in that group.** GitLab projects under the group that carry
     the Design Loom marker (the managed `.gitlab-ci.yml` from
     `pages-ci.ts`) and have no row in this daemon. Shown with path, last
     activity and whether they pass the import checks.
   - **By URL / path.** Paste one or more `group/sub/project` paths.
3. **Preview (dry run).** Per repository: the import checks (below), the
   default-branch head, the detected legacy-only files, and the owner mapping.
4. **Confirm.** For each repository:
   - The daemon creates a project row in the chosen workspace, with
     `metadata.gitlab` filled from the GitLab API (id, path, web URL,
     `defaultBranch: main`, visibility, `namespaceId`, `groupId`,
     `workspaceId`).
   - It sets `association: {kind: 'imported', mode: 'shared' | 'copy',
     source: {repositoryId, pathWithNamespace}}`, a new kind, so imports are
     distinguishable.
   - It runs the scaffold machine in a new **`adopt`** mode that **checks and
     refuses; it never rewrites repository settings**:
     - `verify_access`
     - `inspect_repo`, with the R3a checks: non-empty, not archived,
       `main` default, merge method `merge`, squash `never`, managed CI file.
     - `verify_protection`: `main` and `v*` tags carry exactly the protection
       the F14d scaffold sets. A difference is refused with a code naming it
       (`GITLAB_IMPORT_PROTECTION_DIFFERS`); the admin fixes it in GitLab and
       retries.
     - record the `main` head inspected (and pinned by the preview's
       `expectedHead`) as the row's **`bootstrapSha`**. `own_line` and
       `prepare_work_line` require it (`services/gitlab/scaffold.ts:491`
       refuses without one); in `adopt` no bootstrap commit is written, so
       the inspected head takes its place. In copy mode it is the fork's
       `main` head after the fork is ready.
     - `own_line` for the admin (an `nx-` line, see Owner mapping)
     - `probe_pages`
     - `prepare_work_line`
   - Never `create_repo`, `bootstrap`, `import_history`, `protect` or
     `protect_tags`: no commit is written to `main`, and no setting of a
     repository that legacy still uses is changed.
   - **Workspace check.** A repository whose namespace is not the chosen
     workspace group or one of its subgroups is refused
     (`GITLAB_IMPORT_OUTSIDE_WORKSPACE`). The check uses GitLab namespace ids
     and ancestors, not path-prefix strings. A project cannot be filed into a
     workspace whose members do not govern it.
   - **Dry run and apply see the same repository.** The dry run resolves
     every path to a numeric `repositoryId` and records the `main` head it
     inspected. Apply accepts only `{repositoryId, expectedHead}` pairs from
     a preview, never paths. It refuses an item whose repository was renamed
     or transferred, or whose `main` moved since
     (`GITLAB_IMPORT_PREVIEW_STALE`); the admin then previews again.
   - **Copy mode** (`mode: 'copy'`): first fork the source into the chosen
     workspace group under the admin's token, with a new slug if needed, and
     wait until the fork is ready. Then adopt the fork; `source` keeps the
     original for the record. A fork has no protection, so copy mode runs the
     normal `protect` / `protect_tags` steps on the fork, which next owns,
     never on the source.
   - Clones are created on demand per user by the existing F14c path
     (`users/<hubUserId>/clones/<projectId>`) on first open.
   - One row per repository; the request is a batch of independent items with
     per-item results.

**Owner mapping.**
- The row's owner/creator is the importing admin; `scaffoldedBy` is the admin.
- Access is not mapped from legacy data at all. Visibility and who can open
  the project come from GitLab membership, exactly as for any GitLab-backed
  project (F16b: GitLab owns visibility).
- Each member gets their own work line on first edit. **In next the line
  name is environment-qualified**: `od/<gitlabId>-<username>/nx-<slug>`
  (default `nx-main`). Reason: today `ownBranchFor`
  (`services/gitlab/refs.ts:57`) names a line by user and slug only. In shared
  mode, the same person working in both environments would otherwise push to
  one branch (`od/<id>-<user>/main`) from two daemons, and each daemon's clone
  would rewrite or reject the other's work. How it is done:
  - `ownBranchFor` takes the environment's line prefix (a daemon setting,
    `OD_WORK_LINE_PREFIX=nx`, set only in the next overlay). It still fits the
    existing grammar and `SLUG_RE`, so protection rules, `parseOwnBranch` and
    `assertPushShape` keep working.
  - Next reads and writes only `nx-` lines. Lines without the prefix are
    legacy lines: listed as foreign, never pushed to.
  - **Detect and refuse a collision.** A legacy user could still create a
    work line whose name starts with `nx-`. So the dry run lists any existing
    `od/*/nx-*` branch as a blocker (`GITLAB_IMPORT_LINE_COLLISION`). Every
    next push to an own line is compare-and-swap against the tip next last
    wrote or fetched. A tip next did not produce is refused with
    `GITLAB_LINE_FOREIGN_TIP`; it is never overwritten.
  - Copy mode keeps the prefix too, so the rule is uniform.
- Existing legacy `od/*` branches in the repository stay where they are. They
  are not deleted and not adopted as lines. Work that was not merged to
  `main` on the legacy side stays on those branches; the admin should merge it
  first if it matters.

**Idempotence.**
- Importing the same repository twice into the same daemon is refused with
  `GITLAB_REPOSITORY_ALREADY_LINKED`, the existing check.
- Importing into `next` never touches the legacy daemon or (in shared mode)
  the repository's settings.
- In shared mode both environments may then push to the same repository,
  each on its own `od/*` lines (next's carry the `nx-` prefix, so the same
  person never shares a branch across environments), merging to `main` through merge requests with
  the `sha` precondition. No version is lost, but the environments see each
  other's versions, and two environments editing one repository at once can
  produce surprising merges. Recommendation: announce that a project has
  moved; optionally set it read-only on the legacy side (out of scope here);
  or use copy mode.

### What comes along, what does not

| Data | Lives in | Imported? | Notes |
| --- | --- | --- | --- |
| Files, design pages, documents on `main` | GitLab repo | **yes** | via clone |
| Version history (commits, `OD-*` trailers with prompt/run/conversation ids) | GitLab repo | **yes** | The history panel works. Run/conversation/message ids in commits written by the legacy daemon are shown as plain provenance text and **never resolved** against next's tables, even when an id exists there too. Trailers carry no environment marker today, so next adds an `OD-Environment` trailer to its own commits from the start, and resolves only trailers that carry its own environment id. Everything else (all imported history, and any later legacy commit in shared mode) is foreign. |
| Released versions / tags | GitLab repo | **yes** | |
| `docs/requirements.md`, `docs/requirements/v<n>.md` | GitLab repo | **yes** | this is the requirement lifecycle's own data; read by the new app |
| Unmerged legacy work lines `od/*` | GitLab repo | left in place | not adopted; merge on legacy first |
| `.gitlab-ci.yml` (managed) | GitLab repo | kept | must equal the managed file, or the import is refused (same as R3a) |
| `od-flow/` (Flow graph + PNGs) | GitLab repo | left untouched, hidden | Flow is removed in the new product; add to the next app's hidden-paths list; never deleted by import |
| `docs/project.spec.json` / `.html`, `od-snapshots/` | GitLab repo | left untouched, hidden | old requirement-spec feature; decide later whether the new lifecycle reads them |
| `.od-outline/log/*.json` | GitLab repo | left untouched, hidden unless the outline survives in next | |
| `od-spec/`, `.od-clone.json` | ignored files | n/a | never in the repo |
| Conversations / messages / agent sessions | legacy `app.sqlite` (`conversations`, `messages`, `agent_sessions`, `message_event_batches`) | **no** | Export is feasible (a per-project JSON dump keyed by project id) but not worth it: message rows reference run ids, artifacts and tool events of the old pipeline, and the new UI has no reader for them. The `OD-*` trailers already record which prompt produced each version. |
| Comments / annotations | legacy `preview_comments`, `public_gitlab_comments`, comment events | **no** (default) | Feasible: anchors are file paths + selectors and would survive. Worth it only if the owner wants open review threads carried over; otherwise resolve them on legacy first. Candidate for a later slice. |
| Per-user tabs | `tabs`, `tabs_state`, `user_tabs_state` | **no** | UI state |
| Run history | in-memory runs; `messages.run_status`; `routine_runs` | **no** | |
| Routines / automations | legacy SQLite | **no** | recreate by hand |
| Hub credentials (BYOK keys, login files), user settings | legacy Hub (encrypted with the legacy `TOKEN_ENC_KEY`) | **never** | the next Hub has its own key; users re-enter them |
| Credential bindings / scopes | daemon + Hub | **no** | re-bind in next |
| Design systems | DS GitLab repos + daemon catalogue | separate | dce6 is built in on next; other DS are imported through the DS connect flow, not by this feature |

**Non-GitLab personal drafts** (local projects under the legacy `PROJECTS_DIR`
with no `metadata.gitlab`) cannot be imported. They have no GitLab
repository. The owner first runs "Move to a team…" / `od project connect` on
the **legacy** environment, then the admin imports the resulting repository
into next. Imported-folder projects are out of scope.

### API, CLI, UI (the dual-track rule)

- **Contracts** (`packages/contracts/src/api/project-import.ts`):
  - `ADMIN_PROJECT_IMPORT_CANDIDATES_PATH = '/api/admin/workspaces/:workspaceId/import-candidates'`
    (GET), returning `{candidates: [{repositoryId, pathWithNamespace, webUrl, lastActivityAt, linked: boolean, blockers: string[]}]}`.
  - `ADMIN_PROJECT_IMPORT_PATH = '/api/admin/projects/import'` (POST):
    - dry-run body `{workspaceId, mode, dryRun: true, repositories: Array<{repositoryId} | {path}>}` (max 50).
      The result lists, per item, `{repositoryId, pathWithNamespace, expectedHead, blockers, legacyFiles}`.
    - apply body `{workspaceId, mode, repositories: Array<{repositoryId, expectedHead}>}` (no paths).
      The result is `{items: [{repositoryId, ok, projectId?, scaffold?, code?, message?}]}`.
  - `association.kind` gains `'imported'`.
- **Daemon:** `routes/admin-project-import.ts`.
  - Gate: `requireUser`, then `isAdminUser` (403 `FORBIDDEN`), then the
    hub-side admin check through capabilities (system admin = both).
  - Dry run, per item: resolve to `repositoryId`, check the namespace is
    inside the workspace group, run the R3a checks (`candidateFor`) and the
    protection check, and record the `main` head.
  - Apply, per `{repositoryId, expectedHead}`:
    - re-resolve, and refuse if the repository moved or the head changed;
    - insert the row and `ensureWorkspaceProject`;
    - start the scaffold in `adopt` mode under the requester's lease (in copy
      mode, fork first).
  - Returns 202 with per-item scaffold ids; progress uses the existing
    scaffold status endpoint.
- **CLI:** `od admin project import --workspace <id> (--repo <path|id>)... [--dry-run] [--yes] [--json]`
  and `od admin project candidates --workspace <id> [--json]`.
  - Without `--yes` it prints the plan and exits 2 on a non-TTY.
  - Exit 3 when any item is blocked.
  - Lazy-load the handler (`cli-cold-start.test.ts` budget).
- **UI:** in the new web app, an admin-only "导入项目" button in the workspace
  header. It is shown only when `GET /api/auth/capabilities` reports
  `isSystemAdmin`. It opens a sheet: candidates list + paste paths →
  preview table (checks, legacy files, owner) → confirm → per-row progress
  from scaffold status.

## Why not now (not small)

- The `adopt` scaffold mode is a new branch through `scaffold.ts`'s state
  machine.
- Admin-owned row creation outside `POST /api/projects` needs its own
  daemon-owned `metadata.gitlab` writer.
- The candidates scan needs a GitLab group-projects listing plus a per-repo
  CI-file read, which means new `gitlab-api.ts` calls; `/api/v4` may be
  spelled only there.
- Expected size: about 600–900 lines with tests. It touches the guarded
  GitLab seams (`pnpm guard`: `gitlab-api` only, push shape), so it deserves
  its own slice and review.
- The F14i R3a code (`associate.ts` `candidateFor`, `.gitlab-ci.yml` check,
  linked-elsewhere check) is reusable as-is for the checks.

## Slice plan

1. **I1 contracts + checks (small).** `project-import.ts` DTOs; extract
   `candidateFor` + the CI-file check from `associate.ts` into a shared
   `services/gitlab/repository-checks.ts`, with unit tests. No behaviour
   change.
2. **I2 scaffold `adopt` mode.**
   - Steps `verify_access → inspect_repo(checks) → verify_protection →
     record bootstrapSha (= inspected main head) → own_line → probe_pages →
     prepare_work_line`. Copy mode adds `fork → protect → protect_tags` on
     the fork first.
   - `OD_WORK_LINE_PREFIX` in `ownBranchFor` (next overlay sets `nx`); CAS
     pushes refuse a foreign tip; dry run blocks on existing `od/*/nx-*`.
   - `association.kind: 'imported'`; next commits carry `OD-Environment`.
   - Tests against the fake GitLab used by the scaffold tests:
     - a repo with history plus foreign `od/*` lines;
     - nothing is pushed to `main`;
     - no settings request reaches the source repository;
     - a repository whose protection differs is refused.
3. **I3 admin route + CLI.**
   - `POST /api/admin/projects/import` (dry run + apply, batch ≤ 50, per-item
     results) and `GET …/import-candidates`.
   - `od admin project import|candidates`.
   - Tests:
     - admin gate (a daemon-only admin, a hub-only admin and a non-admin are
       refused);
     - the R3a blockers surfaced per item;
     - a linked repo refused;
     - a repository outside the workspace group refused;
     - an apply after a rename, transfer or moved `main` refused as stale;
     - a dry run that writes nothing;
     - legacy `OD-*` ids never resolved to next rows (with a colliding id).
   - Add the test files to a `validate:daemon-tests` group in `.gitlab-ci.yml`
     and its pin in `deploy/tests/gitlab-images.test.ts`.
4. **I4 UI.** The "导入项目" sheet in the new web app (after the new app
   shell lands); i18n keys in `en` + `zh-CN`.
5. **I5 hidden legacy paths.** The new app's file listing hides `od-flow/`,
   `docs/project.spec.*`, `od-snapshots/`, `.od-outline/` (if the outline is
   dropped). It never deletes them.
6. **Optional I6 comments export/import.** Only if the owner wants open review
   threads carried over.

## Open questions for the owner

0. Shared mode (both environments on the same repository and its `main`; the
   default above) or copy mode (a fork per import, fully separate)?

1. Admin = `OD_ADMIN_USERS` ∩ `HUB_ADMIN_USERS` (system admin), and the admin
   also needs GitLab Maintainer on the repository. OK, or should GitLab group
   Owners be allowed to import into their own group without being on the
   list?
2. While a project is used from next, should the legacy environment be told
   (read-only marker / banner), or may both edit it?
3. Carry open comments/annotations over (I6), or resolve them on legacy first?
4. Old `docs/project.spec.json` / `od-snapshots/`: hidden only, or read as
   input by the new requirement lifecycle?
5. Unmerged legacy `od/*` lines: is "merge on legacy first" acceptable, or
   should import offer to list them?
