# F14f — Review, approve and publish inside Design Loom (+ CLI)

Lightweight slice (parent §7 risk rule: no new credential path, no isolation change; the only merge authority F14f exercises is the F14d `mergeWithPrecondition` choke point, called with the *requester's* leased token exactly as publish already does). One synthesis, one implementation, one review.

Anchors verified at `a2634b1236`; paths are `apps/daemon/src/` unless stated. Parent: `docs/deployment/self-hosted-hub/f14-gitlab-native-projects.md` (§4.2 review/approve/merge rows, §5.0 vocabulary, §5.5 J5, §6 `od project review|merge`, §7 F14f row, §10 D5/D8/D18/D19). Landed bases: `slices/F13e-project-version-history.md` (`compare` API + `VersionCompareView`), `slices/F14d-scaffold-push-publish.md` (publish service, MR open/update, `merge-tree` preflight, `mergeWithPrecondition`, approvals counting, fail-closed policy), `slices/F14e-work-switcher-presence.md` (`/work`, `WorkReviewState`, `review-changed` refresh set, two-member harness). User decisions: **CE instance** (no approval-rules API; `…/approvals` exists and returns `approved_by[]`), merge policy per group `direct_merge | requires_approval` (F14b), review vocabulary (never sha/branch/MR in UI or CLI human text), every GitLab approve/note/merge call carries the **requester's** leased token.

---

## 1. Goal & invariants

A teammate whose group requires approval sends work for review (F14d, `PublishResult.kind:'in_review'`); a reviewer opens it *inside Design Loom*, sees the pages that were added / changed / removed rendered (before → after with changed-region highlight), approves or asks for changes, and — once the daemon's count is satisfied — publishes it as the team version. The author is told when that happens. GitLab stays the truth for who may merge; the daemon adds the CE-missing approval count and refuses what GitLab CE would allow but the product forbids (self-approval).

| # | Invariant | Enforced by | Red spec |
|---|---|---|---|
| **R1 UI is a hint, the server decides** | `canApprove` / `canMerge` in the review DTO drive which buttons render, but every `POST` re-derives the same predicates server-side from live GitLab facts and answers 403/409 regardless of what the client sent. A GitLab 403 on `/merge` or `/approve` surfaces verbatim as `GITLAB_FORBIDDEN` with no retry under another identity (F14d T4). | `services/gitlab/review.ts` `authorizeApprove` / `authorizeMerge`, routes in `routes/project/gitlab-review.ts` | T-rv-c, T-rv-d, T-rv-h |
| **R2 The author never counts and never approves** | `approvalsCount` (`services/gitlab/publish.ts:165`) already drops `mr.author.id`; F14f makes the refusal explicit: approve by the author is 403 `REVIEW_SELF_APPROVAL` *before* any GitLab call, and an author who approved through the GitLab UI still does not count (D8 residual). | `review.ts` `authorizeApprove`; shared `approvalsCount` moved to `review.ts` and imported by `publish.ts` | T-rv-a, T-rv-b |
| **R3 Merge goes through the F14d choke point only** | The review `merge` action calls the *same* `mergeWithPrecondition(token, retry:null, project, iid, policy, expectedHead)` (`publish.ts:245-257`): policy count ≥ required, `mr.sha` well-formed and equal to the head the reviewer just looked at, one `PUT …/merge` per request. No second merge path, no porcelain `merge`. `pnpm guard` gains "review merge choke point": `deps.api.merge(` appears only inside `mergeWithPrecondition`. | `publish.ts` exports `mergeWithPrecondition` through `PublishService`; guard check | T-rv-e, T-rv-f, G-rv |
| **R4 Requester's token, requester's authority** | Every review action leases with the requester's `RunActor` (`withGitLabToken(actor, { operation: 'approve' \| 'api' \| 'merge', projectId, ref })`, ops already in `token-lease.ts:17`). The daemon never approves or merges "on behalf of" anyone and holds no token between requests (D3). | `review.ts` — one lease per action | T-rv-g |
| **R5 Compare base is the merge base** | The change set and every per-file compare use `from = merge-base(team, line)` (`git-remote.ts:63 mergeBase`), never the team tip, so a team version that moved underneath does not show unrelated pages as changed (D18). Both ids are 40-hex version ids the F13e compare route already accepts (`routes/project/history.ts:160-169`). | `review.ts` `changeSet` | T-rv-i |
| **R6 Conflicts block merge, nothing else** | `conflicts: true` (from the F14d `mergeTree` on `ownHead × teamHead`, `publish.ts:108`) hides *Publish now* and answers 409 `GITLAB_MERGE_BLOCKED { reason:'conflicts', paths[] }`; approve / request-changes stay available. Resolution is F14g; this slice only points at it. | `review.ts` | T-rv-j |
| **R7 Vocabulary** | New `review.*` locale namespace and the CLI human output pass `TEAM_WORK_VOCABULARY_RE` (`scripts/guard.ts:2079`). UI says **Review / Approve / Ask for changes / Publish now / Team version / Mei's work**; "Open in GitLab ↗" is the single GitLab noun (D19). | guard `checkProjectHistoryVocabulary` (prefix list gains `review.`) | W-vocab |
| **R8 Notification is a message, not a second event bus** | "Your work was approved / published / needs changes" and "Mei sent work for review" arrive through the **existing** message center (`apps/web/src/components/MessageCenter.tsx`, 60 s poll at `:166`) over the daemon's Native Hub message route. The hub grows real targeted messages; the daemon only *reports* review events to the hub. Live in-project refresh keeps using `review-changed` on `/api/projects/:id/events` (`apps/web/src/providers/project-events.ts:275`). | hub `review-events` route + `messages` table; daemon `reportReviewEvent` | H-rv-a/b/c, W-notif |
| **R9 No behaviour change outside GitLab multi-user** | Single-user → 409 `GITLAB_NOT_AVAILABLE_IN_LOCAL_MODE`; non-GitLab → 404 `PROJECT_NOT_GITLAB` (same `gate()` as `routes/project/gitlab-publish.ts:78-88`). `direct_merge` groups never see a review page in the UI except through an old link (state *merged*). | route `gate()` reuse | T-rv-k |

---

## 2. Files

- **New** `services/gitlab/review.ts` (`createReviewService`): `get`, `list`, `approve`, `unapprove`, `requestChanges`, `merge`; owns `approvalsCount`, `authorizeApprove`, `authorizeMerge`, `changeSet`.
- **New** `routes/project/gitlab-review.ts` (`registerProjectGitLabReviewRoutes`), registered beside `registerProjectGitLabPublishRoutes` with the same `gate()` / `mutationGate()` / `sendGitLabError`.
- `services/gitlab/gitlab-api.ts:82-99` gains `unapprove`, `approve`, `createNote`, `listNotes`, `mergeRequests(state)`; `GitLabApprovals` (`:63`) widens `approved_by[].user` to `{ id, username, name }`.
- `services/gitlab/publish.ts`: `mergeWithPrecondition` exported on `PublishService`; `approvalsCount` imported from `review.ts`; `reviewFor` result feeds `work.ts:235 reviewFor` so the switcher's cached `WorkReviewState` stops being the `approvals:0, required:0` placeholder.
- `services/gitlab/work.ts:235`: `publish` for *teammate* lines too (today only `own && isCurrent`), read from `project_gitlab_sync.open_mr_iid` of that user + the review cache — this is what makes "in review · [View review]" appear on Mei's line for a reviewer.
- **New** `services/gitlab/review-events.ts`: `reportReviewEvent(actor, project, event)` → hub `POST /api/v1/collab/projects/:projectId/review-events` (best-effort, never fails the action; logged).
- `packages/contracts/src/api/project-review.ts` (new), `errors.ts` (`REVIEW_SELF_APPROVAL`, `REVIEW_NOT_FOUND`, `REVIEW_ALREADY_APPROVED`, `REVIEW_NOT_APPROVED_BY_YOU`), `project-gitlab.ts:157-164` `ProjectReviewChangedSsePayload` gains `reason`.
- Hub: `tools/od-hub/migrations/0014_review_messages.sql` (`messages` table), `tools/od-hub/src/server/review-events-service.ts`, `http.ts` message-center routes become real (`:2115-2127` stubs replaced), fake hub mirrors.
- Web: `apps/web/src/router.ts:52-64` project route gains `review?: number`; new `components/ReviewView.tsx` + `ReviewView.module.css` + pure `runtime/review/review-state.ts`; `ProjectVersionBanner.tsx:104` "in review" gains a *View review* action; `PublishSheet.tsx:151` "View review" link targets the in-app route first, GitLab second.
- CLI: `cli.ts:8176-8188` dispatch gains `review`, `approve`, `unapprove`, `request-changes`, `merge` → `runProjectReviewVerb`.
- Fake GitLab: `e2e/lib/collab-hub-core/fake-gitlab.ts:292-330` and `apps/daemon/tests/gitlab/fake-gitlab-server.ts` gain `unapprove`, `notes`, richer `approved_by`, `?state=` listing.

---

## 3. Review DTO — `GET /api/projects/:id/reviews[/:iid]`

`packages/contracts/src/api/project-review.ts`:

```ts
export interface ReviewApprover { gitlabId: number; username: string; displayName: string; approvedAt: string | null }
export interface ReviewChange {
  path: string; status: 'A' | 'M' | 'D' | 'R'; kind: 'page' | 'asset' | 'code';
  /** F13e compare handles; `from` is the merge base for M/R, null for A; `to` is the line head for A/M/R, null for D. */
  compare: { from: ProjectVersionId | null; to: ProjectVersionId | null };
  renamedFrom?: string;
}
export interface ProjectReview {
  iid: number;
  state: 'opened' | 'merged' | 'closed';
  title: string; note: string;
  author: ProjectVersionActor & { gitlabId: number };
  line: { title: string; slug: string };            // "Mei's work" / slug — the ref itself never ships
  mergeBase: ProjectVersionId; lineHead: ProjectVersionId; teamHead: ProjectVersionId;
  changes: ReviewChange[];                           // added / changed / removed / renamed vs mergeBase
  approvals: { required: number; policy: PublishMergePolicy; approvedBy: ReviewApprover[]; count: number; self: boolean; author: boolean };
  requestedChanges: Array<{ by: ReviewApprover; note: string; at: string }>;   // MR notes tagged `[design-loom:request-changes]`
  conflicts: { blocked: boolean; paths: string[] };
  canApprove: boolean; canUnapprove: boolean; canMerge: boolean;
  /** Why not, when false — the UI renders the sentence, never guesses. */
  mergeBlockedBy: null | 'approvals' | 'conflicts' | 'not-allowed' | 'moved' | 'merged';
  webUrl: string; pagesUrl: string | null; updatedAt: number;
}
export interface ProjectReviewList { reviews: Array<Pick<ProjectReview, 'iid' | 'state' | 'title' | 'author' | 'line' | 'approvals' | 'updatedAt' | 'webUrl'>> }
```

Derivation (`review.ts get`, one `api` lease):

1. `mr = api.mergeRequest(iid)`; 404 → `REVIEW_NOT_FOUND`. Source branch must parse under the F14c grammar (`refs.ts`), else 404 — a hand-made MR from an unrelated branch is not a review.
2. Fetch the requester's clone (throttled `fetchUserClone`, F14e K3); `lineHead = refs/remotes/origin/<source>`, `teamHead = origin/<default>`, `mergeBase = remote.mergeBase(lineHead, teamHead) ?? teamHead`. When `mr.sha !== lineHead` after the fetch (GitLab is ahead of what we fetched) the DTO reports `mergeBlockedBy:'moved'` and the UI offers "Refresh".
3. `changes = changesBetween(mergeBase, lineHead)` (reuse `publish.ts:83`), each with compare handles: A → `{from:null,to:lineHead}`, M/R → `{from:mergeBase,to:lineHead}`, D → `{from:mergeBase,to:null}`.
4. `approvals = api.approvals(iid)`; `count = approvalsCount(approved_by, mr.author.id)`; `self = approved_by.some(u => u.id === actor.gitlab.id)`; `author = mr.author.id === actor.gitlab.id`. `policy = mergePolicyFor(project, ctx)` (fail-closed, `merge-policy.ts`). **CE fields**: the endpoint returns `approved_by[].user{ id, username, name }`, `approvals_required` (0 on CE), `approvals_left`, `user_has_approved`, `user_can_approve`; only `approved_by` is trusted for the count, `user_can_approve` is ignored (CE lets the author approve).
5. `conflicts` = F14d `mergeTree(lineHead, teamHead)` when `behindTeam > 0`, else `{blocked:false, paths:[]}`.
6. Predicates (server-side, also re-run inside every action):
   - `canApprove = state==='opened' ∧ ¬author ∧ ¬self ∧ actor.gitlab present`
   - `canUnapprove = state==='opened' ∧ self`
   - `policySatisfied = policy==='direct_merge' ∨ count ≥ required`
   - `canMerge = state==='opened' ∧ policySatisfied ∧ ¬conflicts.blocked ∧ mr.sha===lineHead ∧ requesterAllowed`, where `requesterAllowed` is the GitLab-side fact the daemon can read cheaply: `groupMember(actor).access_level ≥ 30` (`gitlab-api.ts:84`) — GitLab still has the last word on `PUT /merge` (R1).
   - `mergeBlockedBy` = first false in the order `merged → moved → conflicts → approvals → not-allowed`.
7. `requestedChanges` = `api.listNotes(iid)` filtered to bodies starting with the marker `[design-loom:request-changes]` (stripped for display). Plain GitLab discussion is out of scope (§12).

`GET /reviews` (list) maps `api.mergeRequests(state:'opened')` whose source branch parses under the grammar, no clone work, no compare handles.

`GET` is read-authorized (`authorizeProjectRequest mode:'read'`) but still needs `runActorForRequest` with `actor.gitlab` for the lease — a read by a non-user principal is 403 `GITLAB_ACTOR_REQUIRED` like every F14 read that touches GitLab (`gitlab.ts:84-104`).

---

## 4. Actions

All under `mutationGate(requireReady:true)` (`gitlab-publish.ts:89-104`): write authority, actor with GitLab identity, F14a scope, scaffold ready, clone not busy. Each action holds **one** lease and re-derives §3.6 from live facts; the DTO the client saw is never trusted.

| Route | Lease op | Server authorization | GitLab call | Then |
|---|---|---|---|---|
| `POST /reviews/:iid/approve` | `approve` | `state==='opened'` else 409 `GITLAB_MERGE_BLOCKED{merged}`; `author` → **403 `REVIEW_SELF_APPROVAL`** (before any GitLab call); `self` → 409 `REVIEW_ALREADY_APPROVED` | `POST …/approve` (201); GitLab 401/403 → verbatim `GITLAB_FORBIDDEN` | emit `review-changed{reason:'approved'}`; `reportReviewEvent('approved')`; return fresh DTO |
| `POST /reviews/:iid/unapprove` | `approve` | `¬self` → 409 `REVIEW_NOT_APPROVED_BY_YOU` | `POST …/unapprove` (201) | emit `review-changed{reason:'unapproved'}`; return DTO |
| `POST /reviews/:iid/request-changes { note }` | `api` | `note` 1–16 000 chars; `author` may also use it (a self-note is harmless) | `POST …/notes { body: '[design-loom:request-changes] ' + note }`; if `self`, also `POST …/unapprove` (asking for changes withdraws your OK) | emit `review-changed{reason:'changes-requested'}`; `reportReviewEvent('changes_requested')`; return DTO |
| `POST /reviews/:iid/merge { expectedLineHead }` | `merge` | `expectedLineHead` 40-hex, must equal the fetched `lineHead` else 409 `GITLAB_MERGE_BLOCKED{moved}`; `conflicts.blocked` → 409 `GITLAB_MERGE_BLOCKED{reason:'conflicts', paths}`; then `publish.mergeWithPrecondition(token, null, project, iid, policy, expectedLineHead)` — which itself throws 409 `PUBLISH_APPROVALS_REQUIRED{required,current}` when the count is short and passes `sha` to GitLab (`publish.ts:250-255`) | `PUT …/merge { sha }` at most once; 403 → verbatim `GITLAB_FORBIDDEN`, 405/422 → `GITLAB_MERGE_BLOCKED{blocked}` (`gitlab-api.ts:242-249`) | re-fetch in the same lease; clear the author's `project_gitlab_sync.open_mr_iid` (author ≠ requester: write the author's row by `mr.author.id → hubUserId` through the hub member directory, or leave it for the author's next `/work` fetch to notice `mergedInto`); emit `review-changed{state:'merged', reason:'merged'}` and `work-changed`; `reportReviewEvent('merged')` |

**Race with F14d direct publish / author re-publish.** The author may `POST /publish` while a reviewer is on the page. Both paths end in `mergeWithPrecondition` with an explicit head; whichever loses gets 409 `moved` or `PUBLISH_APPROVALS_REQUIRED`/`GITLAB_MERGE_BLOCKED{blocked}` (GitLab refuses a second merge of a merged MR with 405). Neither path retries. A push by the author between the reviewer's `GET` and `merge` changes `lineHead`, so the reviewer's `expectedLineHead` no longer matches and the page shows "Mei's work moved — refresh to review the latest" instead of publishing a head nobody looked at (F14d J4 rule carried over).

**`approvals` after the author edits.** GitLab CE keeps approvals across new pushes (reset-on-push is Premium), so the daemon decides which approvals belong to the head being merged (`services/gitlab/review-approvals.ts`, batch 1 item 4). An approval counts only when it is proven for that head: (1) approved through Design Loom — sent to GitLab with `sha` = the head the reviewer looked at and recorded by the daemon (`project_review_approvals`), counting while that head is current; or (2) approved elsewhere — its GitLab `approved_at` is later than the `created_at` of the MR's newest diff version, whose head must be the current head (both GitLab server clocks; commit dates are pusher-controlled and never used). Anything unproven fails closed and is surfaced as `staleApproval:true` ("approved an earlier version"); it does not count, and that reviewer can approve again. The MR author **and the line owner** (parsed from the `od/<gitlabId>-…` branch) never approve or count. An open request for changes from any other member blocks *Publish now* (`mergeBlockedBy:'changes-requested'`) and the publish auto-merge until that member approves a later version or deletes the note in GitLab (§13 D-f).

Errors added to `packages/contracts/src/errors.ts`: `REVIEW_SELF_APPROVAL` 403, `REVIEW_NOT_FOUND` 404, `REVIEW_ALREADY_APPROVED` 409, `REVIEW_NOT_APPROVED_BY_YOU` 409. Existing: `GITLAB_FORBIDDEN` 403, `GITLAB_MERGE_BLOCKED` 409 (`reason` gains `'conflicts'`), `PUBLISH_APPROVALS_REQUIRED` 409, `WORK_LINE_BUSY` 409, `GITLAB_UNAVAILABLE` 503.

---

## 5. Notifications

### 5.1 Live, in-project (exists)

`emitProjectEvent(projectId, review-changed)` (`server.ts:1692`) already reaches every open tab of that project; `WORK_REFRESH_EVENTS` (`apps/web/src/runtime/team-work/work-switcher.ts:76`) re-reads `/work`, and the review page subscribes to the same connection and re-`GET`s on `review-changed` for its `iid`. `ProjectReviewChangedSsePayload` gains `reason: 'opened' | 'updated' | 'approved' | 'unapproved' | 'changes-requested' | 'merged'` (optional, additive).

### 5.2 Cross-project, cross-session (new, reuses the message center)

Today's message center is a polled inbox (`MessageCenter.tsx:164-166`, `pullMessageCenter` in `message-center-client.ts:103`) whose hub side returns `{ messages: [] }` (`http.ts:2115-2127`). F14f fills it:

- **Hub** migration `0014_review_messages.sql`: `messages(id, user_id, workspace_id, message_key, type_name, title, body, cta_label, cta_url, published_at, read_at)` + index `(user_id, read_at, published_at)`. `GET /api/v1/message-center/messages?filter&limit&cursor` returns rows for the session user in `MessageCenterMessage` shape (`message-center-client.ts:3-16`, `audienceType:'targeted'`); `POST …/:id/read` and `read-all` set `read_at`. The public variant keeps returning empty.
- **Hub** `POST /api/v1/collab/projects/:projectId/review-events` (`collabRoute` + `controlKeyOr403`: the requester's `odc_` control key only — the `odr_` key handed to agent children may not write into teammates' inboxes): body `{ iid, kind: 'opened'|'updated'|'approved'|'changes_requested'|'merged', authorGitlabId, projectName, lineTitle }`. The hub derives the actor from the principal's own directory row and templates `ctaUrl` from `:projectId` + `iid`; `projectName`/`lineTitle` are control-stripped and capped at 120 chars — no caller-supplied identity or URL ever reaches a row. The service resolves recipients from workspace members: `opened`/`updated` → every member with GitLab access ≥ 30 except the actor and the author; `approved`/`changes_requested` → the author (skip when author = actor); `merged` → the author and the approvers the daemon names (§5.3). One `messages` row per recipient (`type_name:'review'`, `message_key:'review:<projectId>:<iid>:<kind>'`, suffixed `:<actorMemberId>` for `approved`/`changes_requested` so two reviewers inside the window are two rows; idempotent on key within 60 s), plus one outbox `workspace-event` `{ type:'review-changed', projectId, iid }` (`collab-service.ts:64-77` pattern) so an open daemon can refresh `/work` for members viewing other projects. Audit `review_event`.
- **Daemon** `review-events.ts reportReviewEvent` posts after the GitLab call succeeded, with the requester's control key; failure is logged, never surfaced (R8). Publish (`publish.ts:322-339`) calls it for `opened`/`updated`/`merged` too, so the direct-merge and send-for-review paths notify identically.
- **Daemon** `hub-events-subscriber.ts:57-70` `HubWorkspaceEvent.type` gains `'review-changed'`; `server.ts:6858` dispatch relays it as `review-changed` onto the project's SSE when the project is open, else drops it (the inbox carries the durable copy).
- **Web**: `MessageCenter` renders the row as any other targeted message; `ctaUrl` is the in-app review route, so the existing CTA link lands on §6. No new bell, no new poller. Titles come from the hub's locale-neutral `title`/`body` composed by the daemon at report time from the *requester's* locale? — No: the hub stores a `type_name:'review'` + structured `payload` (`{ kind, projectName, lineTitle, actorName, iid }`) and the web renders the sentence from `review.notify.*` keys; `title`/`body` stay as plain fallbacks for old clients (§13 D-e).

### 5.3 Review status pushed to people (added 2026-10-29)

Two-user acceptance (2026-10-28) found review state hard to follow. Decisions:

- **Notices name the review and reach everyone involved.** The report body gains `reviewTitle` (control-stripped, ≤ 120 chars, stored in the row `payload`; the web body reads `“<review title>” · <line>`) and, for `merged`, `approverGitlabIds` — the approvers proven for the merged head (`mergeWithPrecondition` returns them; both the review page's *Publish now* and the author's own Publish report them). The hub intersects that list with the workspace member mirror (it can only narrow a notice to existing members, never widen it), skips the merger, and marks each `merged` row `audience: 'author' | 'approver'` so an approver reads "{name} published work you reviewed…" (`review.notify.mergedReviewer`). `opened`/`updated` use the mirror's exact `gitlabAccessLevel ≥ 30` and never reach the author. Each event is reported once per action.
- **The open inbox follows.** A `review-changed` on an open project calls `requestMessageCenterSync()`; the mounted `MessageCenter` re-reads once after a 1.5 s debounce (the daemon's own event and the hub-relayed one cost one read). The 60 s sync stays as is; nothing new polls.
- **Work bar pill.** `ReviewStatusPill` sits in the J3 strip for the own line: *In review N/M*, *Approved, ready to publish*, *Changes requested*, and *Team version updated* once the review was published (remembered from the previous `/work` read while the line has reached the team version and has no work of its own yet). Pure state in `runtime/team-work/review-pill.ts`; it reads the shared `/work` store, which re-reads on `review-changed`, so it is live without a poll. Click → the review page. `/work` gains `publish.state: 'changes-requested'` (open request-changes notes are read in `openReviewsByRef`, memoised 15 s and cleared by every review action).
- **One re-submit home: the review page.** *Update from your work* preflights, publishes the preflighted head (no title/note change) and re-reads the review on the page itself; nothing new since the review was sent → "This review already has your latest versions." and no publish (publishing an approved review would make it the team version); pages changed on both sides → the clash resolver. The Publish sheet, when a review is open, shows only the status (live from `/work`) and **View review** — its *Update review* / *Publish now* CTAs are gone. The review page was chosen because it is where the author lands from every notice and where the reviewers' requests are written.
- **Own line in the switcher menu** gets the same **View review** row action teammates' lines had.
- **CLI:** `od project review status <id> [--json]` reads the same `/work` and prints `ownReviewStatus` (`packages/contracts/src/api/team-work.ts`): `{ projectId, status: 'none'|'in-review'|'approved'|'changes-requested'|'published', iid, approvals, required, reviewPath, webUrl }`.

---

## 6. Web — J5 review page

Route: `apps/web/src/router.ts` `parseRoute` learns `/projects/:id/review/:iid` → `{ kind:'project', projectId, conversationId:null, fileName:null, review: iid }`; `FileWorkspace` mounts `ReviewView` in the same absolute host slot used by `VersionCompareView` (`FileWorkspace.tsx:4490-4500`), above the file tree. `ReviewView` owns the fetch (`GET /reviews/:iid`), the state machine (`runtime/review/review-state.ts`, pure), the change list, and embeds `VersionCompareView` (`VersionCompareView.tsx:21-31`: `projectId, from, to, initialPath`) for the selected changed page — one instance, `from = change.compare.from`, `to = change.compare.to`, re-keyed on path. Added pages render the after side only (the compare view already handles a one-sided file); removed pages list only.

Entry points: the switcher menu row for any line in review — a teammate's or the author's own (`ProjectVersionBanner.tsx`, `lineReviewIid`) — gains **View review** (`onOpenReview(iid)` → `navigate` to the route); the work bar review pill (§5.3); the publish sheet strip links **View review** to the route for the author; the message-center CTA (§5.2).

States (`review-state.ts` → `view.mode`), each an ASCII sketch of the header + action row; the body (Added/Changed/Removed + compare + collapsed text diff) is shared:

```
needs-review  (opened, ¬self, ¬author, count < required)
┌ Review · Mei's work → Team version · "Pricing & new hero" · 0 of 1 approvals · [Open preview ↗] [Open in GitLab ↗] ┐
│ Added (1)   ✚ pricing.html          [Open]                                                                 │
│ Changed (1) ~ index.html   ◀ Team version (before) │ Mei's work (after) ▶  [Desktop|Mobile] [Highlight ●] 3 ‹ › │
│ Removed (1) − old-hero.svg                                                                                 │
│ ▸ Text changes (2 files)                                                                                   │
│ [Ask for changes…]  [Approve]                     ⓘ Approve records your OK. Publishing needs 1 approval.  │
└────────────────────────────────────────────────────────────────────────────────────────────────────────────┘

you-approved  (opened, self, count < required)          ready-to-publish  (opened, canMerge)
│ ● You approved · 1 of 2 approvals                       │ ● 1 of 1 approvals · ready
│ [Ask for changes…]  [Withdraw approval]                  │ [Ask for changes…]  [Withdraw approval]  [Publish now]
│ ⓘ Waiting for one more person.                          │ ⓘ Publish now makes this the team version.

author-view  (opened, author)                            conflicts  (opened, conflicts.blocked)
│ ● 0 of 1 approvals · sent {when}                        │ ⚠ 2 pages changed on both sides
│ [Update from your work]   (re-submits here, §5.3)        │ [Ask for changes…]  [Approve]     Publish now — unavailable
│ ⓘ Someone else needs to approve.                        │ ⓘ Mei needs to combine with the team version first (arrives in a later update).

changes-requested  (opened, requestedChanges.length>0)   moved  (mr.sha ≠ lineHead)
│ ● Changes requested by Chen · "{note}"                  │ ⓘ Mei's work moved since you opened this.  [Refresh]
│ (actions as the viewer's role allows)                   │ (actions disabled until refreshed)

merged  (state 'merged')                                 refused  (403 GITLAB_FORBIDDEN after an action)
│ ✓ Published to the team version {when} by Chen          │ ⚠ GitLab did not allow this. [Open in GitLab ↗]
│ [Open team version]                                      │ (DTO reloaded; buttons follow the new canMerge/canApprove)
```

Rules: buttons render only when the matching `can*` is true (R1) and every action handles 403/409 by reloading the DTO and swapping to the matching state — never by retrying. Actions optimistic-disable while in flight; the `review-changed` SSE for this `iid` triggers a reload. `Highlight`, device toggle, region stepper and the collapsed unified text diff are `VersionCompareView`'s existing controls, not re-implemented. Focus returns to the switcher trigger on close (F14e pattern). `data-testid`s: `review-view`, `review-state`, `review-approve`, `review-unapprove`, `review-request-changes`, `review-merge`, `review-change-<status>`.

---

## 7. CLI (`cli.ts:8176-8188` dispatch; new `runProjectReviewVerb`)

```
od project review list <id> [--json]                       # GET /reviews; human: "!12 · Mei's work · Pricing & new hero · 0 of 1 approvals · sent 2 h ago"
od project review show <id> <iid> [--json]                 # GET /reviews/:iid; human: state line, then + ~ − change list, approvers, "you can: approve | publish"
od project approve <id> <iid> [--expect-head <versionId>] [--json]  # POST approve; exit 6 on 403 REVIEW_SELF_APPROVAL with "Someone else needs to approve your work"
od project unapprove <id> <iid> [--json]
od project request-changes <id> <iid> --note-file <path|-> [--json]
od project merge <id> <iid> [--yes --expect-head <versionId>] [--json]  # GET first; without --yes prints the plan ("Publish Mei's work (3 pages) as the team version?") and exits 2 on a non-TTY; with --yes on a non-TTY, --expect-head (the lineHead reviewed) is required (exit 2 otherwise) and is sent as expectedLineHead
```

`--json` prints route bodies verbatim; human output never prints `mergeBase`/`lineHead` (they are in `--json` as version ids, like F13e). Exit codes as F14e §7: 0 ok, 2 confirmation needed, 3 `GITLAB_SCOPE_UPGRADE_REQUIRED`, 6 on 403/404/409 (message = route `message`). `od project merge` keeps the parent §6 name for scripts; its human sentences say *publish*.

---

## 8. i18n (`apps/web/src/i18n/types.ts` first, then all 19 locales)

`review.*` (~40): `title {name}`, `toTeam`, `approvals {current,required}`, `approvalsReady`, `added {n}`, `changed {n}`, `removed {n}`, `renamed {from}`, `textChanges {n}`, `open`, `openPreview`, `openInGitLab`, `approve`, `withdrawApproval`, `askForChanges`, `askForChangesTitle`, `notePlaceholder`, `send`, `publishNow`, `publishNowHint`, `approveHint {required}`, `waitingMore {n}`, `someoneElse`, `youApproved`, `approvedBy {names}`, `approvedEarlierVersion {name}`, `changesRequestedBy {name}`, `conflicts {n}`, `conflictsHint {name}`, `moved {name}`, `refresh`, `published {when,name}`, `openTeamVersion`, `refused`, `updateFromYourWork`, `viewReview`, `busy`, `notFound`; `review.notify.opened {name,project}`, `.updated {name,project}`, `.approved {name,project}`, `.changesRequested {name,project}`, `.merged {name,project}`. `teamWork.viewReview` on the switcher row. Every value passes `TEAM_WORK_VOCABULARY_RE`; `checkProjectHistoryVocabulary` (`scripts/guard.ts:2081`) adds the `review.` prefix.

---

## 9. Fake GitLab / fake hub extensions

- `e2e/lib/collab-hub-core/fake-gitlab.ts:292-330` and `apps/daemon/tests/gitlab/fake-gitlab-server.ts`: `approved_by[]` entries carry `{ user: { id, username, name } }` and an `approved_at`; `POST …/approve` refuses `403` when the member's access level `< 30` (mirrors CE "Developer can approve" = allowed at 30; *does not* refuse the author, exactly like CE); `POST …/unapprove` (201, removes the entry, 404 when absent); `POST …/notes { body }` / `GET …/notes` (`[{ id, body, author:{id,username,name}, created_at }]`); `GET merge_requests?state=opened|merged|all`; `failNext('approve-forbidden')`; `approvalsLog[]` recording `{ iid, token4, action }` so T-rv-g asserts the token tail per action. `mergeLog` (`:57`) unchanged.
- Fake hub (`e2e/lib/collab-hub-core/hub.ts`): `review-events` route + in-memory `messages` with the same query/read semantics as the SQLite store; `messagesFor(userId)` helper; the real hub code path runs migration 0014.
- Harness: F14e `withTwoMembers` extended with `sendForReview(B)` → returns `iid` (B's group policy set to `requires_approval, 1` through `PUT /workspaces/:id/settings` as owner A) and `withThreeMembers` adding C (Developer) for the `required:2` cases.

---

## 10. Red specs (red at `a2634b1236`)

| ID | File | Assertion |
|---|---|---|
| **T-rv-a** | `apps/daemon/tests/gitlab/review.test.ts` | author B `POST approve` → 403 `REVIEW_SELF_APPROVAL`; fake GitLab `approvalsLog` is empty (no call made) |
| **T-rv-b** | same | B approves through the fake GitLab directly (`approved_by` contains B); `GET /reviews/:iid` for A → `approvals.count === 0`, `canMerge === false`, `mergeBlockedBy === 'approvals'` |
| **T-rv-c** | same | `required:1`, nobody approved: A `POST merge` → 409 `PUBLISH_APPROVALS_REQUIRED { required:1, current:0 }`; `mergeLog` empty. After A approves: `canMerge` true, `POST merge` → 200 `state:'merged'`, `mergeLog.length === 1` with `sha === lineHead` and A's `token4` |
| **T-rv-d** | same | `failNext('merge-forbidden')` → `POST merge` 403 `GITLAB_FORBIDDEN`, body message is GitLab's verbatim, exactly one `PUT /merge` attempt, no re-lease for another user (`hub.revealLog` shows A only) |
| **T-rv-e** | `apps/daemon/tests/gitlab/publish.test.ts` (+guard) | `mergeWithPrecondition` is the only caller of `api.merge(`; the review merge path is a spy-verified call into it with `retry: null` |
| **T-rv-f** | `review.test.ts` | `expectedLineHead` ≠ fetched head (B pushed again) → 409 `GITLAB_MERGE_BLOCKED { reason:'moved' }`, `mergeLog` empty |
| **T-rv-g** | same | every action's GitLab request carries the requester's token tail (`approvalsLog[].token4`, `mergeLog[].token4`); lease `operation` recorded on the fake hub is `approve` / `api` / `merge` respectively with `projectId` and `ref` |
| **T-rv-h** | same | C (Developer, 30) with `required:2`: A + C approve → `canMerge` true for A; C's `POST merge` gets fake-GitLab 403 (protected branch merge level 40) → `GITLAB_FORBIDDEN` verbatim. Group level below 30 → DTO `canMerge:false`, `mergeBlockedBy:'not-allowed'` AND `POST merge` → 409 `GITLAB_MERGE_BLOCKED{not-allowed}` with no `PUT` (R1 enforced, not only advertised). Member lookup failed → DTO hides the button, `POST merge` → 503 `GITLAB_UNAVAILABLE{member-level-unknown, retryable}`, no `PUT` |
| **T-rv-i** | same | team advances after B branched (A publishes a non-overlapping page): `GET /reviews` for B's review shows only B's pages; `mergeBase` equals `git merge-base` of the two heads; every `compare.from` equals `mergeBase`; `GET /history/compare?from=<mergeBase>&to=<lineHead>` (`history.ts:160`) returns the same file list |
| **T-rv-j** | same | overlapping change on both sides → `conflicts.blocked:true, paths:['index.html']`, `canMerge:false`, `mergeBlockedBy:'conflicts'`; `POST merge` → 409 `GITLAB_MERGE_BLOCKED { reason:'conflicts' }`; `POST approve` still 200 |
| **T-rv-k** | same | single-user daemon → 409 `GITLAB_NOT_AVAILABLE_IN_LOCAL_MODE`; non-GitLab project → 404 `PROJECT_NOT_GITLAB`; `direct_merge` group → DTO `approvals.required:0`, `canMerge` true for a Maintainer |
| **T-rv-l** | same | `request-changes` by A who had approved → note created with the marker, A removed from `approved_by`, DTO `requestedChanges[0].note` has the marker stripped; `unapprove` when not approved → 409 `REVIEW_NOT_APPROVED_BY_YOU` |
| **T-rv-m** | `apps/daemon/tests/gitlab/work.test.ts` | after B sends for review, A's `/work` shows `teammates[0].publish = { iid, state:'in-review', approvals:0, required:1, canMerge:false }` (today null, `work.ts:235`); after merge `publish:null`, `mergedInto` set |
| **T-rv-n** | `review.test.ts` | no DTO field contains a ref string, a token, a host path or `RUNTIME_DATA_DIR`; `line.title` is "Mei's work"/slug |
| **G-rv** | `scripts/guard.ts` test | "review merge choke point" fails when a second `deps.api.merge(` call site is introduced |
| **H-rv-a** | `tools/od-hub/tests/review-events.test.ts` | `review-events { kind:'opened' }` from B creates one `messages` row per member ≥ 30 except B; `GET /message-center/messages` for A returns it with `audienceType:'targeted'`, `typeName:'review'`, `ctaUrl` = review route; `read` sets `readAt`; second identical report within 60 s is a no-op |
| **H-rv-b** | same | `kind:'approved'` targets only the author; author = actor → zero rows; outbox has one `workspace-event { type:'review-changed', projectId, iid }` |
| **H-rv-c** | same | `odc_`-key caller, member of another workspace → 403; body without a known project → 404 |
| **W-rv-a** | `apps/web/tests/review/review-state.test.ts` | pure state machine: fixtures for each of the nine §6 modes map to the expected `mode`, visible actions and sentence key; a 403 after `approve` resolves to `refused` and then to the DTO's mode after reload |
| **W-rv-b** | `apps/web/tests/review/ReviewView.test.tsx` | renders added / changed / removed groups from the fixture; selecting the changed page mounts `VersionCompareView` with `from = compare.from`, `to = compare.to`; no button when `canApprove/canMerge` false; `review-approve` click posts and re-fetches |
| **W-rv-c** | `apps/web/tests/team-work/work-switcher.test.ts` | a teammate line with `publish` shows "in review 0 of 1 · View review" and `onOpenReview(iid)` fires |
| **W-notif** | `apps/web/tests/MessageCenter.review.test.tsx` | a `typeName:'review'` message renders the `review.notify.*` sentence from `payload` and its CTA navigates to `/projects/:id/review/:iid` |
| **W-vocab** | existing locale test | all `review.*` values in 19 locales pass `TEAM_WORK_VOCABULARY_RE` |
| **E-rv-a** | `e2e/tests/gitlab/review.test.ts` (two-user, fake hub + fake GitLab) | B publishes under `requires_approval,1` → `in_review`; A `GET /reviews` lists it; A approves; A merges; fake GitLab `main` head is a merge commit whose second parent is B's head; B's `/work` shows `mergedInto`; A's inbox has "sent for review", B's inbox has "approved" and "published" |
| **E-rv-b** | same | B `POST approve` on own review → 403 `REVIEW_SELF_APPROVAL`; B's `GET` shows `canApprove:false`, `approvals.author:true` |
| **E-rv-c** | `e2e/ui/tests/gitlab-review.spec.ts` (Playwright, `@/playwright/suite`) | A opens the switcher → "Mei's work · in review" → View review → `review-state` = `needs-review` → Approve → `ready-to-publish` → Publish now → `merged`; the compare view showed `Team version (before)` / `Mei's work (after)`; no button text matches the vocabulary regex |
| **T-cli-rv** | `apps/daemon/tests/gitlab/cli-review.test.ts` | `od project review show --json` echoes the DTO; human output passes the regex and never contains a 40-hex id; `od project merge` without `--yes` on a non-TTY exits 2 and posts nothing; `od project approve` as author exits 6 with the sentence |

---

## 11. Implementation order

1. Contracts + errors (`project-review.ts`, `errors.ts`, SSE `reason`) — typecheck green, nothing consumes them yet.
2. Fake GitLab extensions (§9) + `gitlab-api.ts` methods; unit tests for the new API calls against the daemon fake.
3. `review.ts`: `approvalsCount` move, `changeSet`, predicates, `get`/`list` — T-rv-b/i/j/k/n red → green. `work.ts` teammate `publish` — T-rv-m.
4. Actions + `mergeWithPrecondition` export + guard — T-rv-a/c/d/e/f/g/h/l, G-rv.
5. Routes + CLI verbs — T-cli-rv; `pnpm guard` vocabulary.
6. Hub: migration 0014, `review-events-service.ts`, real message-center routes, fake hub mirror — H-rv-a/b/c. Daemon `reportReviewEvent` wired into review actions and `publish.ts`; `hub-events-subscriber` type.
7. Web: router, `review-state.ts`, `ReviewView`, switcher/publish-sheet entry points, message-center rendering, i18n (19 locales) — W-rv-a/b/c, W-notif, W-vocab.
8. e2e E-rv-a/b, Playwright E-rv-c; `pnpm guard`, `pnpm typecheck`, `pnpm --filter @open-design/daemon test`, `pnpm --filter @open-design/web test`, `pnpm --filter @open-design/tools-od-hub test`, `pnpm --filter @open-design/e2e test -- gitlab`.

One PR; UI + CLI + routes land together (AGENTS.md capability closure).

---

## 12. Out of scope

Conflict resolution UI and any write that changes conflicting pages (**F14g** — here `conflicts` only disables *Publish now* with a pointer sentence); GitLab approval *rules*, reset-approvals-on-push and `merge_requests_author_approval` enforcement (Premium; D8 keeps them best-effort at scaffold); mirroring GitLab MR discussions into hub comments or vice versa (only the `[design-loom:request-changes]` note is read back); per-region or per-hunk review comments (F14e comments-by-ref already attach to the line); reviewer assignment / reviewer lists; email or push notifications (message center only); review of design-system version MRs (F14h); closing a review (author closes by abandoning the line — GitLab UI, out of scope); webhooks (D10).

---

## 13. Decisions

| # | Question | Decision |
|---|---|---|
| D-a | Route noun: parent §4.2 `/reviews[/:iid]` vs the brief's `/review/:iid` | Parent table wins for the daemon (`/api/projects/:id/reviews[/:iid]`, list + item); the *web* route is singular `/projects/:id/review/:iid` (a page shows one review). CLI `od project review list|show`. |
| D-b | Where the approval count lives | `review.ts` owns `approvalsCount`; `publish.ts` imports it so the publish-time count and the review-time count cannot drift. |
| D-c | Should the daemon call GitLab `approve` for the author at all? | No. CE would accept it; the product refuses before the network (R2). The author who approved via GitLab UI is still excluded from the count — that is the D8 residual and is documented in the DTO (`approvals.author`). |
| D-d | `requesterAllowed` source | Group member access level via `groupMember` (≥ 30 to see *Publish now*); protected-branch merge level (40 on a Maintainer-scaffolded repo) is GitLab's decision and surfaces as a verbatim 403 (T-rv-h). Reading `protected_branches` per review was judged not worth a second call for a hint. |
| D-e | Notification transport | Reuse the message center (poll, 60 s) fed by real hub rows, plus the existing `review-changed` SSE for live in-project refresh; no new bell, no new SSE channel, no email. Sentences are rendered client-side from `payload` so the hub stays locale-neutral. |
| D-f | Approvals surviving a new push (CE) | Not counted (batch 1 item 4): only approvals proven for the current head count; the rest are `staleApproval` and the reviewer approves again. |
| D-g | Who clears the author's `open_mr_iid` when a reviewer merges | Best-effort daemon-side by mapping `mr.author.id` to a hub user through the member directory; if that fails, the author's next `/work` fetch observes `mergedInto` and the switcher already renders *published ✓* (F14e), so nothing user-visible depends on it. |
| D-h | Text diff for code-ish files | `VersionCompareView`'s existing collapsed unified diff; no new diff component. |
