# F14g — Clash resolver (pick-a-side, combine with the agent, accept on the own line)

Base: design **product** (J6 state-by-state, `VersionCompareView` reuse, F14d contract kept intact, `ResolutionSession` as a separate DTO). Grafted from design **engine**: accept preconditions in fixed order (§6.1), post-accept work-tree materialization + unsaved-edit refusal (§6.3), fresh-fetch team-moved check (§6.1), multi-valued `OD-Resolve-Pick` trailer grammar (§6.2), the 1 h / 24 h staging sweeper rule (§4.4), the marker/binary/size harvest scans (§5.4), the `stale|expired|failed` terminals (§4.2). The judge's shared fatal flaw F1 (`merge=ours` is a merge *driver name* that the daemon's neutralized config never defines) is fixed in §3.2 and pinned by red spec R-02.

Anchors verified at `dd9f9755c2` (git 2.50.1 on the dev host; behaviours in §3.2 reproduced on a throwaway repo). Paths are `apps/daemon/src/` unless stated. Parent: `docs/deployment/self-hosted-hub/f14-gitlab-native-projects.md` §5.6 (J6), §7 F14g row, §9 D6. Landed: F13e (plumbing commits, raw route by sha, `VersionCompareView`), F14c (git seam allowlist `git.ts:22-49`, per-user clones), F14d (preflight `mergeTree` `publish.ts:128-148`, own-line push `own-line.ts`), F14e (work switcher), F14f (`ReviewView` `mergeBlockedBy:'conflicts'`).

User decisions (fixed): rendered HTML is never text-merged; per-file pick-a-side with BOTH versions rendered; "want both" is a real agent run on the **team version as base** using the two runs' ORIGINAL prompts; residual → three-pane rendered compare before accepting. Vocabulary everywhere the user reads: **clash / your work / team version / Keep yours / Take team's / Combine with the agent / Accept resolution** — never sha, commit, branch, merge, conflict, marker.

---

## 1. Goal & invariants

Let a user whose publish is blocked by clashes (F14d `PUBLISH_HAS_CLASHES`, F14f `mergeBlockedBy:'conflicts'`) resolve every clashed file by picking a side or having the agent redo the page, then record one two-parent resolution version on their OWN line and push it. F14g never publishes and never touches `main`; after accept the user publishes through the normal PublishSheet (J4).

| # | Invariant | Enforced by | Red spec |
|---|---|---|---|
| **K1 Never a marker committed** | The resolution tree is `merge-tree`'s tree with EVERY clashed path overwritten by a chosen blob id (set-membership check ∈ {mine, theirs, combined}); a belt-and-braces regex scan over clash paths runs before every `commit-tree`. | `clashes.ts buildStagingTree` | R-01 |
| **K2 A pick reproduces the exact blob id and mode** | Picks are `ls-tree` entries copied verbatim into `update-index --index-info`; no path is ever hashed from disk for `mine`/`theirs`. | `repo.ts writeTreeFromEntries` | R-03 |
| **K3 `.gitattributes` honoured by the engine** | `-merge` paths (rendered) ALWAYS clash when both sides changed and the raw tree holds ours' bytes, never a marker; `merge=ours` paths NEVER clash and hold `ownHead`'s blob; `binary` paths clash with ours' bytes. Requires the `merge-tree`-only driver pair (§3.2). | `git.ts mergeTreeNeutralizationArgs` | R-02, R-02b |
| **K4 Combine run = requester actor + both original prompts** | `internalRunCreation.start(run, analytics, starter, actor)` with `runActorForRequest(req)`; prompt bodies come from F13e `OD-Run-Id` trailer commits / run records, never from the work tree. | `resolve.ts combine` | R-04 |
| **K5 Staging refs pruned, never pushed** | `refs/od-staging/<uuid>` deleted on every terminal transition and by the sweeper; `assertPushShape` (`git.ts`) only accepts `refs/heads/od/…` sources. | §4.4 | R-06 |
| **K6 `main` untouched** | No resolve step writes `refs/heads/<default>` or `refs/remotes/origin/<default>`; only `refs/od-staging/*` and the own ref move. | §6.1 argv audit | R-07 |
| **K7 Resolve push passes T3** | `ownLine.push(actor, project, …)` → `pushRefspec(actor, ownRef)` (`refs.ts`), same as every own-line push. | `own-line.ts:83` | R-08 |
| **K8 Two-parent resolution, no squash** | `commit-tree -p <ownHead> -p <teamHead>`; F13e H4 preserved; `--first-parent` from the own head still reaches the pre-session own head. | §6.2 | R-09 |
| **K9 Picks approved against pinned heads** | Accept refuses when the own head OR the (freshly fetched) team head differs from the session's; picks are never silently rebased onto bytes the user did not see. | §6.1 | R-10 |
| **K10 Work tree follows accept** | After accept the clone's files reflect the resolution tree for every changed path (through `writeManagedProjectFileNoFollow`), so the next run starts from what was accepted; unsaved edits on those paths refuse the accept first. | §6.3 | R-11 |

---

## 2. Files

**New (daemon)** — `services/gitlab/clashes.ts` (~220: `computeMergeTree` lifted from `publish.ts:128-148`, `classifyClashes`, `buildStagingTree`, `assertNoMarkers`, `STAGING_REF_RE`), `services/gitlab/resolve.ts` (~380: session service), `services/gitlab/resolve-prompt.ts` (~80, pure), `routes/project/resolve.ts` (~200).
**Edited (daemon)** — `services/project-history/git.ts` (§3.2 driver pair for `merge-tree`), `services/gitlab/publish.ts` (import swap; `PUBLISH_HAS_CLASHES` message → "resolve first", carries `sessionId` when one exists), `services/gitlab/clone.ts` (extract `materializeTree(git, repo, fromTree, toTree, root)`), `services/gitlab/work.ts` (`WorkLine.resolving`), `services/project-history/repo.ts` (`writeTreeFromEntries`), `services/project-history/message.ts` (`'resolve'` kind, `OD-Resolve-Session`, `OD-Resolve-Pick`, `OD-Resolve-Pending`), `services/project-history/maintenance.ts` (staging sweep + per-user clone repos), `services/internal-run-service.ts` (`resolve` input), `server.ts` (wire; cwd override; two early-returns; harvest hook), `db.ts` (table), `cli.ts` + `cli-format.ts`, `scripts/guard.ts` (vocabulary scope).
**Contracts** — `packages/contracts/src/api/project-resolve.ts` (new), `project-history.ts` (`ProjectVersionKind += 'resolve'`), `team-work.ts` (`WorkLine.resolving`, SSE `resolve-changed`), `errors.ts` (`RESOLVE_*` codes).
**Web** — `components/ClashResolver.tsx` + `.module.css`, `runtime/resolve/resolve-state.ts` (pure), edits to `VersionCompareView.tsx` (`embedded`, `extraPane`), `PublishSheet.tsx` + `publish-sheet-state.ts`, `ReviewView.tsx` + `review-state.ts`, `ProjectVersionBanner.tsx`, `FileWorkspace.tsx`, `providers/project-gitlab.ts`, `i18n/types.ts` + 19 locales.
**Tests** — `apps/daemon/tests/gitlab/{resolve-engine,resolve,routes-resolve,cli-resolve}.test.ts`, `apps/daemon/tests/project-history/git-merge-tree-driver.test.ts`, `e2e/tests/gitlab/resolve-two-users.test.ts`, `apps/web/tests/resolve/*`.
**Docs** — parent §5.6/§6/§7 row; `AGENTS.md` data-dir contract gains one bullet: `refs/od-staging/*` and `od-index-resolve-*` are transient daemon data inside the per-user clone git dir (never a data root, never in a mount row).

---

## 3. Detection

### 3.1 Where it runs

`localFacts` (`publish.ts:164-182`) already computes `mergeBase`, `aheadOfTeam`, `behindTeam` and calls `mergeTree` when both sides moved; the git-version gate (`< 2.38` → 501 `GITLAB_CONFLICTS_GIT_TOO_OLD`, `publish.ts:175-176`, plus the "unknown option" stderr translation `:133`) stays the single probe site. F14g lifts `mergeTree` unchanged into `clashes.ts computeMergeTree(git, repo, ours, theirs, base)` and re-imports it from `publish.ts`. `PublishPreflight.clashes: string[]` (`packages/contracts/src/api/project-publish.ts:41`) is **not** changed; the classified list lives on the new `ResolutionSession`.

```
git merge-tree --write-tree --name-only -z --merge-base <mergeBase> --end-of-options <ownHead> <teamHead>
```
`--merge-base` pins the base the UI shows to the base that gets committed (a concurrent fetch may advance `origin/<default>`; the session pins `teamHead` anyway). Verified on 2.50; on 2.38/2.39 an "unknown option: --merge-base" stderr downgrades ONCE to the implicit form, never to `TOO_OLD`. Exit 0 → `{ tree, clashes: [] }`; exit 1 → `<tree>\0<path>\0…\0\0<messages>` parsed exactly as `publish.ts:138-147`. The raw tree is only ever an INPUT (§4.3): for unattributed text (`*.md`, unknown extensions) it may hold a marker blob.

### 3.2 Attributes and the `merge=ours` driver fix (judge F1)

`merge-tree` reads `.gitattributes` from the trees being merged (ours = `ownHead`), never the work tree — so an agent rewriting `.gitattributes` on disk changes nothing, and `.gitattributes` is `DAEMON_OWNED` (`repo.ts:64`) and restored before every run/edit commit. Reproduced on a throwaway repo with the daemon env (`GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null`) and `repo.ts:27-32`'s attributes:

| Attribute | Both-changed path | Without fix | With `-c merge.ours.driver=true` |
|---|---|---|---|
| `-merge` (`*.html *.htm *.css *.svg`) | `i.html` | listed (`CONFLICT (binary)`), tree holds **ours' bytes**, no marker ✓ | same ✓ |
| `merge=ours` (`*.js *.jsx *.ts *.tsx *.json`) | `a.js` | **listed**, tree holds a `<<<<<<< / ======= / >>>>>>>` hunk ✗ | not listed, tree entry == `ownHead`'s blob id ✓ |
| `binary` (`*.png …`) | `p.png` | listed (`CONFLICT (binary)`), tree holds ours' bytes, no stitched blob ✓ | same ✓ |
| none (`*.md`) | `notes.md` | listed, marker hunk in tree (expected; §4.3 overwrites it) | same |

`merge=ours` names a merge **driver**; git only knows it when `merge.ours.driver` is configured, and the daemon deliberately makes system/global config unreadable and never writes repo-local `merge.*`. The engine design's reasoning ("driver config unreadable, therefore safe") was backwards — unreadability *disables* the attribute. Today (F14d) a both-changed `.js` therefore yields `PUBLISH_HAS_CLASHES` with the code path listed: safe but not the documented semantics.

**Fix** — `git.ts` gains a per-verb neutralization set applied for `merge-tree` ONLY (beside `REMOTE_NEUTRALIZED`):
```ts
const MERGE_TREE_NEUTRALIZED = new Set<GitSubcommand>(['merge-tree']);
function mergeTreeNeutralizationArgs(): string[] {
  return ['-c', 'merge.ours.driver=true', '-c', 'merge.ours.name=keep ours (Design Loom)'];
}
// run(): ...(MERGE_TREE_NEUTRALIZED.has(subcommand) ? mergeTreeNeutralizationArgs() : []),
```
`true` is the documented builtin-style idiom: the driver command exits 0 and leaves `%A` (ours) in place, so no external program runs — D6 ("porcelain merge never allowlisted; no driver executes a program") is unchanged. The pair is NOT added to the global `neutralizationArgs` (`git.ts:306`): only `merge-tree` performs a merge, and keeping the pair verb-scoped means the `config` prohibition and every other verb's argv stay byte-identical (existing `git.calls` snapshot tests keep passing). `merge.conflictStyle` is left at git's default; `merge.renameLimit` is not lowered (rename detection is wanted). Red spec R-02 covers this; a unit test of the seam (`git-merge-tree-driver.test.ts`) asserts the pair appears in `merge-tree` argv and in no other verb's.

**Implementation notes (post-tournament).** (a) `attr.tree` needs git ≥ 2.43; on 2.38–2.42 it is ignored and the rw work-tree `.gitattributes` decides, so the "agent rewrite changes nothing" claim above holds only from 2.43 — below that, the daemon-restored work-tree copy (`restoreDaemonOwned` before every commit) plus K1 (every clash path overwritten) are the guard: a rewrite may change which paths are LISTED, never what is committed. (b) Because `restoreDaemonOwned` restores the COMMITTED text, fixing the work-tree copy alone never reached the tree `attr.tree` reads on pre-F14g projects; `resolve.open()` therefore writes one daemon-owned own-line version `chore: refresh attributes` (private index, `commit-tree`, CAS `update-ref`) when the own head's `.gitattributes` blob equals the legacy text, before classifying. Any other committed text is left untouched. (c) The combine scratch tree is `executionIsolation.runTmpDir(handle, run.id).host + '/tree'` keyed by the REAL run id — the Run is reserved first, the tree materialized, then launched — and released only through `executionIsolation.release`; the process kind hands actor-bearing runs a per-user per-run dir. (d) `hasActiveRun` for accept/combine counts only the requester's own live runs (a live combine included); the repo lock protects the clone against teammates. (e) Route-level `isCloneBusy` applies to `combine` and `accept` only; `open`/`get`/`picks`/`discard` wait on the repo lock. (f) Resolution versions surface as `kind:'chore'` on the wire (`ProjectVersionKind` unchanged; `OD-Kind: resolve` stays in the commit).

### 3.3 Classification per clashed path (`classifyClashes(git, repo, { mergeBase, ownHead, teamHead }, paths)`)

Three `ls-tree -z -l --end-of-options <sha> -- :(literal,top)<path>` lookups per path (`read.ts:304 treeEntry`) against `mergeBase`, `ownHead`, `teamHead`:

| base | mine | theirs | `kind` | default pick |
|---|---|---|---|---|
| B | M≠B | T≠B, T≠M | `both-changed` | `mine` |
| B | absent | T≠B | `mine-deleted` | `mine` (Keep removed) |
| B | M≠B | absent | `theirs-deleted` | `mine` (Keep yours) |
| absent | M | T≠M | `both-added` | `mine` |
| any | mode differs only | | `both-changed` (mode carried on the entry) | `mine` |
| file on one side, tree on other | | | `tree` — `mine`/`theirs` only | `mine` |

```ts
export interface ResolutionClash {
  path: string; kind: 'both-changed'|'mine-deleted'|'theirs-deleted'|'both-added'|'tree';
  fileKind: 'page'|'code'|'asset';                 // publish.ts:81 kindOf
  mine:   { blob: string; mode: '100644'|'100755'; size: number } | null;
  theirs: { blob: string; mode: '100644'|'100755'; size: number } | null;
  binary: boolean;                                  // `binary` attr by extension OR NUL in first 8 KiB of either blob
  large: boolean;                                   // size > BLOB_MAX_BYTES (read.ts:313) on either side
  prompts: { mine: PromptRef | null; theirs: PromptRef | null };
}
export interface PromptRef { runId: string; versionId: string; actor: ProjectVersionActor; createdAt: number; excerpt: string }
```
`prompts`: one call per side — `log -z --format=%H%x00%B --end-of-options <mergeBase>..<head> -- :(literal,top)<path>`, first record whose `parseCommitMessage(...).runId` is set (`message.ts:221`); `excerpt` = `stripPromptMarkup` + first sentence for the UI; the full body stays daemon-side for §5.1. Combine is offered only when `fileKind === 'page' && !binary && !large && kind !== 'tree'`; otherwise 409 `RESOLVE_PICK_UNSUPPORTED`. Only-mine / only-theirs paths are not clashes (git merges them); the UI lists them from `changesBetween` (`publish.ts:107`) as context. Paths `merge=ours` resolved silently are reported as `autoKept: string[]` (`diff-tree` of `ownHead`/`teamHead` vs base intersected, minus `clashes`) and shown in the S4 summary as "kept yours automatically" — meaningful only once §3.2 lands.

---

## 4. Resolution session model

### 4.1 Contract (`packages/contracts/src/api/project-resolve.ts`)

```ts
export type ResolutionPick =
  | { choice: 'mine' | 'theirs' }
  | { choice: 'combined'; blob: string; runId: string }
  | { choice: 'combining'; runId: string; conversationId: string }
  | { choice: 'unresolved'; lastRunId?: string; reason?: 'failed'|'cancelled'|'no-output'|'unchanged'|'markers'|'too-large' };
export interface ResolutionSession {
  id: string; projectId: string;
  ownHead: string; teamHead: string; mergeBase: string;          // ProjectVersionId
  clashes: ResolutionClash[]; autoKept: string[];
  picks: Record<string, ResolutionPick>;                          // every clash path present; default {choice:'mine'}
  staging: string | null;                                         // current refs/od-staging/<id> commit; renders the Combined pane
  pending: number;                                                // clashes whose pick is not mine|theirs|combined
  state: 'picking'|'combining'|'ready'|'accepted'|'discarded'|'stale'|'expired'|'failed';
  createdAt: number; updatedAt: number; expiresAt: number;
}
export interface ResolveCombineRequest { path: string; note?: string }
export interface ResolveAcceptRequest { expectedOwnHead: string; expectedTeamHead: string }
export interface ResolveAcceptResult { version: ProjectVersionSummary; pushed: boolean; materialized: string[] }
export const PROJECT_RESOLVE_PATH = (id: string) => `/api/projects/${id}/resolve`;
```

### 4.2 State machine and persistence

```
picking ──all picks real──▶ ready ──accept──▶ accepted
  │ ▲                        │
  │ └───── pick/re-pick ─────┘
  ├── combine ──▶ combining ── harvest ok ──▶ picking|ready
  │                  └── fail/cancel/restart ──▶ picking (pick → unresolved)
  ├── discard ──▶ discarded                     (any non-terminal)
  ├── heads moved (read/accept) ──▶ stale       (a new session is opened; identical-blob picks carried over)
  ├── sweeper past expiresAt ──▶ expired
  └── K1 scan hit / engine error ──▶ failed
```
Terminals: `accepted|discarded|stale|expired|failed`. Every terminal transition deletes the staging ref (CAS) and cancels a live combine run (`cancel-owned-runs` semantics). Table (`db.ts`, after `project_gitlab_sync`):
```
project_resolve_sessions(id TEXT PK, project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  hub_user_id TEXT NOT NULL, own_ref TEXT NOT NULL, own_head, team_head, merge_base, raw_merged_tree TEXT NOT NULL,
  clashes_json, auto_kept_json, picks_json TEXT NOT NULL, staging TEXT, state TEXT NOT NULL,
  accepted_version_id TEXT, created_at, updated_at, expires_at INTEGER NOT NULL)
UNIQUE (project_id, hub_user_id, own_ref) WHERE state IN ('picking','combining','ready')
```
One live session per (project, user, line). `POST /resolve` returns the live one when `ownHead`/`teamHead` still match the clone; otherwise it flips to `stale` and a new one is created, carrying over picks whose `mine`/`theirs` blob ids are unchanged on the new heads. `expiresAt = createdAt + 24 h`. Daemon restart: `combining` rows whose run is unknown → `picking`, that pick `unresolved{reason:'failed'}`; the staging ref is rebuilt lazily on the next read.

### 4.3 Staging tree — plumbing only, exact blobs (`buildStagingTree`)

All steps under `withRepoLock(realpath(repo.gitDir))` (`repo.ts:95`, same key as `publish.ts:91`, `own-line.ts`, run commits) with a private index; the shared index and the work tree are never touched by git.
```
GIT_INDEX_FILE=<gitDir>/od-index-resolve-<sid>-<rand>
1. read-tree --end-of-options <rawMergedTree>           # merge-tree's tree: clean + auto-resolved paths (incl. merge=ours after §3.2)
2. update-index -z --index-info  (one call, NUL-joined) # for EVERY clash path, picked or not:
     mine|theirs (blob)      → "<mode> <blob>\t<path>"      copied from ResolutionClash (K2)
     mine|theirs (deleted)   → "0 0000000000000000000000000000000000000000\t<path>"
     combined                → "<mode> <harvestBlob>\t<path>"
     combining|unresolved    → placeholder = mine entry (theirs when mine is null; remove when both null)
3. write-tree → <tree>
4. K1 set-membership: for each clash path, ls-tree entry ∈ {mine.blob, theirs.blob, combined.blob} or absent-by-delete
   else RESOLVE_ENGINE_INVARIANT (500), state 'failed', ref not written
5. K1 regex (non-binary clash paths only): cat-file blob → /^(<{7}|={7}|>{7}|\|{7})( |$)/m → same failure
6. commit-tree -p <ownHead> -p <teamHead> -F - --end-of-options <tree>     (message §6.2 with OD-Resolve-Pending: <pending>)
     env = identityEnv(authorIdentityFor(actor), PRODUCT_GIT_IDENTITY)
7. update-ref --end-of-options refs/od-staging/<sid> <commit> <oldStaging|0000…>   # CAS; mismatch → recompute once
8. finally: rm private index (+ .lock)
```
`writeTreeFromEntries(git, repo, baseTree, entries, indexTag)` lands in `repo.ts` beside `writeTreeWithPrivateIndex` (`repo.ts:528`) — identical shape, takes `{mode, sha, path}` instead of hashing files. Because every clash path is always overwritten, a marker blob can never survive into a staging or resolution tree, and the placeholder keeps the tree legal while the user is still choosing. The staging ref is written with raw `update-ref` after an explicit `STAGING_REF_RE` check in the service (`assertCommitRef` `repo.ts:635` refuses the namespace on managed layout, but external layout does not — the service check is authoritative). Rebuilt after every pick change (one tree per change).

### 4.4 Staging refs: grammar, reads, sweeper

- `STAGING_REF_RE = /^refs\/od-staging\/[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/`. `assertPushShape` (`git.ts`) requires a `refs/heads/od/…` source, so a staging ref is unpushable by construction; F14e `listLines` scans `refs/heads/od/` and `refs/remotes/origin/od/` only, so staging refs never surface as work lines.
- Reads: panes and CLI use `GET /api/projects/:id/history/<sha>/raw/<path>` (`routes/project/history.ts`), which only requires `commitExists` (`cat-file -e`), not reachability — mine = `ownHead`, theirs = `teamHead`, combined = `session.staging`. Responses are immutable per sha; a rebuild yields a new sha carried in the session.
- Sweeper: `maintenance.ts sweepRepositories` (`:61`) gains `sweepStagingRefs` and is extended from `projectsDir` (`:65`) to per-user clone git dirs via `SweeperDeps.externalRepos(): AsyncIterable<RepoHandle>` fed by `clone.ts`. Per repo, under the repo lock, skipping `hasActiveRun` projects like gc (`:73,80`): `for-each-ref --format='%(objectname)%00%(refname)%00%(committerdate:unix)' refs/od-staging/`; delete (`update-ref -d <ref> <sha>`, CAS) when the row is terminal or missing, OR `committerdate > now − 1 h` AND the row is not `combining` with a live run; rows past `expires_at` → `expired`. `gc --prune=2.weeks.ago` (`:41`) then reclaims objects.

### 4.5 Concurrency

Lock key `realpath(clone.gitDir)` is shared with run commits, publish, own-line push, copy-pages and fetch; routes gate on `isCloneBusy` → 409 `WORK_LINE_BUSY` (`routes/project/gitlab-publish.ts:103`) before spawning anything; the service re-checks `hasActiveRun` (`work.ts:325`) inside the lock.
- **Run/edit on the same line during a session**: commits normally; the session is not invalidated eagerly — the next read or accept sees `readHead(ownRef) !== session.ownHead` → `HISTORY_REF_MOVED`, session `stale`, re-detect on the new own head, identical-blob picks carried over. A live combine run counts in `hasActiveRun`, so accept/copy-pages wait.
- **Publish during a session**: preflight still throws `PUBLISH_HAS_CLASHES` (message now "resolve the clashes first", `details.sessionId`). After accept, publish's preflight finds `behindTeam === 0` (team head is a parent) and skips its own combine commit (`publish.ts:291`); if the team moved in between, publish's own merge-tree runs against the new head — clean → F14d combine, clashed → a NEW session on top of the resolution version. Second accept of one session → 409 `RESOLVE_ALREADY_ACCEPTED`.
- **Team head moves mid-session**: the session pins `teamHead`; panes and staging keep rendering by sha. Accept re-fetches and refuses with `RESOLVE_TEAM_MOVED` (§6.1). Once a line exists, fetch never rewrites the clone's work tree (`clone.ts:232-242`); only §6.3 does, after the unsaved-edit check.
- Two tabs picking: last-write-wins per path; the staging CAS serializes rebuilds. One live combine run per session (409 `RESOLVE_RUN_ACTIVE`).

---

## 5. Picks and the combine run

### 5.1 Picks (`PUT /resolve/picks { path, choice: 'mine'|'theirs' }`)
Pure DB write of the blob/mode copied from `ResolutionClash` (K2), then §4.3 rebuild. Re-picking a `combined` path to `mine|theirs` drops the harvested blob (gc reclaims it). Delete-vs-edit relabels in the UI only (`Keep removed` / `Take team's`; `Keep yours` / `Accept removal`).

### 5.2 Prompt composition (`resolve-prompt.ts composeCombinePrompt`, pure, unit-tested)
Inputs: `path`, the two verbatim trailer bodies (`commit.parsed.body`, `COMMIT_BODY_MAX_BYTES`-capped; `stripPromptMarkup` is NOT applied), their actors/dates, optional `note`. For `mine` the in-memory run record (`design.runs.get`) is preferred when it still exists; for `theirs` the commit body is the primary source (the teammate's run lived in another daemon's memory). The result is the run's user `message`; `systemPrompt` is the normal project composition (design system, skills, craft apply unchanged; both legacy and OD Next sides per `docs/prompt-composition.md`, no new prompt asset).
```
Redo `index.html` so it satisfies BOTH of the following requests. The file on disk at `index.html` is the
team version — treat it as the base and keep everything it does unless the second request needs otherwise.

Request behind the team version (Chen, Sep 10):
"""<team body verbatim>"""
Request behind your teammate's work (Linghao, today):
"""<mine body verbatim>"""

The page produced by the second request is at `.od/resolve/mine/index.html` for reference only.
Write ONLY `index.html`. Do not create, rename or delete other files; do not ask questions (<question-form> is disabled).
[Designer's note for this redo: <note>]
```
A side with no recorded prompt reads `No request is recorded for this side; use the page at … as the source of truth for what it wanted.` — Combine stays available (product stance; engine's `RESOLVE_PROMPT_UNAVAILABLE` is not adopted).

### 5.3 Scratch tree, start, attribution
- **Scratch root** (F13c mapping): `executionIsolation.runTmpDir(handle, runId).host + '/tree'` (`execution-isolation/index.ts:249`; per-user `users/<hubUserId>/run-tmp/<runId>/`, 0700, removed by `release`). `prepare` is called with the user's CLONE as `projectDir` (`projectKind:'gitlab'`), so the subject and mounts are the user's normal project subject; only `cwd` differs — `mapPath(handle, hostTree)` → `/od/run-tmp/<runId>/tree` in container mode, identity in process mode. The staging tree with **`theirs` at `path`** (judge F4: team version is the base) is materialized with `materializeTree` (loop shape of `clone.ts:174-206`, via `writeManagedProjectFileNoFollow`; `DAEMON_OWNED_HISTORY_FILES` skipped except `.gitattributes`; no `.git` entry). `mine` is written to `.od/resolve/mine/<path>` (`.od/` is gitignored, `repo.ts`). Never `checkout`/`read-tree -u` (D5/D6).
- **Start**: `InternalRunCreateInput` gains `resolve?: { sessionId; path; scratchRoot }`; `startChatRun` takes `cwd = run.resolve.scratchRoot` after `ensureUserClone`. `internalRunCreation.start(run, { body, requestAnalyticsContext }, () => startChatRun(body, run), actor)` (`internal-run-service.ts`, shape of `server.ts:19179`), `actor = runActorForRequest(req)`; `run.parentRunIds = [theirs.runId, mine.runId].filter(Boolean)` for `inheritedRunLineageHints`; `run.analyticsHints.source = 'resolve'`. The run lives in a real conversation (`insertConversation({ title: 'Combine index.html with the team version' })` + user message = composed prompt + assistant message with `runId`, Orbit shape `server.ts:19104-19131`) so ChatPane/“Open in chat” work. `commitRunVersionBeforeSuccess` (`server.ts:13367`) and the F14d own-line push (`server.ts:13450`) return early when `run.resolve` is set — the harvested blob enters history only through accept. Session → `combining`, `picks[path] = { choice:'combining', runId, conversationId }`.

### 5.4 Harvest (run terminal hook, same site as the commit hook)
Read `<scratchRoot>/<path>` with `lstat` (nofollow): missing → `unresolved{no-output}`; symlink or `size > limits.maxFileBytes` → `too-large`/`no-output`; non-binary and marker regex hit → `markers`; bytes equal `theirs.blob` → `unchanged` ("The agent did not change index.html"). Otherwise `hash-object -w --no-filters --stdin` into the CLONE's object db (`repo.ts:516`) → `picks[path] = { choice:'combined', blob, runId }`, rebuild staging, `resolve-changed`. Files written outside `path` are ignored and logged (`extraWrites` in the session for display). Run failure/cancel → `unresolved{failed|cancelled}`. `release(handle, runId)` removes the scratch tree. The three-pane check is then pure read (mine=`ownHead`, theirs=`teamHead`, combined=`staging`); **Accept combined** keeps the pick; **Use team's / Use yours** are plain picks; **Redo with a note** starts a new run with `note`.

---

## 6. Accept

### 6.1 Preconditions (inside the repo lock, in this order, before any write)
1. `state ∈ {ready}`; `accepted` → 409 `RESOLVE_ALREADY_ACCEPTED`; any pick not in `{mine,theirs,combined}` → 409 `RESOLVE_INCOMPLETE { unresolved: [paths] }`.
2. `readHead(ownRef) === expectedOwnHead === session.ownHead` else 409 `HISTORY_REF_MOVED` → session `stale`.
3. `fetchWithToken` under one `resolve` lease (`token-lease.ts:17`); `readHead(refs/remotes/origin/<default>) === expectedTeamHead === session.teamHead` else 409 `RESOLVE_TEAM_MOVED` → session `stale`, UI re-detects, identical-blob picks carried over.
4. `hasActiveRun(projectId)` false else 409 `WORK_LINE_BUSY`.
5. `compareToWorking(ownHead)` (`read.ts:380`) has no unsaved change on a path the resolution tree changes, else 409 `RESOLVE_UNSAVED_EDITS { paths }` (save → edit version → `HISTORY_REF_MOVED` → session reopens with picks pre-filled).

Sequence: rebuild §4.3 from scratch (never trust the ref; compare tree to the recomputation) → K1 scans → `update-ref --end-of-options <ownRef> <resolution> <session.ownHead>` (CAS) → `update-ref -d --end-of-options refs/od-staging/<sid> <staging>` → row `accepted`, `accepted_version_id` → emit `history-changed{kind:'chore'}`, `work-changed`, `resolve-changed` → release lock → §6.3 materialize → `ownLine.push(actor, project, { versionId, trigger:'publish' })` (`own-line.ts:83`; K7). Push failure → `pushed:false` diagnostic + `gitlab-sync-changed`; the version exists. MR refresh: if the line already has an open MR (F14d `project_gitlab_sync.mr_iid`), the push updates its source branch; the route then calls F14d's review refresh (`publish.ts` MR read under the same lease) so `ReviewView` drops `mergeBlockedBy:'conflicts'`. No `PUT …/merge`, no publish — the user publishes from the PublishSheet, which now preflights clean.

### 6.2 Resolution commit message
`formatCommitMessage` (`message.ts:177`) gains `kind:'resolve'` (`PROJECT_VERSION_KINDS` `message.ts:5`; `ProjectVersionKind`; `summaryFor` maps to `chore` like `merge`) and three trailers appended to `TRAILER_ORDER` (`:78`) after `OD-Merge-Base`:
```
chore(pages): combine with team version

Changed files:
- M index.html
- M styles/tokens.css

OD-Kind: resolve
OD-Actor: <hubUserId>
OD-Work: main
OD-Merge-Base: <mergeBase>
OD-Resolve-Session: <sid>
OD-Resolve-Pick: index.html=combined:<runId>
OD-Resolve-Pick: styles/tokens.css=mine
OD-Resolve-Pending: 0
OD-Parent-Run: <last combine runId>
```
`OD-Resolve-Pick` is multi-valued (parsed like `OD-Skipped` into `resolvePicks: Array<{path, pick, runId?}>`), values pass `sanitizeTrailerValue` (`:173`), and the separator is found by `lastIndexOf('=')` so a path containing `=` round-trips. The single-line `;`-joined form is rejected (judge F5). Staging commits carry the same message with `OD-Resolve-Pending: <n>` > 0 so a stale staging ref can never be mistaken for an acceptable version.

### 6.3 Post-accept materialization (judge F2)
`materializeTree(git, repo, ownHead^{tree}, resolution^{tree}, clone.root)` restricted to `diff-tree -r -z --name-status --end-of-options <ownHead> <resolution>`: writes through `writeManagedProjectFileNoFollow`, deletes with `rm` (nofollow), never `checkout`. Returned as `materialized: string[]`. Adjacent issue (not F14g): F14d's clean combine commit has the same gap.

---

## 7. HTTP, contracts, SSE

Routes (`routes/project/resolve.ts`), same gates as `gitlab-publish.ts:84-103`: `enforceWorkspaceProjectMutation`, `runActorForRequest` (403 `GITLAB_ACTOR_REQUIRED` without `actor.gitlab`), `requireReady` scaffold, `isCloneBusy` → 409 `WORK_LINE_BUSY`; errors through `sendGitLabError`.

| Route | Body → Response | Notes |
|---|---|---|
| `POST /api/projects/:id/resolve` | `{}` → `ResolutionSession` | open or resume; one `fetch` lease; `localFacts`-equivalent + `classifyClashes`; 501 `GITLAB_CONFLICTS_GIT_TOO_OLD`; 409 `RESOLVE_NO_CLASHES` when clean |
| `GET /api/projects/:id/resolve` | → `ResolutionSession` | 404 `RESOLVE_NO_SESSION` |
| `PUT /api/projects/:id/resolve/picks` | `{ path, choice:'mine'\|'theirs' }` → session | rebuilds staging |
| `POST /api/projects/:id/resolve/combine` | `ResolveCombineRequest` → `{ runId, conversationId, session }` | 409 `RESOLVE_PICK_UNSUPPORTED`, `RESOLVE_RUN_ACTIVE` |
| `POST /api/projects/:id/resolve/accept` | `ResolveAcceptRequest` → `ResolveAcceptResult` | §6.1 codes |
| `DELETE /api/projects/:id/resolve` | → 204 | discard; deletes staging ref; cancels a live combine run |

Error codes (`errors.ts`): `RESOLVE_NO_SESSION 404`, `RESOLVE_NO_CLASHES 409`, `RESOLVE_INCOMPLETE 409`, `RESOLVE_PICK_UNSUPPORTED 409`, `RESOLVE_RUN_ACTIVE 409`, `RESOLVE_TEAM_MOVED 409`, `RESOLVE_UNSAVED_EDITS 409`, `RESOLVE_ALREADY_ACCEPTED 409`, `RESOLVE_ENGINE_INVARIANT 500`; reused: `HISTORY_REF_MOVED`, `WORK_LINE_BUSY`, `GITLAB_ACTOR_REQUIRED`, `GITLAB_CONFLICTS_GIT_TOO_OLD`. SSE: `ProjectEvent += { type:'resolve-changed'; projectId; sessionId; state; pending; at }` beside `work-changed`. `WorkLine` (`team-work.ts`) gains `resolving: { sessionId; clashes: number; state } | null` on `mine` lines (one SQL read in `work.ts list()`). Web provider `providers/project-gitlab.ts` gains `openResolve/fetchResolve/pickResolve/combineResolve/acceptResolve/discardResolve`. The fake GitLab (`apps/daemon/tests/gitlab/fake-gitlab-server.ts`, `e2e/lib/collab-hub-core/fake-gitlab.ts`) needs nothing new: every step but the push is local git, the push/MR refresh are F14d's (verified: the fake already merges with `merge-tree`, `fake-gitlab-server.ts:363`).

---

## 8. Web — J6 by state

Host: `FileWorkspace.tsx` mounts `ClashResolver` like `ReviewView` (absolute inset overlay), keyed on `resolveOpen`. Entry points replace the two dead sentences — no new tab/menu/banner:

| Entry | Today | F14g |
|---|---|---|
| PublishSheet mode `clashes` (`publish-sheet-state.ts:22,58`) | `⚠ index.html changed on both sides. Resolving clashes arrives in a later update.` | `⚠ 2 pages changed on both sides.` + CTA **Resolve clashes** (`ctaKey:'resolve.cta.open'`, `onResolve`) |
| ReviewView `conflicts` (`review-state.ts:24,95`) | `… (arrives in a later update)` | author: `Your work and the team version changed the same pages.` + footer **Resolve clashes** (only when `approvals.author`; server says `mergeBlockedBy`, UI never re-derives). reviewer: `<name> needs to resolve clashes with the team version first.` |
| Work switcher strip (`ProjectVersionBanner.tsx`) | unchanged | `● Resolving 2 clashes…` + **Continue resolving** only while `WorkLine.resolving` |

Labels: **Team version (Chen, Sep 10)** / **Your work (today)** from `WorkLine.title` + `head.actor.displayName` + `formatVersionWhen`.

**S0 Checking** — `ⓘ Checking which pages changed on both sides…` (`POST /resolve`). `TOO_OLD` → `Combining with the team version needs a newer setup on the server; ask your admin.`; `WORK_LINE_BUSY` → `Wait for the running task to finish.`; `HISTORY_REF_MOVED` → auto re-check once.

**S1 Clash list** (default)
```
┌ Resolve clashes · Checkout redesign · 2 pages, 2 files ─────────────────────── [✕] ┐
│ Some pages changed on both sides. Choose what to keep for each one.                │
│ ▾ index.html                                                  ◉ Keep yours         │
│   ┌ Team version (Chen, Sep 10) ─┐ ┌ Your work (today) ──────┐  ○ Take team's      │
│   │ iframe (VersionCompareView   │ │ iframe                  │  ○ Combine with     │
│   │  before pane, overlays on)   │ │  after pane             │    the agent        │
│   └──────────────────────────────┘ └─────────────────────────┘  [Desktop|Mobile]   │
│ ▸ pricing.html      changed on both sides         ◉ Keep yours ○ Take team's ○ Combine │
│ ▸ styles/tokens.css changed on both sides · text  ◉ Keep yours ○ Take team's          │
│ ▸ old-hero.svg      you removed it · team changed it  ○ Keep removed ◉ Take team's    │
│ ⓘ "Combine with the agent" redoes the page on top of the team version using both     │
│   original requests. You'll see the result before anything is published.             │
│                                                                 [Cancel] [Continue]  │
└────────────────────────────────────────────────────────────────────────────────────┘
```
Expanded row embeds ONE `VersionCompareView` (`from=teamHead`, `to=ownHead`, `initialPath`, new `embedded` prop hides the page select/title); only the expanded row mounts iframes. Non-pages show `▸ text preview` (`<pre>` of both blobs) or `binary · N KB`; Combine hidden unless `fileKind==='page' && !binary && !large`. Default ◉ Keep yours everywhere. **Continue** enabled when no pick is `combining`; Combine rows enter S2 in list order.

**S2 Combining** — `● The agent is redoing index.html on top of the team version…` + both prompt excerpts + read-only `ExecutionShell` timeline + **Open in chat ↗** + **Cancel combining** (`POST /api/runs/:id/cancel`). Failure/cancel → inline trio `Try again / Keep yours / Take team's` + the diagnostic sentence.

**S3 Three-pane check**
```
┌ index.html · combined ───────────────────────────────────────────────────────────── ┐
│ Team version (Chen)   │ Your work (today)     │ Combined (agent, just now)           │
│ ┌ iframe ───────────┐ │ ┌ iframe ───────────┐ │ ┌ iframe ───────────────────────┐    │
│ └───────────────────┘ │ └───────────────────┘ │ └───────────────────────────────┘    │
│  [Desktop|Mobile]  [Highlight changes ●] 7 regions ‹ ›   (overlays: team → combined) │
│                  [Take team's] [Keep yours] [Redo with a note…] [Accept combined]     │
└────────────────────────────────────────────────────────────────────────────────────┘
```
`VersionCompareView` gains `extraPane?: { ref; label }` — a third `Side='extra'` iframe on the existing `COMPARE_SCROLL_MESSAGE` bus (`VersionCompareView.tsx:117`); overlays computed before→extra when present. `ref` = `session.staging`, rendered through the existing raw route.

**S4 Summary + Accept**
```
┌ Ready to combine your work with the team version ─────────────────────────────────── ┐
│ index.html          Combined with the agent            [Review]                       │
│ pricing.html        Keep yours                                                        │
│ styles/tokens.css   Take team's         ·  app.js kept yours automatically            │
│ ⓘ This adds one version to your work that includes the team's changes. Nothing        │
│   changes for the team until you publish.                                             │
│                                                          [Back] [Accept resolution]   │
└─────────────────────────────────────────────────────────────────────────────────────┘
```
`POST /resolve/accept { expectedOwnHead, expectedTeamHead }` → toast `Combined with the team version · 4 pages` → host reopens the PublishSheet, which re-preflights clean and lands in `clean-direct|clean-approval|in-review`. `RESOLVE_TEAM_MOVED` → `The team version changed while you were resolving — checking again…` → S0 with picks carried. `RESOLVE_UNSAVED_EDITS` → `Save or discard your unsaved edits to <paths> first.`

**S5 Discard** — Cancel with any pick made: `Stop resolving? Your work stays as it is.` → `DELETE /resolve`.

Pure state in `runtime/resolve/resolve-state.ts` (phase → view, CTA enablement, row labels per kind, Combine eligibility). i18n namespace `resolve.*` in `types.ts` + 19 locales; `scripts/guard.ts` `TEAM_WORK_VOCABULARY_RE` (`:2079`) scope adds `resolve.*` and the pattern gains `\bconflicts?\b|\bmarker\b`; `publish.sentence.clashes*` and `review.conflictsHint` copy drop "arrives in a later update".

---

## 9. CLI (`cli.ts`, `runProjectResolveVerb`, registered beside `runProjectTeamVerb`)

```
od project resolve <id> status [--json] [--watch]                 # clash list + picks + state; exit 0
od project resolve <id> pick <path> mine|theirs [--json]
od project resolve <id> pick <path> regenerate [--note-file <p|->] [--wait] [--json]   # = combine; prints runId
od project resolve <id> accept [--yes --expect-head <versionId>] [--json]  # non-TTY without --yes: prints the plan, exit 2; non-TTY --yes needs --expect-head (ownHead), exit 2 otherwise
                                                                   # unresolved pages: lists them, exit 3
od project resolve <id> discard [--json]
```
Same `/api/projects/:id/resolve*` endpoints as the UI; `--json` bodies are the contract DTOs verbatim. Human output (`cli-format.ts`): `index.html  changed on both sides  → keep yours`; never a sha; `od project publish` exit-3 message appends `Run: od project resolve <id> status`.

---

## 10. Red specs

Daemon unit — `apps/daemon/tests/gitlab/resolve-engine.test.ts` (real git ≥ 2.38, external-layout clone via `harness()` `tests/gitlab/helpers.ts`), `resolve.test.ts`, `tests/project-history/git-merge-tree-driver.test.ts`:

| ID | Spec | Asserts |
|---|---|---|
| **R-01** | never a marker committed | `notes.md` (no attribute) both-changed → raw merged tree HAS a marker blob; pick `mine`; accept; `cat-file blob` of own head's `notes.md` == mine blob byte-for-byte; regex scan over every path of the resolution tree finds nothing. Test seam plants a marker entry → `RESOLVE_ENGINE_INVARIANT`, state `failed`, staging ref not written, own head unchanged. |
| **R-02** | `merge=ours` resolves to ours, never a marker (F1) | `tokens.js` both-changed: `computeMergeTree` lists NO clash for it; raw tree entry sha == `ownHead`'s `tokens.js` blob; `cat-file` has no marker. Control: the same repo run through `git.run` with the driver pair stripped (test seam) lists `tokens.js` and the blob contains `<<<<<<<` — proving the pair, not luck, gives the result. Seam test: `merge.ours.driver=true` + `merge.ours.name=…` appear in `merge-tree` argv and in no other verb's `git.calls`. |
| **R-02b** | `-merge` / `binary` produce a clash entry, not a stitched blob | `index.html` (`-merge`) both-changed IS listed; raw tree holds ours' exact blob id; `hero.png` (`binary`) both-changed is listed with `binary:true`, raw entry == ours' blob (never a concatenation/marker); `.gitattributes` rewritten in the work tree by a fake agent changes nothing. |
| **R-03** | pick reproduces exact blob id | for each `kind`: after `pick theirs` the staging entry sha AND mode (incl. 100755) equal `theirs`; `mine-deleted` + `mine` removes the entry; no `hash-object` in `git.calls` for a mine/theirs pick. |
| **R-04** | combine run has requester actor + both prompts | fake starter: 4th arg `=== requester RunActor`; `run.message` contains both trailer bodies verbatim (one from an in-memory run record, one from a commit body only) and `path`; scratch tree under `users/<hub>/run-tmp/<runId>/tree` with `theirs` at `path` and `mine` at `.od/resolve/mine/<path>`; `mapPath` → `/od/run-tmp/…` in container mode; own head unchanged after the run (commit hook skipped); `parentRunIds` = both run ids. |
| **R-05** | harvest | clean output → `combined` with blob == `hash-object --no-filters` of bytes; no file → `no-output`; unchanged bytes → `unchanged`; marker-tainted → `markers`; symlink/oversize → refused; extra files ignored + logged; scratch gone after `release`. |
| **R-06** | staging pruned, never pushed | after accept/discard/stale/expired `for-each-ref refs/od-staging/` is empty; sweeper deletes >1 h refs but keeps a live `combining`; sweeper walks `users/*/clones/*.git`; `assertPushShape` refuses a `refs/od-staging/*` source. |
| **R-07** | main untouched | snapshot `refs/heads/<default>` + `refs/remotes/origin/<default>` identical across open/pick/combine/accept; no `update-ref` argv names `refs/heads/<default>`. |
| **R-08** | resolve push passes T3 | the only `push` argv is `--porcelain -- <url> <own>:<own>` with `pushKind:'own'`; opening a session on another user's line → `GITLAB_BRANCH_NOT_OWNED`. |
| **R-09** | two-parent, no squash; message | parents `[ownHead, teamHead]` in order; `OD-Kind: resolve`, multi-valued `OD-Resolve-Pick` (incl. a path containing `=`) and `OD-Resolve-Pending: 0` round-trip through `parseCommitMessage`; `summaryFor` → `chore`; `OD-Parent-Run` = combine runId; `rev-list --first-parent` reaches the pre-session own head. |
| **R-10** | concurrency matrix | run commit mid-session → accept `HISTORY_REF_MOVED`, session `stale`, identical-blob picks carried; fetch advancing team head → `RESOLVE_TEAM_MOVED`; second accept → `RESOLVE_ALREADY_ACCEPTED`; second combine → `RESOLVE_RUN_ACTIVE`; accept with an unresolved pick → `RESOLVE_INCOMPLETE{unresolved}`. |
| **R-11** | work tree follows accept; unsaved edits refused | after accept the clone's `index.html` bytes == resolution blob (Take team's case); an unsaved edit on a clashed path → `RESOLVE_UNSAVED_EDITS{paths}` and no ref moved. |
| **R-12** | git too old | `gitVersion → [2,37]` → `GITLAB_CONFLICTS_GIT_TOO_OLD` from `POST /resolve` only; `--merge-base` "unknown option" downgrades once, never to `TOO_OLD`. |

Routes (`routes-resolve.test.ts`): 403 without gitlab identity; 409 busy; 409 `RESOLVE_PICK_UNSUPPORTED` for `.css`/binary/large; accept codes; `DELETE` cancels a live combine run. CLI (`cli-resolve.test.ts`): `--json` verbatim; exit 2 non-TTY accept without `--yes`; exit 3 incomplete; vocabulary regex over human output.

e2e (`e2e/tests/gitlab/resolve-two-users.test.ts`, fake hub + fake GitLab as `publish.test.ts`): U and V run the mock CLI on `index.html` + `notes.md`; V publishes (direct policy); U's preflight → `clashes:['index.html','notes.md']`; U opens, `pick theirs notes.md`, `combine index.html` with a mock trace that writes `index.html`, three-pane raw URL 200 before accept; accept → own line has a two-parent version, no marker anywhere, `users/V/` tree untouched, fake `main` still == V's head; U publishes → fake `main` first-parent history carries the resolution version; raw URL of the old staging sha 404 after gc-eligible discard case. Web vitest: `resolve-state.test.ts` (S0–S5 view fn, CTA enablement, labels per kind, Combine eligibility, `combining` disables Continue), `ClashResolver.test.tsx` (one `VersionCompareView` mounted at a time; Combine hidden for non-pages; accept sends both expected heads; failure trio), `publish-sheet-state.test.ts` (+`resolve.cta.open`), `review-state.test.ts` (+author-only `actions.resolve`), `VersionCompareView.extraPane.test.tsx` (third iframe on the scroll bus; overlays before→extra).

---

## 11. Implementation order

1. `git.ts` `merge-tree` driver pair + seam test; `clashes.ts` (`computeMergeTree` lift, `classifyClashes`) + R-02/R-02b/R-12 red → green; `publish.ts` import swap (F14d behaviour for `.js` clashes changes only in that they now auto-keep ours — note in PR).
2. `repo.ts writeTreeFromEntries`; `message.ts` kind + trailers (R-09 parse part); `buildStagingTree` + `STAGING_REF_RE` + K1 scans (R-01, R-03).
3. `db.ts` table; `resolve.ts` open/get/pick/discard; routes; SSE; `WorkLine.resolving`; sweeper extension (R-06, R-07).
4. Accept: preconditions, CAS, materialization (`clone.ts materializeTree` extraction), push, MR refresh (R-08, R-10, R-11).
5. Combine: `resolve-prompt.ts`, `InternalRunCreateInput.resolve`, cwd override, early-returns, harvest hook (R-04, R-05).
6. CLI verbs + `cli-format`; guard vocabulary scope.
7. Web: `resolve-state.ts`, `VersionCompareView` `embedded`/`extraPane`, `ClashResolver`, entry CTAs, banner strip, i18n ×19.
8. e2e two-user; parent doc §5.6/§6/§7 and `AGENTS.md` bullet.

## 12. Out of scope

Hunk/region-level combining inside one page; combining non-`.html` files with the agent; cross-line resolution (engine is line-agnostic — `ours`/`theirs` shas — for later reuse); a resolve that also publishes; three-way text-diff UI for code (pick-a-side + text preview only); reusing a combined result across sessions; agent-initiated resolves; per-hunk attribution; rename+edit on both sides beyond merge-tree's destination-path report; fixing F14d's clean-combine unsaved-edits gap (adjacent issue).

## 13. Decisions (judge points)

- **D-F1 `merge=ours` driver** — fixed in §3.2 with a `merge-tree`-only `-c merge.ours.driver=true -c merge.ours.name=…` pair; D6 intact (no external program, porcelain `merge` still forbidden); R-02 asserts both the absent clash and the ours blob id, with a stripped-pair control. Not added globally so other verbs' argv stay unchanged.
- **D-F2 materialization after accept** — engine §3.6 grafted (§6.3) plus `RESOLVE_UNSAVED_EDITS`; F14d's same gap filed as adjacent.
- **D-F3 team head moved** — engine §3.4 grafted: fresh fetch under the `resolve` lease, `expectedTeamHead`, `RESOLVE_TEAM_MOVED`, session `stale`, identical-blob picks carried.
- **D-F4 combine base** — product wins: `theirs` on disk at `path`, `mine` at `.od/resolve/mine/<path>` (J6 + user decision 2).
- **D-F5 trailer grammar** — engine's multi-valued `OD-Resolve-Pick`, `OD-Kind: resolve`, `sanitizeTrailerValue`, `lastIndexOf('=')`; product's `OD-Parent-Run` kept.
- **D-G1 contract** — `PublishPreflight.clashes: string[]` unchanged; classification lives on `ResolutionSession` (product), avoiding a ripple through `PublishSheet`.
- **D-G2 placeholder + pending trailer** — engine grafted so the staging tree is always legal and never mistakable for acceptable.
- **D-G3 sweeper rule** — engine's 1 h committer-date + live-`combining` exception + 24 h `expires_at`; walks per-user clones.
- **D-G4 missing prompt** — Combine stays available with a defined fallback block (product); `RESOLVE_PROMPT_UNAVAILABLE` not adopted.
- **D-G5 harvest scans** — engine's missing/symlink/oversize/marker checks + product's `unchanged` check, all as `unresolved{reason}`.
- **D-G6 staging ref authority** — explicit `STAGING_REF_RE` check in the service, not reliance on `assertCommitRef` (judge minor note).
- **D-G7 prompt lookup** — engine's one-call `log <mergeBase>..<head> -- :(literal,top)<path>` over product's `listVersions` + `isAncestor`.
- **D-G8 auto-kept code paths** — surfaced in S4 as "kept yours automatically", no pick (engine §10 open item, decided).
