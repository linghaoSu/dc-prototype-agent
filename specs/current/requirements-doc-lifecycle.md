# Document-first lifecycle — requirements document (part 1)

> **Superseded in part (2026-11-19):** a project now holds MANY requirements,
> each with this lifecycle on its own — see `multi-requirements.md`. Everything
> below still describes requirement `main` (`docs/requirements.md`, read in
> place); routes moved under `/api/projects/:id/requirements/:reqId/…`.

Owner decisions 2026-11-16: both confirm paths, open annotations shown never gating, Reporter cannot confirm.

## 1. The document — a separate artefact, not the H4 spec

`docs/project.spec.json` stays what it is: the *post-design* specification of pages that exist
(screens bound to page files, `sourceRefs` fingerprints, required `flow` envelope, a merger that
only accepts draft JSON). It cannot be authored before pages exist without breaking its grammar.

The pre-design **requirements document** is Markdown:

| Path | Role | Who writes |
|---|---|---|
| `docs/requirements.md` | the working draft (one per project = one feature, audit §3.3) | people (Markdown split editor in the viewer) and agents (author / sync runs) — an ordinary file |
| `docs/requirements/v<n>.md` | confirmed version *n*, immutable | the daemon only (confirm action); refused on the file API, reverted at run end like `project.spec.json` |

* **Sections = `##` headings.** `parseRequirementSections(md)` (contracts, pure) → `[{ id, title, sha }]`,
  id = slug of the heading text (`-2`, `-3` for repeats; text before the first `##` is section `intro`).
  This is what page linkage and the "what changed" summary compare.
* A version file is the confirmed Markdown with one leading HTML comment carrying the record
  (`<!-- od-requirements-version {json} -->`): invisible when rendered, readable as a plain file,
  and carried by git through lines, merges and clones. Record: `version`, `contentSha256`,
  `sections[]`, `basedOn` (the previous version number or null), `submittedBy {id,name}`,
  `submittedAt`, `request: 'direct'|'review'|'local'`, `openAnnotations`, `note?`.
  A file whose body no longer hashes to `contentSha256` (edited in GitLab directly) reads as
  `tampered` and is never "current".

## 2. Lifecycle — derived, never a mutable status field

Nothing stores "status"; it is computed on read so it cannot drift across lines:

* **Version state** (per `v<n>` file):
  * GitLab project: present on the team version (default branch) → `confirmed`; present only on the
    requester's own line → `pending` (submitted, waiting for publish or review); the highest confirmed
    → `current`, every lower confirmed → `superseded`.
  * Local / single-user / non-GitLab project: every version file in the project → confirmed
    (there is no team to wait for); highest current, lower superseded.
  * `confirmed.by/at` on GitLab = the author/time of the first-parent commit on the team branch that
    introduced the file — with the scaffold's enforced `merge_method: merge`, `squash: never` that is
    the GitLab merge commit, authored by whoever merged. Locally = `submittedBy/at`.
* **Document status** (the working `docs/requirements.md` on the requester's line):
  `none` (no file / empty) · `draft` (content ≠ latest version on the line) · `in-review` (content =
  a `pending` version) · `confirmed` (content = the current confirmed version).
* **New draft from a confirmed version:** editing `docs/requirements.md` after confirmation makes it
  a draft automatically (`basedOn` = latest version on the line). `POST …/requirements/draft
  {fromVersion}` restores an older confirmed version's text into the working file (an `edit` history
  version) — the confirmed files never change.
* **Superseded:** a newer confirmed version supersedes all lower ones; nothing is deleted.

Why files and not SQLite/tags: the version must be correct on each personal line vs the team version
and survive clone/sync. Files ride the existing F13e/F14 machinery (history commits, own-line push,
publish/review merge, Update from team) with no new table, tag namespace or data path.
Known limit: two people confirming concurrently on separate lines both take the same `v<n>`; the
second publish then reports an add/add clash through the existing F14g flow — re-confirm after
"Update from team".

## 3. Confirm — both paths are one action with a `mode`

`POST /api/projects/:id/requirements/confirm { mode: 'direct'|'review', expectedContentSha, note? }`

1. Read the working document (the requester's clone); 409 `REQ_DOC_CHANGED` when its sha ≠
   `expectedContentSha`; 409 `REQ_DOC_ALREADY_CONFIRMED` when it equals the latest version on the line.
2. Permission: write authority on the project (`writeFiles`, as every edit). GitLab: `mode:'direct'`
   additionally needs group level ≥ Developer (30), the same check and `requesterLevel` lookup the
   review merge uses → Reporter is 403 `REQ_CONFIRM_FORBIDDEN`. A Reporter has no own line, so
   `mode:'review'` is refused for them by the existing push/scope gates as well.
3. Write `docs/requirements/v<n>.md` (n = max over own line ∪ team + 1), commit it as one history
   version ("Confirm requirements v<n>").
4. GitLab: publish the own line through the F14d choke point.
   * `direct` → normal publish: merges at once when the workspace policy is `direct_merge`; when the
     workspace requires approvals GitLab's rule wins and the result is `in_review` (we never bypass it).
   * `review` → publish with the new `requireReview: true` flag: always stops at `in_review`, even on a
     direct-merge workspace. Approve + merge happen in the existing review UI (Developer+ only —
     unchanged), and the merge is what confirms. Publishing also carries any other unpublished work on
     the line (the confirm sheet says so).
   * A failed publish (clash, busy) leaves the version `pending` on the line; publish later as usual.
   Local project: step 3 is the confirmation.
5. Open annotation count (unresolved comments on `docs/requirements.md`) is read, written into the
   record and shown in the sheet; it never blocks.

Response: `{ version, outcome: 'confirmed'|'in_review'|'pending', publish?: PublishResult, status }`.

## 4. Page ↔ document linkage

Sidecar `metadata.designedFrom` on each HTML page a design run produced (exactly like H3 `basedOn`,
written by a run-end hook):
`{ version:1, docVersion: n|null, contentSha, sections: {id: sha}, at, runId }` — `docVersion:null`
means "designed from an unconfirmed draft".

Pure `requirementsPageLink(designedFrom, status)` (contracts; web, CLI and the route share it) →
`state: 'current'|'stale'|'draft-based'|'none'`, `basedOn`, `latest`, and
`changedSections: [{id,title,change:'added'|'removed'|'changed'}]` from section shas. A page is
`stale` when a newer version is confirmed **and** a section changed. The viewer shows
"文档已更新 · 基于 v2，最新 v3 · 3 节有变化" with the changed section titles, "查看文档" and
"按新文档更新" (stages a design run from the latest version for that page).

## 5. Starting design from a document

`ChatRequest.requirementsDoc?: { mode: 'author' } | { mode: 'design', version: number|'draft' } | { mode: 'sync-from-pages' }`.
The daemon resolves the text (version file, or the working draft) and renders ONE directive
(`renderRequirementsDocDirective`, contracts) that all three composers consume — daemon legacy
`system.ts`, contracts/BYOK `system.ts`, OD Next `<od-next-context name="requirements-document">` —
exactly the H3 `designTemplatePage` threading; a row is added to `docs/prompt-composition.md`.

* `author`: write/update `docs/requirements.md` only (Markdown, `##` sections: 背景/目标, 用户与角色,
  功能范围, 流程, 页面清单, 业务规则, 数据字段, 验收标准, 待确认问题); no pages. Works with zero pages,
  from the brief, the conversation and attachments (sketches, files).
* `design`: the confirmed text is the source of truth; the run designs pages and the run-end hook
  records `designedFrom`. A `'draft'` source is allowed and the directive + chip say "未确认草稿".
* `sync-from-pages` (§6).

Web: the requirements bar stages a composer chip ("基于需求文档 v3" / "未确认草稿" / "写需求文档")
through a window intent (same pattern as the template picker intent). CLI: `od doc req write|design`
post `/api/runs` with the same field.

## 6. Generation from pages becomes "sync document from pages"

`requirementsDoc: { mode: 'sync-from-pages' }`: the agent rewrites `docs/requirements.md` from the
existing pages. Confirmed versions are daemon-owned files the agent cannot touch, so the result is
always a new **draft** that has to be confirmed again. The H4 `project.spec.json` generation is
unchanged (it remains the post-design spec); feeding it the confirmed requirements is follow-up B7.

## 7. Surface

| | HTTP | `od doc req …` (`--json` everywhere) | MCP |
|---|---|---|---|
| status + history | `GET /api/projects/:id/requirements` | `status` (exit 3 when draft / none) · `versions` | `get_requirements` |
| one version | `GET …/requirements/versions/:n` | `show [--version n]` | `get_requirements(version)` |
| confirm | `POST …/requirements/confirm` | `confirm [--review] [--note] [--yes]` (no `--yes` on non-TTY → plan, exit 2) | — |
| new draft from vN | `POST …/requirements/draft` | `draft --from <n> [--yes]` | — |
| pages linkage | `GET …/requirements/pages` | `pages` (exit 3 when any stale) | in `get_requirements` |
| author / design / sync run | `POST /api/runs {requirementsDoc}` | `write`, `design [--version n|draft]`, `sync` | — |

Contracts: `packages/contracts/src/api/requirements-doc.ts` (+ prompts renderer). Errors:
`REQ_DOC_NOT_FOUND`, `REQ_DOC_CHANGED`, `REQ_DOC_ALREADY_CONFIRMED`, `REQ_CONFIRM_FORBIDDEN`,
`REQ_VERSION_NOT_FOUND`. i18n: `requirementsDoc.*` in en + zh-CN.

Permissions per GitLab role: Reporter — read status, versions, pages; comment. Developer+ — confirm
(direct or review), restore a draft, start runs. Merging a review stays Developer+ (unchanged).
Non-GitLab projects: anyone with write authority confirms (single owner / workspace writeFiles).

## Fix round 1 (review 2026-11-16) — what changed in the model

* **Only what reached the team version is confirmed.** A version file on the line but not on the
  team version is *pending*. Confirming again while one is pending **replaces it in place** (same
  number, record rewritten — "Resubmit requirements vN"); `POST …/requirements/withdraw`
  ("撤回待确认版本") deletes a pending file from the line. A pending version submitted *through a
  review* keeps the whole line in review on **every** publish path (`publish.ts` asks
  `pendingReviewRequirementsVersions`), so a plain Publish on a direct-merge workspace can no longer
  confirm it; only a review merge (Developer+) does. When the team holds different bytes under the
  same number (a teammate confirmed first) the team's copy wins and the line's is not pending.
* **Behind the team.** Status is measured against the newest version **on the requester's line**;
  `teamAhead` names a newer team version the line has not taken in. Both confirm modes refuse with
  409 `REQ_TEAM_AHEAD`; the bar offers "从团队版本更新" (`POST /work/update`).
* **One invariant for every write path** — `services/requirements-doc/protected.ts`
  (`isProtectedRequirementsPath`): file API write/upload/rename/delete, run-end revert, history
  restore (whole-project plan skips them, the post-condition ignores them, a single-file restore of
  one is 400), copy-pages between lines (skipped as reserved), clash resolution (default pick is the
  team's copy, "mine" and combine are refused). Only the requirements service writes them.
* **Roles on every mutation.** Confirm (both modes), withdraw, new draft and align need GitLab
  Developer+ on team projects (`assertCanMutate`); the status carries `permissions` (cached level
  lookup, 60 s) and the UI disables Confirm with the reason.
* **Publishing what you did not mean to.** Partial publish of only the document files is not
  possible with the F14d machinery (it publishes a line, combine commit included). Instead
  `GET …/confirm-preview` lists the other unpublished files on the line; confirming with any of them
  needs `includeOtherChanges: true` (409 `REQ_OTHER_CHANGES` otherwise) — a checkbox in the sheet,
  `--include-other-changes` in the CLI.
* **Runs.** The `designedFrom` record is fixed when the run is **created** (`routes/runs.ts` →
  `meta.requirementsDesignedFrom` → `run.requirementsDesignedFrom`, never from the request), so a
  draft edited mid-run cannot change what the page says it was designed from. The run-end guard
  enforces the write scope: a `design` run's edits to `docs/requirements.md` and an `author` /
  `sync-from-pages` run's HTML pages are reverted (`requirementsRunWriteScope`).
* **OD Next later turns.** Every new chat message on OD Next creates a new task whose bundle is
  composed from that message's meta, so a requirements action on a later message reaches the model.
  Continuation / repair runs inside a task reuse the frozen bundle, which already carries the
  block. The one path that could drop it — answering an open `<question-form>` (a clarification
  continuation of a frozen task) with a new requirements action — is refused with 409
  `REQ_DOC_CONTINUATION` on both `/api/runs` and `/api/chat`.
* **Entry points.** A persistent "需求文档 · 状态" entry in the project toolbar (beside 文档 / 交互 /
  流程图) with 打开 / 让智能体编写 / 手动新建 / 从现有说明生成; an empty project (and an empty
  文档 / 交互 view) leads with "先写需求文档" and offers "直接设计原型" second; the composer's "+"
  menu has "写需求文档"; 文档 mode lists the document and its versions and opens the document first.
* **Stale banner.** "查看变化" shows the old and new text of each changed section (from the two
  version files); "标记为已对齐" (`POST …/requirements/pages/align`, `od doc req align`) records the
  current version on a page brought in line by hand.

### Fix round 2 (re-review 2026-11-16)

* **Folders.** `DELETE /api/projects/:id/folders` refuses (409 `REQ_VERSION_IMMUTABLE`) a folder that
  holds a version file (`folderHoldsProtectedRequirements`). Sweep of other directory-level paths:
  there is no folder rename/move route (`files/rename` renames regular files only and is already
  guarded); no bulk delete route; imports (`/api/import/*`) only create NEW projects, so an archive's
  version files arrive as that project's own (still tamper-checked). **Project duplicate** copies the
  working draft but **no confirmed versions** — the copy's confirmations were not made in it, and a
  copy moved to another team would otherwise show text as confirmed that nobody there confirmed.
* **Prompt = record.** A design-from-draft run carries the draft text captured at creation
  (`meta.requirementsDraftText`, daemon-set) into the prompt, so the model sees exactly what
  `designedFrom` hashes; confirmed versions are immutable and need no copy.
* **Deleted files.** The run-end revert writes back a version file an agent deleted (tested).
* **One status read.** The web shares one requirements-status read per project
  (`use-requirements-status.ts` store: in-flight and recent reads are reused; a requirements change
  re-reads once for every view).
* **No GitLab identity** is reported as `permissions.reason: 'identity'`, not "role".
* **Home.** The new-project composer on home has "先写需求文档": the project's first auto-sent
  message carries `requirementsDoc: { mode: 'author' }`.

### Relationship to the page-derived spec (H4)

The **requirements document** is the intent: written first, confirmed by the PM, immutable per
version. **`docs/project.spec.json`** is the as-designed detail derived from the pages (screens,
fields, state machines) and should follow — and in B7 cite — the confirmed requirements version.
The UI cross-links them (the bar's "页面需求说明", the spec viewer's requirements line); a project
that has only the spec is offered "从现有说明生成需求文档草稿" (an author run seeded from it).

## Implement now vs follow-up

Now: contracts + pure functions; daemon service + routes; `requireReview` publish flag; version-file
write guard; run directive (three composers) + `designedFrom` run-end hook; web requirements bar on
`docs/requirements.md` (status chip, confirm sheet with annotation count, version history with
superseded markers, write/design/sync staging) and the stale banner on pages; `od doc req …`; MCP
`get_requirements`; tests.

Follow-ups (one session each):
1. **Section diff viewer** — side-by-side Markdown diff of vN→vM per section, reached from the stale
   banner and the version history (today: changed-section titles only).
2. **Review inbox on home** — "等我确认的文档" rows from open reviews whose line carries a pending
   `docs/requirements/v*.md`.
3. **Feature folders + month view** (audit C1/C2) with the confirmed-document status per feature.
4. **Annotation back-links** — Markdown text-anchored comments on the requirements document and
   links from a page's annotation to the requirement section it implements.
5. **B7** — H4 spec generation consumes the confirmed requirements (purpose/rules/fields/acceptance
   seeded) instead of inventing them from pages.
6. **文档 mode listing** of `docs/requirements.md` + version files grouped (today they appear in the
   file list as Markdown).
