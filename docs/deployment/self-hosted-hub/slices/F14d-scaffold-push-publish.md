# F14d — Scaffold, own-line commits + push, publish, Pages

Base: design **S (safety/correctness-first)** — one named choke point per authority-bearing step (bootstrap push to `main`, protection, merge), legible partial-failure state, no cache or UI hint as the last line of defence. Grafted from design **P (product/reuse)**: J1/J2/J4 journeys with per-state screens (G1), `PublishPreflight` DTO + `/publish/preflight` (G2), per-project `commitNow` instead of a global `coalesceMs` (G3), `OD-Work` trailer (G4), template files in the bootstrap commit and a kept `failed` row instead of auto-delete (G5), `run-sync-chip.ts` pure state (G6), reuse of `apps/daemon/tests/gitlab/fake-gitlab-server.ts` + `withScaffoldedProject()` + `mergeLog` (G7), guard rule for `bootstrapRefspec` and `/api/v4` (G8), "Publish now" once approvals suffice (G9), `HISTORY_REF_MOVED` on stale `expectedOwnHead` (G10). The judge's four fatal/serious points are resolved in §14 (D1 bootstrap gate, D2/D3 Pages probe and CE-safe job, D4 `sha` precondition, D5 live Maintainer check).

Anchors verified at `8b64bd012c`; paths are `apps/daemon/src/` unless stated. Parent: `docs/deployment/self-hosted-hub/f14-gitlab-native-projects.md` (§2.4, §2.7, §3.2, §4.2, §5.1/5.2/5.4, §6, §7 F14d row, D6/D7/D8). Landed base: `slices/F14c-git-remote-seam-clones.md` (I1–I10). User decisions of 2026-09-13 apply verbatim: Maintainer-only creation (no `protection:'unavailable'`), Community Edition (daemon-counted approvals, Pages fallback), runner tag `docker`, per-operation reveal, 4 GiB / no eviction.

---

## 1. Goal & invariants

Make a GitLab-backed project real: create it in a group (or the personal namespace), record every successful run and manual edit on the user's own line `refs/heads/od/<gitlabId>-<username>/main`, push it, and publish to the team version through a merge request whose merge the daemon performs only when the workspace policy allows. Review UI (F14f), clash resolver (F14g) and the work switcher (F14e) stay out.

| # | Invariant | Enforced by | Red spec |
|---|---|---|---|
| **J1 One push to `main`, ever** | The only push whose refspec targets `refs/heads/<default>` is the scaffold bootstrap push. Its refspec is a distinct brand `BootstrapRefspec` minted by `bootstrapRefspec(default)` in `refs.ts`; the `git.ts` push gate accepts it only with `pushKind:'bootstrap'` **and** a single-use `BootstrapTicket` that `scaffold-store.ts` issues by SQL CAS only while the scaffold row is at step `bootstrap`. After `protect` the ticket can no longer be claimed; GitLab's `push_access_level:0` refuses the push anyway. Every other push is `pushRefspec(actor, ownRef)` (F14c I5). | `refs.ts`, `git.ts` gate, `scaffold-store.ts` | T3-d, T-boot-a/b |
| **J2 Protection precedes the first own-line push** | Step `own_line` requires `protect` complete. Protection failure → `failed{protect}`, no `od/*` ref exists remotely. | `scaffold.ts` step table | T-scaffold-b, T-gate-b |
| **J3 Maintainer is verified live against GitLab at create time** | `verify_access` calls `GET /groups/:id/members/all/:gitlabUserId` with the creator's leased token right before `POST /projects`; the hub `/me/gitlab/groups` 30 s cache (`tools/od-hub/src/server/directory-service.ts:112`) only feeds the picker, and the picker passes `refresh=1` on open. | `scaffold.ts` | T-gate-a/b |
| **J4 Merge carries a `sha` precondition and is called at most once per request** | `PUT …/merge { sha }` with the MR head the daemon read in the same lease; GitLab's 409 (`SHA does not match HEAD of source branch`) is surfaced as `GITLAB_MERGE_BLOCKED{reason:'moved'}`, never re-read and retried inside the request. Under `requires_approval` the route calls `/merge` only when the daemon's own count (author excluded) `>= requiredApprovals`. | `publish.ts` `mergeWithPrecondition` | T4-a/b/c/e |
| **J5 Run success is independent of the network** | `commitRun` commits locally and returns `committed`; the run's terminal frame is decided; the push runs afterwards, failures emit `team_sync_failed` and bump `project_gitlab_sync.push_failures`. | `server.ts:13117` + `own-line.ts` | T10-c |
| **J6 Lease accounting** | Publish, preflight, push-retry, branch-create each hold exactly one `withGitLabToken` closure (`token-lease.ts:66-71`); scaffold holds one per step in a fixed order. No helper receives `actor` and leases on its own; `gitlab-api.ts` takes `token`. | `gitlab-api.ts` signature | T-lease-count |
| **J7 Daemon-owned CI file** | `.gitlab-ci.yml` joins `DAEMON_OWNED_HISTORY_FILES` (`repo.ts:63`); `POST /files` refuses it; content is a byte-exact constant per `pagesMode`. | `repo.ts`, `pages-ci.ts` | T-pages-b |
| **J8 GitLab is the authority; the daemon only narrows** | Every 403/405/409/422 from GitLab maps to a typed code with GitLab's `message` verbatim (token-scrubbed); no retry under another identity, no admin token, never `DELETE /api/v4/projects`. | `gitlab-api.ts` error mapper | T4-d, T-scaffold-d |

---

## 2. Files

**New (daemon)** — `services/gitlab/gitlab-api.ts` (~260, typed REST client; the only `/api/v4` string in `src/`), `services/gitlab/scaffold.ts` (~380, state machine), `services/gitlab/scaffold-store.ts` (~110, SQLite accessors + `claimBootstrapTicket`), `services/gitlab/own-line.ts` (~220, ensure/commit/push/list), `services/gitlab/publish.ts` (~320, preflight + MR + policy + merge), `services/gitlab/pages-ci.ts` (~90, constants + probe + `refSlug`), `routes/project/gitlab-publish.ts` (~240).
**Edited (daemon)** — `services/gitlab/refs.ts` (`bootstrapRefspec`, `BootstrapRefspec`), `services/project-history/git.ts` (push gate `pushKind` + ticket), `services/project-history/repo.ts` (`CommitInput.ref`, `refLockPaths`, `DAEMON_OWNED_HISTORY_FILES += '.gitlab-ci.yml'`, external-layout assertion), `services/project-history/index.ts` (`guardWritable` gitlab branch, `doCommit` repo handle, `commitEdit` immediate path), `services/project-history/message.ts` (`OD-Work` in `TRAILER_ORDER` `:69` + parser), `routes/project/index.ts:3772` (`POST /api/projects` gitlab mode; templates `:4298` deferred into bootstrap), `routes/project/gitlab.ts:80` (status gains `scaffold`, `sync`, `review`, `pagesUrl`, `mergePolicy`), `server.ts:13117-13154` (push after commit), `server.ts:2023` (`OD_GITLAB_BRANCH`, `OD_GITLAB_PAGES_URL`), `db.ts:408` (migration), `cli.ts:7584` (`runProject` verbs) + `cli-format.ts`, `scripts/guard.ts` (G8 rule).
**Contracts** — `packages/contracts/src/api/project-gitlab.ts:16-46` (metadata + status), new `api/project-publish.ts`, `api/projects.ts` (create body), `errors.ts:361` block (+ codes §7.3), SSE `ProjectEvent += 'scaffold-changed' | 'review-changed'`.
**Web** — `components/new-project/GitLabNamespacePicker.tsx` + `.module.css`, `NewProjectPanel.tsx`/`NewProjectModal.tsx` (prop pass-through), `App.tsx` (202 + pending until ready/failed), `ProjectCreationPendingView.tsx:13` (scaffold props), `ProjectHistoryPanel.tsx:291` (header + "Publish to team"), `PublishSheet.tsx` + `.module.css`, `chat/RunSyncChip.tsx`, `runtime/publish/publish-sheet-state.ts`, `runtime/chat/run-sync-chip.ts`, `providers/project-gitlab.ts`, `i18n/types.ts` + 19 locales.
**Tests / e2e** — `apps/daemon/tests/gitlab/{scaffold,maintainer-gate,own-line,run-push,publish,pages,routes-publish}.test.ts`, `apps/daemon/tests/gitlab/fake-gitlab-server.ts` (+REST), `e2e/lib/collab-hub-core/fake-gitlab.ts` (+REST, hooks), `e2e/tests/gitlab/{scaffold,publish,run-push}.test.ts`, `e2e/ui/gitlab/new-project-picker.spec.ts`, web vitest for the two pure modules.

---

## 3. Scaffold — `POST /api/projects` gitlab mode

### 3.1 Request / response

Body adds `gitlab: { namespace: 'personal' | { groupId: number }, slug?: string }`. `slug` defaults to `slugify(name)`, must match `/^[a-z0-9][a-z0-9._-]{0,62}$/`, else 400. Client-supplied `metadata.gitlab` stays refused (`index.ts:3818`). Gates before any row is written: multi-user (else 409 `GITLAB_NOT_AVAILABLE_IN_LOCAL_MODE`), `runActorForRequest` + `actor.gitlab` (else 403 `GITLAB_ACTOR_REQUIRED`), `requireGitLabScope` (428). The existing handler then runs unchanged (validation, `insertProject` + seed conversation + workspace binding in one transaction) **except** the template-file write at `index.ts:4298-4327`, which is deferred into the bootstrap commit (G5). Response `202 { project, conversationId }` with `metadata.gitlab = { provider:'gitlab', projectId:0, pathWithNamespace:'', webUrl:'', defaultBranch:'main', namespaceKind, groupId, workspaceId, pagesMode:'unknown', pagesUrl:null, scaffold:{ state:'pending', step:'verify_access', code:null, attempt:1, updatedAt } }` and `history:{ mode:'gitlab' }`. The row exists before any GitLab call so the UI/CLI has a stable id to subscribe to.

### 3.2 State machine (`scaffold.ts`)

Persisted authority: table `project_gitlab_scaffold (project_id PK, state, step, attempt, gitlab_project_id, path_with_namespace, bootstrap_sha, bootstrap_claimed_at, last_error_code, updated_at)` (`db.ts` migration after `project_gitlab_sync` `:408`). `metadata.gitlab.scaffold` is the read model, daemon-written through `updateProject`.

```
verify_access → create_repo → bootstrap → protect → own_line → probe_pages → READY
     ✗              ✗            ✗          ✗          ✗         (never fails)
     └──────────────┴────────────┴──────────┴──────────┴──▶ failed{step, code}   retry resumes at `step`
```

| Step | Lease | Calls (all via `gitlab-api.ts` with `lease.token`; URLs from `gitlabUrls().api()`, `packages/contracts/src/gitlab/urls.ts:26`) | Idempotent resume |
|---|---|---|---|
| `verify_access` | `api` | personal → skip. group → `GET /groups/:groupId/members/all/:actor.gitlab.id`; `access_level < 40` or 404 → 403 `GITLAB_MAINTAINER_REQUIRED`; `GET /groups/:groupId` → `full_path`, `visibility`. | re-run |
| `create_repo` | same `api` lease | `POST /projects { name, path: slug, namespace_id?, default_branch:'main', initialize_with_readme:false, squash_option:'never', merge_method:'merge', remove_source_branch_after_merge:false, only_allow_merge_if_pipeline_succeeds:false, visibility }`. 400 `has already been taken` → 409 `GITLAB_PROJECT_EXISTS`. Write `gitlab_project_id`, `path_with_namespace`, `webUrl` in the same tick as the parse. | `gitlab_project_id` set → skip. Else `GET /projects/<ns>%2F<slug>`: found ∧ `creator_id === actor.gitlab.id` ∧ `empty_repo` → adopt; found otherwise → `GITLAB_PROJECT_EXISTS`; 404 → POST again. |
| `bootstrap` | `clone`, then `push` | `clones.ensureUserClone(actor, project)` (F14c `clone.ts:361`; empty remote → no default sha, fine). `writeHistoryDotfiles(root, { force:true })` (`repo.ts:335`) + `.gitlab-ci.yml` (§6) + deferred template files → `stagePaths` → `commitStaged(git, { repo, staged, parent:null, ref: localDefaultBranchRef('main'), message:'chore: start version history', trailers:{ 'OD-Kind':'bootstrap' } })` → `ticket = store.claimBootstrapTicket(projectId)` (CAS: `state='pending' AND step='bootstrap'`) → `remote.pushBootstrap(actor, repo, path, bootstrapRefspec('main'), ticket)` → `update-ref refs/remotes/origin/main <sha>` → `bootstrap_sha`. | `GET /projects/:id` `empty_repo:false` ∧ `ls-remote main` head has trailer `OD-Kind: bootstrap` → skip (record `bootstrap_sha`); `empty_repo:true` → redo (a fresh ticket is claimable because `step` is still `bootstrap`); porcelain `!` rejection → `GITLAB_PROJECT_EXISTS` (someone pushed first; not ours to overwrite). |
| `protect` | `api` | `POST /projects/:id/protected_branches { name:'main', push_access_level:0, merge_access_level:30, allow_force_push:false }`; `POST … { name:'od/*', push_access_level:30, merge_access_level:30, allow_force_push:false }`. 409 exists → `GET /protected_branches/:name`, levels differ → `DELETE` + `POST`. 403 → `GITLAB_MAINTAINER_REQUIRED` (access changed since `verify_access`). | GET both, compare, fix. |
| `own_line` | `push` | `ownLine.ensure(actor, project)` (§4.1): `update-ref refs/heads/od/<id>-<user>/main <bootstrap_sha> 0000…`; `remote.push(actor, repo, path, pushRefspec(actor, ownRef))`. Set `.od-clone.json.currentRef`, `project_gitlab_sync.current_ref`. | `ls-remote` shows the ref → skip. |
| `probe_pages` | `api` | §6.1. Never fails the scaffold: any error → `pagesMode:'unknown'`, `pagesUrl:null`, `warnings:['pages_probe_failed']`. | re-run |

READY: `metadata.gitlab` fully populated, `scaffold.state='ready'`; emit `scaffold-changed`, `gitlab-sync-changed`, `history-changed`.

Concurrency: the machine runs under `withRepoLock(gitDir)` (`repo.ts:94`, same key as `clone.ts:364`) so `POST …/gitlab/fetch` (`gitlab.ts:112`) and run start see `WORK_LINE_BUSY`; a second retry while running → 409 `SCAFFOLD_IN_PROGRESS`. Daemon restart: on boot every `pending` row flips to `failed{step, code:'DAEMON_RESTARTED'}` (nothing can be running yet); a periodic sweep (every 60 s) flips a `pending` row with no in-flight machine and no update for 30 s the same way, and `retry` on such an orphan flips-and-resumes instead of 409. Nothing auto-resumes (a retry needs a live actor lease). Per-step timeouts: REST 30 s, pushes `GIT_TIMEOUTS.push`.

### 3.3 Rollback policy

- Failure at any step keeps the local project row with `scaffold.state='failed'` and a Retry action (`POST /api/projects/:id/gitlab/scaffold/retry`, same gates as create, resumes at `step`). The id the UI subscribed to never disappears (G5).
- After `create_repo` the GitLab repo is **never** deleted by the daemon. `DELETE /api/projects/:id` removes clones and rows only; UI copy says the team space keeps the repo and offers "Open in GitLab ↗" when `webUrl` is set.
- Runs on a project whose scaffold is not `ready` are refused at run start with 409 `PROJECT_SCAFFOLD_PENDING` (beside the F14c `ensureUserClone` await); `guardWritable` keeps `skipped:'gitlab-pending'` for background callers.

### 3.4 Async delivery

`POST /api/projects` returns once the row is written; `scaffoldService.inFlight: Map<projectId, Promise>` tracks the detached machine. Each transition emits `emitProjectEvent(projectId, { type:'scaffold-changed', projectId, state, step, code, at })` (`server.ts:1680`). `GET /api/projects/:id/gitlab/status` gains `scaffold` so a reconnecting client resyncs without SSE replay; the pending view also polls it every 5 s while pending.

### 3.5 Bootstrap push gate (`refs.ts` + `git.ts` + `scaffold-store.ts`)

```ts
// refs.ts
declare const bootstrapBrand: unique symbol;
export type BootstrapRefspec = string & { readonly [bootstrapBrand]: true };
/** `refs/heads/<default>:refs/heads/<default>`; the only refspec that may target the default branch. */
export function bootstrapRefspec(defaultBranch: string): BootstrapRefspec;   // isDefaultBranchName or GITLAB_REF_INVALID

// scaffold-store.ts
export type BootstrapTicket = { readonly projectId: string; readonly claimedAt: number; readonly [ticketBrand]: true };
/** UPDATE project_gitlab_scaffold SET bootstrap_claimed_at=? WHERE project_id=? AND state='pending' AND step='bootstrap'; 0 rows → GITLAB_BOOTSTRAP_CLOSED 409. */
claimBootstrapTicket(projectId: string): BootstrapTicket;

// git.ts  GitRunOptions += { pushKind?: 'own' | 'bootstrap'; bootstrapTicket?: BootstrapTicket }
```

`assertPushShape` (`git.ts:230-242`) becomes: `pushKind === 'bootstrap'` → require `bootstrapTicket` with `claimedAt` within 10 min, spec `refs/heads/<d>:refs/heads/<d>` with `isDefaultBranchName(d)`; otherwise the landed own-branch rule. Argv shape (`--porcelain -- <url> <spec>`, no force flags) is unchanged for both kinds. `GitRemote.pushBootstrap(actor, repo, path, spec: BootstrapRefspec, ticket)` is the only caller; guard G8 restricts the identifiers `bootstrapRefspec`/`pushBootstrap`/`claimBootstrapTicket` to `refs.ts`, `git-remote.ts`, `scaffold.ts`, `scaffold-store.ts` and tests. `commitStaged` mirrors this locally: on `repo.layout==='external'`, `input.ref` must parse with `parseOwnBranch` (`refs.ts:26`) or equal `localDefaultBranchRef(default)` with `input.parent === null`; anything else throws before `commit-tree`.

---

## 4. Own-line commits and push

### 4.1 `own-line.ts`

```ts
export interface OwnLineService {
  ensure(actor: RunActor, project: GitLabProjectRecord, slug?: string): Promise<{ ref: OwnBranch; created: boolean }>;  // local ref; NO network
  push(actor: RunActor, project: GitLabProjectRecord, opts: { versionId: string | null; trigger: 'run' | 'edit' | 'manual' | 'scaffold' }): Promise<PushOutcome>;  // one `push` lease
  listLines(actor: RunActor | null, project: GitLabProjectRecord): Promise<ProjectBranches>;   // for-each-ref, last fetched state; NO network
}
```

`ensure` computes `ownBranchFor(actor, slug)` (`refs.ts:54`); if `refs/remotes/origin/<ref>` exists → `update-ref refs/heads/<ref> <sha>` (CAS from zero), else from `remoteTrackingRef(default)` (`refs.ts:100`). `push` runs under `withRepoLock`: `remote.push(actor, repo, path, pushRefspec(actor, ownRef))` (`git-remote.ts:46`) → upsert `project_gitlab_sync { last_push_at, last_push_version_id, push_failures:0, last_error_code:null }` → SSE `gitlab-sync-changed`. On `GITLAB_PUSH_REJECTED` (non-ff: someone pushed my line from outside) → `push_failures++`, `last_error_code`; never force, never fetch-and-merge here (F14g owns combining).

### 4.2 `commitStaged(ref)` and `guardWritable`

`CommitInput` (`repo.ts:452`) gains `ref?: string` (default `MAIN_REF`); `refArgs` at `repo.ts:640-642` and `refLockPaths` (`:566`) use it. `readHead` already follows `repoRef()` (`:136`). `guardWritable` (`index.ts:492-504`) line `:501` becomes: `gitlab-unmaterialized` → `skipped:'gitlab-pending'`; `gitlab` → require `actor.gitlab` (else `actor-required`), require `scaffold.state==='ready'` (else `gitlab-pending`), then `ownLine.ensure` and return `{ ok:true, root, repo: withOwnRef(c.repo, ref) }`. `doCommit` (`:527`) takes that handle instead of `ensureRepo(root)` for GitLab repos. First own commit's parent is `remoteTrackingRef(default)`'s sha. Trailers unchanged plus `OD-Work: <slug>` (G4) so `log --first-parent main` after merges groups by line.

### 4.3 Run success (`server.ts:13117-13154`) and manual edits

After `commitRun` returns `committed` and the existing persistence (`run.historyVersionId`, `setMessageHistoryVersionId`) runs, and only when `isGitLabBacked(projectRecord.metadata)`: `void ownLine.push(run.actor, project, { versionId, trigger:'run' })` with its own try/catch. Failure → `design.runs.emit(run, 'diagnostic', { type:'team_sync_failed', code, versionId, retryable:true })` next to `history_commit_failed` (`:13154`); the run stays `succeeded` (J5). Manual edits: `commitEdit` (`index.ts:687`) checks `isGitLabBacked` and calls `commitNow` (`:643`) then `push(trigger:'edit')` — the service-level `coalesceMs` (`:252`) is untouched, managed projects keep the 1.5 s debounce (G3). Retry: `POST /api/projects/:id/gitlab/push` → `push(trigger:'manual')`. No automatic retry loop (lease budget, F14b 60/min); the UI chip's Retry is explicit. Subject env (`server.ts:2023`) gains `OD_GITLAB_BRANCH=<own short ref>`, `OD_GITLAB_PAGES_URL=<per-ref URL or unset>`.

---

## 5. Publish

### 5.1 Preflight — `POST /api/projects/:id/publish/preflight` (one `fetch` lease)

```ts
export interface PublishPreflight {
  ownHead: string; teamHead: string; mergeBase: string; aheadOfTeam: number; behindTeam: number;
  changes: Array<{ path: string; status: 'A' | 'M' | 'D' | 'R'; kind: 'page' | 'asset' | 'code' }>;   // diff-tree --name-status mergeBase..ownHead
  clashes: string[];                                                                             // merge-tree conflicted paths; [] when behindTeam === 0
  policy: { mergePolicy: 'direct_merge' | 'requires_approval'; requiredApprovals: number };
  review: null | { iid: number; state: 'opened'; approvals: number; required: number; webUrl: string; updatedAt: number; canMerge: boolean };
  pagesUrl: string | null;
}
```

1. `clones.fetchUserClone(actor, project, { force:true })` → `teamHead = refs/remotes/origin/<default>`, `ownHead = readHead(ownRef)`, `mergeBase = remote.mergeBase()` (`git-remote.ts:59`); `rev-list --count` both ways.
2. `behindTeam > 0` → `merge-tree --write-tree --name-only -z <ownHead> <teamHead>` (allowlisted `git.ts:47`; git < 2.38 → 501 `GITLAB_CONFLICTS_GIT_TOO_OLD`). Exit 1 → `clashes`; exit 0 → keep the tree oid.
3. Policy: `hub.workspaceSettings(controlKey, metadata.gitlab.workspaceId)` (`hub-client.ts:64`); hub 5xx → 503 `GITLAB_UNAVAILABLE` (never assume `direct`). Personal namespace → `direct_merge` fixed.
4. Review: `GET /merge_requests?source_branch=<own>&target_branch=<default>&state=opened` → first; `GET /merge_requests/:iid/approvals` → `approved_by.filter(u => u.user.id !== author.id).length` (author excluded, D8; `approvals_required` from GitLab ignored — CE reports 0).

### 5.2 Publish — `POST /api/projects/:id/publish { title?, note?, expectedOwnHead }` (one `publish` lease)

```
preflight (same lease)
├─ clashes.length > 0                  → 409 PUBLISH_HAS_CLASHES { clashes }              nothing sent
├─ expectedOwnHead !== ownHead          → 409 HISTORY_REF_MOVED                            a run landed while the sheet was open (G10)
├─ aheadOfTeam === 0                    → 200 { kind:'nothing_to_publish' }
├─ behindTeam > 0 (clean)               → combine commit ON MY LINE: commit-tree <tree> -p ownHead -p teamHead,
│                                          `chore: combine with team version` + OD-Kind: merge, OD-Merge-Base, OD-Work; update-ref ownRef CAS (never porcelain merge)
├─ ownLine.push()                        → GITLAB_PUSH_REJECTED → 409 (sheet: "Your work changed elsewhere — refresh")
├─ review === null                       → POST /merge_requests { source_branch, target_branch, title, description, squash:false, remove_source_branch:false }
│  review !== null                       → PUT /merge_requests/:iid { title?, description? }            → kind:'review_updated' unless merged below
├─ policy direct_merge                   → mergeWithPrecondition(iid)                                   (§5.3)
└─ policy requires_approval              → count < required  → { kind:'in_review', approvals:{ required, current } }   ZERO /merge calls
                                           count >= required → mergeWithPrecondition(iid)                (G9 "Publish now"; same rules)
```

Store `iid` in `project_gitlab_sync.open_mr_iid`. The MR is never closed by the daemon; `remove_source_branch:false` keeps the own line alive so history continues on it. Emit `review-changed { projectId, iid, state, approvals }` after every publish call.

### 5.3 `mergeWithPrecondition` — exact CE sequence

```
GET  /projects/:pid/merge_requests/:iid            → { sha, detailed_merge_status, author.id }
GET  /projects/:pid/merge_requests/:iid/approvals  → { approved_by:[{ user:{ id } }] }   # exists on CE; approvals_required is 0 there
count = approved_by minus author
requires_approval && count < required              → 409 PUBLISH_APPROVALS_REQUIRED { required, current }   (no /merge)
PUT  /projects/:pid/merge_requests/:iid/merge { sha, squash:false, should_remove_source_branch:false, merge_when_pipeline_succeeds:false }
```

Mapping: 200 → `{ kind:'merged', iid, mergeCommit, webUrl, pagesUrl }` then `fetchUserClone(force)` so `origin/<default>` advances; 405 (not mergeable / conflict / pipeline) → 409 `GITLAB_MERGE_BLOCKED { reason:'blocked', message }`; 409 `SHA does not match HEAD of source branch` → 409 `GITLAB_MERGE_BLOCKED { reason:'moved' }` — the caller re-runs publish (new fetch, new preflight), the daemon never loops; 422 → `'blocked'`; 401 → `retry.rejected()` once (F14c lease); 403 → `GITLAB_FORBIDDEN` with GitLab's `message` verbatim, no retry, no other identity (J8).

Race of two `direct_merge` publishers A and B: both preflight against the same `teamHead`; A merges first; B's `PUT /merge` carries `sha=<B head>` — if B's MR is still mergeable GitLab performs a true merge (both changes land, correct); if it now conflicts GitLab answers 405 → B sees "the team version changed — publish again" and the next preflight surfaces the clashes (F14g resolves). The `sha` precondition guarantees B never merges a head it did not preflight. Residual (documented in `docs/deployment/multi-user.md`): a Maintainer clicking Merge in GitLab's UI bypasses the daemon's approval count — CE has no server-side approval rules; `requires_approval` protects the daemon's button, not GitLab's.

```ts
export type PublishResult =
  | { kind: 'merged'; iid: number; mergeCommit: string; webUrl: string; pagesUrl: string | null }
  | { kind: 'in_review' | 'review_updated'; iid: number; webUrl: string; approvals: { required: number; current: number }; pagesUrl: string | null }
  | { kind: 'nothing_to_publish' };
```

---

## 6. Pages on CE — probe and CI file (`pages-ci.ts`)

### 6.1 Probe (`probe_pages`)

Parallel deployments (`pages.path_prefix`) are a Premium/Ultimate feature; a version number cannot tell the tier (judge P-2). The probe therefore reads capability, not version:

1. `GET /api/v4/metadata` → `{ version, enterprise }` (documented since 15.6; 404/403 → treat `enterprise:false`).
2. `GET /projects/:id` → `pages_access_level`; `'disabled'` → `pagesMode:'none'`.
3. `GET /projects/:id/pages` → 200 `{ url, … }` → `pagesUrl` (hub `GITLAB_PAGES_URL` override wins when set); 403/404 → `pagesUrl` from `gitlabUrls().pages(path)` (`urls.ts:39`) or null.
4. `pagesMode = 'path-prefix'` **iff** `enterprise === true` ∧ `version >= 17.9` ∧ step 3 returned 200; otherwise `'subfolder'`. Any thrown error → `'unknown'` (file still committed as `subfolder`; `pagesUrl:null`).

The mode is recorded once in `metadata.gitlab.pagesMode` so an instance upgrade never silently changes an existing project's layout. Per-ref link: `${pagesUrl}/${refSlug(ref)}/` in both modes by construction; `refSlug` mirrors `CI_COMMIT_REF_SLUG` (lowercase, `[^a-z0-9]` → `-`, trim `-`, ≤ 63 chars) and T-pages-c cross-checks it against the shell in the CI file.

### 6.2 `.gitlab-ci.yml` — `subfolder` (default; CE-safe)

A Pages artifact replaces the whole site, so copying only `$CI_COMMIT_REF_SLUG` would wipe every other line's folder on each push (judge P-3). The job rebuilds **every** `main`/`od/*` folder from refs on every pipeline — no artifact inheritance, no job-token artifact fetch. `resource_group` serializes concurrent pipelines; busybox-safe (`alpine/git`), no GNU `tar --wildcards`.

```yaml
pages:
  stage: deploy
  image:
    name: alpine/git:latest
    entrypoint: [""]   # the image's ENTRYPOINT is `git`; the docker executor must be able to start a shell
  tags: [docker]
  variables:
    GIT_DEPTH: "0"
    GIT_STRATEGY: clone
  resource_group: pages
  script:
    - git fetch --no-tags origin '+refs/heads/*:refs/remotes/origin/*'
    - rm -rf public && mkdir public
    - |
      for ref in $(git for-each-ref --format='%(refname:short)' refs/remotes/origin/); do
        name="${ref#origin/}"
        case "$name" in HEAD) continue;; main|od/*) ;; *) continue;; esac
        slug=$(printf '%s' "$name" | tr 'A-Z' 'a-z' | sed 's/[^a-z0-9]/-/g; s/^-*//' | cut -c1-63 | sed 's/-*$//')   # cut, THEN strip trailing dashes — same order as refSlug
        mkdir -p "public/$slug"
        git archive --format=tar "$ref" | tar -x -C "public/$slug"
        find "public/$slug" -type f ! \( -name '*.html' -o -name '*.htm' -o -name '*.css' -o -name '*.js' -o -name '*.svg' -o -name '*.png' -o -name '*.jpg' -o -name '*.jpeg' -o -name '*.webp' -o -name '*.artifact.json' \) -delete
        find "public/$slug" -type d -empty -delete
      done
  artifacts:
    paths: [public]
  rules:
    - if: $CI_COMMIT_BRANCH
```

`path-prefix` mode: the parent §2.7 snippet plus the same `image: { name: alpine/git:latest, entrypoint: [""] }`, `tags: [docker]`. Both constants exported as `PROJECT_HISTORY_GITLAB_CI_V1[pagesMode]`; `none`/`unknown` commit the `subfolder` file (harmless without runners). `tags` is a hard default now; a hub workspace setting comes later (decision 3).

---

## 7. HTTP, contracts, SSE

### 7.1 Routes (`routes/project/gitlab-publish.ts`, registered beside `registerProjectGitLabRoutes`; same `gate()`/`sendGitLabError` as `gitlab.ts:38-84`)

| Route | Gate | Lease | Result |
|---|---|---|---|
| `POST /api/projects` (gitlab body) | §3.1 | per step, async | 202 project with `scaffold.pending` |
| `POST /api/projects/:id/gitlab/scaffold/retry` | create gates; `scaffold.state==='failed'`; `scaffoldedBy === actor.hubUserId` or workspace owner/admin | per step | 202 `{ scaffold }` / 409 `SCAFFOLD_IN_PROGRESS` |
| `POST /api/projects/:id/gitlab/push { ref? }` | write; actor.gitlab; `assertOwnBranchRef` (403 `GITLAB_BRANCH_NOT_OWNED`); not busy | `push` | `{ pushed, versionId, at }` |
| `GET /api/projects/:id/gitlab/branches` | read; actor optional | none | `ProjectBranches { team:{ head, updatedAt }; mine:[{ slug, ref, head, ahead, behind, review, isCurrent }]; teammates:[{ owner:{ gitlabId, username }, slug, head }] }` from `forEachRef('refs/remotes/origin/od/')` + `parseOwnBranch`; no fetch |
| `POST /api/projects/:id/gitlab/branches { slug }` | write; actor.gitlab | `push` | `ownLine.ensure(slug)` + push → 201 line (switching is F14e) |
| `POST /api/projects/:id/publish/preflight` | write; actor.gitlab; scope; `scaffold ready`; not busy | `fetch` | `PublishPreflight` |
| `POST /api/projects/:id/publish` | same + `enforceWorkspaceProjectMutation` | `publish` | `PublishResult` / 409s |
| `GET /api/projects/:id/gitlab/status` | existing `gitlab.ts:80` | none | + `scaffold`, `sync:{ state:'pushed'|'pending'|'failed', lastPushVersionId, ownHead, pushFailures, lastErrorCode }`, `ownBranch`, `review`, `pagesUrl`, `mergePolicy` |

Every `:ref`/`slug` input passes `parseOwnBranch`/`SLUG_RE` before anything spawns. Single-user → 409; no actor → 403 on every mutation.

### 7.2 Contracts

`GitLabProjectMetadata` (`project-gitlab.ts:16`) += `namespaceKind`, `groupId`, `workspaceId`, `pagesMode: 'path-prefix'|'subfolder'|'none'|'unknown'`, `pagesUrl`, `scaffold: { state; step; code; attempt; updatedAt; warnings? }`, `scaffoldedBy`. New `api/project-publish.ts`: `PublishPreflight`, `PublishResult`, `ProjectBranches`, route paths. `ProjectHistoryAvailability.remote.branch` becomes the own short ref. `db.ts`: `project_gitlab_sync += open_mr_iid INTEGER`; new `project_gitlab_scaffold` (§3.2).

### 7.3 Errors and SSE

New codes (`errors.ts:361` block): `GITLAB_MAINTAINER_REQUIRED` 403, `GITLAB_PROJECT_EXISTS` 409, `GITLAB_BOOTSTRAP_CLOSED` 409, `SCAFFOLD_IN_PROGRESS` 409, `PROJECT_SCAFFOLD_PENDING` 409, `GITLAB_MERGE_BLOCKED` 409, `PUBLISH_HAS_CLASHES` 409, `PUBLISH_APPROVALS_REQUIRED` 409, `HISTORY_REF_MOVED` 409, `GITLAB_CONFLICTS_GIT_TOO_OLD` 501. GitLab `message` rides in `details.gitlabMessage` after `scrub()`. SSE `ProjectEvent += 'scaffold-changed' { state, step, code, at } | 'review-changed' { iid, state, approvals }`; `gitlab-sync-changed` (`project-gitlab.ts:70`) reused for push state.

---

## 8. Web

Vocabulary (parent §5.0, D19): UI says *version / your work / team version / publish to team / send for review / in review*; never sha, branch, commit, MR, push, repo, merge. GitLab appears only as "Open in GitLab ↗". The F13e W1 locale regex test extends to the `newProject.where*`, `teamWork.*`, `publish.*` namespaces; `checkProjectHistoryVocabulary` (`scripts/guard.ts:2031`) covers the new components.

### 8.1 J1 — create in a group (`GitLabNamespacePicker` inside `NewProjectPanel`, multi-user only)

```
A · picker loaded  (GET /api/gitlab/groups?minAccessLevel=40&refresh=1 on open)
┌ New project ───────────────────────────────────────────────────────┐
│ Name   [ Checkout redesign                              ]          │
│ Where  [ ◉ Only me                                    ▾ ]          │
│        │ Only me                      · publishes directly         │
│        │ ─ Teams you can create in ─────────────                   │
│        │ Platform Design              · publishes directly         │
│        │ Marketing / Web              · needs 1 approval           │
│        │ Only teams where you can manage settings are listed.      │
│ Start from [ Landing page ▾ ]   Design system [ Acme DS 1.4 ▾ ]    │
│                                              [Cancel] [Create]     │
└────────────────────────────────────────────────────────────────────┘
B · 428 GITLAB_SCOPE_UPGRADE_REQUIRED → "Only me" + ⓘ Connect Design Loom to your GitLab projects first. [Connect…] → F14a consent sheet
C · hub 503 → "Only me" only; teams row greyed "Teams unavailable right now"
D · single-user → the Where row does not render (modal byte-identical)
E · 202 → ProjectCreationPendingView
│  ○ Creating "Checkout redesign" in Platform Design…                │  step copy: Creating your project… / Saving the first version… /
│    Setting up the team space · this takes a moment                 │             Setting up team protection… / Preparing your work…
F · scaffold-changed { state:'failed' }
│  ⚠ Couldn't finish setting up in Platform Design.                  │  code → plain words, e.g. GITLAB_MAINTAINER_REQUIRED →
│    Your project is here and safe.  [Try again] [Details]           │  "You need to be able to manage this team's settings"; Details shows "Open in GitLab ↗" when webUrl is set
G · ready → ProjectView; History header "History · Your work"
```

Policy text per row comes from `GitLabGroupItem.mergePolicy/requiredApprovals` (`packages/contracts/src/api/workspace-settings.ts:73`). `App.tsx handleCreateProject` forwards `gitlab`, treats 202 like 200 and keeps `pendingCreation` until `scaffold-changed` reports `ready`/`failed`.

### 8.2 J2 — run status chip (`chat/RunSyncChip.tsx`, pure `runtime/chat/run-sync-chip.ts`)

```
[ View this version ] · Saved to team space ✓                    pushed   (lastPushVersionId === historyVersionId, OR sync.ownHead === lastPushVersionId — everything on the line is saved)
[ View this version ] · ○ Saving to team space…                  pending  (latest message only; the line head is ahead of the pushed head)
[ View this version ] · ⚠ Not yet saved to team space · Retry    failed   (latest message only, pushFailures > 0; Retry → POST /gitlab/push)
older message whose version is not the saved head → no chip; run failed / no files changed → no chip (F13e rule, run-version-chip.ts)
```

`lastPushVersionId` is the LINE HEAD at push time (a later run, publish's combine commit or a branch create moves it), so `status.sync` also carries `ownHead` (local head of the current line). Input `{ historyVersionId, isGitLab, isLatest, sync }` → `'pushed'|'pending'|'failed'|null`; driven by `gitlab-sync-changed` → `GET /gitlab/status`, not by parsing diagnostics (`build-turn-blocks.ts` drops them) (G6). `ProjectHistoryPanel.tsx:291` header reads `History · Your work · N versions` and gains the **Publish to team** button when `availability.remote.branch` is set.

### 8.3 J4 — publish sheet (`PublishSheet.tsx`, pure `runtime/publish/publish-sheet-state.ts`)

```
1 · preflight           ○ Checking what changed…
2 · clean, direct       Your work is 3 versions ahead of the team version.
                        + pricing.html  new  [Preview]   ~ index.html  changed  [Compare]   − old-hero.svg  removed
                        Title [ … ]  Note [ … ] (optional)
                        ⓘ Platform Design publishes directly — the team version updates as soon as you confirm.
                                                                              [Cancel] [Publish]
3 · clean, approval(n)  ⓘ Marketing / Web needs 1 approval before the team version changes.   [Cancel] [Send for review]
4 · already in review   ● In review · 0 of 1 approvals · updated 14:32  [Open in GitLab ↗]
                        Sending again updates the review with your latest versions.            [Cancel] [Update review]
4b· approvals ≥ n       ● Approved · 1 of 1                                                     [Cancel] [Publish now]
5 · team moved, clean   The team version moved since you started (2 versions by Mei). They combine cleanly —
                        a combined version is added to your work first.
6 · clashes (409)       ⚠ index.html changed on both sides. Resolving clashes arrives in a later update. [Close]
7 · nothing to publish  Your work already matches the team version. [Close]
8 · merged              toast "Published to Platform Design"; history rows unchanged
9 · in_review           strip "● In review · 0 of 1 approvals"
10· GitLab 403/405      GitLab didn't allow this: <verbatim message>  [Open in GitLab ↗]
11· HISTORY_REF_MOVED   Your work changed while this was open — checking again… (auto re-preflight once)
```

`[Compare]` reuses `VersionCompareView` (`FileWorkspace.tsx`) with `from = mergeBase, to = ownHead`. The sheet opens with `GET /gitlab/status` + `POST /publish/preflight`; the CTA label, policy sentence and mode are a pure function of `PublishPreflight`.

---

## 9. CLI (`cli.ts:7584 runProject`; `--json` prints route bodies verbatim; human output passes the H9 regex via `cli-format.ts`)

```
od project create --name <t> (--gitlab-group <id|full/path> | --gitlab-personal) [--slug s] [--skill id] [--design-system id] [--wait] [--json]
od project scaffold-retry <id> [--wait] [--json]
od project sync <id> [--json]                       # POST gitlab/fetch {force:true} then POST gitlab/push when pending; exit 6 on push failure
od project publish <id> [--title t] [--note-file <path|->] [--dry-run] [--json]   # --dry-run = preflight; exit 0 merged|in_review|nothing, 3 clashes, 6 blocked/forbidden/moved
od project branches <id> [--json]                   # "Team version · updated yesterday / Your work (current) · 12 versions · saved / Mei's work · in review"
od project branch <id> <slug> [--json]              # POST gitlab/branches
```

`--gitlab-group <full/path>` resolves through `GET /api/gitlab/groups?minAccessLevel=40`; not found → exit 6 "not a team you can create projects in". `--wait` follows `scaffold-changed` (or polls status) and prints step copy; exit 6 on `failed`.

---

## 10. Fake GitLab extensions

`e2e/lib/collab-hub-core/fake-gitlab.ts` (REST at `:142-146`) and `apps/daemon/tests/gitlab/fake-gitlab-server.ts` (REST subset for daemon unit tests, G7) both gain:

- `POST /api/v4/projects` (replaces the 501): caller's `accessLevel(namespace) >= 40` else 403 (personal always ok); duplicate path → 400 `{ message:{ name:['has already been taken'] } }`; records body for T-scaffold-a assertions; bare repo with `receive.denyNonFastForwards`.
- `GET /groups/:id/members/all/:uid`, `GET /groups/:id`; `GET /projects/<ns>%2F<slug>` with `creator_id`, `empty_repo`.
- `protected_branches` POST/GET/DELETE → drives `writeProtectHook` (`:100`); `push_access_level:0` rejects everyone, `od/*` glob via `case`.
- `merge_requests`: `GET ?source_branch&target_branch&state`, `POST`, `GET /:iid` (`sha`, `author`, `detailed_merge_status`), `PUT /:iid`, `GET /:iid/approvals` (`approved_by`; no approval-rules routes on `edition:'ce'`), `POST /:iid/approve` (self-approval recorded so the daemon's exclusion is what is tested), `PUT /:iid/merge` (requires body `sha === head(source)` else 409 `SHA does not match HEAD of source branch`; conflict → 405; else a real merge commit in the bare repo; `mergeLog:[{ iid, token4, sha }]`); `blockMerge(iid)`, `failNext('merge-forbidden'|'sha-mismatch')`.
- `GET /metadata` `{ version:'17.6.0-ce', enterprise:false }` (settable), `GET /projects/:id/pages` 404 by default, `pagesCapability('parallel'|'single'|'off')`.
- `requestLog` gains `body?`; `pushLog` already records refspecs (`:37`). Helper `withScaffoldedProject(hub, gitlab, memberId)` drives the real `POST /api/projects` and awaits `scaffold-changed.ready` (production HTTP only).

---

## 11. Red specs (red at `8b64bd012c`)

| ID | File | Assertion |
|---|---|---|
| **T3-d** | `tests/gitlab/refs.test.ts` | `bootstrapRefspec` only yields `refs/heads/<default>:refs/heads/<default>`; `pushRefspec` can never target the default branch; push with a bootstrap spec and `pushKind !== 'bootstrap'` or no ticket throws pre-spawn; `commitStaged` on `layout:'external'` with the default ref and `parent !== null` throws before `commit-tree` |
| **T-boot-a** | `tests/gitlab/scaffold.test.ts` | `claimBootstrapTicket` succeeds at step `bootstrap`, refuses (`GITLAB_BOOTSTRAP_CLOSED`) at `protect`/`own_line`/`ready`/`failed{protect}`; a ticket older than 10 min is refused by the gate |
| **T-boot-b** | same | after READY, calling `pushBootstrap` with a forged spec → zero spawns; a direct `git push` to `main` against the fake with the user's token → hook rejects (protection) |
| **T-scaffold-a** | same | happy path: exactly one `pushLog` entry targeting `main`, before both `protected_branches` POSTs; own-line push after; `requestLog` order members→group→create→(clone)→(push)→protect×2→(push)→metadata/pages; create body flags; templates + `.gitlab-ci.yml` in the bootstrap commit; `scaffold.state==='ready'`, `pagesMode==='subfolder'` |
| **T-scaffold-b** | same | fault injected at each step → `failed{step}`, project row kept, fake project count unchanged after failure, no `od/*` ref when failing at or before `protect`; retry resumes at `step` with no duplicate `POST /projects`, bootstrap push or protection |
| **T-scaffold-c** | same | create timed out after creation → retry adopts via `GET /projects/<path>` (creator match ∧ empty), no duplicate; stranger non-empty repo at the path → `GITLAB_PROJECT_EXISTS`, nothing pushed (group and personal) |
| **T-scaffold-d** | same | `DELETE /api/projects/:id` after a remote failure never issues `DELETE /api/v4/projects`; clones removed |
| **T-scaffold-state** | same | boot with a pending row → `failed{DAEMON_RESTARTED}`; run start during pending/failed → 409 `PROJECT_SCAFFOLD_PENDING`; fetch during scaffold → `WORK_LINE_BUSY`; second retry → `SCAFFOLD_IN_PROGRESS` |
| **T-gate-a** | `tests/gitlab/maintainer-gate.test.ts` | hub groups cache says Maintainer, fake GitLab `members/all` says 30 → 403 `GITLAB_MAINTAINER_REQUIRED`, zero `POST /projects`; picker request carries `minAccessLevel=40&refresh=1` |
| **T-gate-b** | same | Maintainer at `verify_access`, demoted before `protect` → `failed{protect}` same code; no own line pushed; repo kept |
| **T4-a** | `tests/gitlab/publish.test.ts` | `requires_approval/1` → MR opened, `mergeLog.length===0`, `in_review {0 of 1}`; V approves → publish → one `/merge` with `token4` = requester's; U self-approves only → still no merge |
| **T4-b** | same | `direct_merge` → one `PUT /merge` with `sha === fake.headOf(ownRef)`, `squash:false`, requester bearer; MR and source branch remain |
| **T4-c** | same | two publishers: A merges; B's non-conflicting merge succeeds; B's conflicting merge → 405 → 409 `GITLAB_MERGE_BLOCKED{blocked}`, exactly one `/merge` from B, no force, no other identity |
| **T4-d** | same | `failNext('merge-forbidden')` → 403 `GITLAB_FORBIDDEN` with the fake's message verbatim; one `/merge` total |
| **T4-e** | same | source advanced between GET and merge → 409 `reason:'moved'`, one `/merge`; stale `expectedOwnHead` → 409 `HISTORY_REF_MOVED` before any network write |
| **T4-f** | same | conflicted preflight → 409 `PUBLISH_HAS_CLASHES{['index.html']}` and no push/MR after the fetch; clean-behind → two-parent combine commit on the own line with `OD-Kind: merge`, local `main` untouched, no `merge`/`checkout` in `calls[]` |
| **T10-a** | `tests/gitlab/own-line.test.ts` | run commit lands on `refs/heads/od/<id>-<user>/main`, never `refs/heads/main`; trailers incl. `OD-Work: main`; after direct merge `log --first-parent main` in the fake bare lists every `OD-Run-Id` (squash never) |
| **T10-b** | same | commit on a foreign actor's ref → `GITLAB_BRANCH_NOT_OWNED`; `POST /gitlab/push` with `od/<other>/x`, `main`, `refs/tags/v1`, `+refs/heads/…` → 403/400, zero spawns |
| **T10-c** | `tests/gitlab/run-push.test.ts` | fake `failNext('unavailable')` on receive-pack → run `succeeded`, `historyVersionId` set, diagnostic `team_sync_failed{retryable:true}`, `push_failures===1`; `POST /gitlab/push` → `push_failures===0`, SSE `gitlab-sync-changed` |
| **T10-d** | same | manual edit on a GitLab project commits immediately and pushes (virtual clock); managed project keeps the 1.5 s debounce |
| **T-lease-count** | scaffold + publish tests | fake hub purpose log: scaffold happy path = `[api, clone, push, api, push, api]`; retry = only the resumed steps'; publish = one `publish`; preflight = one `fetch`; branch create = one `push` |
| **T-pages-a** | `tests/gitlab/pages.test.ts` | `enterprise:false` + 17.9 + pages 200 → `subfolder`; `enterprise:true` + 17.9 + 200 → `path-prefix`; `enterprise:true` + 17.2 → `subfolder`; `pages_access_level:'disabled'` → `none`; probe error → `unknown`, scaffold `ready`; committed file byte-equals the constant, contains `tags: [docker]`, `image: alpine/git`, `GIT_DEPTH: "0"` |
| **T-pages-b** | same | `POST /files` on `.gitlab-ci.yml` → 400; agent write filtered by `stagePathFilters` |
| **T-pages-c** | same | `refSlug()` equals the CI shell slug for `main`, `od/12-mei/main`, `od/7-Ann_B/Hero.v2`; running the job script against a bare repo with three refs yields `public/main/`, `public/od-12-mei-main/`, `public/od-7-ann-b-hero-v2/` each with only allowlisted files, and a second run with one ref removed still rebuilds the others |
| **T-routes** | `tests/gitlab/routes-publish.test.ts` | every mutation without actor → 403; single-user → 409; `/gitlab/branches` never fetches (`requestLog` unchanged); bodies carry no host path/token; CLI `--json` shapes; exit codes 0/3/6; human output passes H9 |
| **T-guard** | `pnpm guard` | `bootstrapRefspec`/`pushBootstrap`/`claimBootstrapTicket` only in the §3.5 files + tests; `/api/v4` only in `gitlab-api.ts`; `gitlab.com` guard green |
| **W-1** | web vitest | `publish-sheet-state` table for states 1–11; `run-sync-chip` three states + hidden; locale regex over the new namespaces |
| **E-1** | `e2e/tests/gitlab/{scaffold,publish,run-push}.test.ts` | U (Maintainer) creates in group → ready; V (Developer) create → 403 and picker empty; U run (mock CLI) → chip `pushed`; U publish under `requires_approval` → MR, no merge; V approves → U publish → merged; V's `users/V/` untouched |
| **E-2** | `e2e/ui/gitlab/new-project-picker.spec.ts` | picker lists only ≥ 40 groups + "Only me" with policy copy; old scope → consent sheet; pending → ready renders "Your work" |

Gates: `pnpm guard`, `pnpm typecheck`, `pnpm --filter @open-design/daemon test`, `pnpm --filter @open-design/contracts test`, `pnpm --filter @open-design/web test`, e2e `gitlab` set.

---

## 12. Implementation order

1. `refs.ts` `bootstrapRefspec` + `git.ts` `pushKind`/ticket gate + `commitStaged(ref)` + external-layout assertion; T3-d.
2. `gitlab-api.ts` (token-argument client, error mapper) + fake REST extensions in both fakes; T-guard rule.
3. `pages-ci.ts` constants + probe + `refSlug`; T-pages-a/b/c (freeze the byte-exact file here).
4. `db.ts` migration + `scaffold-store.ts` (`claimBootstrapTicket`) + `scaffold.ts`; T-boot-*, T-scaffold-*, T-gate-*, T-lease-count.
5. `POST /api/projects` gitlab mode (templates deferred) + retry route + SSE + pending view states E–G.
6. `own-line.ts` + `guardWritable`/`doCommit` + `commitEdit` immediate path + `OD-Work` + `server.ts` push-after-commit + env facts; T10-*, T-scaffold-state.
7. `publish.ts` (preflight, combine, MR, `mergeWithPrecondition`) + routes; T4-*.
8. `/gitlab/branches`, `/gitlab/push` + CLI verbs + `cli-format.ts`; T-routes.
9. Web J1/J2/J4 + pure state modules + i18n + vocabulary tests; W-1.
10. e2e E-1/E-2; docs: `docs/deployment/multi-user.md` (CE residuals: GitLab UI merge bypasses the daemon count; Pages full-rebuild cost), AGENTS.md line for `.gitlab-ci.yml` as daemon-owned.

---

## 13. Out of scope

Review screen, `/approve`, `/reviews/:iid/merge` (F14f); clash resolver and any three-way content merge (F14g); work-line switcher and `currentRef` switching (F14e); design systems in GitLab (F14h); hub workspace setting for runner tags/image; automatic push retry/backoff; Pages viewer bridges (links are outbound only); deletion of GitLab repositories from the daemon (never).

---

## 14. Decisions (each judge point resolved)

| # | Point | Resolution |
|---|---|---|
| **D1** | Bootstrap push refused by the landed gate (`git.ts:235`, judge P-1) | `git.ts` is edited: `pushKind:'bootstrap'` accepts `BootstrapRefspec` only with a single-use `BootstrapTicket` claimable by SQL CAS while `step='bootstrap'`; refused at every later state (T-boot-a/b). Own-branch rule and argv shape unchanged. Guard G8 pins the identifiers to four files. |
| **D2** | Pages mode from version alone is wrong on CE (judge P-2) | Capability probe: `GET /metadata.enterprise` ∧ version ≥ 17.9 ∧ `GET /projects/:id/pages` 200 → `path-prefix`; anything else → `subfolder`; `pages_access_level:'disabled'` → `none`; error → `unknown`, never fatal. Default on CE is `subfolder`. |
| **D3** | Subfolder job wipes sibling folders (judge P-3) | Job rebuilds every `main`/`od/*` folder from refs each pipeline (full fetch, `GIT_DEPTH: 0`, `resource_group`), busybox-safe filtering with `find`; no artifact inheritance. Per-push artifacts were rejected: they need a job-token fetch of a possibly absent artifact and still race. |
| **D4** | No `sha` precondition on `/merge` (judge P-4) | Every `PUT /merge` carries `sha` read in the same lease; 409 → `GITLAB_MERGE_BLOCKED{moved}`, one call per request, caller re-publishes. `expectedOwnHead` (G10) is an additional client-side pre-check, not the guard. |
| **D5** | Maintainer check from the hub's 30 s cache (judge P-5) | Live `GET /groups/:id/members/all/:uid` with the creator's token before `POST /projects`; picker passes `refresh=1` on open; GitLab's own 403 at `protect` is the final layer. Hub cache is picker-only. |
| **D6** | 502 for "name taken" (judge P-6) | 409 `GITLAB_PROJECT_EXISTS`; orphan adoption only when creator matches and repo is empty. |
| **D7** | `coalesceMs` hand-wave (judge S-7) | Per-project `commitNow` in `commitEdit` for GitLab-backed projects; service field untouched (T10-d). |
| **D8** | Auto-delete on `verify_access` failure (judge S-8) | Row kept as `failed{verify_access}` with Retry; only the remote is never deleted, the local project is the user's to delete. |
| **D9** | Template files (judge S-9) | Written into the bootstrap commit; create route defers `index.ts:4298-4327` for gitlab mode. |
| **D10** | Route naming (judge S-11) | `/gitlab/branches`, `/gitlab/push`, `/publish`, `/publish/preflight`; CLI `branches`/`branch`/`sync`/`publish` as the brief spells them. |
| **D11** | "Publish now" after approvals (judge G9) | Button in the sheet (state 4b) hitting the same `/publish` route; count and `sha` rules identical; F14f reuses it. |
| **D12** | Approval counting on CE | `approved_by` minus author from `GET …/approvals`; `approvals_required` ignored. Residual documented: GitLab UI merge bypasses the daemon. |
| **D13** | Scaffold lease shape | One lease per step (`api, clone, push, api, push, api`), asserted by T-lease-count; deviation from one-lease-per-request is confined to the async scaffold. |
| **R1** | Residual | Personal-namespace projects are `direct_merge` and unprotected against the user's own GitLab UI — by design. |
| **R2** | Residual | Fetch throttling (30 s) can make a sheet's preflight miss a very recent push; `/publish` forces a fetch inside its own lease, so what is sent is never stale. |
