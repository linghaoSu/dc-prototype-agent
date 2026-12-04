# F14h — Design systems in GitLab, dependent notification, workspace bulk upgrade

Lightweight slice (one synthesis, one implementation, one review). Anchors verified at `a2634b1236`; paths are `apps/daemon/src/` unless stated. Parent: `docs/deployment/self-hosted-hub/f14-gitlab-native-projects.md` (§2.5 tag allowlist, §2.6 `github-import.ts` retirement, §4.2 last row, §5.7 J7, §6 `od ds …`, §7 F14h row, D5, D8, D16, D19). Landed bases: `slices/F14c-git-remote-seam-clones.md` (git seam, `withGitLabToken`, per-user clones, fake GitLab), `slices/F14d-scaffold-push-publish.md` (scaffold state machine, own line, publish service, `review-changed`), `slices/F13e-project-version-history.md` (`VersionCompareView`, raw route). F14f (review shell, approve/merge, `#/projects/:id/review/:iid`) is a **dependency, not a surface**: this slice calls its routes and mounts its component; it edits none of its files.

User decisions applied verbatim: design systems live in a GitLab repo under a group; **versions are git tags** `v<semver>`; publishing a version goes through the same MR approval as projects (F14d publish + F14f review); dependents are notified (hub workspace event + project badge); a workspace-level bulk-upgrade panel lists dependents with per-project review results; one-click apply for no-impact rows; each apply is a commit on the applying user's own line plus one MR; screens recipes cannot cover are flagged for agent regeneration whose before/after UI is F14g's compare component (here: enqueue and flag only); upgrade preview reuses the review UI. Community Edition instance; URLs only through `gitlabUrls()` (`packages/contracts/src/gitlab/urls.ts:26`).

---

## 1. Goal & invariants

A design system becomes a GitLab repository with the same trust path as a project: edits land on the editor's own line, a version proposal is an MR onto the DS default branch, and the merge is what makes a version real. The daemon then freezes that version as an **annotated tag** whose tree digest is the digest every dependent project's lock is verified against. Dependents learn about the new version through the hub outbox and see it as a badge; a workspace panel runs the existing upgrade review per dependent and applies the no-impact ones as one own-line commit + one MR each.

| # | Invariant | Enforced by | Red spec |
|---|---|---|---|
| **H1 A version is a tag that exists only after a merge** | `refs/tags/v<semver>` is pushed by `tagVersion` only when (a) the proposal MR is `merged` per GitLab and (b) the merged `main` head's `OD-DS-Version` trailer equals `<semver>`. No tag is created from an open, closed or unmerged MR, and never from an own line. | `services/design-systems/gitlab/versions.ts` `tagVersion` | T-tag-a, T-tag-b |
| **H2 Tags never move** | The tag push refspec is `refs/tags/v<x>:refs/tags/v<x>` minted by `tagRefspec(semver)`; `+`, `--force`, `--delete`, `--tags` cannot compile (extends F14c I5). A tag that already exists remotely with a different target → `DS_VERSION_TAG_EXISTS` 409 and no push. GitLab-side: `protected_tags name='v*' create_access_level=30` at scaffold. | `services/gitlab/refs.ts` `tagRefspec`, `git.ts` push gate `pushKind:'tag'` | T-tag-c, T-tag-d |
| **H3 Lock digest is the tag tree digest** | `DesignSystemLockedDependency.digest` for a `source.type:'gitlab'` dependency equals `createDesignSystemVersion(packageFromTree(tag)).digest` (`services/design-runtime/design-system-version.ts:227`). The daemon recomputes it from the fetched tag tree on every `resolveDependency`; mismatch → `DESIGN_RUNTIME_DEPENDENCY_INVALID` 409, exactly the path `activeVersion` already takes (`project-service.ts:181-185`). | `versions.ts` `materializeVersion`, existing `verifyDesignSystemVersion` | T-digest-a, T-digest-b |
| **H4 Tag grammar only on DS repos** | `pushKind:'tag'` is accepted by the push gate only when the repo handle's record is `kind:'design-system'`; a project repo passing a tag refspec is refused before argv assembly. | `git.ts` `assertPushShape`, `GitLabRepoRecord.kind` | T-tag-e |
| **H5 Apply = one own-line commit + one MR per project** | `applyUpgrade` (`project-service.ts:385`) runs first and persists the lock; the resulting file writes are committed on the applying user's own line with trailer `OD-Kind: ds-upgrade`, pushed, and published through F14d `publish.publish` (`services/gitlab/publish.ts:57-59`). One `withGitLabToken` closure per project (`token-lease.ts:66-71`); never a push to `main`. | `services/design-systems/gitlab/bulk-upgrade.ts` | T-apply-a, T-apply-b |
| **H6 Badge is derived, not stored** | `updateAvailable` on a dependent is computed from `lock.dependencies[0].version` vs the DS record's latest tag; the hub event only invalidates. Merging the apply MR clears it because the lock now names the new version. | `resolveDependency` decoration | T-badge-a, T-badge-b |
| **H7 Vocabulary** | `dsUpgrade.*`, `dsPublish.*` locale values and `od ds` human output match `TEAM_WORK_VOCABULARY_RE` (`scripts/guard.ts` G2, F14d extension). UI says **Propose version / Version 1.5.0 / Update available / Apply / Needs a look**. | guard | T-vocab |

---

## 2. Data model

### 2.1 Design system record — `metadata.gitlab`, `kind`

`DesignSystemSummary` (`packages/contracts/src/api/registry.ts:335`) gains an optional `gitlab?: DesignSystemGitLabMetadata`, daemon-written only, refused on any client body:

```ts
// packages/contracts/src/api/design-system-gitlab.ts (new)
export interface DesignSystemGitLabMetadata {
  provider: 'gitlab'; kind: 'design-system';
  projectId: number; pathWithNamespace: string; webUrl: string; defaultBranch: string;
  groupId: number | null; workspaceId: string;
  scaffold: GitLabScaffoldReadModel;           // reuse F14d shape, project-gitlab.ts:16-46
  latest: { version: string; tag: string; commit: string; digest: string; publishedAt: number; publishedBy: { gitlabId: number; username: string } } | null;
}
```

The user DS directory (`USER_DESIGN_SYSTEMS_DIR`, `server.ts:1490`) keeps `manifest.json` (`od-design-system-project/v1`, `design-systems/index.ts:152`) for the daemon's own catalogue; for a GitLab DS that folder holds **only** `manifest.json` + `.od-gitlab.json` (the metadata above). Content lives in the user's clone at `RUNTIME_DATA_DIR/users/<hubUserId>/clones/ds-<id>/` with the git dir beside it (`ds-<id>.git`), the F14c layout verbatim (`services/gitlab/layout.ts`), so mount rows, purge and `mapPath` need no new rule. A daemon-owned bare mirror `RUNTIME_DATA_DIR/design-systems/gitlab/<id>.git` holds fetched tags only (no work tree, 0700, never in a mount row); it is where `materializeVersion` reads trees from. Both are daemon data under `RUNTIME_DATA_DIR` (AGENTS.md contract); neither is a second data root.

### 2.2 Version = annotated tag

`refs/tags/v<semver>` (`^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$`, no prerelease/build in v1) pointing at a commit on `main` whose message carries `OD-DS-Version: <semver>` (new trailer in `TRAILER_ORDER`, `services/project-history/message.ts:69`) and `OD-Kind: ds-version`. The tag object message is `Version <semver>` + the release notes body. Versions are immutable identities (`DesignSystemVersionCatalogSchema` refinement, `design-system-version.ts:88-92`): a retag is `DS_VERSION_TAG_EXISTS`.

`DesignSystemLockedDependencySchema.source` (`design-system-version.ts:100`) becomes a discriminated union:

```ts
source: z.discriminatedUnion('type', [
  z.object({ type: z.literal('bundle'), digest: DesignSystemDigestSchema }).strict(),
  z.object({ type: z.literal('gitlab'), gitlabProjectId: z.number().int().positive(), tag: z.string().regex(TAG_RE), commit: z.string().regex(/^[0-9a-f]{40}$/u), digest: DesignSystemDigestSchema }).strict(),
]),
```

`digest` (top level) keeps its meaning: `createDesignSystemVersion(pkg).digest` where `pkg` is built from the tag tree by the existing importer (`design-systems/import.ts` file roster `:140-163`; `readDesignSystemPackageInfo`, `index.ts:495`). `source.digest` = `digestDesignSystemSource(pkg.source)` of the same tree. Existing `bundle` locks parse unchanged.

### 2.3 Tables (daemon `db.ts`, migration after `project_gitlab_scaffold`)

```
design_system_gitlab (design_system_id PK, gitlab_project_id, path_with_namespace, default_branch, workspace_id, latest_version, latest_tag, latest_commit, latest_digest, latest_at, updated_at)
design_system_version_proposals (design_system_id, version, mr_iid, proposer_hub_user_id, state 'open'|'merged'|'tagged'|'closed'|'failed', tag_commit, error_code, updated_at, PK (design_system_id, version))
design_system_upgrade_jobs (id PK, design_system_id, version, project_id, requester_hub_user_id, phase 'review'|'apply'|'published'|'needs-regeneration'|'failed', impact 'none'|'recipes'|'needs-regeneration'|null, review_json, mr_iid, own_head, error_code, updated_at)
```

`design_system_version_proposals` is the H1 gate's memory: `tagVersion` runs only for a row in `merged`, and moves it to `tagged` in the same transaction that records `latest_*`.

### 2.4 Hub

No schema change. The hub already appends outbox rows through `applyBatch` (`tools/od-hub/src/server/store.ts:703-704`). A new event `design-system-version-published { workspaceId, resourceId: <dsId>, version, publishedBy }` is appended by `POST /api/v1/resources/design_system/:id/versions` (`http.ts:1349`) when the body carries `gitlab: { tag, commit, digest }`; existing callers without that field keep emitting `team-resources-changed` only.

---

## 3. Publishing a design-system version

### 3.1 Scaffold (`POST /api/design-systems { gitlab: { namespace } }`)

Reuses F14d's state machine (`services/gitlab/scaffold.ts`) through a `kind:'design-system'` parameter: same steps `verify_access → create_repo → bootstrap → protect → own_line → READY` (no `probe_pages`), plus **`protect_tags`** after `protect`: `POST /projects/:id/protected_tags { name:'v*', create_access_level:30 }` (Maintainer needed; the live check in `verify_access` already guarantees it). The bootstrap commit contains the importer's file roster (`DESIGN.md`, `tokens.css`, `manifest.json`, …) from the freshly generated or imported DS, with trailer `OD-Kind: bootstrap`. Response `202` with `gitlab.scaffold.state:'pending'`, then `design-system-scaffold-changed` SSE (same shape as `scaffold-changed`, `project-gitlab.ts:146-153`).

### 3.2 Editing

DS edits (revision jobs `routes/design-systems.ts:559`, file writes, token-contract rebuilds `:581`) run in the editor's clone and commit on the editor's own line through `commitStaged(ref)` + `ownLine.push` (`services/gitlab/own-line.ts:37-41`), trigger `'edit'`. The DS overview shows the F14e switcher (Team version / Your work) unchanged.

**Catalogue-side edits (implemented model).** The daemon's catalogue copy
(`design-systems/<id>/`, or its Team materialization) is a read model refreshed
from the team version; it is never the source of a commit. A catalogue route
edit of a GitLab-backed design system is expressed as changes to specific files
and applied to the requester's clone by
`services/design-systems/gitlab/own-line-sync.ts` (`applyEdit`), starting from
the clone's current content:

- rename → `manifest.json` `name` and the DESIGN.md first heading only;
- body save → DESIGN.md, three-way merged against the body the editor saw;
- accepted revision / token rebuild → every proposed file three-way merged
  against the content the revision was generated from (`baseBody`,
  `fileChanges[].baseContent`);
- writes (text or binary) and deletions are committed as such.

A merge conflict, or a catalogue that never recorded its team commit
(`.od-catalogue-base.json`) even after a refresh, refuses the edit with
`DS_CATALOGUE_STALE` (409); "Refresh from team"
(`POST /api/design-systems/:id/gitlab/catalogue/refresh`, `od ds refresh`)
realigns the catalogue. After the commit the catalogue is updated from the
committed content. Assets an agent or the user writes in the clone are
recorded there by the project-history seams; catalogue asset sync is a no-op
for these design systems.

Every catalogue writer, the clone after-fetch hook, merges and refresh share
one lock per design system (`withDesignSystemCatalogueLock`); lock order is
clone repo lock, then catalogue lock. Refresh only moves forward (the new team
commit must descend from the recorded one), except the explicit Refresh from
team action. Every fetch path (clone, merge, publish finish, dependents
refresh, tagging) runs the same refresh check.

### 3.3 Propose version — `POST /api/design-systems/:id/publish { version, notes? }`

1. Gates: multi-user, `runActorForRequest`, `requireGitLabScope`, `canMutateUserDesignSystem`; `version` matches the grammar and is `>` `latest.version` (`DS_VERSION_NOT_INCREASING` 400); no proposal row in `open`/`merged` for this version (`DS_VERSION_PROPOSAL_EXISTS` 409).
2. Own-line commit: the daemon runs `auditDesignSystemPackage(root)` (`tools-design-intake-cli.ts`) on the own-line tree; errors → `DS_PACKAGE_INVALID` 400 with diagnostics. It then writes `manifest.json.version = <semver>` and `CHANGELOG.md` (notes prepended) as one commit with trailers `OD-Kind: ds-version`, `OD-DS-Version: <semver>`, pushes the own line.
3. Publish: F14d `publish.publish(actor, dsRecord, ctx, { title: 'Version <semver>', note })` — the same preflight (`merge-tree` against `main`), MR open/update, D8 approval counting, `direct_merge` merge with `sha` precondition. `PUBLISH_HAS_CLASHES` surfaces the F14g resolver exactly as for projects.
4. Row `design_system_version_proposals (version, mr_iid, 'open')`; on immediate merge (direct policy) it is `merged` in the same request.

**One approval (implemented).** The version commit sits on top of the
requester's unpublished edits, so content and version travel in ONE review.
The design-system project's Publish sheet offers "Publish as version
<next> once approved" (on by default; the next version follows the F16 rule —
semver minor bump, or the next whole number for a `v<n>` design system;
editable, optional notes). It sends
`POST /api/projects/ds-<id>/publish { expectedOwnHead, title?, note?, designSystemVersion: { version, notes? } }`
(refused on any other project, and without change rights on the design
system); the daemon runs this same proposal (`versions.publishWithVersion`) and
answers in the project publish shape with `version`. The merge hook tags
`v<version>` inside the merge lease exactly as below. CLI:
`od project publish <ds-project> --ds-version <v> [--ds-notes-file <path|->]`
(`od ds publish` remains the same proposal from the design-system side).

**Propose version on an already-versioned team head.** When the requester's
clone (as last fetched) shows the team version carrying the
`OD-DS-Version: <v>` commit, or the proposal row is already `merged`,
`POST /api/design-systems/:id/publish` only tags it under one `tag` lease —
no second, content-free review. A proposal approved elsewhere is recorded as
`merged` first (H1(a)); H1(b) still verifies the trailer before the tag.

Under `requires_approval` the MR sits in F14f's review shell (`#/design-systems/:id/review/:iid`, same component, `kind:'design-system'` prop) until merged there or in GitLab.

### 3.4 Who tags, and when — **the daemon, on observing the merge, with the merging requester's token**

Decision: the tag is created by the daemon **inside the request that performs or observes the merge**, using the token that request already leased:

- `direct_merge`: `publish.publish` merged → the same lease (`op:'publish'`) continues into `tagVersion` (J6 lease accounting: publish for a DS = fetch + push + MR + merge + tag, one closure).
- `requires_approval`: the F14f `POST …/reviews/:iid/merge` handler merges → after `mergeWithPrecondition` (`publish.ts:245`) returns for a `kind:'design-system'` record, the handler calls `tagVersion` under its `op:'merge'` lease. F14h contributes this call through a `onMerged(kind)` hook `publish.ts` already needs for `review-changed { state:'merged' }` (`publish.ts:324-332`); the review UI files are untouched.
- Merged **in GitLab's own UI** (no daemon request): the next `GET /api/design-systems/:id` or `/dependents` by any member fetches, sees `main` moved with an `OD-DS-Version` trailer for an `open` proposal, marks it `merged`, and tags **with that requester's token** (`op:'tag'`). There is no background tagger; a DS with a merged-but-untagged proposal shows "Version 1.5.0 is approved — [Finish publishing]" to any Maintainer, which is this same path made explicit.

`tagVersion(actor, ds, version)`:

```
fetchAll (tags included: fetch refspec adds `+refs/tags/v*:refs/tags/v*`, DS repos only)
head = rev-parse refs/remotes/origin/<default>
assert trailer OD-DS-Version(head) == version           else DS_VERSION_HEAD_MISMATCH 409 (proposal stays 'merged')
pkg = packageFromTree(head)                              via selectDesignSystemPackageFiles; auditDesignSystemPackage; createDesignSystemVersion
if ls-remote --tags shows v<version>:                    target == head → adopt (idempotent resume); else DS_VERSION_TAG_EXISTS 409
tag -a v<version> -m "Version <version>\n\n<notes>" head  (new allowlisted verb `tag`, `-a -m` only, no `-f`/`-d`)
push --porcelain -- <url> refs/tags/v<version>:refs/tags/v<version>   pushKind:'tag'
tx: proposals → 'tagged'; design_system_gitlab.latest_* = {version, tag, commit:head, digest:pkg.digest}
hub POST /resources/design_system/:id/versions { …, gitlab:{tag,commit,digest} }  → outbox design-system-version-published
SSE design-system-changed { id, latest }
```

Never `tag -f`, never `push --delete`, never a tag from an own line. A tag push rejected by GitLab (`!`) → `GITLAB_PUSH_REJECTED`, proposal stays `merged`, "Finish publishing" reappears.

---

## 4. Dependent notification

1. Hub relays `design-system-version-published` on `/api/v1/collab/events` (`http.ts:1190`; `EventRelay` `'workspace'` case, `event-relay.ts:68`).
2. Daemon `collab/hub-events-subscriber.ts` adds the event name to its union (`:60-69`) and routes it to `designSystemUpgrades.onVersionPublished(workspaceId, dsId, version)`: refresh `design_system_gitlab.latest_*` (fetch tags with the **receiving daemon's next requester** — the handler itself only marks `latest_stale=1`; no token is leased on an event), then for every project in the workspace whose `lock.dependencies[0]` has `source.type:'gitlab'` and `gitlabProjectId === ds.projectId` emit project SSE `design-system-update-available { projectId, designSystemId, from, to, at }` (new `ProjectEvent` member beside `review-changed`, `project-gitlab.ts:158`).
3. `GET /api/design-systems/:id/dependents` and `GET /api/design-systems/updates` expose the current dependency version and derived `updateAvailable` state. The removed structured-runtime panel and its project routes no longer expose a separate badge. The daemon never persists the badge.
4. Message-center entry: the web `pullMessageCenter` (`apps/web/src/message-center-client.ts:103`) already merges account messages; F14h adds a local source `design-system-updates` fed from `GET /api/design-systems/updates` (below), one entry per (DS, version) with deep link `#/settings/workspace/design-systems?ds=<id>&v=<version>`. Read state lives in the existing local read-ids store (`:49-60`).

---

## 5. Workspace bulk-upgrade panel

Location: Settings → Workspace (`apps/web/src/components/SettingsWorkspaceSection.tsx`) exposes the "Design systems" section. The former structured-runtime overview has been removed.

### 5.1 Server: `POST /api/design-systems/:id/upgrades { targets: projectId[] | 'all', mode: 'review' | 'apply' }`

For each target (concurrency 2, per-project repo lock):

1. `review`: ensure the version is in the project's catalog — `importVersion` (`project-service.ts:276`) with `packageFromTree(tag)`, idempotent because identities are immutable; then `reviewUpgrade(projectId, { expectedRevision, plan: { from: lock, to: <new locked dependency>, decisions: [] } })` (`:375`) and the runtime service’s `migrationRecipes`. Classify:
   - `none` — `review.affectedScreens.length === 0 && review.invalidOverrides.length === 0 && review.canApply`;
   - `recipes` — every affected usage is covered by an instantiable recipe (`upgrades/recipes`, `:190`) and `canApply`;
   - `needs-regeneration` — otherwise; the uncovered `affectedScreens` are stored in `review_json.uncovered`.
   Row `design_system_upgrade_jobs (phase 'review', impact)`.
2. `apply` (allowed only for rows classified `none` or `recipes`, else `DS_UPGRADE_NEEDS_REGENERATION` 409): `applyUpgrade` (`:385`) with the recipe-instantiated plan → lock switched, digest verified (H3) → file writes staged → `commitStaged` on the requester's own line, trailers `OD-Kind: ds-upgrade`, `OD-DS-Upgrade: <dsId>@<from>→<to>` → `ownLine.push` → F14d `publish.publish(actor, project, ctx, { title: '<DS title> <to>', note })`. Row `phase 'published', mr_iid, own_head`. Under `direct_merge` the MR is merged in the same call and the badge clears (H6); under `requires_approval` the row shows "In review · 0 of 1".
3. `needs-regeneration` rows: the daemon **flags only** — row `phase 'needs-regeneration'` with `uncovered[]`; the panel shows "Needs a look · N pages · [Redo with the agent]" which deep-links to F14g's regenerate entry (`POST …/work/:ref/resolve { picks: { <path>: 'regenerate' } }`, parent §4.2) once F14g lands; until then the button is disabled with "Available after conflict resolver". No run is started by F14h.

Requester = the panel user; every apply is on **their** own line (`assertOwnBranchRef`, `refs.ts`), so a Maintainer upgrading seven projects opens seven MRs under their name. `expectedRevision` is re-read per project right before `applyUpgrade`; `DesignRuntimeRevisionConflictError` → row `failed{DESIGN_RUNTIME_REVISION_CONFLICT}`, retryable.

### 5.2 `GET /api/design-systems/:id/dependents` and `GET /api/design-systems/updates`

`dependents` → `{ designSystem: { id, title, latest }, dependents: Array<{ projectId, title, current: { version }, updateAvailable: boolean, job: UpgradeJobRow | null, review: { impact, affectedScreens, uncovered } | null, publish: { iid, state, approvals } | null }> }`. Dependents are the workspace's projects whose lock names this DS (`source.type:'gitlab'` **or** legacy `bundle` with `designSystemId === id` — those are listed with `updateAvailable:false` and "Connect to team version" hint, migration is F14i). `updates` → the same rows grouped per DS for the whole workspace (panel root + message center).

---

### 5.3 Dependency lock on selection (implemented)

Selecting a GitLab design system on a project — `POST /api/projects
{ designSystemId }`, `PATCH /api/projects/:id { designSystemId }` (Home hero
picker, composer picker), or a project read that finds a selection without a
lock — records the dependency through the SAME tag lock `connectTeamVersion`
writes (`bulk-upgrade.ts` `selectDesignSystem`; no second lock format):

- the mode is the declared range: `^<v>` = **follow team** (default), exact
  `<v>` = **pinned**; `POST /api/design-systems/:id/connect { projectId,
  version?, mode? }` / `od ds connect … --follow|--pin` switches it;
- a selection made before the design system has a version is pending
  (`version: null`) and is locked by the next version event or project read;
- switching to another design system (or none) unpins the team lock;
- after a version is published, follow-team locks of projects outside GitLab
  move to it when the upgrade review finds no impact (lock only, no requester
  or token — the version comes from the mirror). A GitLab-backed project's
  lock moves only through the reviewed apply (H5: own-line version + one
  review), so it, pinned locks, and follow locks a review flags keep the
  derived `updateAvailable` badge (H6). Every lock write of the bulk service
  (review import, apply, follow move, selection, connect) is serialized per
  project. The bulk panel's apply
  keeps the project's mode; a project outside GitLab moves its lock without a
  review MR;
- `GET /api/projects/:id` carries `designSystemDependency { designSystemId,
  mode, version, label, latest, updateAvailable }`; the project chrome shows
  "Follows the team version · now 1.0.0" or "Pinned to 1.0.0 · new version
  2.0.0 → Upgrade";
- `/dependents` (and the Team version card's count) also lists projects of
  the requester's active workspace that use the design system, with `mode`.

`/design-systems/<id>` of a GitLab design system renders its own page with
the Team version card on top (no redirect); Edit opens the `ds-<id>` project,
whose design-system tab renders the same card from the same routes.

## 6. API, contracts, CLI

### 6.1 Routes (`routes/design-systems.ts`, reads under DS read auth, writes under `canMutateUserDesignSystem` + `enforceWorkspaceProjectMutation` for target projects)

| Route | Lease op |
|---|---|
| `POST /api/design-systems { …, gitlab: { namespace } }` | `api`, `clone`, `push` per scaffold step |
| `POST /api/design-systems/:id/publish { version, notes? }` | `publish` (+tag inside the same closure on direct merge) |
| `POST /api/design-systems/:id/publish/finish` (merged-in-GitLab path) | `tag` |
| `GET /api/design-systems/:id/dependents` · `GET /api/design-systems/updates` | `fetch` (throttled 30 s, tags only) |
| `POST /api/design-systems/:id/upgrades { targets, mode }` | per project: `fetch`+`push`+`publish` in one closure |
| `GET /api/design-systems/:id/upgrades[/:jobId]` | — |

Errors (`packages/contracts/src/errors.ts`, after the F14a block `:293-307`): `DS_VERSION_INVALID` 400, `DS_VERSION_NOT_INCREASING` 400, `DS_VERSION_PROPOSAL_EXISTS` 409, `DS_VERSION_HEAD_MISMATCH` 409, `DS_VERSION_TAG_EXISTS` 409, `DS_PACKAGE_INVALID` 400, `DS_UPGRADE_NEEDS_REGENERATION` 409, `DS_NOT_GITLAB` 409. SSE: `design-system-changed`, `design-system-scaffold-changed`, `design-system-update-available` (project-scoped), hub `design-system-version-published`.

### 6.2 Contracts

`packages/contracts/src/api/design-system-gitlab.ts` (metadata, proposal, job, dependents DTOs, request bodies as zod); `design-runtime/design-system-version.ts` source union (§2.2); `sse/collab.ts` `WORKSPACE_INVALIDATION_EVENTS += 'design-system-version-published'` (`:195-206`); `api/project-gitlab.ts` `ProjectEvent += 'design-system-update-available'`.

### 6.3 CLI (`cli.ts` `SUBCOMMAND_MAP`, `:421`; new `runDs`)

```
od ds publish <dsId> --version <semver> [--notes-file <path|->] [--json]      # exit 3 on clashes, prints "In review" or "Published 1.5.0"
od ds publish-finish <dsId> --version <semver> [--json]                        # merged elsewhere; creates the version
od ds dependents <dsId> [--json]                                               # table: project · current · update · impact · status
od ds upgrade --all <dsId> [--review|--apply] [--json]                         # --apply applies none/recipes rows only
od ds upgrade --project <projectId> --to <dsId>@<version> [--review|--apply] [--json]
od ds updates [--json]                                                         # workspace-wide, message-center parity
```

Human output: "Checkout redesign · 1.4.0 → 1.5.0 · no visual impact · Applied, in review (1 approval needed)". Never prints tag names, refs or `iid` beyond the review number. Vocabulary guard applies (H7).

---

## 7. Web

Files: `components/settings/DesignSystemUpgradesSection.tsx` + `.module.css` (panel), `components/DesignSystemProposeVersionSheet.tsx`, `components/DesignSystemTeamVersionCard.tsx`, `runtime/design-systems/upgrade-rows.ts`, `providers/design-system-gitlab.ts`, `message-center-client.ts`, `i18n/types.ts` + 19 locales (`dsPublish.*`, `dsUpgrade.*`). The runtime-only version list, details, and overview components have been removed; F14h version and upgrade services remain.

Propose version (DS overview, own line ahead of team):

```
┌ Propose version · Acme DS ──────────────────────────────────────────────────┐
│ Your work is 4 versions ahead of the team version.                          │
│   ~ tokens.css   changed   [Compare]      ~ DESIGN.md   changed  [Compare]  │
│ Version  [ 1.5.0 ]   latest is 1.4.2                                        │
│ Notes    [ Warmer neutrals, new Badge component…              ] (optional)  │
│ ⓘ Design needs 1 approval. Once approved, 1.5.0 becomes available to the   │
│   7 projects using Acme DS.                                                 │
│                                                    [Cancel] [Send for review]│
└─────────────────────────────────────────────────────────────────────────────┘
```

States: `direct_merge` → CTA **Publish version**, success toast "Version 1.5.0 published · 7 projects can update"; `requires_approval` → strip `● 1.5.0 in review · 0 of 1 · [View review]`; merged-untagged → banner `1.5.0 is approved · [Finish publishing]` (Maintainers) / `Waiting for a maintainer` (others); clashes → F14g resolver.

Bulk panel (Settings → Workspace → Design systems):

```
┌ Acme DS 1.5.0 is available · 7 projects use 1.4.x · [Check all]  [Apply all with no impact (4)] ┐
│ Project              Current   Impact                              Status / action              │
│ Checkout redesign    1.4.0     No visual impact                    [Apply]                      │
│ Pricing site         1.3.2     3 pages · 1 needs a look            [Preview] [Redo with agent]* │
│ Marketing / Web home 1.4.0     No visual impact                    Applied · in review 0 of 1   │
│ Docs portal          1.4.2     2 pages, all handled automatically  [Preview] [Apply]            │
│ Onboarding           1.2.0     Not checked yet                     [Check]                      │
│ Legacy brochure      1.4.0 ⓘ   Uses a local copy                   [Connect to team version →]  │
└──────────────────────────────────────────────────────────────────────────────────────────────────┘
  * disabled until F14g: "Available after the combine tool ships"
```

`[Preview]` opens F14f's review shell with `kind:'design-system-upgrade'` and `VersionCompareView { from: ownHead, to: stagingPreview }` where the daemon exposes the would-be applied tree on `refs/od-staging/<uuid>` (F14g's staging convention; pruned after 1 h). Row states: `unchecked · checking · none · recipes · needs-regeneration · applying · published{direct} · in-review{n/m} · failed{code, retry}`. "Apply all" acts on `none` + `recipes` rows only and runs them sequentially with a progress line; a failure stops nothing else.

---

## 8. Fake GitLab extension

`apps/daemon/tests/gitlab/fake-gitlab-server.ts` (REST dispatcher `:205-260`) and `e2e/lib/collab-hub-core/fake-gitlab.ts` (`:95`, `mergeRequests()` `:475`) gain: `POST/GET /projects/:id/protected_tags` (create_access_level enforced: `< 30` → 403 on tag push), `GET /projects/:id/repository/tags[/:name]`, `POST /projects/:id/releases` (optional; recorded), and smart-HTTP acceptance of `refs/tags/*` refspecs with a **recorded `pushedRefspecs[]`** and a `rejectTagPush(name)` hook. A tag push to an existing tag with a different target returns porcelain `!` (`[rejected] (already exists)`). Merging an MR in the fake advances `main` and preserves trailers (`squash:false`), so the H1 trailer check is exercisable.

---

## 9. Red specs

Daemon vitest (`apps/daemon/tests/design-systems/gitlab/*.test.ts`, fake GitLab + `execFile` spy from `tests/gitlab/helpers.ts`):

- **T-tag-a** `tagVersion` on an `open` proposal → `DS_VERSION_HEAD_MISMATCH`, zero `push` argv, row unchanged.
- **T-tag-b** direct-merge publish → exactly one `push` with `refs/tags/v1.1.0:refs/tags/v1.1.0` after `/merge` returned; `latest.commit === main head`; `latest.digest === createDesignSystemVersion(packageFromTree).digest`.
- **T-tag-c** remote tag `v1.1.0` exists at another commit → `DS_VERSION_TAG_EXISTS`, no push; same commit → adopt, no push.
- **T-tag-d** `tagRefspec` refuses `+`, `--force`, `--delete`, `--tags`, `v1.1`, `1.1.0`, `v1.1.0-rc1`; push gate refuses `pushKind:'tag'` with a `refs/heads/*` spec and `pushKind:'own'` with a `refs/tags/*` spec.
- **T-tag-e** project repo (`kind:'project'`) + tag refspec → refused before argv; DS repo + own-line spec still allowed.
- **T-digest-a** lock `source.type:'gitlab'` with a digest not equal to the fetched tag tree → `resolveDependency` returns `ok:false` (`DESIGN_RUNTIME_DEPENDENCY_INVALID` on `activeVersion`).
- **T-digest-b** mirror tag tree tampered locally (rewrite a blob) → digest recomputation fails the same way; nothing is auto-repaired.
- **T-apply-a** `upgrades { mode:'apply' }` on a `none` row → `applyUpgrade` persisted, one own-line commit with `OD-Kind: ds-upgrade`, one `push` on the requester's own line, one MR; `lock.dependencies[0].version === '1.1.0'`.
- **T-apply-b** row classified `needs-regeneration` → `DS_UPGRADE_NEEDS_REGENERATION`, no commit, no push; job row `phase 'needs-regeneration'`, `uncovered.length > 0`; no run started (`internalRunCreation.start` spy: 0 calls).
- **T-badge-a** hub event `design-system-version-published` → dependent's `dependency/resolve` returns `updateAvailable.version === '1.1.0'`; non-dependent project returns `null`.
- **T-badge-b** after the apply MR merges (fake merge) → `updateAvailable === null` with no further event.
- **T-lease** publish (direct) holds exactly one `withGitLabToken` closure including the tag push; bulk apply holds exactly one per project; the event handler leases zero tokens.
- **T-token-never-leaks** (extends `tests/gitlab/token-never-leaks.test.ts`): tag argv, tag message, `.od-gitlab.json`, mirror config, SSE frames contain no token.
- **T-vocab** `dsPublish.*`/`dsUpgrade.*` in all 19 locales and `od ds` human output pass `TEAM_WORK_VOCABULARY_RE`.

e2e (`e2e/tests/design-systems/gitlab-upgrade.test.ts`, tools-dev harness + fake hub + fake GitLab):

- **E-h1** create DS in group → scaffold READY, `protected_tags v*` recorded; publish `v1.0.0` direct; create project depending on `ds@1.0.0` (`source.type:'gitlab'`); edit DS, `od ds publish --version 1.1.0` → tag exists in fake; dependent `dependency/resolve.updateAvailable.version === '1.1.0'`; `od ds upgrade --all --review` → row `none`; `--apply` → MR exists in fake `mergeRequests()` with source = requester's own line, `lock` switched, badge cleared after merge.
- **E-h2** `requires_approval` workspace: `od ds publish` → MR open, no tag; second user approves + merges via F14f route → tag pushed with **the merger's** token tail (fake asserts), proposal `tagged`.
- **E-h3** merge performed directly in fake GitLab → next `GET /dependents` by a Maintainer tags it; a Developer sees `finishPublishing: 'maintainer-required'`.

Web vitest: `runtime/design-systems/upgrade-rows.test.ts` (classification, "Apply all" eligibility excludes `needs-regeneration`/`in-review`/`failed`, sort by impact then title); `DesignSystemUpgradesSection.test.tsx` (disabled regen button copy before F14g; per-row state rendering); message-center local source dedupe by `(dsId, version)`.

---

## 10. Implementation order

1. Contracts: source union, DTOs, errors, SSE names; `TRAILER_ORDER` + parser for `OD-DS-Version`, `OD-DS-Upgrade`.
2. Seam: `tagRefspec`, `pushKind:'tag'` gate keyed on `GitLabRepoRecord.kind`, allowlisted `tag -a -m`, DS-only tag fetch refspec; T-tag-d/e, T-token-never-leaks.
3. Fake GitLab: protected tags, tags API, tag refspec recording/rejection.
4. Scaffold `kind:'design-system'` + `protect_tags`; DS clone layout; mirror; `packageFromTree` via the importer; `github-import.ts:1,14,159` `execFile` retired into `git.ts` (guard allowlist entry `scripts/guard.ts:2031` removed).
5. `versions.ts` `tagVersion` + proposals table; publish route (direct + approval + finish); `onMerged` hook in `publish.ts`; T-tag-a/b/c, T-lease.
6. Hub outbox event + daemon subscriber + `updateAvailable` decoration; T-badge-a/b.
7. `bulk-upgrade.ts` review/apply/flag + jobs table + routes; T-apply-a/b, T-digest-a/b.
8. CLI `runDs`; vocabulary guard extension; T-vocab.
9. Web: propose sheet, versions panel tag list, bulk panel, badge, message-center source; web vitest.
10. e2e E-h1..h3; docs: parent §7 row → shipped, AGENTS.md data-root exception for `design-systems/gitlab/<id>.git` and `clones/ds-<id>/`.

---

## 11. Out of scope

- Agent regeneration UI and the run itself for `needs-regeneration` rows (F14g's compare component and `regenerate` pick; F14h only flags).
- Editing or restyling the review shell, approve/merge handlers or `#/…/review/:iid` files (F14f); F14h mounts them with a `kind` prop and contributes one `onMerged` hook in `publish.ts`.
- Prerelease/build semver, tag deletion, retagging, GitLab Releases as a source of truth (recorded only if the fake gets the call).
- Migrating existing `bundle`-locked projects to `gitlab` locks and "Connect to team version" (F14i); they are listed, not upgraded.
- Webhooks (D10); a background tagger or any daemon-initiated token lease without a requester.
- Cross-workspace or cross-instance DS dependencies; single-user mode (`GITLAB_NOT_AVAILABLE_IN_LOCAL_MODE`, D17).
- Automatic apply on publish, or applying with another user's identity; every MR is the panel user's.
