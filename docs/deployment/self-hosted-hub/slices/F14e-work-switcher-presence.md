# F14e — Work switcher, presence-by-line, comments-by-ref, read-only teammate viewing

Lightweight slice (parent §7 risk rule: no credential, isolation or push/merge authority is touched — every write F14e adds lands on the requester's own line through the F14d choke points). One synthesis, one implementation, one review.

Anchors verified at `b2c41bb705`; paths are `apps/daemon/src/` unless stated. Parent: `docs/deployment/self-hosted-hub/f14-gitlab-native-projects.md` (§2.4 fetch cadence, §3.3 `WorkLine`, §4.1/§4.2 rows for `/work`, presence, comments, `history?ref=`, `copy-page`, §5.0 vocabulary, §5.3 J3, §7 F14e row). Landed bases: `slices/F13e-project-version-history.md` (read-only gating via `viewingVersion`, raw route, `VersionCompareView`), `slices/F14c-git-remote-seam-clones.md` (clone layout, fetch triggers, `project_gitlab_sync`, refs grammar, fake GitLab), `slices/F14d-scaffold-push-publish.md` (own line, publish sheet, `status.sync.ownHead`, `review-changed`, `RunSyncChip`). User decisions: presence is a **soft lock** (badge + confirm), never a block; no realtime co-editing; the UI never says branch / sha / commit.

---

## 1. Goal & invariants

Let a member see what the team and each teammate are working on, look at any of it read-only, pull single pages onto their own work, and leave comments that stay attached to the line they were made on. Nothing in this slice lets one user change another user's line.

| # | Invariant | Enforced by | Red spec |
|---|---|---|---|
| **K1 Teammate view has no write path** | While the viewer shows a ref that is not the requester's own line, every write route answers 403 `GITLAB_BRANCH_NOT_OWNED` (or the F13e 403 `HISTORY_REPO_READ_ONLY` for restore). The web hides the controls, but the daemon refuses regardless of what the client sends (§5). | `assertOwnBranchRef` (`services/gitlab/refs.ts:68`) on every `ref`-bearing write; F13e host gating via `viewingVersion` (`apps/web/src/components/FileWorkspace.tsx:1437`) | T-ro-a/b/c |
| **K2 Presence never blocks** | A teammate's `editing`/`running` presence on a line is rendered as a badge and, at most, a confirm dialog before *copy-page*. No route returns an error because someone else is present; a stale or missing hub never disables a button. | `work.ts` treats presence as decoration; the daemon `/work` handler swallows hub errors into `presence: []` + `presenceStale: true` | T-presence-a/b |
| **K3 One fetch per 30 s per clone, and only from the switcher's own request** | `GET /work` reuses `fetchUserClone` throttling (`services/gitlab/clone.ts:52` `FETCH_THROTTLE_MS = 30_000`, `:371`); `force` is not accepted on `/work`. File reads still make zero network calls (F14c I8). | `clone.ts:371` branch | T-work-c |
| **K4 Copy-page is a normal own-line version** | `POST …/work/copy-page` writes through `writeProjectFile` into the requester's clone and commits on the requester's own line with `OD-Kind: revert`, `OD-Restore-Of: <fromHead>`, `OD-Restore-Path`, `OD-Restore-From-Work: <slug of source>`; then the F14d `ownLine.push(trigger:'edit')` runs. It never reads another user's clone — the source blobs come from the requester's own `refs/remotes/origin/*`. | `services/gitlab/work.ts copyPages` → `project-history/restore.ts` primitives | T-copy-a/b/c |
| **K5 Comments belong to (project, ref)** | Hub `comments.ref` (parent §3.1) and the daemon `preview_comments.ref` column are written on create and filter reads; `NULL` = default branch / legacy. A comment made while viewing Mei's work is stored with Mei's ref and is shown only there. | `tools/od-hub/src/server/comments.ts`, `db.ts preview_comments` | T-comments-a/b |
| **K6 Refs never render** | `WorkLine.ref` is a branded `TeamRef`; UI text comes from `kind`, `owner.displayName`, `title`, timestamps. The switcher, banner, dialogs, CLI human output and every `teamWork.*` locale value pass `TEAM_WORK_VOCABULARY_RE` (`scripts/guard.ts:2015`). | guard `checkProjectHistoryVocabulary` (`scripts/guard.ts:2041`) + W-vocab | W-vocab, T-cli-b |
| **K7 Heartbeat sweep is the only expiry** | A member whose heartbeat stops disappears from the roster after the hub TTL (`tools/od-hub/src/server/presence-service.ts:16` `DEFAULT_PRESENCE_TTL_MS = 30_000`); no daemon timer, no second roster. The daemon's `/work` reads presence from the hub roster it already mirrors (`collab/presence-tracker.ts:31` `DEFAULT_TTL_MS`). | existing sweep-on-access (`presence-service.ts:67`) | T-presence-c |
| **K8 No behaviour change for single-user / non-GitLab** | `GET /work` → 409 `GITLAB_NOT_AVAILABLE_IN_LOCAL_MODE` in single-user; 404 `PROJECT_NOT_GITLAB` otherwise; `ProjectVersionBanner` keeps F13e behaviour byte-for-byte when `status.gitlab` is absent. | route `gate()` (`routes/project/gitlab.ts:60`) reused | T-work-d, W-banner-a |

---

## 2. Files

**New (daemon)** — `services/gitlab/work.ts` (~260: `list`, `mergedInto`, presence grouping, `copyPages`), `routes/project/work.ts` (~150: `GET /work`, `POST /work/copy-page`), `tests/gitlab/{work,read-only-teammate,copy-page,cli-work}.test.ts`, `tests/collab/presence-ref.test.ts`, `tests/comments/preview-comments-ref.test.ts`.
**Edited (daemon)** — `services/project-history/index.ts` (`HistoryReadOptions.ref` `:121`, `readableRepo` `:840` ref resolution, `summaryFor` `mergedInto`), `services/gitlab/own-line.ts` (`listLines` `:121` shares its `for-each-ref` walk with `work.ts`; no behaviour change), `routes/project/history.ts:143` (`?ref=` passthrough), `routes/collab-presence.ts:341-370` (`parseHeartbeat` copies `ref`/`mode`), `collab/presence-tracker.ts` (member shape carries `ref`/`mode`; no timer added), `routes/project/comments.ts:376/405` (`?ref=` filter, `body.ref` store), `collab/comment-relay-outbox.ts` (forward `ref`), `db.ts:582` region (`preview_comments.ref`), `cli.ts:7900-7920` dispatch + `runProjectTeamVerb :7511` (`work`, `view`, `copy-page`) + `runProjectHistoryVerb :7626` (`--line`), `cli-format.ts`.
**Hub (`tools/od-hub`)** — `migrations/0013_comments_ref.sql`, `src/server/presence-service.ts:19/35` (`ref`, `mode`, changed-on-switch), `src/server/collab-service.ts:164` (heartbeat copy), `src/server/comments.ts:38` (`CommentWriteInput.ref`), `src/server/http.ts:1335-1340` (`?ref=`), `tests/{presence-ref,comments-ref}.test.ts`.
**Contracts** — new `packages/contracts/src/api/team-work.ts`; `api/collab.ts:44/77` (`ref`, `mode`); `api/comments.ts:95/159` (`ref`); `api/project-history.ts` (`ProjectVersionSummary.mergedInto?`); `api/project-gitlab.ts:158` region (`ProjectEvent += 'work-changed'`); no new error codes.
**Web** — `components/ProjectVersionBanner.tsx` (evolves; keeps its name and slot), `components/CopyPagesSheet.tsx` + `.module.css`, pure `runtime/team-work/{work-switcher,copy-pages-state,presence-badge}.ts`, `providers/team-work.ts` (fetchers with `workspaceProjectHeaders`, `cache:'no-store'`), `components/FileWorkspace.tsx` (`viewingLine` state beside `viewingVersion :1437`, URL `line` param `:1599`, switcher props `:4893`), `components/ProjectView.tsx:2456` (heartbeat `ref`/`mode`), `collab/useProjectCollab.ts:121` (`presenceRef`, `presenceMode`), `collab/PresenceBar.tsx` (chip reused), `components/ProjectHistoryPanel.tsx:290` (`Published` tag), `i18n/types.ts` + 19 locales, `tests/team-work/*`, `tests/history/{ProjectVersionBanner,vocabulary}.test.tsx` extended.
**e2e** — `e2e/lib/collab-hub-core/hub.ts` (presence `ref`/`mode`, `advancePresenceClock`, comments `ref`), `e2e/lib/collab-hub-core/fake-gitlab.ts` (`mergeInto`), `e2e/tests/gitlab/work-switcher.test.ts`.

Nothing under `services/execution-isolation/`, `services/project-history/git.ts`, `services/gitlab/{refs,git-remote,token-lease,clone,scaffold*,publish}.ts` changes; the F14c/F14d invariants (I1–I10, J1–J8) are inherited, not re-proven.

---

## 3. Data model

### 3.1 Hub — presence gains `ref` + `mode`

`PresenceViewerWire` (`tools/od-hub/src/server/presence-service.ts:19`) and `HeartbeatInput` (`:35`) gain two optional, verbatim-passthrough fields:

```ts
ref?: string | null;                            // short ref the member is looking at: 'main' | 'od/<id>-<user>/<slug>'; null = unknown
mode?: 'viewing' | 'editing' | 'running';       // what they are doing there
```

`CollabService.heartbeat` (`tools/od-hub/src/server/collab-service.ts:164`) copies them exactly like `filePath` at `:170`: a string that fails `^(main|od\/\d+-[a-z0-9._-]+\/[a-z0-9][a-z0-9-]{0,62})$` (parent §2.5 grammar plus the default branch name) is stored as `null`; an unknown `mode` is dropped. No migration: presence stays in memory (parent §3.1). `changed` (`:130`) additionally flips when `ref` or `mode` differs from the previous lease so subscribers receive `presence-changed` on a line switch, not only on join/leave.

### 3.2 Hub — comments gain `ref`

Migration `0013_comments_ref.sql`: `ALTER TABLE comments ADD COLUMN ref TEXT; CREATE INDEX IF NOT EXISTS comments_ref ON comments (workspace_id, project_id, ref, seq);` (the parent §3.1 statement, split out of `0010` because `0010_gitlab_scope.sql` and `0011_workspace_settings.sql` already landed without it). `CommentWriteInput` (`tools/od-hub/src/server/comments.ts:38`) gains `ref: string | null`, validated with the same regex; `pullComments` (`http.ts:1340`) accepts `?ref=` and returns rows where `ref IS ?` (`NULL` matches legacy rows and the default branch). The `seq` cursor stays project-wide so the daemon's single `sinceSeq` pull keeps working; filtering is by `ref` on the returned page.

### 3.3 Daemon — `preview_comments.ref`

`db.ts` migration beside the `anchored_version` add-column (`db.ts:582`): `ALTER TABLE preview_comments ADD COLUMN ref TEXT` + index `(project_id, ref, updated_at DESC)`. `PreviewComment` / `PreviewCommentUpsertRequest` (`packages/contracts/src/api/comments.ts:95`, `:159`) gain `ref?: string | null`; `listPreviewComments`/`listProjectPreviewComments` (`db.ts:3859`, `:3886`) take `ref` and match `ref IS ?`. The relay outbox (`collab/comment-relay-outbox.ts`) forwards `ref` unchanged; a hub that predates 0013 ignores the field (additive).

### 3.4 Daemon — `/work` DTO (`packages/contracts/src/api/team-work.ts`, new)

```ts
export type TeamRef = string & { readonly __brand: 'TeamRef' };      // opaque; never rendered
export type WorkPresenceMode = 'viewing' | 'editing' | 'running';
export interface WorkPresenceMember { memberId: string; displayName: string; avatarUrl: string | null; mode: WorkPresenceMode; heartbeatAt: string }
export interface WorkReviewState { iid: number; state: 'draft' | 'in-review' | 'changes-requested' | 'approved' | 'published'; approvals: number; required: number; canMerge: boolean; webUrl: string; updatedAt: number }
export interface WorkLine {
  ref: TeamRef; kind: 'team' | 'mine' | 'teammate';
  owner: ProjectVersionActor | null;                 // null for 'team'
  title: string;                                     // 'main' → t('teamWork.teamVersion'); own → slug ('main' → "Your work")
  slug: string | null;
  head: ProjectVersionSummary | null;                // null when the ref has no reachable head yet
  aheadOfTeam: number; behindTeam: number;
  isCurrent: boolean;                                // own line the requester is on
  publish: WorkReviewState | null;                   // from project_gitlab_sync.open_mr_iid + the last review-changed payload (no network)
  mergedInto: { versionId: ProjectVersionId; at: number } | null;   // set when head is an ancestor of team head
  pagesUrl: string | null;
  presence: WorkPresenceMember[];
}
export interface ProjectWorkResponse {
  team: WorkLine; mine: WorkLine[]; teammates: WorkLine[];
  fetchedAt: number | null; throttled: boolean; presenceStale: boolean;
  sync: ProjectGitLabStatus['sync'];                 // reuse F14d shape (project-gitlab.ts:94)
}
export interface CopyPagesRequest { fromRef: TeamRef; paths: string[]; expectedOwnHead?: ProjectVersionId; acknowledgePresence?: boolean }
export interface CopyPagesResponse { version: ProjectVersionSummary; copied: string[]; skipped: Array<{ path: string; reason: 'missing' | 'identical' | 'reserved' | 'too-large' }> }
export const PROJECT_WORK_PATH = (id: string) => `/api/projects/${id}/work`;
export const PROJECT_WORK_COPY_PAGES_PATH = (id: string) => `/api/projects/${id}/work/copy-page`;
```

Sources, all local except the throttled fetch: `for-each-ref` over `refs/remotes/origin/{main,od/}` and `refs/heads/od/` exactly as `listLines` does today (`services/gitlab/own-line.ts:121-165`; `/work` supersedes `/gitlab/branches`, which stays for F14d's CLI verb and tests); `rev-list --count` both ways (`:135`); `merge-base --is-ancestor <head> <teamHead>` (`git-remote.ts` `mergeBase`, F14c §2.6) → `mergedInto`; `project_gitlab_sync` row (`db.ts` F14c §4.4 + `open_mr_iid`) → `isCurrent`, `publish.iid`; the last `review-changed` payload cached per `(project, iid)` in the F14d publish service → `publish.state/approvals` (no GitLab call from `/work`; F14f owns live review reads); hub roster (`collab/presence-tracker.ts`, fed by the hub `presence-changed` relay `collab/hub-events-subscriber.ts:61`) grouped by `ref` → `presence`. `head` is built with F13e `summaryFor` on `log -1` of the ref so the switcher can print `updated 14:32 by Mei` without a second request.

---

## 4. API

Every route below is registered in a new `routes/project/work.ts` beside `registerProjectGitLabPublishRoutes` (`routes/project/gitlab-publish.ts:54`) and reuses that file's `gate()` (`:76`) and `sendGitLabError` (`:58`).

| Route | Gate | Lease | Result |
|---|---|---|---|
| `GET /api/projects/:id/work` | `authorizeProjectRequest(read)`; actor optional (absent → `mine: []`, `teammates` still listed from the clone if one exists, else empty) | `fetch` only when the requester's `last_fetch_at` is older than 30 s (`clone.ts:371`); no `force` | `ProjectWorkResponse` |
| `GET /api/projects/:id/history?ref=<short>` | read | — | F13e `list` (`routes/project/history.ts:143`) with `HistoryReadOptions.ref` (`services/project-history/index.ts:121` gains `ref?: string`); `readableRepo` (`:840`) resolves `ref` through `parseOwnBranch` or `main` → `remoteTrackingRef` for anything not the requester's own line, `readOnly: true`; default (no `ref`) = own line (F14d behaviour). `GITLAB_REF_INVALID` 400 on grammar failure. |
| `GET /api/projects/:id/history/:versionId` · `/file` · `/raw/*` | read | — | **unchanged** — any fetched 40-hex id resolves in the requester's clone (`routes/project/history.ts:246-262`), so teammate previews need no new route (F13e H8, parent §3.3) |
| `POST /api/projects/:id/work/copy-page { fromRef, paths, expectedOwnHead?, acknowledgePresence? }` | write (`enforceWorkspaceProjectMutation`), `runActorForRequest` else 403 `GITLAB_ACTOR_REQUIRED`, `actor.gitlab`, scaffold ready (409 `PROJECT_SCAFFOLD_PENDING`), not busy (409 `WORK_LINE_BUSY`) | `push` (via F14d `ownLine.push`) | §4.1 |
| `POST /api/projects/:id/work/update { expectedOwnHead? }` (added 2026-10-28) | copy-page's gate | one `fetch` (inside `publish.updateFromTeam`), then `push` (F14d `ownLine.push`) | §4.4 → `WorkUpdateResult` |
| `POST /api/projects/:id/presence/heartbeat` | existing (`routes/collab-presence.ts:829`) | — | body gains `ref`, `mode` (`CollabPresenceHeartbeatRequest`, `packages/contracts/src/api/collab.ts:77`); `parseHeartbeat` (`:341-370`) copies them like `filePath`; forwarded to the hub verbatim |
| `GET /api/projects/:id/presence` | existing (`:774`) | — | members gain `ref`, `mode` |
| `GET/POST /api/projects/:id/conversations/:cid/comments` | existing (`routes/project/comments.ts:376`, `:405`) | — | `?ref=` filter on GET (default: the requester's current line short ref; `main` for non-GitLab callers is `NULL`); POST stores `body.ref ?? currentRef` |

### 4.1 Copy-page semantics

1. `fromRef` must parse (`parseOwnBranch` or `main`) and must **not** be the requester's own current line (400 `GITLAB_REF_INVALID`, reason `same-line`). `paths` (1–50) pass `validateProjectPath` + `rejectInternalVersionPath` + `assertVisibleForImportedProject` as F13e restore does.
2. Resolve `fromHead = for-each-ref <fromRef>` in the requester's clone (never a network call — the switcher already fetched; a missing ref is 404 `HISTORY_VERSION_NOT_FOUND`).
3. `expectedOwnHead` set and `!== readHead(ownRef)` → 409 `HISTORY_REF_MOVED` before any write (G10 pattern, F14d §5.2).
4. Presence: when the hub roster shows a member other than the requester on `fromRef` with `mode !== 'viewing'` and `acknowledgePresence !== true` → 200 `{ needsAcknowledgement: true, presence: [...] }` and nothing is written. This is the confirm dialog's server half; it is *informational* — the same request with `acknowledgePresence: true` proceeds regardless of who is present (K2).
5. For each path: `ls-tree` mode check → `readBlob` → sibling `.artifact.json` at `fromHead` too → `writeProjectFile(...)` into the requester's clone (F13e §7 page-restore path) → HTML gets `ensureCurrentProjectFileVersion(source:'restore')`. Identical bytes → `skipped: 'identical'`; absent at `fromHead` → `skipped: 'missing'` (copy never deletes).
6. One commit on the own line via `guardWritable` (`services/project-history/index.ts:523`, GitLab branch `:535-539`) with message `revert(<page|pages>): copy from <Team version | Mei's work>` and the K4 trailers; `commitNow` immediate path (F14d D7); then `ownLine.push(actor, project, { versionId, trigger:'edit' })` — push failure is a `team_sync_failed` diagnostic and the response is still 200 (F14d J5).
7. Emits `history-changed { kind:'revert' }`, `work-changed { projectId, at }` (new `ProjectEvent` member beside `review-changed`, `packages/contracts/src/api/project-gitlab.ts:158`).

### 4.2 Throttled fetch inside `/work`

`work.ts list()` calls `clones.fetchUserClone(actor, project, { force:false })` (`clone.ts:394`) and reads `throttled` into the response. Hub roster read is `presenceTracker.present(projectId)` — in-process, no hub round trip; when the hub relay is disconnected (`workspace-authority-health.ts` reports unhealthy) the roster may be stale, so `presenceStale: true` is set and the UI greys the dots. The switcher polls `/work` every 30 s while open plus on `gitlab-sync-changed`, `review-changed`, `presence-changed`, `work-changed`; each poll costs at most one fetch per clone per 30 s by construction.

### 4.3 Errors and SSE

Copy-page and `/work` add no error codes: `GITLAB_BRANCH_NOT_OWNED`, `GITLAB_REF_INVALID`, `WORK_LINE_BUSY`, `HISTORY_REF_MOVED`, `HISTORY_VERSION_NOT_FOUND`, `HISTORY_REPO_READ_ONLY`, `PROJECT_SCAFFOLD_PENDING`, `GITLAB_NOT_AVAILABLE_IN_LOCAL_MODE`, `PROJECT_NOT_GITLAB` all exist (`packages/contracts/src/errors.ts:342-393`). §4.4 adds `WORK_UPDATE_HAS_CLASHES` (409); its busy refusals reuse `WORK_LINE_BUSY`. SSE: `ProjectEvent += 'work-changed' { projectId; at }`; `presence-changed` already relays through `hub-events-subscriber.ts:125`.


### 4.4 Update from team (added 2026-10-28)

Found in live two-user acceptance: A published (MR merged into `main`); B's own line had no versions of its own, the strip said "team moved 3 versions", B's Design Files were empty, and nothing could bring the team version into B's line — the only absorbing path was the combine step inside Publish, which a reviewer never runs. `publish.updateFromTeam` (`services/gitlab/publish.ts`) closes that:

1. One `fetch` lease: `fetchWithToken`, then the publish `localFacts` (heads, ahead/behind, merge-tree when both). `expectedOwnHead` set and stale → 409 `HISTORY_REF_MOVED`. `behind === 0` → `{ kind: 'up_to_date' }`, nothing written, nothing saved.
2. Clashes → 409 `WORK_UPDATE_HAS_CLASHES { clashes[], sessionId? }`; the web opens the F14g resolver (accepting there does **not** open Publish), the CLI points at `od project resolve <id> status`.
3. Under the repo lock: own head re-read (moved → `HISTORY_REF_MOVED`); a live run of this user → `WORK_LINE_BUSY { reason: 'run' }`; new head = the team head when `ahead === 0` (**fast-forward, no new version**), else the same two-parent `chore: combine with team version` version Publish writes (`writeCombineCommit`, shared). Any unsaved work-tree edit (`compareToWorking` against the own head) on a path the update changes → 409 `WORK_LINE_BUSY { reason: 'unsaved', paths[] }` before any version is written or the ref moves — the same check (`assertWorkTreeFree`) and code Publish's auto-combine uses. Then CAS `update-ref` on the own line and the `diff-tree` of old → new tree written into the clone work tree through `materialize-tree.ts` (the writer the resolver and Publish's combine already share; never `checkout`/`read-tree -u`).
4. After the lock: `history-changed`, `work-changed`, then `ownLine.push(trigger:'manual')` under its own `push` lease; a failure is a diagnostic (`pushed: false`) — the next own-line save carries it. The team version is never touched.

UI: "Update from team" (ghost primary) in the own-line strip while the current own line needs a combine — `ahead > 0 && behind > 0` — and no resolution is open (`canUpdateFromTeam`); for `ahead === 0` it appears only when the automatic update below failed (`autoUpdate.reason === 'failed'`). CLI: `od project update-from-team <id> [--json]` (not `od project work update <id>`, which would be ambiguous with `od project work <id>`).

**Decision (D9, revised 2026-10-29) — automatic team sync for a line with nothing of its own.** Live acceptance on 2026-10-28/29 showed the first version of D9 (the web calling `POST /work/update` once per open) was not enough: right after "Publish now" the author's own strip said "team moved 1 versions" (their own merge commit), and members' lines stayed behind until someone clicked the button. The daemon now owns the rule:

- **The rule.** An own line whose head is a strict ancestor of the team head the requester's clone already fetched (`ahead === 0 && behind > 0`) is fast-forwarded to the team head — CAS `update-ref` under the repo lock, the changed files written into the clone work tree through `materialize-tree.ts`, **no new version** — unless the work tree is not free: a live run of this user (`reason: 'run'`) or unsaved edits on a path the move changes (`reason: 'unsaved'`, `paths[]`), the same checks Update from team and Publish's combine use (`workTreeHold` in `services/gitlab/publish.ts`). A line with versions of its own (`ahead > 0`) is never touched here: a combine creates a version and can surface clashes, so it waits for the button. The local half is `fastForwardOwnLine`; it fetches nothing and holds no lease.
- **After a merge (`publish`).** Once `mergeWithPrecondition` succeeds and the post-merge fetch ran, the requester's own head is an ancestor of the new team head, so `followTeamAfterMerge` moves the own line to it and saves it to the team space with the **same** `publish` lease (`pushWithToken`, `retry: null`, one lease per request as before). The author never sees "team moved" because of their own merge. Best effort: a held or failed move is logged and left to the next `/work` read; the merge result is unaffected.
- **On every `/work` read (`work.list`).** After the switcher's throttled fetch and before the lines are counted, `publish.autoSyncFromTeam` runs the rule for the current own line (only when that line already exists locally — a read never creates one). `/work` is the one path that runs on project open (and on the 30 s poll and SSE refresh), so a held move clears by itself on a later read once the run finished or the edits were saved. On a move: `history`'s `onVersion`, `work-changed` (an open UI re-reads `/work` and the files), then `ownLine.push(trigger:'manual')` under its own `push` lease — **only if the own line already exists on GitLab** (`refs/remotes/origin/<own>`); a viewer who never saved (a Reporter) keeps the move local, so a read never records a push failure. `GET /work` is therefore no longer write-free: it may move the requester's own line in their own clone, and nothing else.
- **Held back.** `WorkLine.autoUpdate: { reason: 'run' | 'unsaved' | 'failed', paths[] } | null` on the current own line (contracts `WorkAutoUpdateHold`). The strip appends `teamWork.autoUpdateWaitsForRun` / `teamWork.autoUpdateWaitsForSave` (19 locales) to "team moved N versions"; `od project work` prints the same reason. `failed` (an unexpected error) brings the "Update from team" button back as the way out (`od project update-from-team`).
- The web no longer calls `POST /work/update` on open (`autoUpdateOnOpen` removed); the button is the manual combine.
- Red specs: `apps/daemon/tests/gitlab/work-auto-sync.test.ts` (T-auto-a merge → author in sync; T-auto-b open with ahead 0 → fast-forwarded; T-auto-c ahead > 0 → untouched; T-auto-d running task → held `run`, next read moves; T-auto-e unsaved → held `unsaved` with paths), `apps/daemon/tests/gitlab/cli-auto-update.test.ts`, `apps/web/tests/history/ProjectVersionBanner.test.tsx`, `apps/web/tests/team-work/work-switcher.test.ts`.

### 4.5 Who may write — own lines in a project someone else created (decided 2026-10-29)

Found live: member B opened creator A's GitLab team project and got the CAS single-writer treatment — the "shared project created by A — you can view and comment" banner, chat/composer and editing disabled, "Update from team" hidden — while the daemon already accepted B's `POST /work/update`. UI and server disagreed.

**Decision (product owner).** In a GitLab-backed **team** project every active member of the bound workspace with GitLab **Developer (30) or higher** on the backing repository works on **their own line** in a project someone else created: chat with the agent / start runs, manual file edits, uploads, Update from team, Publish to team (merge request + approval). Writes land only in the requester's own clone/line (`resolveProjectDir({ actor })`, F14c I6); the team version (`main`) changes only through the approved merge request. Non-GitLab team shares keep creator-only writes (everyone else views and comments).

Rule as implemented (`apps/daemon/src/collab/gitlab-own-line-authority.ts`):

| Capability (`projectMutationScope`) | GitLab team project | Non-GitLab team share |
|---|---|---|
| `writeFiles` → **own-line** (files, upload, tabs, chat/runs, conversations, history restore, `/work/*`, publish, push, branches, clash resolution) | active member of the bound workspace **and** GitLab Developer+ on the repository — for the creator too; the creator check never stands in for it | creator only |
| `rename` (incl. `PATCH /api/projects/:id` metadata such as design-system / scenario binding), `delete`, `duplicate` → **project** | creator only (unchanged) | creator only |
| Repository visibility (`PUT …/gitlab/visibility`) | creator only (`enforceProjectLevelMutation` → `rename`), then GitLab decides Maintainer on the creator's token | n/a |
| Repository transfer (`POST …/gitlab/transfer`) | creator or workspace owner/admin (`authorizeRelocation`, unchanged) | n/a |
| `comment` | every active member (unchanged) | every active member |

- The durable gate (`enforceLocalProjectDataPlaneRequest`) passes a non-creator only for own-line capabilities and only once the repository is ready (`isGitLabOwnLineProject`: `projectId > 0`, scaffold `ready`). The Developer floor is the repository authority step in `server.ts` (`gitLabOwnLineFloorApplies` + `gitLabOwnLineAccess`): `GET /projects/:id/members/all/:userId` on the requester's lease, cached per (user, project) for 30 s — a demotion is honoured within 30 s, a lookup failure is never cached and answers 503. Existing-repository associations keep their own `repositoryAssociation.authority(…, 30)`; a design system's hidden project keeps the design-system gates.
- `GET /api/projects/:id/collab/status` answers `ownLineWriter: true` for such a caller (`CollabSyncStatusResponse.ownLineWriter`). The web drives every write gate from it (`useProjectCollab`): `viewerOnly` false, `writerAuthority` `allowed`, `isSharedNonOwner` false (no read-only banner, no default-collapsed chat), no CAS auto-pull (Update from team is the explicit path). Reporters and non-GitLab shares get no field and keep the read-only view. Viewing a teammate's line, the team version or a past version stays read-only through `viewingLine` / `viewingVersion` (§5) — independent of this grant.
- Red specs: `apps/daemon/tests/auth/gitlab-own-line-member.test.ts` (production daemon + native Hub + fake GitLab: Developer B writes into its own clone, opens a conversation, is refused rename/visibility/delete; Reporter B gets no grant and 403 on writes), `apps/daemon/tests/collab/project-request-authority-gitlab.test.ts`, `apps/daemon/tests/collab/gitlab-own-line-authority.test.ts`, `apps/web/tests/collab/own-line-writer-follows-daemon.test.tsx`.

---

## 5. Read-only viewing of a teammate ref

Selecting **Team version** or a teammate line sets `viewingVersion = { version: line.head, path }` (`FileWorkspace.tsx:1437`) plus a new `viewingLine: WorkLine | null`. Everything F13e already does for a pinned version applies unchanged: raw base `/api/projects/:id/history/<head>/raw/` (`file-viewer-render-mode.ts:90 historyVersionId`), edit/inspect/tweaks/palette/draw forced off, comment composer hidden except as §5.1 says, `FileActions` rename/delete/drag disabled, `writeProjectTextFileDetailed` refused, `?version=` in the URL (`FileWorkspace.tsx:1599`) plus `&line=<slug|team|@user/slug>` so reload restores the line, and the composer hint. Chat send clears `viewingVersion` first (F13e §5) — and therefore also `viewingLine`: a run always targets the requester's own line (F14d §4.3).

### 5.1 Comments while viewing

Comment *reading* stays on (F13e §5); the list is fetched with `?ref=<line short ref>`. Comment *creation* is allowed on a teammate line — that is the point of comments-by-ref — and is the one write the read-only view keeps: `POST …/comments { ref }` writes only the comments table, never the tree. Everything else is refused.

### 5.1a Comments follow the page, not the line (decided 2026-10-30; supersedes the "shown only there" half of K5 and the `body.ref` half of D7)

Found live (2026-10-28/29): A commented on `index.html` on A's line, B on `create.html` on B's line; the API returned both with their `ref`, but the read-only views (Team version, a teammate's line — `ProjectVersionViewer` with a scoped preview base) had no comment panel at all, and in the own view nothing said which line a comment came from. Reviewers could not read or leave comments where they looked.

- **Where the comment lives.** A comment left from a read-only view is stored on the reviewer's **own** line (`ref` = the requester's current line, resolved server-side by `currentRefFor`; a client-sent `ref` is ignored in that case — the reviewer cannot write the line they look at) and records what they were looking at: `viewedRef` (the viewed line's short ref, same grammar as `ref`) and `viewedVersion` (the opaque version token the viewer showed). Both columns (`preview_comments.viewed_ref`, `viewed_version`) are written once on create, kept by edits, carried by the relay (`previewCommentToNativeHub` / `mergeSyncedPreviewComment`); the hub stores the comment body verbatim, so it needs no migration. A comment left on one's own work has neither field.
- **Which line a comment is about.** `COALESCE(viewedRef, ref)`. `GET …/comments?ref=<line>` returns the comments **about** that line (so `?ref=main` lists every review of the team version, whoever left it); no `?ref=` lists every line, unchanged.
- **Read-only viewer.** `ProjectVersionViewer` shows the page's comments from every line (Open / Resolved tabs) and, for any caller the daemon gives comment standing, a **Comment** mode. Picking reuses the in-frame selection bridge injected into the same scoped srcDoc (`buildSrcdoc({ selectionBridge: true })`), so the anchor is the page's own `data-od-id` selector, independent of the `<base>` that resolves subresources. Messages are accepted only from that frame's window.
- **Line badge + filter (every view).** Each comment shows "Team version" / "<name>'s work" / "Your work" (`· <slug>` for a non-main line), titled with the raw line and, for a review, "Left on <own line> while viewing <line>". The panel filter is **All lines** (default) / **This line** (the line being looked at) / **Team version**. Labels and filtering live in `apps/web/src/components/comment-lines.ts` (pure; names come from the `/work` listing, else the ref's user name).
- **Resolve / reopen is collaboration.** `PATCH …/comments/:id { status: 'resolved' | 'open' }` is allowed for any identified caller who passed the comment workspace gate (every active member of a team share — a Reporter included, since comment standing does not depend on GitLab access); the send-to-agent statuses (`attached`, `applying`, …), edits and deletes stay author / project-owner only.
- **CLI.** `od project comments <id> [--line <ref>] [--file <path>] [--status <s>] [--json]` = `od comment list`; human output prints the line column as `<about>` or `<about> (from <own line>)`.

Tests: `apps/daemon/tests/comments/preview-comments-viewed-line.test.ts`, `apps/daemon/tests/cli/comments.test.ts`, `apps/web/tests/components/comment-lines.test.ts`, `apps/web/tests/history/ProjectVersionViewer.comments.test.tsx`, `apps/web/tests/components/comment-side-panel-lines.test.tsx`.

### 5.2 Write routes that must 403 `GITLAB_BRANCH_NOT_OWNED` when `ref`/`fromRef`/target is not the requester's own line

Server-side, independent of UI state (K1). Routes that carry a ref: `POST /api/projects/:id/gitlab/push { ref }` (`routes/project/gitlab-publish.ts:129`, already gated), `POST /api/projects/:id/gitlab/branches` (`:165`, creates only own), `POST /api/projects/:id/publish[/preflight]` (`:184`, `:198`, own line only), `POST /api/projects/:id/work/copy-page` (target is always own; `fromRef` is read-only source — K4), `POST /api/projects/:id/history/:versionId/restore` (`routes/project/history.ts:265`) — for GitLab projects `restore` resolves the target through `guardWritable` and therefore commits on the own line; a `versionId` from a teammate's line is a legal *source* (same as copy-page), so restore is not refused, it just lands on the own line. Routes without a ref write to the requester's clone by construction (`resolveProjectDir({ actor })`, F14c §5): `POST /api/projects/:id/files` (`routes/project/index.ts:7702`), `POST …/files/rename` (`:7974`), `DELETE …/files/:name` (`:8035`), `POST/DELETE …/folders` (`:6698`, `:6733`), `POST …/files/*/versions` (`:7451`), `…/versions/:vid/restore` (`:7548`), `POST /api/projects/:id/duplicate` (`:4639`), `POST /api/chat` (`routes/runs.ts:3719`). None of them can address another user's line, so "viewing Mei's work" is purely a client-side pin and a teammate's clone is unreachable from any request (F14c I6). The red spec T-ro-b drives every listed route with `x-od-viewing-ref: od/<other>/main` and a body `ref` of that value where the route accepts one, and asserts the write either 403s (ref-bearing routes) or lands on the requester's own line (ref-less routes) with the teammate's `refs/remotes/origin/od/<other>/main` sha unchanged.

---

## 6. Web — J3 switcher (`ProjectVersionBanner` evolves into `WorkSwitcher`)

`ProjectVersionBanner.tsx` (39 lines, `apps/web/src/components/ProjectVersionBanner.tsx:20`) keeps its slot in `FileWorkspace` (`:4893`) and its F13e props; it gains `work: ProjectWorkResponse | null`, `viewingLine`, `onSelectLine`, `onCompareWithMine`, `onCopyPages`. Pure state in `runtime/team-work/work-switcher.ts` (`switcherState(work, viewingLine, status)` → one of the states below; the component only draws). When `work === null` (single-user / non-GitLab / scaffold pending) the banner renders exactly as today (K8).

```
A · own line, in sync, nothing pending                                              (strip collapsed to a pill; no banner)
┌ [ Your work ▾ ]  ● in sync with team                                        [Publish to team] [Open published page ↗] ┐

B · own line ahead / behind
┌ [ Your work ▾ ]  ● 3 versions not yet published · team moved 2 versions       [Publish to team] [Open published page ↗] ┐

C · dropdown open
│  ▾  ✓ Your work              12 versions · updated 14:32                                                          │
│       Team version            updated yesterday by Mei                            [Open published page ↗]         │
│     ─ Teammates ─────────────────────────────────────────                                                          │
│       Mei's work              ● Mei is editing now · in review (0 of 1 approvals)                                  │
│       Chen's work             updated Sep 9 · published ✓                                                          │
│     ─────────────────────────────────────────────────────                                                          │
│       Compare two versions…     Start a new work line…                                                             │

D · viewing Team version
  ⓘ Viewing the team version · updated yesterday by Mei · read-only   [Back to your work] [Compare with your work] [Copy pages from here…]

E · viewing a teammate line (someone editing)
  ⓘ Viewing Mei's work · updated 10:05 · ● Mei is editing now · read-only   [Back to your work] [Compare with your work] [Copy pages from here…]

F · viewing a teammate line that was published
  ⓘ Viewing Chen's work · published to team Sep 9 · read-only          [Back to your work] [Compare with your work] [Copy pages from here…]

G · presence stale (hub relay down)                    dots greyed; tooltip "Who's here may be out of date"
H · copy confirm (needsAcknowledgement)
┌ Copy pages from Mei's work? ──────────────────────────────────────────┐
│ Mei is still working on this. The pages you copy are the state right  │
│ now; Mei's later changes won't follow.                                │
│   ☑ pricing.html   ☑ index.html   ☐ hero.svg (identical)               │
│                                        [Cancel] [Copy 2 pages anyway]  │
└──────────────────────────────────────────────────────────────────────┘
I · copy done          toast "2 pages copied to your work" · history row "Copied from Mei's work"
```

- **Presence badges**: `WorkPresenceMember.mode` → dot colour (viewing neutral, editing accent, running spinner) and the sentence `● Mei is editing now`; rendered by `PresenceBar`'s member chip (`apps/web/src/collab/PresenceBar.tsx`) reused inside the row. The heartbeat body (`collab/useProjectCollab.ts:121` `presenceFilePath`, `:122 presenceActivity`) gains `presenceRef` + `presenceMode`; `ProjectView.tsx:2456` derives `mode` from `streaming ? 'running' : editMode ? 'editing' : 'viewing'` and `ref` from `viewingLine?.ref ?? ownLineRef`. Interval stays `DEFAULT_HEARTBEAT_MS` (`collab/collab-client.ts:74`, 10 s); the hub TTL 30 s sweep does the rest (K7).
- **Compare with your work**: opens `VersionCompareView` (`FileWorkspace.tsx:4440`) with `from = viewingLine.head.versionId`, `to = work.mine[isCurrent].head.versionId` (F13e §6.4 props `{ projectId, from, to, initialPath }` unchanged). "Compare two versions…" in the dropdown opens the F13e A/B picker across lines.
- **Copy pages from here…**: `CopyPagesSheet.tsx` (+ `.module.css`, pure `runtime/team-work/copy-pages-state.ts`) — lists the files of `compare?from=<mineHead>&to=<viewingHead>` (F13e route, `routes/project/history.ts:158`) with status, pre-checks changed/added, greys `identical`; first `POST copy-page` without `acknowledgePresence`; `needsAcknowledgement` → state H; success → state I. `expectedOwnHead` is sent so a run landing mid-sheet yields `HISTORY_REF_MOVED` → "Your work changed while this was open — checking again…" (F14d state 11 copy).
- **Published tag**: `ProjectHistoryPanel` rows (`apps/web/src/components/ProjectHistoryPanel.tsx:290`) whose `versionId` is an ancestor of `work.team.head` (the daemon adds `mergedInto` to `ProjectVersionSummary` for GitLab repos, computed in `summaryFor` from a cached team-head ancestor set) carry `Published`; the teammate row in the switcher shows `published ✓` when `mergedInto` is set on the line.
- **Live**: subscribe to `work-changed`, `gitlab-sync-changed`, `review-changed`, `presence-changed`, `history-changed` (`providers/project-events.ts` pattern) → refetch `/work`; 30 s poll while the dropdown or a teammate view is open.
- `PublishSheet` (`apps/web/src/components/PublishSheet.tsx`) and `RunSyncChip` are untouched; `ProjectHistoryPanel` header already reads `History · Your work` (`:291`).
- **Review status (added 2026-10-29, F14f §5.3)**: the strip carries `ReviewStatusPill` for the own line with a review (*In review N/M* · *Approved, ready to publish* · *Changes requested* · *Team version updated*; click → review page), and the menu row of the own line gets **View review** like a teammate's line in review. Both are pure (`runtime/team-work/review-pill.ts`) and follow the same `/work` refresh, so they move live on `review-changed`. Re-submitting an open review happens only on the review page (*Update from your work*); the Publish sheet then shows status + View review.

---

## 7. CLI (`apps/daemon/src/cli.ts:7737 runProject`; dispatch table `:7900-7920`; team verbs in `runProjectTeamVerb` `:7511`)

```
od project work <id> [--json]                              # GET /work; human: "Team version · updated yesterday by Mei / Your work (current) · 12 versions · 3 not yet published / Mei's work · editing now · in review 0 of 1 / Chen's work · published Sep 9"
od project view <id> <team|@<user>[/<slug>]|<slug>> [--path <file>] [--json]
                                                           # resolves the line via /work, prints the raw URL `${base}/api/projects/<id>/history/<head>/raw/<path>` (entry file when --path absent); --json prints { line, rawUrl, head }
od project copy-page <id> --from <team|@<user>[/<slug>]> <path...> [--yes] [--json]
                                                           # POST copy-page; without --yes and with needsAcknowledgement prints who is working there and exits 2 on a non-TTY (F13e restore pattern)
od project history <id> --line <team|@<user>[/<slug>]|<slug>> …   # adds ?ref= to the F13e verb (runProjectHistoryVerb :7626)
od project update-from-team <id> [--json]                  # §4.4: POST /work/update; clashes exit 6 and name `od project resolve <id> status`
```

`@<user>` and `team` are resolved client-side from `/work` (`owner.displayName` / gitlab username) so a ref never appears on argv or in output; `--json` echoes DTOs verbatim (which do contain `ref`, as the contracts do). Human output passes `TEAM_WORK_VOCABULARY_RE`. Exit codes: 0 ok, 2 confirmation needed, 3 `GITLAB_SCOPE_UPGRADE_REQUIRED`, 6 on 403/404/409.

---

## 8. i18n (`apps/web/src/i18n/types.ts` first, then all 19 locales)

`teamWork.*` additions (~30): `yourWork`, `teamVersion`, `someonesWork {name}`, `teammates`, `inSync`, `aheadOfTeam {n}`, `teamMoved {n}`, `updatedBy {when,name}`, `editingNow {name}`, `runningNow {name}`, `viewingNow {name}`, `viewingLine {name}`, `viewingTeam`, `readOnly`, `backToYourWork`, `compareWithYourWork`, `copyPagesFromHere`, `copySheetTitle {name}`, `copyStillWorking {name}`, `copyAnyway {n}`, `copyDone {n}`, `copiedFrom {name}`, `identical`, `published`, `publishedOn {when}`, `presenceStale`, `startNewLine`, `compareTwoVersions`, `lineChangedMeanwhile`, `inReview {current,required}`. Existing `projectHistory.*` keys stay. Every value is checked by `checkProjectHistoryVocabulary` (`scripts/guard.ts:2030` already matches the `teamWork.` prefix).

---

## 9. Fake hub / fake GitLab extensions

- Fake hub (`e2e/lib/collab-hub-core/hub.ts`): presence heartbeat stores `ref`/`mode` and lists them; `presence-changed` emitted on line change; `advancePresenceClock(ms)` helper so T-presence-c can expire a lease without sleeping; comments accept and filter `ref`; migration 0013 applied by the real hub code path.
- Fake GitLab (`e2e/lib/collab-hub-core/fake-gitlab.ts:93`, daemon `tests/gitlab/fake-gitlab-server.ts`): `mergeInto(project, 'main', 'od/<id>-<user>/main')` helper that performs a real merge commit in the bare repo so `mergedInto` and `published ✓` can be asserted without the F14f review flow; `pushLog` (`:55`) and `requestLog` (`:56`) unchanged.
- Helper `withTwoMembers(hub, gitlab)` → users A (Maintainer) and B (Developer) each with a scaffolded project view (`withScaffoldedProject`, F14d §10) and one own-line version each.

---

## 10. Red specs (red at `b2c41bb705`)

| ID | File | Assertion |
|---|---|---|
| **T-work-a** | `tests/gitlab/work.test.ts` | after A and B each commit one version and A fetches: `/work` for A has `team`, `mine[0].isCurrent`, `teammates[0].owner.displayName === 'B'`, `head.actor.kind:'user'`, `aheadOfTeam/behindTeam` match `rev-list`; `presence` grouped by `ref`; no response field contains a host path, token, or `RUNTIME_DATA_DIR` |
| **T-work-b** | same | fake `mergeInto(main, B's line)` → B's line `mergedInto.versionId === teamHead`, A's history rows reachable from team carry `mergedInto`; unrelated line `null` |
| **T-work-c** | same | two `/work` calls 5 s apart → one fetch in `requestLog`, second `throttled:true`; `POST /gitlab/fetch { force:true }` still fetches; `GET /files`, `/raw`, `/history/:v/raw` in between → zero `requestLog` entries (F14c I8 stays) |
| **T-work-d** | same | single-user → 409; non-GitLab → 404; no actor → 200 with `mine: []`; `ref=od/<other>/x` on `history?ref=` → 200 read-only listing; `ref=../x` → 400 `GITLAB_REF_INVALID`, zero spawns |
| **T-ro-a** | `tests/gitlab/read-only-teammate.test.ts` | `GET /history?ref=<B's line>` for A → `readOnly:true`, versions listed, `remote.branch` still A's own; `GET /history/<B head>/raw/index.html` serves B's bytes from A's clone; A's `users/A/clones/p.git` is the only git dir touched (`calls[]` cwd/gitDir), `users/B/` untouched (`fs.watch` zero events) |
| **T-ro-b** | same | §5.2 table: every ref-bearing write with B's ref → 403 `GITLAB_BRANCH_NOT_OWNED` (or 400) with zero pushes; every ref-less write from A while `x-od-viewing-ref` names B's line lands on `refs/heads/od/<A>/main`; `for-each-ref refs/remotes/origin/od/<B>/main` unchanged before/after |
| **T-ro-c** | same | `POST /history/<B head>/restore` for A → commit on A's line with `OD-Restore-Of: <B head>`; B's line unchanged; `HISTORY_REPO_READ_ONLY` only for imported repos (F13e behaviour preserved) |
| **T-copy-a** | `tests/gitlab/copy-page.test.ts` | copy two pages + one identical from B's line → one commit on A's line, `OD-Kind: revert`, `OD-Restore-Of`, `OD-Restore-From-Work: main`, `copied.length===2`, `skipped[0].reason==='identical'`; sibling `.artifact.json` copied; `.gitlab-ci.yml`/reserved path → `skipped:'reserved'`; push in `pushLog` targets A's ref only; `history-changed{kind:'revert'}` + `work-changed` emitted |
| **T-copy-b** | same | `fromRef` = own current line → 400; unknown ref → 404 `HISTORY_VERSION_NOT_FOUND`; stale `expectedOwnHead` → 409 `HISTORY_REF_MOVED` before any write; active run → 409 `WORK_LINE_BUSY`; push failure (`failNext('unavailable')`) → 200 + `team_sync_failed` diagnostic, commit present |
| **T-copy-c** | same | B present on the source line with `mode:'editing'` → first call `needsAcknowledgement:true`, tree unchanged; `acknowledgePresence:true` → proceeds; B `mode:'viewing'` → no acknowledgement needed; hub relay down → proceeds without acknowledgement (K2) |
| **T-presence-a** | `tests/collab/presence-ref.test.ts` | heartbeat with `ref`/`mode` forwarded to the fake hub verbatim; invalid ref → stored `null`; unknown mode dropped; `GET /presence` echoes both; a heartbeat that only changes `ref` yields `presence-changed` |
| **T-presence-b** | same | every `/work`, `copy-page`, `history?ref=`, publish route succeeds identically whether the roster is empty, has three editors on every line, or the hub is unreachable (`presenceStale:true`); no route returns a presence-derived error code |
| **T-presence-c** | hub `tools/od-hub/tests/presence-ref.test.ts` + daemon | lease with `ref` expires after `ttlMs` on the next access; `list()` reports `changed:true` once; roster map released; `evictMember` clears line presence |
| **T-comments-a** | hub `tools/od-hub/tests/comments-ref.test.ts` | migration 0013 idempotent; `pushComment { ref }` stored; `pullComments?ref=` returns only matching rows, `ref` absent returns `NULL` rows (legacy) |
| **T-comments-b** | `tests/comments/preview-comments-ref.test.ts` | `POST …/comments` while viewing B's line stores `ref` = B's short ref; `GET …/comments?ref=<own>` excludes it; relay outbox payload carries `ref`; single-user comment has `ref: null` and lists as before |
| **T-cli-a** | `tests/gitlab/cli-work.test.ts` | `od project work --json` equals the route body; `od project view <id> team` prints one URL ending in `/history/<team head>/raw/index.html`; `copy-page --from @B pricing.html` without `--yes` under `needsAcknowledgement` → exit 2, tree unchanged; with `--yes` → exit 0 |
| **T-cli-b** | same | human output of `work`, `view`, `copy-page`, `history --line` passes `TEAM_WORK_VOCABULARY_RE` and contains no 40-hex token |
| **W-switcher** | `apps/web/tests/team-work/work-switcher.test.ts` | `switcherState` table for states A–I; `work:null` → F13e banner props unchanged (snapshot equals pre-F14e render) |
| **W-banner-a** | `apps/web/tests/history/ProjectVersionBanner.test.tsx` (extend) | selecting a teammate line sets `viewingVersion` to its head and hides edit/inspect/tweaks/palette/draw + composer, keeps comment reading (`FileViewer.viewing-version.test.tsx` pattern); "Back to your work" clears both; URL carries `version` + `line`; chat send clears the pin first |
| **W-copy** | `apps/web/tests/team-work/copy-pages-state.test.ts` | pre-check rule, identical greyed, `needsAcknowledgement` → confirm state, `HISTORY_REF_MOVED` → re-preflight once |
| **W-presence** | `apps/web/tests/team-work/presence-badge.test.tsx` | mode → dot/sentence mapping; `presenceStale` greys and titles; heartbeat body includes `ref`/`mode` derived from `streaming`/`editMode`/`viewingLine` |
| **W-vocab** | `apps/web/tests/history/vocabulary.test.ts` (extend) | every new `teamWork.*` value in 19 locales fails `TEAM_WORK_VOCABULARY_RE`; rendered switcher/sheet/dialog output contains no `/^[0-9a-f]{7,40}$/` and no `od/` token |
| **E-work** | `e2e/tests/gitlab/work-switcher.test.ts` (fake hub + fake GitLab, `createSmokeSuite`, two users A/B) | A runs (mock CLI) → B's `/work` shows A's line after ≤ 30 s or on `gitlab-sync-changed`; B views A's line: `GET /history/<A head>/raw/<page>` bytes equal A's `/raw/<page>`; B `POST /files` while viewing → lands on B's line; B `POST /gitlab/push { ref: A's }` → 403; A heartbeats `mode:'editing'` on own line → B's `/work` shows presence; B `copy-page --from @A` → `needsAcknowledgement`, then success; A's line sha unchanged throughout; B's comment on A's line invisible on B's own line |
| **E-sweep** | same file | A stops heartbeating; after the hub TTL (`advancePresenceClock`) B's `/work` presence for A's line is empty; no route errored meanwhile |
| **T-guard** | `pnpm guard` | vocabulary check green over new keys; `/api/v4` still only in `gitlab-api.ts`; G1 git seam green (`work.ts` calls `GitTool.run` only) |

Gates: `pnpm guard`, `pnpm typecheck`, `pnpm --filter @open-design/daemon test`, `pnpm --filter @open-design/contracts test`, `pnpm --filter @open-design/web test`, `pnpm --filter @open-design/od-hub test`, e2e `gitlab` set.

---

## 11. Implementation order

1. Contracts: `api/team-work.ts`, `ProjectEvent += 'work-changed'`, presence `ref`/`mode`, comments `ref` (+ contract test).
2. Hub: migration 0013, presence-service `ref`/`mode` + changed-on-switch, comments `ref` write/filter; T-presence-c, T-comments-a.
3. Daemon presence route + tracker passthrough; `preview_comments.ref` + list filter + outbox; T-presence-a, T-comments-b.
4. `services/gitlab/work.ts` (`list`, `mergedInto`, presence grouping, throttled fetch) + `HistoryReadOptions.ref` in `readableRepo`; T-work-a/b/c/d, T-ro-a.
5. `copyPages` on F13e restore primitives + own-line commit + push; T-copy-a/b/c; T-ro-b/c sweep of §5.2.
6. Routes `work.ts` + SSE `work-changed`; T-presence-b.
7. CLI `work`, `view`, `copy-page`, `history --line`; T-cli-a/b.
8. Web: pure `work-switcher.ts`, `copy-pages-state.ts`; banner evolution; `CopyPagesSheet`; heartbeat `ref`/`mode`; `Published` tag; i18n across 19 locales; W-*.
9. Fake hub/GitLab helpers; E-work, E-sweep.
10. Docs: parent §4.2 row for `copy-page` updated to the shipped body shape (`paths[]`), `docs/deployment/multi-user.md` one paragraph on soft-lock presence and the 30 s staleness window; root AGENTS.md Capability-exposure bullet gains `od project work|view|copy-page`.

---

## 12. Out of scope

Review actions — approve / request changes / merge / the J5 review screen and the live `WorkReviewState` from GitLab (F14f; F14e shows only what the daemon already cached from publish); clash resolution, combining a teammate's line into yours, any three-way merge (F14g — copy-page is whole-file, never a merge); switching the own *current* line (`currentRef`) between multiple own lines and "Start a new work line…" wiring beyond the existing `POST /gitlab/branches`; hard locks, realtime co-editing, cursors; MR discussions mirrored as comments; deleting or renaming teammate lines; per-hunk attribution; Pages inside the viewer; webhook-driven fetch (fetch stays pull-based at ≤ 1/30 s per clone); design systems in GitLab (F14h).

---

## 13. Decisions

| # | Point | Resolution |
|---|---|---|
| **D1** | Presence as lock | Soft only (user decision): badge + `needsAcknowledgement` on copy-page; no route ever fails on presence; hub outage degrades to `presenceStale`. |
| **D2** | Where teammate reads come from | Always the requester's own clone (`refs/remotes/origin/*`); F14c I6 makes another user's clone unreachable, so no new read route and no cross-user path math. |
| **D3** | `/work` vs `/gitlab/branches` | `/work` is the UI/CLI DTO (presence, review cache, `mergedInto`, throttled fetch); `/gitlab/branches` stays local-only for F14d tests and `od project branches`. Not merged to avoid changing F14d's no-network invariant. |
| **D4** | `mergedInto` cost | `merge-base --is-ancestor` per line head (≤ teammates + own lines, all local); per-row `Published` in the history panel uses one cached ancestor set of `team.head` per list call, not one git call per row. |
| **D5** | Copy-page commit kind | Reuses F13e `revert` with `OD-Restore-Of/Path` so the F13e timeline, `restoredFrom` DTO and undo (`previousVersionId`) work unchanged; `OD-Restore-From-Work` names the source line for the "Copied from Mei's work" row. |
| **D6** | Restore from a teammate version | Allowed as a source (it is read-only data in the requester's clone); the resulting version always lands on the own line via `guardWritable`. Refusing it would only push users to copy-page for the same effect. |
| **D7** | Comments on a read-only line | The one permitted write while viewing: comments are `(project, ref)` data, not tree data, and reviewing a teammate's work is what they exist for. |
| **D8** | Heartbeat body | Extended in place (`ref`, `mode`) rather than a new presence route; interval unchanged at 10 s; TTL sweep unchanged at 30 s. |
| **D9** | Automatic team sync (revised 2026-10-29) | An own line with nothing of its own (`ahead 0, behind > 0`) is fast-forwarded by the daemon after Publish now's merge and on every `GET /work` read, unless a run of the user is live or unsaved edits sit on a changed page (reported as `WorkLine.autoUpdate`); `ahead > 0` waits for the button (§4.4). |
| **D10** | Who writes a GitLab team project | Every active workspace member with GitLab Developer+ writes their own line (product decision 2026-10-29, §4.5); project-level changes (rename/metadata, delete, duplicate, visibility) stay with the creator, transfer with creator or workspace admin. The daemon's `/collab/status` `ownLineWriter` is the web's only source for that grant. |
| **R1** | Residual | A teammate's line can be up to 30 s stale in the switcher; publish/preflight force their own fetch (F14d R2) so nothing sent is stale. |
| **R2** | Residual | Presence is per hub roster; a member on a daemon whose relay is down appears absent everywhere — accepted because presence never gates anything (K2). |
