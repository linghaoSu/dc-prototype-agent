# F13e — Project version history: one commit per run, page history, restore & compare

Base: candidate C (F14-forward, plumbing commit on an in-tree repo) with mandatory grafts from candidate A (per-call git neutralization, subcommand allowlist, `info/exclude`, `HISTORY_PROJECT_BUSY`, `Contended` trailer, debounce-not-amend for edits, concurrency/vocabulary specs) and from candidate B (day-grouped timeline, Shift-click A/B compare, host-drawn overlays keyed by `data-od-id`, undo-restore toast, restore copy, 2 GiB quota, composer hint). Rejected: A's external gitdir layout (committed `.gitattributes` must travel to GitLab under F14; deviates from the agreed `PROJECTS_DIR/<id>/.git`), B's `.file-versions` subsumption (rewires chat-card lineage — out of an additive slice), every `commit --amend` coalescing variant, C's `/render` PNG route and pixel diff, C's comments-pinned-to-version, C's `x-od-history-view` header, B's `awaitIdle` before `captureBaseline`. See §13.

Anchors verified at `72986879f7`. Product decisions (user, 2026-09-10/12) are restated as invariants in §1; F14 (GitLab-native projects, self-hosted instance, per-user `od/<user>/…` branches merged without squash) is the consumer this slice must not fight.

---

## 1. Goal & invariants

Every managed project gets a durable, human-readable history: one version per successful run, page-level history, a read-only preview of any past state, before/after compare, and restore without fear. It is a local git repository at `PROJECTS_DIR/<id>/.git`, driven only by the daemon. Git is an implementation detail: contracts, CLI human output, and every UI string speak of **versions**, **runs**, **restore**, **compare** — never sha, commit, branch, HEAD, revert, checkout.

| # | Invariant | Red spec |
|---|---|---|
| **H1 Commit only at terminal SUCCESS** | Exactly one commit per physical run, produced in `server.ts` `if (status === 'succeeded')` (`:18080`) after `snapshotAiHtmlVersionsBeforeSuccess()` (`:18130-18146`) and before `persistDeliveredAgentSessionState()` (`:18148`). Failed, canceled, and retried-then-failed attempts never commit; their bytes fold into the next successful commit of the same paths. | D8, E1, E2 |
| **H2 History never fails a run** | A git error logs `[project-history] run commit failed`, emits SSE `diagnostic { type:'history_commit_failed', code }`, and the run still ends `succeeded` (contrast `HTML_VERSION_SNAPSHOT_FAILED`, which fails it). | D8 |
| **H3 Intermediate tool writes never commit** | Writes arriving through `POST /api/projects/:id/files` from a `ServicePrincipal.via === 'tool-token'` (`auth/principal.ts:41,177`; `e2e/lib/fake-agents.ts:878` does this) are skipped by the edit hook. The run's terminal commit covers them. | D6, E1 |
| **H4 Append-only, forward-only** | No `reset`, `checkout`, `rebase`, `commit --amend`, ref rewrite. Restore = new commit. `update-ref` is CAS against the expected old value. | D7, E3 |
| **H5 Daemon-side git, hardened** | Only `services/project-history/git.ts` spawns `git`, via `execFile`, allowlisted subcommands, allowlisted env built from scratch, per-call `-c` neutralization, `--end-of-options` + `--`/`:(literal,top)` pathspecs, `-z` parsing. Never inside the F13c subject; never a shell. | D1, D2, G1 |
| **H6 Exact path set** | A commit contains exactly the run's touched + deleted paths after filters (ignore, reserved, symlink, nested repo, size, secret-like), staged into a PRIVATE index. Never `git add -A`, never `git status` as the source of a run's paths. | D4, D5 |
| **H7 Author = actor, committer = product** | Multi-user: author is the hub user (`name <email>`) from `run.actor`; local mode / null actor / background actors: fixed `Design Loom <design-loom@localhost>` (name from `DESIGN_LOOM_PRODUCT`). Committer is always the fixed product identity. Identity is passed per call via `GIT_AUTHOR_*`/`GIT_COMMITTER_*`, never written to `.git/config`. | D4, E5 |
| **H8 Opaque version id** | Wire `versionId` is the full 40-hex object id, typed as an opaque branded string, validated by `^[0-9a-f]{40}$` before any spawn. Abbreviations, `HEAD`, `main`, `@{…}` are 400. Nothing renders it; the UI shows date/title/actor. | D1, W1 |
| **H9 Vocabulary** | No `\b(sha|commit|branch|HEAD|revert|checkout)\b` (case-insensitive) in any `projectHistory.*` locale value across the 19 locales, nor in CLI human output. | W1, G2 |
| **H10 `.git` is invisible to every project walker** | Already in `IGNORED_PROJECT_DIR_NAMES` (`project-ignored-dirs.ts:5`), `snapshotProjectArtifacts`, chokidar, the Native Hub member-mirror exclusion set, and the archive walker (`projects.ts:561` skips dot entries). F13e adds `.git` to `RESERVED_PROJECT_FILE_SEGMENTS` (`projects.ts:40`) so `/raw/.git/HEAD` and `POST /files` on `.git/*` are 404/400. | D9, E6 |
| **H11 Data-root contract** | `PROJECTS_DIR/<id>/.git` is project data owned by `services/project-history/`; `RUNTIME_DATA_DIR/git-home/` (empty `HOME` for git) is daemon data. No other root; the F13c projection gains no file. | D2 |
| **H12 F14-neutral shape** | Normal non-bare repo, default branch `main`, committed `.gitattributes`/`.gitignore`, Conventional-Commits subject + `OD-*` trailers, `--first-parent` reads, `compare(from,to)` on arbitrary ids, version-scoped raw route. Nothing here needs undoing when commits move to `od/<user>/…`. | §12 |

---

## 2. Git service — `apps/daemon/src/services/project-history/`

Files: `git.ts` (spawn wrapper), `repo.ts` (init, lock, staging), `message.ts` (pure format/parse), `read.ts`, `restore.ts`, `maintenance.ts`, `index.ts` (`createProjectHistoryService({ projectsDir, dataDir, runs, designRuntime, multiUser, clock })`). Constructed once in `startServer` next to `designRuntime` (`server.ts:9546`) and injected — no module-level globals reading `process.env.OD_DATA_DIR`.

### 2.1 Invocation (`git.ts`)

- `execFile(gitBin, ['-c', …neutralization, <subcommand>, …], { cwd: repoRoot, env, maxBuffer: 64 MiB, timeout, windowsHide: true, encoding: 'buffer' })`. `gitBin` = `OD_GIT_BIN` when it is an absolute existing regular file, else `git`. Startup probe `git --version` (≥ 2.35); missing → service `unavailable`, every history route answers `available:false, reason:'git-missing'`, runs unaffected. Deploy images already ship git (`deploy/Dockerfile:88`).
- **Env allowlist, built from scratch** (no `process.env` spread): `PATH`, `HOME=<RUNTIME_DATA_DIR>/git-home` (empty dir), `GIT_CONFIG_NOSYSTEM=1`, `GIT_CONFIG_GLOBAL=<os.devNull>` (Windows: an empty file under `git-home`), `GIT_TERMINAL_PROMPT=0`, `GIT_ASKPASS=<path to a no-op>`, `GIT_OPTIONAL_LOCKS=0`, `GIT_LITERAL_PATHSPECS=1`, `LC_ALL=C`, `TZ=UTC`, `TMPDIR`; per call `GIT_INDEX_FILE` (commit path) and `GIT_AUTHOR_NAME/EMAIL/DATE`, `GIT_COMMITTER_NAME/EMAIL/DATE`. Never any `GIT_DIR`/`GIT_WORK_TREE`, never a `CREDENTIAL_ENV_NAMES` key.
- **Per-call `-c` neutralization** (the in-tree `.git` is rw inside the F13c subject — F13c §7 table row `projects/<projectId>` → `/workspace/<projectId>` rw — so repo-local config must be treated as hostile): `core.hooksPath=<RUNTIME_DATA_DIR>/git-home/no-hooks` (empty dir), `core.fsmonitor=false`, `core.pager=cat`, `core.autocrlf=false`, `core.safecrlf=false`, `core.symlinks=false`, `core.quotepath=off`, `core.longpaths=true`, `commit.gpgsign=false`, `gc.auto=0`, `log.showSignature=false`, `diff.external=`, `diff.noprefix=false`, `safe.directory=<realpath repoRoot>`, `filter.*` never declared. Repo-local `.git/config` IS read by git and can declare `filter.<x>.clean/smudge/process`, so the daemon additionally never lets git touch a work-tree path: staging and `working` compares hash bytes with `--no-filters` (see §2.3/§4).
- **Subcommand allowlist** as a TypeScript discriminated union: `init`, `rev-parse`, `read-tree`, `update-index`, `write-tree`, `commit-tree`, `update-ref`, `log`, `diff-tree`, `ls-tree`, `cat-file`, `check-ignore`, `count-objects`, `gc`, `fsck`, `rev-list`, `hash-object`. Nothing else compiles. `diff-index`, `ls-files`, `update-index --add/--refresh` are deliberately absent: they make git open work-tree paths, which is where attribute-driven `filter.*` drivers from a hostile `.git/config` would run.
- **Argv discipline**: `--end-of-options` before every revision; pathspecs after `--` as `:(literal,top)<path>`; `versionId` regex-checked and paths run through `validateProjectPath` (`projects.ts:1510`) + `assertVisibleForImportedProject` (`:100`) + realpath containment BEFORE argv is formed. Commit messages go on stdin (`commit-tree -F -`), never `-m`.
- Output parsing is NUL-delimited: `log -z --format=%H%x00%P%x00%at%x00%aN%x00%aE%x00%B`, `diff-tree -r -z --name-status -M50%`, `ls-tree -r -z -l`, `cat-file --batch`. Blob streaming via a piped child stdout, capped 64 MiB (`HISTORY_BLOB_TOO_LARGE`). Timeouts: 20 s reads, 60 s commit/restore, 120 s gc.

### 2.2 Per-project lock (`repo.ts`)

Promise-chain mutex keyed by realpath of the project dir (pattern `withVersionLockKey`, `project-file-versions.ts:103-124`). Every mutation (init, commit, restore, gc) and `compare` with a `working` side runs inside it; plain `log`/`show`/`cat-file` reads do not. The mutex is in-process; one daemon per data root makes that sufficient. `update-ref refs/heads/main <new> <old>` is the CAS backstop for anything the mutex cannot see (an operator's own `git`, an agent that committed inside the subject): mismatch → recompute from the new HEAD and retry once, then `HISTORY_REF_MOVED`.

### 2.3 Init (lazy, on first commit or first `GET /history`)

`ensureRepo(projectId, metadata)`: `dir = realpath(resolveProjectDir(PROJECTS_DIR, projectId, metadata))` (`projects.ts:129`); require `isManagedProjectCwd(dir, PROJECTS_DIR)` or the imported opt-in (§2.6). If `dir/.git` is absent: `git init -q --initial-branch=main`, write `.gitattributes` and `.gitignore` with `writeManagedProjectFileNoFollow` (`execution-isolation/nofollow.ts:24`), write `$GIT_DIR/info/exclude`, then a bootstrap commit `chore: start version history` containing the two files plus the current tree (trailer `OD-Kind: bootstrap`; hidden from the timeline unless it carries project files, in which case it shows as kind `import` "Existing files"). Both files are daemon-owned: add them to reserved handling so `POST /files` cannot overwrite them; `listFiles` already hides dotfiles.

`.gitattributes` (`PROJECT_HISTORY_GITATTRIBUTES_V1`, committed so it travels to GitLab):
```
# Design Loom project history — rendered design artefacts are never auto-merged.
*.html *.htm *.css *.svg          text eol=lf -merge
*.js *.jsx *.ts *.tsx *.json      text eol=lf merge=ours
*.md                              text eol=lf
*.png *.jpg *.jpeg *.gif *.webp *.avif *.mp4 *.mov *.webm *.mp3 *.wav *.m4a *.woff *.woff2 *.ttf *.otf *.pdf *.docx  binary
```
`-merge` (conflict, keep ours, no markers) for rendered surfaces the user said are unreadable as text; `merge=ours` only for code-ish files agents regenerate wholesale (needs `merge.ours.driver=true`, which only F14's merge command passes; GitLab server-side treats the unknown driver as a conflict — the desired "never auto-stitch"). F13e never merges.

`.gitignore` (`PROJECT_HISTORY_GITIGNORE_V1`): `.file-versions/`, `.live-artifacts/`, `.od/`, `.od-skills/`, `.od-frames/`, `.od-prompt-*`, `.od-skill-install-*`, `.mcp.json`, `.claude/`, `.tmp/`, `.env`, `.env.*`, `*.pem`, `*.key`, `id_rsa*`, `*.log`, `.DS_Store`, `Thumbs.db`, plus every entry of `IGNORED_PROJECT_DIR_NAMES` except `.git`. `*.artifact.json` manifests ARE committed (viewer content; F14 Pages needs them). The same list is rewritten into `$GIT_DIR/info/exclude` on every `ensureRepo`, so an agent editing the committed `.gitignore` cannot un-exclude daemon scratch. Unit test: every `IGNORED_PROJECT_DIR_NAMES` entry except `.git` is `check-ignore`d.

### 2.4 Commit primitive (plumbing, private index)

Under the lock: `GIT_INDEX_FILE=$GIT_DIR/od-index-<runId|edit>-<random>`; `read-tree <HEAD tree | empty>`; the daemon reads each staged file's bytes itself, hashes them with `hash-object -w --no-filters --stdin`, and feeds `<mode> <sha>\t<path>` lines (zero sha = deletion) to `update-index -z --index-info` — git never opens a work-tree path, so `.gitattributes` filter drivers cannot execute; `write-tree`; tree equals HEAD's tree → `{ kind:'no-changes' }` (not an error); `commit-tree <tree> -p <HEAD> -F -`; `update-ref refs/heads/main <new> <HEAD>` (CAS); temp index deleted in `finally`. An agent-held `.git/index.lock` cannot block this and a poisoned shared index is never read. Author date = `run.endedAt` (deterministic), committer date = now.

**Staging filters** (each dropped path is listed in `OD-Skipped: <path> (<reason>)`): `check-ignore -z --stdin`; `isReservedProjectFilePath`; `lstat` not a regular file (symlinks recorded nowhere — F13c invariant 7); under a directory containing a nested `.git` (`nested-repo`); size > `OD_HISTORY_MAX_FILE_BYTES` (25 MiB); more than `OD_HISTORY_MAX_FILES_PER_COMMIT` (2000) — artifact/render-dependency paths (`isArtifactPath`, `run-artifacts.ts:94`) sorted first, remainder skipped (`file-cap`).

### 2.5 Author resolution

`RunActor` (`auth/principal.ts:68`) gains enumerable, non-secret `displayName?: string; email?: string` filled by `actorFromPrincipal` (`:140`) from `p.user` (`HubUserSummary`, `:20`); `runtimeKey` stays non-enumerable. Author = `<displayName ?? email-localpart> <email ?? hubUserId@users.noreply.<hubHost>>`. Request-driven commits (edit, restore, rename, delete) use `runActorForRequest(req)` the same way. `OD-Actor: <hubUserId | local>` trailer carries the id.

### 2.6 Imported-folder projects (`metadata.baseDir`, `projects.ts:88-134`)

- `baseDir` is already a git work tree (`rev-parse --show-toplevel` = `baseDir`) → **read-only history**: list/detail/file-history/compare/raw read `HEAD` of the user's repo with the full neutralization set and `safe.directory`; commit hooks off; restore → 403 `HISTORY_REPO_READ_ONLY`. The daemon never commits into a user's own repo.
- Not a repo → **off by default**; `PUT /api/projects/:id/history/settings { enabled:true }` sets `metadata.history = { mode:'managed', enabledAt }` and then behaves like a managed project (still routed through `resolveProjectDir` + `assertVisibleForImportedProject`). Managed projects → 409 on that route.
- Team-mirror projects (`teamMirrorRevokedAt`, member mirrors) → `available:false, reason:'mirror'` ("History is kept on the owner's side").

### 2.7 F13c subject boundary — decision

Git runs on the host side of the daemon only. The subject mounts `projects/<id>` rw (so `.git` is visible and writable to the agent), the child projection (`execution-isolation/projection.ts`) is unchanged, and `od` child subcommands do not gain history verbs. The commit fires after `child.on('close')`, so no subject exec channel is needed and `run.actor` never crosses into the child. uid mode: files may be owned by the leased uid; the daemon relies on the same read grant F13c already gives its file APIs; `EACCES` from git → `HISTORY_REPO_UNREADABLE` diagnostic, run still succeeds. Agent-made commits/resets inside the subject are not prevented (out of scope); the CAS + neutralization set make them harmless to the daemon's own commit, and foreign commits show in the timeline as kind `import` with actor "Agent".

---

## 3. Commit hooks

### 3.1 Run success (H1)

Add `commitRunVersionBeforeSuccess()` beside `captureChatArtifactsBeforeSuccess` (`server.ts:12739`) / `snapshotAiHtmlVersionsBeforeSuccess` (`:12809`) and call it at `:18147`, wrapped per H2:

- Skip when `!run.projectId || !projectRecord`, imported without opt-in, `teamMirrorRevokedAt`, or the filtered path set is empty (chat-only turn → no version).
- Path set: `outcome.diff.touchedPaths` from `resolveRunArtifactOutcomeBeforeFinishAsync()` (`:12694`, cached; relative like `run.artifactPaths` at `:12677`) **plus deletions**: `diffRunArtifacts` (`run-artifact-fs.ts:305-308`) ignores them by design, so add an additive `deletedPaths: string[]` (= `before.keys() − after.keys()`) to `RunArtifactDiff` (`:280`). When `artifactBaseline.contended` (`:441-466`, two runs in one cwd) fall back to the tool-stream set `collectWrittenPathsMatching(run.events, () => true)` (`run-artifacts.ts:221`) and set trailer `OD-Contended: true` (UI badge "shared with another run"). Honest limit: with two concurrent runs on the same file the later commit records the other run's bytes; attribution is per file, never per hunk.
- On success: `run.versionId = <sha>`; persist via `design.runs.persistState(run)`; add `messages.history_version_id` (nullable, `db.ts:244` region) on the assistant message; emit `emitProjectEvent(projectId, { type:'history-changed', versionId, kind:'run' })` (`server.ts:1665`); the terminal SSE frame carries `versionId`. `run_finished` gains `version_committed: boolean`, `version_files_changed: number` (`run-analytics-lifecycle.ts`).
- Why not `run-analytics-lifecycle.ts`: its terminal half settles after the terminal frame and is silent for `requestAnalyticsContext: null` runs. Why not `finishRun`: shared by every status. OD Next continuation children are separate physical runs → one commit each, linked by `OD-Task-Id`/`OD-Parent-Run` from `inheritedRunLineageHints`. Design-repair runs use `fix(<page>)`.

### 3.2 Message (`message.ts`, pure, round-trip tested)

```
<type>(<scope>): <title ≤ 72 cols>

<full prompt, verbatim, LF-normalized, capped 64 KiB>

Changed files:
- A pages/checkout.html
- M index.html
- D old-hero.svg

OD-Kind: run
OD-Run-Id: <runId>
OD-Conversation-Id: <conversationId>
OD-Agent: <agentId>
OD-Model: <model>
OD-Actor: <hubUserId | local>
OD-Design-System: <designSystemId>@<version> (<digest>)
OD-Task-Id / OD-Parent-Run          (when present)
OD-Contended: true                  (when present)
OD-Skipped: <path> (<reason>)       (repeatable)
```
`type`: `feat` when any path was created, `refactor` when only render dependencies changed, else `chore`. `scope`: single `*.html` basename without extension; `pages` when several; omitted when none. `title` = first sentence of `latestRunPromptForHtmlVersionSnapshot()` (`server.ts:12619`), markdown/`<question-form>` stripped, whitespace collapsed, word-boundary cut with `…`; empty → `Update <page>` / `run <agentId>`. Design system: `designRuntime.get(projectId).lock.dependencies[0]` (`services/design-runtime/project-service.ts:144,193`; shape `design-system-version.ts:98-101`) in a try/catch. Trailers follow `git interpret-trailers` grammar; `OD-Kind ∈ run|edit|revert|restore|chore|import|bootstrap`. The message never contains `runtimeKey`, tool tokens, `CREDENTIAL_ENV_NAMES` values, or `RUNTIME_DATA_DIR` (unit test).

### 3.3 Manual edits and other request-driven writes

Single choke point: inside `writeAndCapture` in `routes/project/index.ts` (multipart `:7455`, JSON `:7555`) after `writeProjectFile` returns, when `requestProjectFileVersionUploadSource(body) === 'manual'` (`:7535`, `:5759`) and the principal is NOT a tool token (H3). Message `edit(<page>): <versionLabel ?? "Manual edit">`, `OD-Kind: edit`, `OD-Actor`. **Coalescing = debounce, not amend**: `commitEdit` schedules the commit 1.5 s (`OD_HISTORY_EDIT_COALESCE_MS`) after the last save to the same project inside the mutex chain; the HTTP response does not wait and carries no `versionId`; `history-changed` announces it. Also: `POST /files/rename` (`:7660`) → `chore: rename <a> → <b>` (both paths staged; `--follow` finds it), `DELETE /files/:name` (`:7719`) → `chore: delete <page>`, uploads/imports/duplicate without `versionSource` → one batched `chore: add <n> files`, legacy `.../versions/:vid/restore` (`:7254`) → `revert(<page>): …`. Library seeding and presets carry `versionPrompt` → `chore(<page>): create page`.

**Never-commit list**: tool-token writes; failed/canceled runs; `.file-versions/`, `.live-artifacts/`, `.od*/`, `.mcp.json`, `.tmp/`, secret-like paths; symlinks; nested repos; files > 25 MiB; `.git/*`; runs without a project (`PROJECT_ROOT` cwd); imported folders without opt-in; read-only imported repos; mirror projects.

---

## 4. HTTP API + contracts

New module `apps/daemon/src/routes/project/history.ts`, registered from `registerProjectRoutes` (`server.ts:9298`). Every route: `getProject` → 404 `PROJECT_NOT_FOUND`; reads `authorizeProjectRequest(req,res,id,{mode:'read'})`; writes `enforceWorkspaceProjectMutation(..., 'writeFiles')`; every `path` through `validateProjectPath` + `rejectInternalVersionPath` + `assertVisibleForImportedProject`; `Cache-Control: no-store` on listings, `private, max-age=31536000, immutable` + `ETag "<sha>:<path>"` on blobs. **Route order**: `/^\/api\/projects\/([^/]+)\/files\/(.+)\/history$/u` MUST register before the generic `/files/(.+)$` at `:7365` (test a file literally named `history`).

Contracts `packages/contracts/src/api/project-history.ts` (exported from `index.ts` beside `files.js`):
```ts
export type ProjectVersionId = string & { readonly __brand: 'ProjectVersionId' };  // opaque on the wire
export type ProjectVersionKind = 'run' | 'edit' | 'revert' | 'restore' | 'chore' | 'import';
export interface ProjectVersionActor { kind: 'user' | 'local' | 'automation' | 'agent'; displayName: string; email?: string; hubUserId?: string }
export interface ProjectVersionSummary {
  versionId: ProjectVersionId; kind: ProjectVersionKind; title: string; scope?: string; createdAt: number;
  actor: ProjectVersionActor; isCurrent: boolean;
  run?: { runId: string; conversationId?: string; messageId?: string; agentId?: string; model?: string; taskId?: string; parentRunId?: string };
  designSystem?: { id: string; version: string };          // digest deliberately omitted from UI DTO
  files: { added: number; modified: number; deleted: number; renamed: number; pages: string[]; pagesTruncated: boolean };
  contended: boolean; skipped: Array<{ path: string; reason: 'too-large' | 'nested-repo' | 'ignored' | 'symlink' | 'file-cap' }>;
  restoredFrom?: { versionId: ProjectVersionId; path?: string };
}
export type ProjectHistoryAvailability =
  | { available: true; readOnly: boolean }
  | { available: false; reason: 'git-missing' | 'not-enabled' | 'mirror' | 'quota' };
export type ProjectHistoryResponse = ProjectHistoryAvailability & { versions: ProjectVersionSummary[]; nextCursor: ProjectVersionId | null; current: ProjectVersionId | null; storage?: { sizeBytes: number; lastMaintainedAt: number | null } };
export interface ProjectVersionFileChange { path: string; status: 'added' | 'modified' | 'deleted' | 'renamed'; from?: string; kind: ProjectFileKind; size?: number }
export interface ProjectVersionDetail { version: ProjectVersionSummary; prompt: string | null; files: ProjectVersionFileChange[] }
export interface ProjectFileHistoryResponse { path: string; versions: Array<ProjectVersionSummary & { change: ProjectVersionFileChange['status']; pathAtVersion: string }>; nextCursor: ProjectVersionId | null; legacyVersions?: ProjectFileVersion[] }
export interface ProjectHistoryCompareResponse { from: ProjectVersionSummary | { working: true }; to: ProjectVersionSummary | { working: true }; files: ProjectVersionFileChange[] }
export interface RestoreProjectVersionRequest { path?: string; expectedCurrentVersionId?: ProjectVersionId }
export interface RestoreProjectVersionResponse { version: ProjectVersionSummary; previousVersionId: ProjectVersionId; restoredFiles: string[]; incomplete?: string[] }
```
Error codes (`packages/contracts/src/errors.ts`): `HISTORY_UNAVAILABLE` 503, `HISTORY_DISABLED_FOR_PROJECT` 409, `HISTORY_REPO_READ_ONLY` 403, `HISTORY_REPO_UNREADABLE` 500, `HISTORY_INVALID_VERSION_ID` 400, `HISTORY_VERSION_NOT_FOUND` 404, `HISTORY_FILE_NOT_IN_VERSION` 404, `HISTORY_ENTRY_NOT_A_FILE` 409, `HISTORY_BLOB_TOO_LARGE` 413, `HISTORY_PROJECT_BUSY` 409, `HISTORY_CONFLICT` 409, `HISTORY_NOTHING_TO_RESTORE` 409, `HISTORY_REF_MOVED` 409, `HISTORY_RESTORE_TOO_LARGE` 413. SSE: `{ type:'history-changed'; projectId; versionId; kind }` in `packages/contracts/src/sse/chat.ts` next to `chat-artifact-refs-changed` (`:86`).

| Route | Behavior |
|---|---|
| `GET /api/projects/:id/history?cursor&limit=50&path=` | `log -z --first-parent -n limit+1 [--follow -- :(literal,top)path]`, cursor exclusive. Bootstrap hidden unless it carried files. Uninitialized repo → 200 with `versions: []`. |
| `GET /api/projects/:id/history/:versionId` | `cat-file -e` → `diff-tree -r -z --name-status -M50% --root` → detail incl. prompt (`parseCommitMessage`). |
| `GET /api/projects/:id/history/:versionId/file?path=` | Streamed blob, `mimeFor(path)` (`projects.ts:1629`); `ls-tree` mode must be `100644|100755`. Used by compare, CLI `show --path`, srcDoc previews. |
| `GET /api/projects/:id/history/:versionId/raw/*splat` | **Version-scoped static route**: same handler shape as `/raw/` (`routes/project/index.ts:6821-6910`) resolving through `cat-file`; applies `applyUrlPreviewBridgesToHtml` (`:1686`) when `odPreviewBridge` is set; never `maybeResolveVitePreviewHtml`, never workspace-scoped URL rewrites; GET/HEAD only. Relative assets resolve under it. Same URL shape as a GitLab Pages `path_prefix` deployment (F14). |
| `GET /api/projects/:id/files/*path/history?cursor` | `log --follow`; `pathAtVersion` rename-aware; appends `legacyVersions` from `.file-versions` older than the repo's first commit (read-only listing; one-release bridge). |
| `GET /api/projects/:id/history/compare?from&to` | `from`/`to` = versionId or `working`; `diff-tree -r -z --name-status -M50%` (for `working`: the daemon walks the work tree, hashes bytes with `hash-object --no-filters --stdin` and diffs against `ls-tree -r -l` of the version under the lock; exact-content renames pair a deleted and an added path; `from=working` flips statuses and rename sides). Any two ids, no ancestry required. File list only; blobs fetched per side. |
| `POST /api/projects/:id/history/:versionId/restore` | §7. 409 `HISTORY_PROJECT_BUSY` when `design.runs.list({ projectId, status:'active' })` (as `server.ts:9621`) is non-empty; CAS on `expectedCurrentVersionId`. Emits `history-changed` + the existing `file-changed`. |
| `PUT /api/projects/:id/history/settings { enabled }` | Imported non-repo folders only. |

---

## 5. Historical preview (read-only)

Two transports, mirroring `file-viewer-render-mode.ts` (`:23` `UrlLoadDecision`, `:102` `shouldUrlLoadHtmlPreview`):

1. **URL-load**: `projectRawUrl(projectId, path)` (`providers/registry.ts:3271`) gains `{ versionId }` and switches the base to `/api/projects/:id/history/:versionId/raw/`. Every relative `<script src>`/`<link href>`/`<img>` resolves in that version's tree. Site-root refs already fall to srcDoc (`projectRootAssetRefs`, `:64`).
2. **srcDoc** (decks, focus guard, compare bridge): host fetches `…/file?path=` and calls `buildSrcdoc(source, { baseHref: <version raw base>, previewFocusGuard: true, deck })` — the same path `fileVersionPreviewSrcDoc` (`FileViewer.tsx:3311`) already takes for `.file-versions`; `inlineRelativeAssets` fetches through the same base.

`UrlLoadDecision` gains `historyVersionId?: string`. It is NOT a disqualifier; it changes the base URL and forces `editMode`, `inspectMode`, `paletteActive`, `drawMode`, tweaks to be treated as off. Comment *reading* stays (comments belong to the page, not the version; they are not versioned in F13e). Both iframes stay mounted and swap visibility exactly as today; `iframeRef` alignment and `isOurIframe` filters are untouched (root AGENTS.md "Chat UI conventions").

Read-only is a host decision: while `viewingVersion` is set, FileViewer hides edit/inspect/tweaks/palette/draw toggles and the comment composer, disables rename/delete/drag-drop in `FileActions`, refuses `writeProjectTextFileDetailed` with a dev assertion, and shows the banner (§6.3). Chat send is not blocked: the composer shows "You are viewing an earlier version. Sending a message returns to the current version." and clears `viewingVersion` first. Version routes are GET-only server-side; no extra header guard. Known MVP limit (banner tooltip): artifacts that fetch project files by absolute API path at runtime show live data. The pinned state lives in the URL query `?version=` so reload keeps it.

---

## 6. Web UI

### 6.1 Entry points
- **Project-level**: a **History** `Button` (clock icon, `t('projectHistory.title')`) in `.ws-tabs-actions` (`FileWorkspace.tsx`), toggling `historyOpen` and hiding file actions while the history panel is open.
- **Page-level**: the existing toolbar "Version history" button (`FileViewer.tsx:16868`) keeps opening `FileVersionManagerModal` (`:3369`, lineage-bearing, unchanged) and gains a second segment **"All changes"** fed by `/files/:path/history`, with **Compare with current** and **Show in project history**.
- **From chat**: a `View this version` footer chip on the assistant message when `history_version_id` is set. Visibility decided by pure `runtime/chat/run-version-chip.ts`; the component only draws (Plan-pill split; follow `apps/web/src/components/chat/AGENTS.md`). Last implementation step; non-blocking.

### 6.2 `ProjectHistoryPanel.tsx` (+ `.module.css`, grammar copied from `DesignSystemVersionsPanel.module.css` `.panel/.columns/.card/.actions/.muted/.notice`, same <700 px collapse)

```
┌ History · 42 versions                                    [Refresh] [Search…] [×] ┐
│ Today                                  │ Add pricing page                        │
│ ● 14:32  Add pricing page      Run  ✓  │ Run · claude / claude-sonnet-4          │
│          Linghao · pricing, index      │ Sep 10, 14:32 · by Linghao              │
│ ○ 11:05  Manual edit           Edit    │ Design system: Acme DS 1.4.0            │
│          Linghao · index               │ ▸ Prompt                    [Copy prompt]│
│ Yesterday                              │ Changed pages                           │
│ ● 18:20  Restored "Hero v2"    Restore │  Added    pricing.html  [Open] [Compare]│
│ ● 09:12  Hero v2               Run  A  │  Changed  index.html    [Open] [Compare]│
│ ● 08:40  First draft           Run  B  │                                         │
│            [Show earlier versions]     │ [Preview this version] [Restore project…]│
└──────────────────────────────────────────────────────────────────────────────────┘
```
Rows: leading dot by kind (run accent, edit neutral, restore ochre, import muted), kind chip (Run/Edit/Restore/Import), title, actor · agent (hidden in local single-agent mode) · ≤3 pages then "+n", `Current` tag on HEAD, "shared with another run" badge when `contended`, "1 large file not kept" note when `skipped`. Day groups with sticky headers. Click selects; double-click/`Preview` pins the version; Shift-click marks A/B and enables **Compare A → B**; arrows/Enter/Escape keyboard nav; `listbox`/`aria-selected`; count announced via `VisuallyHidden` live region. Details: never the digest, never an id. Empty: "No versions yet. The first successful run will appear here." Read-only imported: "This folder already keeps its own history. Design Loom shows it but will not write to it." Unavailable: "Version history needs git on this machine." / quota notice. Live: subscribe to `history-changed` (`providers/project-events.ts:217` pattern) and prepend.

### 6.3 `ProjectVersionBanner.tsx`
```
┌ ⓘ Viewing the version from Sep 10, 14:32 · Add pricing page · by Linghao   [Back to current] [Restore this version] ┐
```
Full-width `role="status"` strip above the viewer; stays mounted, toggles a class (200 ms in / 140 ms out, ease-out curve per root AGENTS.md); restore disabled in viewerOnly/read-only.

### 6.4 `VersionCompareView.tsx` (+ pure `runtime/history/dom-outline-diff.ts`)
```
┌ Compare · Sep 10 09:12 → Current   [pricing.html ▾] [Desktop|Mobile] [Highlight changes ●] 5 regions changed ‹ › ┐
│  Before (read-only)                          │  After (read-only)                                             │
│  ┌─ iframe ───────────────────┐              │  ┌─ iframe ───────────────────┐                                │
│  │ ░░░░ removed (red outline) │              │  │ ▓▓▓▓ added (green outline) │  overlays drawn by the HOST     │
│  │ ==== changed (accent)      │   sync scroll│  │ ==== changed (accent)      │  above the iframe, not inside   │
│  └────────────────────────────┘              │  └────────────────────────────┘                                │
│  ⓘ Highlights are block-level (sections, headings, buttons); style-only changes are not detected.           │
└──────────────────────────────────────────────────────────────────────────────────────────────────────────────┘
```
Both sides load through srcDoc with a tiny read-only compare bridge (`buildSrcdoc({ compareBridge:true })`) that posts `{ odId, rect, textHash, attrHash }` for every `[data-od-id]` node (`runtime/srcdoc.ts:1295-1330` stamps these from a structural path, stable across regenerations), re-posting on resize/scroll and once at 1.5 s for late-rendering content. Host matches by `odId`: only-after → added, only-before → removed, hash or rect delta > 2 px → changed; overlays are absolutely positioned host elements (artifact CSS cannot hide them); `‹ ›` scroll both panes. **Honest MVP**: block-level only; > 60 % of blocks changed → single "Most of this page changed" state; either side < 3 nodes (SVG, canvas, image) → toggle disabled, label "Side-by-side only"; style-only changes not detected; no pixel diff, no text diff drawer (DTOs carry enough for both later). Props are purely `{ projectId, from, to, initialPath }` so F14 MR review reuses it.

### 6.5 Restore flows and copy
- Page restore: inline confirm popover (pattern `confirmRestore`, `FileViewer.tsx:3416`): "Restore this page to the version from Sep 10, 14:32?" / "The current page will be kept in history. Nothing is deleted." / **Restore**. Toast "Page restored. Your earlier version is still in history." with **Undo** for 10 s (restores `previousVersionId`).
- Whole project: modal "Restore the whole project to Sep 10, 14:32?" listing counts from `compare?from=<v>&to=working` ("3 pages will change, 1 will be removed, 1 will come back"), body "This creates a new version; everything you have now stays in history and can be restored again.", CTA **Restore project**, disabled with "Wait for the running task to finish." when a run is active; 409 `HISTORY_CONFLICT` → "Something changed meanwhile — review and try again" and refresh.
- Timeline restore rows read "Restored *Hero v2* (Sep 9)".

### 6.6 Component map & styles
New: `ProjectHistoryPanel`, `ProjectVersionBanner`, `VersionCompareView`, `HistoryRestoreDialog` (all CSS Modules, `Button`/`VisuallyHidden` from `@open-design/components`), `providers/project-history.ts` (fetchers with `workspaceProjectHeaders`, `cache:'no-store'`), pure `runtime/history/{dom-outline-diff,timeline-grouping,restore-eligibility}.ts`, `runtime/chat/run-version-chip.ts`, `lib/preview/compare-bridge.ts`. Edits: `FileWorkspace.tsx`, `FileViewer.tsx` (`viewingVersion` prop, banner, save gating at `:13246/:13394/:13458/:13771`, modal segment), `file-viewer-render-mode.ts`, `providers/registry.ts`, `providers/project-events.ts`. No new global selectors. i18n: namespace `projectHistory.*` (~50 keys: title, count, refresh, search, kind.*, current, today, yesterday, showEarlier, preview, backToCurrent, restoreVersion/Page/Project, restoreConfirm*, restoreKeepsCurrent, restoreCta, restoreSuccess*, undo, restoreBlockedRunning, restoreReadOnly, restoreConflict, compareSelected, compareTitle, before, after, highlightChanges, highlightLimits, regionsChanged, mostChanged, sideBySideOnly, changedPages, status.*, openAtVersion, compareWithCurrent, designSystem, prompt, copyPrompt, viewingBanner, bannerSendHint, emptyState, unavailable, quota, readOnlyImported, enableForFolder, sharedWithRun, largeFileSkipped, commitFailedToast, viewThisVersion, allChanges, showInProjectHistory) added to `types.ts` first, then all 19 locales.

---

## 7. Compare & restore semantics (daemon)

- **Compare** is stateless and lock-free except `working`. Renames via `-M50%` → `renamed` + `from`. Binary → status only.
- **Restore a page**: `ls-tree` mode check → `cat-file` → `writeProjectFile(PROJECTS_DIR, id, path, bytes, {}, metadata)` (`projects.ts:848`; keeps realpath/stub/manifest/publication guards — a publication-guard refusal surfaces as the normal 422) → sibling `.artifact.json` at that version restored too → for HTML also `ensureCurrentProjectFileVersion(..., { source:'restore' })` (`project-file-versions.ts:664`) so chat-card lineage stays coherent → commit `revert(<page>): restore version from <date>` with `OD-Kind: revert`, `OD-Restore-Of`, `OD-Restore-Path`. Same bytes → 409 `HISTORY_NOTHING_TO_RESTORE`. Path absent at that version → 404 and the UI offers "Remove this page instead" (separate confirm, `chore: delete`).
- **Restore project**: `diff-tree -r -z --name-status <target> HEAD` (never `checkout`/`read-tree -u`); > 2000 entries → 413; for each path: present-at-target → write target bytes via `writeProjectFile`; present-only-in-HEAD → `deleteProjectFile`; `.gitattributes`/`.gitignore`, ignored and reserved paths never touched; one commit `restore: back to <date>` with `OD-Kind: restore`, `OD-Restore-Of`. Post-condition `diff-tree --quiet <target> HEAD -- . ':(exclude).gitattributes' ':(exclude).gitignore'`; residual paths (guard-rejected writes) returned as `incomplete[]`, commit kept (a truthful record).
- **Concurrency**: restore takes the lock and refuses with `HISTORY_PROJECT_BUSY` while a run is active. A run that starts during a restore is not gated (no `awaitIdle` coupling); its baseline may straddle the restore and attribute restored files to that run — bounded, documented.
- **Undo** = restore `previousVersionId` (returned by the response); no special path.

---

## 8. Size / perf policy

- Committed: filtered path set only. Media ≤ 25 MiB (`OD_HISTORY_MAX_FILE_BYTES`) is committed (they are the user's versions); above → skipped + trailer + detail notice "1 large file is not kept in history". No LFS (needs a remote and a filter driver in every subject). ≤ 2000 paths per commit (`OD_HISTORY_MAX_FILES_PER_COMMIT`), artifact paths first. Soft quota `OD_HISTORY_MAX_REPO_BYTES` (2 GiB, from `count-objects -v`) → `available:false, reason:'quota'` with a notice; runs unaffected.
- Growth: HTML/CSS/JS deltas pack well (500 runs ≈ 20–80 MiB packed); media drives growth but is content-addressed, so unchanged assets cost nothing.
- Maintenance: `gc.auto=0` on every call. `maintenance.ts` sweeper: on boot and every `OD_HISTORY_GC_INTERVAL` (24 h), per repo with ≥ 500 loose objects or ≥ 64 MiB loose → `gc -q --prune=2.weeks.ago --no-detach` under the lock, skipped while a run is active on that project, one repo at a time. No `git maintenance` (writes global config/cron). Reflog kept (safety net; `main` is never rewritten anyway).
- Budget: commit path = 5 short processes, target < 300 ms for ≤ 200 paths (spec D10 with a 5 s virtual-clock guard); commit timeout 60 s degrades per H2. `log -n 51` < 50 ms; blobs stream. `working` diff is the only tree walk (`-uno` above 20k files). `storage.sizeBytes` in `GET /history` for "History uses 84 MB".
- Project delete removes `.git` with the dir (`stageProjectDirsForDelete`, `projects.ts:1410`). Duplicate does NOT copy `.git` (copy loop walks `listFiles`); the duplicate starts fresh with a bootstrap body `Duplicated from project <id> at version <versionId>`. Archive already excludes dot entries (`:561`); pin with D9.

---

## 9. Red specs

All red at `72986879f7` unless marked *pin*. Daemon tests use `mkdtemp` data roots, real `git` (`describe.skipIf(!gitAvailable())`), and `createProjectHistoryService({ clock: fake })`.

**Daemon vitest — `apps/daemon/tests/project-history/`**
- **D1 `git-invocation.test.ts`** — spy `execFile`: every argv starts with the `-c` set then an allowlisted subcommand; `--end-of-options` before revisions; `--` + `:(literal,top)` before paths; env keys ⊆ allowlist, no `CREDENTIAL_ENV_NAMES` key, `GIT_CONFIG_GLOBAL`=devNull; `versionId` of `--output=/tmp/x`, `HEAD`, `main`, `@{1}`, 39-hex → 400 with zero spawns; paths `../x`, `.file-versions/a`, `.git/config`, `a\0b` → 400 with zero spawns.
- **D2 `repo-init.test.ts`** — first commit writes `.gitattributes`/`.gitignore` byte-equal to V1 constants, `info/exclude`, branch `main`; every `IGNORED_PROJECT_DIR_NAMES` entry except `.git` is `check-ignore`d; agent-edited `.gitignore` un-ignoring `.file-versions/` still excluded; planted `.git/hooks/pre-commit`, `.git/config` `core.hooksPath`/`core.fsmonitor=/bin/echo pwned`, planted `~/.gitconfig` with `commit.gpgsign=true` → commit succeeds, sentinel never written; refuses dir outside `PROJECTS_DIR`; `HOME` under data root.
- **D3 `message.test.ts`** (pure) — `formatCommitMessage` ↔ `parseCommitMessage` round-trip for every kind; 72-col word-boundary title, CJK prompt, markdown/`<question-form>` stripped, empty-prompt fallback; type/scope inference; canonical trailer order; 64 KiB body cap; message never contains `runtimeKey`, credential values, or `RUNTIME_DATA_DIR`.
- **D4 `commit-run.test.ts`** — diff with created+modified+deleted+oversized+symlink+nested-repo+secret-like paths → tree contains exactly the allowed set, `--name-status` shows A/M/D, `OD-Skipped` lists the rest; unrelated dirty files are NOT swept; empty set → `no-changes`, HEAD unchanged; identical bytes → `no-changes`; author = actor name/email in multi-user input, `Design Loom` for null actor, committer always product; `GIT_AUTHOR_DATE` = `endedAt`; private index removed afterwards; planted `.git/index.lock` does not block.
- **D5 `concurrency.test.ts`** — 8 parallel `commitRun` on one project with disjoint paths → 8 commits, linear chain, no `index.lock` error, no leftover `od-index-*`, `fsck` clean; externally moved ref between `write-tree` and `update-ref` (test hook) → one retry then success; second move → `HISTORY_REF_MOVED`.
- **D6 `commit-edit.test.ts`** — two manual saves within 1.5 s → ONE commit whose message is the latest label and NO ref rewrite (`rev-list --count` grows by exactly 1; reflog has one update); saves 2 s apart → two commits; different projects → independent timers; tool-token principal → zero commits.
- **D7 `restore.test.ts`** — page restore writes via `writeProjectFile` (spy) and creates a `revert` commit with `OD-Restore-Of/Path`; same bytes → `HISTORY_NOTHING_TO_RESTORE`; symlink entry → `HISTORY_ENTRY_NOT_A_FILE`; whole-project restore passes the tree-equality post-condition, `rev-list --count` grows by one, prior shas unchanged, `.gitignore`d files on disk untouched; stale `expectedCurrentVersionId` → `HISTORY_CONFLICT`; active run → `HISTORY_PROJECT_BUSY`; `previousVersionId` returned and restoring it round-trips bytes.
- **D8 `server-hook.test.ts`** (`startServer({ port:0 })` + stub `def.bin` that writes `index.html` and exits 0/1, pattern `tests/termination-choke-point.test.ts`) — success → terminal frame carries `versionId`, `log -1` has `OD-Run-Id`, `messages.history_version_id` set, `history-changed` emitted; exit 1 → count unchanged, dirty tree remains; canceled → unchanged; `snapshotAiHtmlVersionsBeforeSuccess` throwing → run fails AND no commit (ordering); git wrapper throwing (chmod `.git` read-only) → run `succeeded` + `diagnostic history_commit_failed`; two successes → two commits; contended baseline → `OD-Contended: true`.
- **D9 `hidden-from-files.test.ts`** — `GET /files` lists neither `.git` nor `.gitattributes`; `/raw/.git/HEAD` → 404; `POST /files` path `.git/config` → 400; *pin*: `createProjectArchiveStream` contains no `.git/` entry.
- **D10 `history-routes.test.ts`** (pattern `project-file-version-routes.test.ts`) — list/detail/file/compare/restore round trips; blob `immutable` + `nosniff`; `history/:v/raw/*` serves a CSS referenced by the HTML at that version; a file literally named `history` under `/files/*` still resolves; 403 before any spawn when unauthorized; imported repo → `readOnly:true`, restore 403; imported non-repo → `not-enabled` until `PUT settings`; commit of 200 paths < 5 s virtual-clock guard; `gc` sweeper skips live-run repos and passes `gc.auto=0`.
- **Contracts** `packages/contracts/tests/project-history.test.ts` — codes present, DTO fixture parses, SSE union includes `history-changed`.

**e2e HTTP — `e2e/tests/history/`** (`createSmokeSuite` + fake agents as `e2e/tests/dialog/stop-reconciles-message.test.ts:36-60`)
- **E1 `run-creates-version.test.ts`** — `Create a deterministic smoke artifact` → exactly one `run` entry, `run.runId`, `files.pages` has the page, `title` starts `feat(`, detail prompt equals the message, `/history/:v/raw/<page>` bytes == `/raw/<page>`; then `Edit the existing deterministic smoke artifact` (writes via `POST /files` with a tool token, `fake-agents.ts:872-878`) → exactly ONE new entry, no `edit` entry; `od project history <id> --json` returns the same versionIds.
- **E2 `failed-run-no-version.test.ts`** — `Return an intentional daemon smoke failure` (`fake-agents.ts:260`) and a canceled run → history unchanged.
- **E3 `restore-creates-version.test.ts`** — two runs → restore page from v1 → 3 entries, newest `revert`, `restoredFrom` = v1, bytes == v1, legacy `GET /files/<page>/versions` gained a `restore` entry; whole-project restore → `compare?from=<v1>&to=working` returns `files: []`; `od project restore --yes` covered; without `--yes` on non-TTY exits 2 and changes nothing.
- **E4 `edit-creates-version.test.ts`** — browser-principal `POST /files { versionSource:'manual', versionLabel }` twice within 1 s → one `edit` entry with the newer label after `history-changed`.
- **E5 `multi-user-author.test.ts`** (harness of `e2e/tests/auth/multi-user-credentials.test.ts`) — user A's run → `actor.hubUserId === A`, `actor.email` from the fake hub, `actor.kind:'user'`; user B's run shows B; raw commit author = the hub user, committer = product; B gets 403/404 on A's history. The container lane lives in `tests/isolation/container-isolation.test.ts` (docker-gated): the subject sees `/workspace/<id>/.git` but no `git` process ever runs inside it. The daemon-level DTO half (`actorFromCommit` → `summaryFor`) is asserted in D4.
- **E6 `history-hidden-from-files.test.ts`** — HTTP form of D9 across a tools-dev daemon.

**Web vitest — `apps/web/tests/history/`**
- **W1 `vocabulary.test.ts`** — every `projectHistory.*` value in all 19 locales fails `/\b(sha|commit|branch|HEAD|revert|checkout)\b/i`; rendered `ProjectHistoryPanel` output contains no `/^[0-9a-f]{7,40}$/` token.
- **W2 `dom-outline-diff.test.ts`** — added/removed/changed classification by `odId`, 2 px rect threshold, > 60 % → `mostChanged`, < 3 nodes → `degraded`.
- **W3 `timeline-grouping.test.ts`** — day groups, `Current` on HEAD, `taskId` sub-step grouping, pages truncation, cursor merge/dedupe.
- **W4 `ProjectHistoryPanel.test.tsx`** — empty/unavailable/read-only/quota states; Shift-click enables compare; restore hidden when `readOnly`; `history-changed` prepends.
- **W5 `render-mode.test.ts`** — `historyVersionId` swaps base, keeps URL-load eligibility, forces edit/inspect/palette/draw off.
- **W6 `HistoryRestoreDialog.test.tsx`** + `ProjectVersionBanner.test.tsx` + `run-version-chip.test.ts`.

**Guard (`scripts/guard.ts`)** — **G1** "project history git seam": any `execFile('git'`/`spawn('git'`/`execFileAsync('git'` under `apps/daemon/src` outside `services/project-history/git.ts` and the pre-existing allowlist (`library-install.ts`, `design-systems/github-import.ts`, `live-artifacts/refresh.ts`, `cli.ts` publish helpers) fails. **G2** "project history vocabulary": H9 over locale files.

**Playwright (optional, `e2e/ui/project-history.spec.ts`)** — open History after a mock-CLI run → row → banner visible, edit toolbar absent → Compare with current renders two iframes and a numeric region count → Restore project → toast and new row.

---

## 10. CLI — `apps/daemon/src/cli.ts`, inside `runProject` (`:7286`), help block `:7288-7330`

```
od project history <id> [--path <file>] [--limit <n>] [--cursor <versionId>] [--json]
od project show <id> <versionId> [--path <file> [--out <path|->]] [--json]
od project restore <id> <versionId> [--path <file>] [--expect-current <versionId>] [--yes] [--json]
od project compare <id> <from|working> <to|working> [--json]
od project history enable <id>            (imported folders)
```
Human `history` output: `when · who · kind · title · pages` — never an id, never git words. `show --path` prints the page as it was (or saves with `--out`). `restore` without `--yes` prints the plan (pages changed/added back/removed) and exits 2 unless a TTY confirms. `--json` echoes the contract DTOs verbatim. Same `/api/projects/:id/history*` routes via the existing daemon-URL/workspace header plumbing; registered under the `project` entry of `SUBCOMMAND_MAP`, no new top-level command. No prompt input, so `--prompt-file` is N/A.

---

## 11. Implementation order

1. Contracts: DTOs, error codes, SSE member (+ contract test).
2. `git.ts` + `repo.ts` + `message.ts` with D1–D5; guard G1.
3. `RunArtifactDiff.deletedPaths`; `RunActor.displayName/email`; `RESERVED_PROJECT_FILE_SEGMENTS` + `.git` (D9).
4. Run hook `commitRunVersionBeforeSuccess` + `messages.history_version_id` + `run_finished` props (D8, E1, E2).
5. Edit/rename/delete/upload/legacy-restore hooks with debounce + tool-token skip (D6, E4).
6. Routes `history.ts` incl. version-scoped raw route, imported policy, settings (D10, E6).
7. `read.ts` + `restore.ts` + `maintenance.ts` (D7, E3, gc part of D10).
8. CLI verbs (E1/E3 CLI halves).
9. Web: providers + render-mode + banner + read-only gating; then panel; then compare; then restore dialog; i18n across 19 locales (W1–W6).
10. E5 multi-user/isolation lane; docs (root `AGENTS.md` bullets: data-root sanctioned exception for `PROJECTS_DIR/<id>/.git` + `RUNTIME_DATA_DIR/git-home`; boundary bullet for the git seam; `od project history` under Capability exposure); `docs/architecture.md` short section.
11. Chat footer chip (pure helper + component) — last, non-blocking.

---

## 12. F14 hooks (designed in, not built)

- `git.ts` is the single seam: F14 adds `remote`, `fetch`, `push`, `merge --no-ff`, `rebase` to the allowlist with credentials via `GIT_ASKPASS`/`http.extraHeader` from the F13c env-file, never on disk, endpoints built from `GITLAB_URL` only (self-hosted first; never gitlab.com).
- `commit` already targets a named ref via CAS `update-ref`; F14 passes `refs/heads/od/<user>/<slug>` and sets `coalesceMs: 0` once a branch has an upstream (hard requirement; the option is a service field).
- Committed `.gitattributes` is the merge policy GitLab sees; per-run commits merge `--no-ff`, squash disabled in group policy, so `OD-*` trailers survive for attribution.
- `list --first-parent`, `compare(from,to)` on arbitrary ids, and `VersionCompareView { projectId, from, to }` become the branch switcher and render-level MR review; `/history/:versionId/raw/*` is the shape of a Pages `path_prefix` base, so the viewer swaps only the base URL.
- Restore as forward commits is push-safe (no force). Author = hub user = GitLab attribution; committer marks daemon-made commits.
- `metadata.history` and `readOnly`/`reason` become the "GitLab-backed project" switch; `restoredFrom`/`OD-Restore-Of` remain the audit link.

---

## 13. Out of scope

Remotes, push/pull, branches other than `main`, MRs/approval, GitLab Pages; pixel/visual diff and textual diff drawer; versioning comments/annotations or conversations; migrating `.file-versions` content into git (legacy entries are listed only; the store keeps owning chat-card lineage); editing history (rename/delete/squash a version); history for `.live-artifacts` or no-project runs; per-user clones; LFS; bundling git into packaged desktop builds (tools/pack decision, flagged); `/render` PNG route; comments pinned to a version.

---

## 14. Decisions (judge disagreements resolved)

1. **Repo location**: in-tree `PROJECTS_DIR/<id>/.git` as agreed with the user. A's external gitdir is rejected for F13e: `info/attributes` does not travel to GitLab (F14 merges would auto-stitch HTML), bare+`GIT_WORK_TREE` complicates F14 clone/push and any user running `git` in an exported tree. The tampering risk it addressed is closed instead by §2.1's per-call neutralization, private index, CAS, `info/exclude`, and `.git` as a reserved segment (D2 proves hooks/config/index poisoning is inert).
2. **Commit primitive**: plumbing with a private index (C/A), never `add`/`commit` on the shared index (B's fatal).
3. **Edit coalescing**: A's 1.5 s debounce inside the mutex. Every amend/replace-HEAD variant (B, C) is rejected — H4 is absolute; the edit response does not need a `versionId`, `history-changed` carries it.
4. **`.file-versions`**: kept untouched as the chat-card lineage store (C). B's subsumption is rejected (rewires `setMessageArtifactHtmlVersionIds`/plugin origin matching, biggest regression surface). Graft: the page modal gains a git-backed "All changes" segment and `legacyVersions` listing; git restores also refresh the legacy current pointer for HTML.
5. **versionId on the wire**: full 40-hex, branded-opaque, regex-validated (A/C). C's base32 codec is rejected as needless indirection; F14 keeps shas stable across clones.
6. **Restore guards**: both `HISTORY_PROJECT_BUSY` (A) and `expectedCurrentVersionId` CAS (C). B's `awaitIdle` before `captureBaseline` is rejected (couples run start to history state); the residual straddle is documented.
7. **Read-only enforcement**: host decision + GET-only routes. C's `x-od-history-view` header is dropped (defensive theater with real surface cost).
8. **Compare highlight identity**: B's `data-od-id` (stable across regenerations) over C's nth-child chain; overlays drawn by the host (B) not inside the document (C). `/render` + pixel diff deferred to F14 "visual diff mode".
9. **Limits**: 25 MiB per file (B/C), 2000 paths per commit (A; C's 5000 is too generous for the terminal-frame budget), 2 GiB soft quota (B).
10. **Trailers** use the `OD-` prefix (wire identifier, compatibility boundary — not product branding); the fixed author/committer identity is `Design Loom` from `DESIGN_LOOM_PRODUCT`.
11. **Comments pinned to versionId** (C) cut: an unrequested data-model change on the comments route; F14 pins hub comments to `(projectId, ref)`.
12. **Archive-excludes-`.git`**: both judges called it red; `collectArchiveEntries` (`projects.ts:561`) already skips dot entries, so it ships as a pin inside D9, not a red spec.
