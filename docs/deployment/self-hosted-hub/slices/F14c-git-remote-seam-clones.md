# F14c — Git remote seam, per-user clones, actor-aware project dir

> **`uid` mode retired 2026-11-13 (Q8).** Supported isolation modes are `process` and `kubernetes`; `OD_EXECUTION_ISOLATION=uid` is refused at multi-user preflight with `ISOLATION_MODE_UNSUPPORTED`, and `uid.ts`, `deploy/uid-pool/` and the uid error codes are gone. Every uid description below is history.

Base: design **B (seam-reuse)** — extend the landed F13e `GitTool`/`RepoHandle` seam, keep the F13c mount table shape, thread `{ actor }` through one optional field of `ResolveProjectDirOptions`, complete call-site table. Grafted from design **A (credential-isolation)**: explicit URL on every remote argv, `assertOwnUserTree`, `PrepareInput.projectKind` + `ISOLATION_PROJECT_DIR_REQUIRED`, stderr scrub + `cause` drop, 403-vs-409 split in `withGitLabToken`, fake GitLab `revokeToken`/`accessLevel`, T2-b/e/h, post-fetch quota, refusal of `scope:'user'` for GitLab projects, projection deny-list additions. **Judge flaw F1 is resolved by a structural change neither design had: the git dir lives outside the mounted work tree** (§4.1). F2/F3/F4/F6/F7 are resolved in §4, §6, §13.

Anchors verified at `79dd4de739`; paths are `apps/daemon/src/` unless stated. Parent: `docs/deployment/self-hosted-hub/f14-gitlab-native-projects.md` (§2.2–§2.7, §3.2, §4.2, §7, D2/D3/D4/D6). Consumers: F14d (scaffold, own-branch commits, push after runs, MR/publish, UI).

---

## 1. Goal & invariants

Give the daemon a hardened way to talk to the self-hosted GitLab on behalf of one hub user, and give every user their own clone of a GitLab-backed project so nothing about "whose work tree" is ever shared or guessed. F14c ships infrastructure and proofs only; the first user-visible value lands in F14d.

| # | Invariant | Enforced by | Red spec |
|---|---|---|---|
| **I1 Token path** | The leased token exists only inside `withGitLabToken`'s `fn` closure and in a daemon-spawned git child's env as `OD_GIT_CREDENTIAL`, read by a daemon-owned askpass. Never argv, never a file, never any process the F13c subject can observe. | `git.ts` env allowlist + `credential:` option gated to `REMOTE_SUBCOMMANDS`; `DAEMON_ONLY_ENV_KEYS`; guard "gitlab credential env" | T2-a/b/e/g/h |
| **I2 Neutralized remote argv** | Every remote verb carries `protocol.allow=never`, `protocol.https.allow=always`, `http.followRedirects=initial`, `credential.helper=`, `push.default=nothing`, `fetch.prune=true`, `submodule.recurse=false`, plus defence-in-depth `http.proxy=`, `http.sslVerify=true`, `http.extraHeader=`, `core.askPass=`, `core.sshCommand=`; `OD_GITLAB_CA_BUNDLE` → `http.sslCAInfo`. | `remoteNeutralizationArgs()` in `GitTool.run` | T2-c |
| **I3 Explicit URL** | `fetch`/`push`/`ls-remote` argv carry the full `https://` URL rebuilt from the hub's `/me.gitlab.url` on every call, never the remote name. `remote add origin` exists only so `refs/remotes/origin/*` has a home. | `git-remote.ts` is the only caller; `assertTokenFreeUrl` before argv | T2-a/c |
| **I4 Subject has no git dir** | The rw-mounted work tree contains **no `.git`** — no gitfile, no directory. The daemon runs every git call with `GIT_DIR=<out-of-mount git dir>` + `GIT_WORK_TREE=<work tree>`. `.git/config`, hooks, `remote.origin.url`, `insteadOf` rewrites are unreachable from the subject. | §4.1 layout; `verifyRepoIsOwn` v2; `stagePathFilters` rejects a `.git` entry | T7-a/b, T4-a/b/c |
| **I5 Push shape** | A push argv is exactly `push --porcelain -- <url> <ref>:<ref>` with both halves an own branch of the actor. Force/`+`/delete/mirror/all/tags cannot compile or spawn. | `PushRefspec` brand from `refs.ts`; `git.ts` push gate | T3 |
| **I6 Per-user boundary** | V's request never resolves, reads, mounts, or maps a path under `users/U/`. | resolver derives the clone from `actor.hubUserId` only; `uid.ts:348-360 mapPath`; `assertOwnUserTree` on every rw mount under `users/` | T6-a…h |
| **I7 No behaviour change elsewhere** | Single-user daemons and non-GitLab projects produce byte-identical paths, argv and env. | `isGitLabBacked(metadata)` short-circuit is the *last* branch of `resolveProjectDir` | T-sole, T6-g |
| **I8 No network on file reads** | `resolveProjectDir`/`ensureProject` are pure path math + `mkdir`. A fetch happens only on `POST …/gitlab/fetch`, run start, and project open. | §6.3 | T-clone-c |
| **I9 One seam** | Only `services/project-history/git.ts` spawns `git` (guard G1 `scripts/guard.ts:1831`). `git-remote.ts`, `clone.ts` call `GitTool.run`. | guard G1 unchanged | T-guard |
| **I10 Errors carry codes, not secrets** | Logs, `GitCommandError`, SSE `diagnostic`, `project_gitlab_sync.last_error_code` never contain a token or its tail. | scrub at the seam; store boundary accepts `API_ERROR_CODES` only | T2-d |

---

## 2. Remote git seam — `services/project-history/git.ts` (edit) + `services/gitlab/git-remote.ts` (new)

### 2.1 Allowlist

```ts
// git.ts:15 — extend in place
export const GIT_SUBCOMMANDS = [ …existing 17…,
  'remote', 'fetch', 'push', 'ls-remote', 'for-each-ref', 'merge-base', 'merge-tree', 'symbolic-ref' ] as const;
export const REMOTE_SUBCOMMANDS: ReadonlySet<GitSubcommand> = new Set(['remote', 'fetch', 'push', 'ls-remote']);
/** Documented as never allowlisted (D6): porcelain that rewrites the work tree or merges. */
export const FORBIDDEN_GIT_SUBCOMMANDS = ['merge', 'checkout', 'pull', 'clone', 'rebase', 'reset', 'stash', 'submodule', 'config', 'credential'] as const;
```

`run()`'s runtime set check (`git.ts:253`) is the second layer; `FORBIDDEN_GIT_SUBCOMMANDS` is asserted disjoint from `GIT_SUBCOMMANDS` by a type-level test.

### 2.2 Git dir separation (resolves F1)

`GitRunOptions` (`git.ts:92`) gains `gitDir?: string`. `GIT_ENV_ALLOWLIST` (`git.ts:38`) gains `GIT_DIR`, `GIT_WORK_TREE`, `OD_GIT_CREDENTIAL`. When `opts.gitDir` is set, `run()` sets `env.GIT_DIR = opts.gitDir`, `env.GIT_WORK_TREE = opts.cwd`, and adds `-c safe.directory=<gitDir>` beside the existing `safe.directory=<cwd>`. F13e §2.1 said "never any `GIT_DIR`/`GIT_WORK_TREE`" because the repo was in-tree; that sentence is superseded for GitLab repos only — managed repos (`PROJECTS_DIR/<id>/.git`) keep calling without `gitDir` and are byte-identical (I7). Callers may not pass `GIT_DIR`/`GIT_WORK_TREE` through `opts.env`; `run()` throws if either key appears there.

### 2.3 Credential delivery

- `GitRunOptions.credential?: { token: string }` — allowed only when `REMOTE_SUBCOMMANDS.has(subcommand)`; otherwise `run()` throws before spawn. `OD_GIT_CREDENTIAL` in `opts.env` throws.
- When set, `run()` sets `env.GIT_ASKPASS = cfg.askpassCredential` and `env.OD_GIT_CREDENTIAL = token`. `baseGitEnv` (`git.ts:152`) is unchanged: every other call keeps the F13e exit-1 stub, so F13e behaviour is untouched (kept from B).
- `GitToolConfig` (`git.ts:114`) gains `askpassCredential: string`, `caBundle: string | null`. `prepareGitHome` (`git.ts:219`) writes a second script (0700, `git-home/` chmod 0700):
  - POSIX `askpass-credential.sh`: `#!/bin/sh\ncase "$1" in *sername*) printf 'oauth2\n';; *) printf '%s\n' "$OD_GIT_CREDENTIAL";; esac`
  - Windows `askpass-credential.cmd` (F7 fix, no pipe): `@echo off\r\nset "P=%~1"\r\nif /i not "%P:sername=%"=="%P%" (echo oauth2) else (echo %OD_GIT_CREDENTIAL%)`
- `caBundle` comes from `OD_GITLAB_CA_BUNDLE`; must be an absolute existing regular file, else startup warning and `null`. `http.sslVerify=false` is unreachable.
- Why env, not argv/file: argv is world-readable via `/proc/<pid>/cmdline` and `ps` under uid isolation (`uid.ts:418-426`); a file would have to live under `RUNTIME_DATA_DIR` where `run-tmp` is rw-mounted (`container.ts:540`); `/proc/<pid>/environ` is 0400 owned by the daemon uid.

### 2.4 Neutralization, call record, timeouts, scrub

- `remoteNeutralizationArgs(cfg)` appended after `neutralizationArgs()` (`git.ts:131`) for `REMOTE_SUBCOMMANDS` ∪ `for-each-ref`: the I2 pairs plus `http.lowSpeedLimit=1000`, `http.lowSpeedTime=60`, and `http.sslCAInfo` when `caBundle`.
- `GitCallRecord` (`git.ts:108`) records `env` with `OD_GIT_CREDENTIAL` replaced by `<redacted:${length}>` and gains `hadCredential: boolean`. Tests assert the raw spy on `execFileImpl`; the record is safe to dump.
- `GIT_TIMEOUTS` (`git.ts:123`) += `remote: 120_000`, `fetchFull: 600_000`, `push: 300_000`, `lsRemote: 30_000`.
- For remote verbs `run()` builds `GitCommandError` from `scrub(stderr)` where `scrub` replaces the credential and its last 8 chars with `<credential>`, and sets `cause = undefined` (graft 4). Nothing in `git.ts` sets `GIT_TRACE*`/`GIT_CURL_VERBOSE` (outside the allowlist).
- Push gate: `run('push', args, opts)` requires `opts.pushRefspec` (branded) and `args` deep-equal `['--porcelain', '--', url, spec]` where `spec === opts.pushRefspec` and `url` passed `assertTokenFreeUrl`. Any `--force`, `+`, `--delete`, `--mirror`, `--all`, `--tags`, `-f` → thrown `Error` before spawn.

### 2.5 `withGitLabToken` — `services/gitlab/token-lease.ts` (new, ~120 lines)

```ts
export type GitLabOperation = 'clone'|'fetch'|'push'|'publish'|'approve'|'merge'|'resolve'|'tag'|'pages'|'api';
export interface GitLabLease { token: string; expiresAt: number; tail: string }
export interface TokenLeaseDeps {
  hub: Pick<HubClient, 'reveal'>;                 // auth/hub-client.ts:50
  multiUser: boolean; daemonInstanceId: string; timeoutMs: number; now?: () => number;
  onSessionRevoked: (hubUserId: string) => void; // → server.ts onHubUserInvalidated (server.ts:3740)
}
export interface TokenLeaseService {
  withGitLabToken<T>(actor: RunActor | null, op: { operation: GitLabOperation; projectId?: string; ref?: string },
                     fn: (lease: GitLabLease, retry: RetrySignal) => Promise<T>): Promise<T>;
}
```

1. `!multiUser` → `GITLAB_NOT_AVAILABLE_IN_LOCAL_MODE` 409, before any hub call. `actor === null` in multi-user → `GITLAB_ACTOR_REQUIRED` 403 (graft 5: two conditions, two codes).
2. `hub.reveal(actor.runtimeKey, { names:['GITLAB_ACCESS_TOKEN'], purpose:{ kind:'gitlab', daemonInstanceId, operation, projectId, ref } }, timeoutMs)` — body shape `HubRevealBody` (`hub-client.ts:18-31`, F14b). Bypasses `RunCredentialSource.revealOne` (`run-credentials.ts:637`) because that checks `settings.doc.secretNames` (`:650`); `token-lease.ts` joins the reveal-caller allowlist of guard "credential env readers".
3. Map: 200 → lease; `unavailable` `no_grant`/`scope_insufficient` → `GITLAB_SCOPE_UPGRADE_REQUIRED` 428 (F14a code, `packages/contracts/src/errors.ts:284`); 401/403 → `GITLAB_SESSION_REVOKED` 401 + `onSessionRevoked`; 429 → `GITLAB_LEASE_RATE_LIMITED` 429 with `retryAfterSec`; 503/network → `GITLAB_UNAVAILABLE` 503.
4. `expiresAt - now < 60_000` → one pre-emptive re-reveal.
5. `fn(lease, retry)`. On a git/HTTP 401 the caller throws `retry.rejected()`; `withGitLabToken` re-reveals once with `rejectedTokenTail: lease.tail` (hub 429 → 429, no teardown; hub 401 → `GITLAB_SESSION_REVOKED`), then re-runs `fn`. A second `rejected()` → `GITLAB_SESSION_REVOKED` + `onSessionRevoked`. Exactly one retry per call (D3, F14b L5).
6. Lease fields are overwritten with `''`/`0` in `finally`; nothing is stored on the service; logs carry `tail`, `operation`, `hubUserId` only.

### 2.6 `git-remote.ts` (~220 lines) — the only consumer of `credential:`

```ts
export interface GitRemoteDeps { git: GitTool; lease: TokenLeaseService; gitlabUrl: () => URL; log }
export interface GitRemote {
  remoteAdd(repo: RepoHandle, pathWithNamespace: string): Promise<void>;               // remote add origin <url>; no credential
  fetchAll(actor, repo, op: 'clone'|'fetch'): Promise<{ updated: string[] }>;         // fetch --porcelain --no-tags --no-write-fetch-head -- <url> +refs/heads/*:refs/remotes/origin/*
  lsRemoteHeads(actor, repo): Promise<Map<string, string>>;                            // ls-remote --heads --exit-code -- <url>
  push(actor, repo, spec: PushRefspec): Promise<PushOutcome>;                          // push --porcelain -- <url> <spec>; porcelain '!' → GITLAB_PUSH_REJECTED 409
  forEachRef(repo, prefix): Promise<Array<{ ref; sha }>>; mergeBase(repo, a, b): Promise<string|null>; symbolicRef(repo): Promise<string>;
}
```

- `<url>` = `gitlabUrls({ gitlabUrl }).cloneHttps(pathWithNamespace)` (`packages/contracts/src/gitlab/urls.ts`, F14a) from the hub's `/me.gitlab.url` snapshot (`auth/gitlab-scope.ts`); `URL.username`/`password` asserted empty, `protocol === 'https:'`, then `assertTokenFreeUrl`. `http://` is refused (`GITLAB_UNAVAILABLE` + startup warning), matching `protocol.https.allow=always`.
- Every call passes `{ cwd: repo.root, gitDir: repo.gitDir }` (§4.1) so a hostile work tree cannot supply config.
- Auth classification on exit 128 stderr: `/Authentication failed|HTTP Basic: Access denied|HTTP 401/` → `retry.rejected()`; `/HTTP 403|forbidden|not allowed/` → `GITLAB_FORBIDDEN` 403; `/HTTP 404/` → `GITLAB_FORBIDDEN` (GitLab hides non-member repos as 404); push porcelain `!` line → `GITLAB_PUSH_REJECTED`.
- No `remote get-url` compare (racy, and moot under I4). Fetch is never `--depth`/`--filter` (F14 §2.4 "full").

---

## 3. Refs — `services/gitlab/refs.ts` (new, pure, ~90 lines)

```ts
export const OWN_BRANCH_RE = /^od\/(\d+)-[a-z0-9._-]+\/[a-z0-9][a-z0-9-]{0,62}$/u;
export type OwnBranch = { gitlabId: number; username: string; slug: string; ref: `refs/heads/od/${string}` };
export function parseOwnBranch(shortRef: string): OwnBranch | null;
export function ownBranchFor(actor: Pick<RunActor,'gitlab'>, slug = 'main'): OwnBranch;     // GITLAB_ACTOR_REQUIRED when actor.gitlab missing
export function assertOwnBranchRef(actor: Pick<RunActor,'gitlab'>, ref: string): OwnBranch;  // GITLAB_REF_INVALID 400 | GITLAB_BRANCH_NOT_OWNED 403 (numeric id compared, D7)
declare const pushBrand: unique symbol;
export type PushRefspec = string & { readonly [pushBrand]: true };
export function pushRefspec(actor, ref: string): PushRefspec;    // assertOwnBranchRef → `${ref}:${ref}`; cannot yield '+', a lone ':', or refs/tags
export const FETCH_REFSPEC = '+refs/heads/*:refs/remotes/origin/*' as const;
export function remoteTrackingRef(defaultBranch: string): `refs/remotes/origin/${string}`;
export function isDefaultBranchName(name: string): boolean;      // /^[a-z0-9][a-z0-9._-]{0,254}$/ and not 'od/'
export function assertTokenFreeUrl(url: string): string;         // throws on `//x@` / `:x@`
export class GitLabRefError extends ProjectHistoryError {}
```

`RunActor` (`auth/principal.ts:68`) gains `gitlab?: { id: number; username: string }` (enumerable, non-secret), filled by `sealRunActor` from the session's `/me.gitlab` copy (`auth/gitlab-scope.ts:36`). Missing → write paths 403 `GITLAB_ACTOR_REQUIRED`; reads work. F14c uses `refs.ts` for `.od-clone.json.currentRef` and env facts; the push path is F14d's, but the builder ships now so F14d cannot compile a force push.

---

## 4. Clone layout, lifecycle, data model

### 4.1 Layout — git dir outside the mount (resolves F1, F2)

```
RUNTIME_DATA_DIR/users/<hubUserId>/
  clones/<projectId>/            work tree — rw-mounted at /workspace/<projectId>; NO .git entry ever
    .od-clone.json               non-secret per-user state (0644, nofollow)
    .gitattributes .gitignore    from the remote tree (daemon-owned, F14d adds .gitlab-ci.yml)
    …project files…
  clones/<projectId>.git/        git dir — 0700, daemon-only, never in any mount row or pathMap
    HEAD config refs/ objects/ info/exclude od-index-*
```

- Every daemon git call for a GitLab repo passes `{ cwd: root, gitDir }` (§2.2). `RepoHandle` (`repo.ts:105`) already has `gitDir`; F14c makes it *authoritative*: `RepoHandle` gains `layout: 'in-tree' | 'external'` and `remote?: { name:'origin'; defaultBranch: string; ownRef: string | null }`. `repoRef()` (`repo.ts:119`) resolves reads to `ownRef ?? remoteTrackingRef(defaultBranch)` for `external`.
- **`gitDirState` v2** (`repo.ts:142`): signature `gitDirState(repo: Pick<RepoHandle,'root'|'gitDir'|'layout'>)`. For `in-tree` unchanged. For `external`: the work tree's `.git` entry must be **absent** (`lstat` ENOENT) — a directory, file, or symlink there is `'invalid'` (the subject planted one; git would still honour our `GIT_DIR`, but `stagePathFilters` and every walker treat the tree as untrusted). Then `lstat(gitDir)` must be a directory not under the work tree (`realpath` prefix check) → `'directory'`.
- **`verifyRepoIsOwn` v2** (`repo.ts:167`): `rev-parse --absolute-git-dir` with `{ cwd: root, gitDir }` must equal `realpath(gitDir)`; additionally `rev-parse --show-toplevel` must equal `realpath(root)`. Both under the actor's own `users/<id>/` (`assertOwnUserTree`, §6.4).
- **`ensureRepoInitialized`** (`repo.ts:205`) gains `layout`; for `external` it runs `init -q --bare` on `gitDir`, then `config core.bare false`? — no: `config` is forbidden. Instead `init -q --initial-branch=<default> --separate-git-dir=<gitDir> -- .` from `cwd: root`, which writes a gitfile at `root/.git`; the daemon **removes that gitfile immediately** (nofollow unlink) and from then on relies on `GIT_DIR` only. `verifyRepoIsOwn` v2 then confirms `.git` is absent. `writeInfoExclude` targets `gitDir/info/exclude` (unchanged) and `PROJECT_HISTORY_GITIGNORE_V1` (`repo.ts:34`) gains `.od-clone.json`.
- **Staging** (`repo.ts:405 writeTreeWithPrivateIndex`) uses `path.join(repo.gitDir, 'od-index-…')` — already correct for an external dir; lock-file probe (`repo.ts:452`) likewise. `stagePathFilters` (nested-repo check, `repo.ts:245`) already rejects a `.git` file or dir at any depth including depth 0 — an agent-planted `.git` in the work tree is filtered, never committed.
- `.gitattributes`/`.gitignore`/`.gitlab-ci.yml` are ordinary tracked files in the work tree, so they travel to GitLab exactly as F14d and Pages need; `DAEMON_OWNED_HISTORY_FILES` (`repo.ts:62`) still refuses agent edits to them through `POST /files`. `info/exclude` in the external git dir keeps daemon scratch out of commits regardless of what the subject does to `.gitignore`.
- **Why not a daemon-controlled gitfile in the tree**: a gitfile is world-readable to the subject and points at a host path (information leak) and its presence makes agent `git` inside the subject attempt to open `/workspace/<id>/.git` → path not mounted → confusing errors. Absence is the cleanest state: the subject sees "not a git repository" (T7).
- `clones/` joins `USER_RUNTIME_TREE_NAMES` (`execution-isolation/index.ts:175`) so `od daemon isolation purge <user>` removes both the work trees and the `*.git` dirs. AGENTS.md data-root contract gains one exception line for `users/<hubUserId>/clones/`.

### 4.2 `services/gitlab/clone.ts` (new, ~220 lines)

```ts
export interface CloneDeps { db; dataDir: string; git: GitTool; remote: GitRemote; lease: TokenLeaseService; limits: RepoLimits;
  maxBytes: number /* OD_GITLAB_CLONE_MAX_BYTES, default 4 GiB */; grantSubjectAccess?: (workTree: string, actor: RunActor) => Promise<void>; now; log }
export function cloneRootFor(dataDir, hubUserId, projectId): { root: string; gitDir: string }   // ids validated: isValidHubUserId (user-runtime-homes.ts:33), isSafeId
export interface UserClone { repo: RepoHandle /* layout:'external' */; state: OdCloneState }
export async function ensureUserClone(deps, actor: RunActor, project: { id; metadata: { gitlab: GitLabProjectMetadata } }): Promise<UserClone>
export async function fetchUserClone(deps, actor, project, opts?: { force?: boolean }): Promise<{ head: string|null; updatedRefs: string[]; throttled: boolean }>
export async function cloneStatus(deps, actor, project): Promise<ProjectGitLabStatus>           // local only, no lease
```

`ensureUserClone`, under `withRepoLock(realpath(gitDir))` (`repo.ts:88`; key is per (user, project)):

1. `ensureUserRuntimeHomes(dataDir, hubUserId)` (`user-runtime-homes.ts:64`); `mkdir` `clones/`, `root`, `gitDir` 0700.
2. **Pre-network quota**: `sumUserCloneBytes(db, hubUserId)` (cached from prior fetches) `> maxBytes` → `GITLAB_CLONE_QUOTA` 413.
3. `gitDirState` v2 → `'directory'`: `verifyRepoIsOwn` v2, return. `'invalid'`: `HISTORY_REPO_INVALID` — never delete (may hold a user's uncommitted work tree). `'absent'`: continue.
4. `ensureRepoInitialized(git, { root, gitDir, layout:'external' })` → `remote.remoteAdd(repo, pathWithNamespace)` → `remote.fetchAll(actor, repo, 'clone')`. `GITLAB_FORBIDDEN` → `rm -rf root gitDir` (no user data yet) and rethrow: a non-member gets no local trace.
5. **Post-fetch quota** (graft 8): `countObjects(git, repo)` (`maintenance.ts`) `size-pack + size`; user total `> maxBytes` → remove the fresh clone → 413. Residual (F6): bytes are bounded only after the pack lands; `http.lowSpeedLimit` caps stalls, not size — a streaming watchdog is F14d.
6. `materializeDefaultBranch(repo)` (§4.3). `grantSubjectAccess?.(root, actor)` — uid impl supplies `chownTree`/`setfacl` on the **work tree only** (`uid.ts:298-318` pattern); `gitDir` is never granted.
7. Write `.od-clone.json` `{ v:1, projectId, gitlabProjectId, currentRef: ownBranchFor(actor).ref, defaultBranch, lastFetchAt, lastPushAt:null, materializedTree: sha }` via `writeManagedProjectFileNoFollow` (`nofollow.ts:24`); upsert `project_gitlab_sync`.

`fetchUserClone` = steps 4 (fetch only, op `'fetch'`) + 5 + 6 + 7; throttled to one fetch per 30 s per (user, project) via `last_fetch_at` unless `force`.

### 4.3 Materializer (resolves F4)

`materializeDefaultBranch(deps, repo)` is a dedicated function in `clone.ts` using the F13e plumbing path, never `writeProjectFile`/`checkout`/`read-tree -u`:

1. `for-each-ref refs/remotes/origin/<defaultBranch>` → sha (null → empty repo, write dotfiles from F13e constants, done).
2. `listTreeEntries(git, repo, sha)` (`read.ts:332`) → for each blob: path validated by `validateProjectPath` (`projects.ts:1510`) and not in `RESERVED_PROJECT_FILE_SEGMENTS` (`projects.ts:42`, which gains `.od-clone.json`); size `≤ limits.maxFileBytes`; `readBlob` (`read.ts:315`) → `writeManagedProjectFileNoFollow(join(root, path), bytes)` — the same primitive `writeHistoryDotfiles` uses (`repo.ts:231`). Symlink and submodule entries are skipped and logged.
3. Deletions: only paths present in the previous `.od-clone.json.materializedTree` and absent now are unlinked (nofollow). Files the agent created locally are untouched.
4. `update-ref refs/heads/<defaultBranch> <sha> <old|0000…>` CAS only when `merge-base --is-ancestor old sha`.

### 4.4 SQL — `db.ts migrate()` (`db.ts:94`), after `routine_schedule_claims` (`db.ts:395`)

```sql
CREATE TABLE IF NOT EXISTS project_gitlab_sync (
  project_id           TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  user_id              TEXT NOT NULL,              -- hubUserId
  current_ref          TEXT,                       -- refs/heads/od/<id>-<user>/<slug>; NULL until first own commit (F14d)
  last_fetch_at        INTEGER,
  last_push_at         INTEGER,
  last_push_version_id TEXT,                       -- 40-hex
  push_failures        INTEGER NOT NULL DEFAULT 0,
  last_error_code      TEXT,                       -- API_ERROR_CODES member only; store boundary rejects anything else
  clone_bytes          INTEGER NOT NULL DEFAULT 0,
  updated_at           INTEGER NOT NULL,
  PRIMARY KEY (project_id, user_id)
);
CREATE INDEX IF NOT EXISTS idx_project_gitlab_sync_user ON project_gitlab_sync(user_id);
```

Accessors: `getProjectGitLabSync`, `upsertProjectGitLabSync`, `sumUserCloneBytes`, `deleteProjectGitLabSync`. Project delete (`projects.ts:1408 removeProjectDir`) additionally removes `users/*/clones/<id>` and `users/*/clones/<id>.git`.

---

## 5. `ProjectDirResolver` refactor — `projects.ts:131`

### 5.1 Shape

```ts
export interface ResolveProjectDirOptions {
  allowUnavailableSandboxImportedProject?: boolean;
  /** F14c: requester. Required for GitLab-backed projects; ignored otherwise. */
  actor?: RunActor | null;
}
export type ProjectDirResolver = (projectsRoot: string, projectId: string, metadata?: ProjectMetadata | null, opts?: ResolveProjectDirOptions) => string;

export function resolveProjectDir(projectsRoot, projectId, metadata?, opts: ResolveProjectDirOptions = {}) {
  if (!opts.allowUnavailableSandboxImportedProject) assertSandboxProjectRootAvailable(metadata);
  if (usesExternalProjectRoot(metadata)) return path.normalize(metadata.baseDir);
  if (!isSafeId(projectId)) throw new Error('invalid project id');
  if (isGitLabBacked(metadata)) return gitLabCloneDir(projectId, opts.actor);   // NEW, last
  return path.join(projectsRoot, projectId);
}
```

`gitLabCloneDir` is a module-level hook defaulting to `throw new ProjectDirError('GITLAB_NOT_AVAILABLE_IN_LOCAL_MODE', 409)`; `server.ts` installs `installGitLabCloneResolver({ dataDir: RUNTIME_DATA_DIR })` once, only when `multiUser`, after `RUNTIME_DATA_DIR` is resolved (no data-root default in `projects.ts`). Installed hook: `actor == null` → `ProjectDirError('GITLAB_ACTOR_REQUIRED', 403)`; else `cloneRootFor(dataDir, actor.hubUserId, projectId).root`. **Pure path math** — no mkdir, no clone, no lock (F3). `ensureProject` (`projects.ts:142`) gains `opts` and forwards it; for GitLab projects it `mkdir`s the work tree only. Sync callers may see an unfetched empty dir — the ENOENT-tolerant behaviour `listFiles`/`collectFiles` already have (`projects.ts:180-183`). The injection point of the brief is the install hook; existing DI surfaces (`ctx.projectFiles.resolveProjectDir`, `design-systems/server-services.ts:211`, `project-design-token-suggestions.ts:36`, `collab/runtime.ts:126`) keep receiving the same function.

### 5.2 Complete call-site table (`grep -rn resolveProjectDir\|ensureProject\|resolveProjectFilePath apps/daemon/src`, HEAD 79dd4de739)

Action: **A** pass `{ actor: runActorForRequest(req) }` or `run.actor`; **S** service-injected (helper gains an `actor` param); **B** background/no actor — GitLab projects **skipped** explicitly; **U** unchanged (unreachable for GitLab metadata); **F** fetch trigger (I8).

| # | Site | Actor source | Action |
|---|---|---|---|
| 1 | `projects.ts:143` `ensureProject` | caller `opts` | new `opts` param, forward |
| 2–7 | `projects.ts:153 listFiles`, `:170 listProjectFolders`, `:250 searchProjectFiles`, `:350 createProjectFolder`, `:426 deleteProjectFolder`, `:811 readProjectFile` | `opts.actor` (new) | forward |
| 8 | `projects.ts:835 resolveProjectFilePath` | new 5th arg | forward (callers #37, #45) |
| 9–11 | `projects.ts:956 deleteProjectFile`, `:1037/1045 renameProjectFile`, `:1679` child-dir helper | `opts.actor` | forward |
| 12 | `projects.ts:211/236/859` `ensureProject` inside `writeProjectFile`/`readProjectFile` | `opts.actor` | forward |
| 13 | `projects.ts:1408/1419 removeProjectDir`/`stageProjectDirsForDelete` | none | **B** + remove `users/*/clones/<id>{,.git}` and sync rows; `projectDir()` stays `PROJECTS_DIR` (holds `project.json`) |
| 14 | `project-file-versions.ts:353 assertProjectAvailable`, `:96` | none | **U** — GitLab projects have `history.mode:'gitlab'`, legacy `.file-versions` never written |
| 15 | `project-watchers.ts:178/222` | SSE subscriber `req` | **S** `watchProject(projectId, { metadata, actor })`; key is the resolved dir → per-user watchers |
| 16 | `brand-routes.ts:911` | `req` | **A** |
| 17 | `library-sync.ts:275` | none | **B** `if (metadata.gitlab) continue` |
| 18 | `project-design-token-suggestions.ts:36/100` | `routes/project/index.ts` `req` | **A** via `options.actor` |
| 19 | `run-deliverable-validation.ts:174` | `run.actor` | **A** |
| 20 | `server.ts:3556` → `design-systems/server-services.ts:819` | none | **B** skip GitLab |
| 21 | `server.ts:3875 resolveSourcePath` (chat artifacts) | route `req` / background `null` | **S** signature gains `actor`; `null` + GitLab → `null` |
| 22 | `server.ts:4763-4768`, `5754-5759` collab `resolveProjectDir`/`resolvePullDir` | CAS principal | **B** `should-publish` false for GitLab (§7); assert `!metadata.gitlab` |
| 23 | `server.ts:6011` → `byok-tools.ts:497,631,819,1054,1184,1486` `ensureProject(ctx.projectsRoot, ctx.projectId)` | `ctx.run.actor` | **A** `ByokToolContext.actor`; all six (F5) |
| 24 | `server.ts:9033 projectFileDeps` | consumers | pass-through |
| 25 | `server.ts:9286` brand upload | `req` | **A** |
| 26 | `server.ts:9523/9563/9575` design-runtime roots | `routes/design-runtime.ts:239 handle()` `req`; run finish `run.actor` | **S** `DesignRuntimeDeps.projectRoot(projectId, actor)` |
| 27 | `server.ts:9579` → `project-history/index.ts:271 projectRoot` | `input.actor` / route actor | **S** §7 |
| 28 | `server.ts:10357-10372` plugin install/share | `req` | **A** (`:10309` creates a managed project → U) |
| 29 | `server.ts:12189` `ensureProject` run cwd → `executionIsolation.prepare` (`:12318`) | `run.actor` | **A + F**: `await ensureUserClone` **before** `ensureProject` when `metadata.gitlab`; failure → run fails with the GitLab code (no phantom dir) |
| 30 | `server.ts:18045` run-finish reconcile | `run.actor` | **A** |
| 31 | `server.ts:18330/18350 observeOdNextDeviceShell` | `run.actor` | **A** |
| 32 | `server.ts:18631` media helper | `req` | **A** (pass metadata too) |
| 33 | `routes/runs.ts:1616 runToolBundleDeliveryTargetForProject` | `run.actor` | **A**; add `isUserCloneCwd(cwd, RUNTIME_DATA_DIR)` → `'managed-project'` (today `isManagedProjectCwd` → `'external-project'` regression) |
| 34 | `routes/runs.ts:2767, 3172, 3343` | `run.actor` | **A** |
| 35 | `routes/genui.ts:111` | `req` | **A** |
| 36 | `routes/host-tools.ts:283-297, 364` | tool-token principal → run actor | **A** |
| 37 | `routes/media.ts:330/515/732`, `:1492` | `req` / `run.actor`; `:515` passes no metadata today — fix | **A** |
| 38 | `routes/terminal.ts:79` | `req` | **A** |
| 39 | `routes/project/index.ts:547-561 projectDetailResolvedDir`, `:590`, `:4283`, `:4574`, `:4727`, `:4856`, `:6110`, `:6520`, `:6623`, `:6641/6761/6905/7023`, `:7530` | `req` after `authorizeProjectRequest` | **A**; the project-open detail route (`:4856`) is **F**: fires `ensureUserClone` **fire-and-forget** (logged, `gitlab-sync-changed` SSE on completion) so the first open warms the clone without blocking the response |
| 40 | `routes/collab-sync.ts:229/719/1292-1296` | collab principal | **B** as #22 |
| 41 | `collab/team-resource-share.ts:193`, `project-share-dir.ts:5-8`, `runtime.ts:126-253`, Native Hub resource adapter | CAS | **B** as #22 |
| 42 | `design/finalize-design.ts:164/283` | `run.actor` | **A** |
| 43 | `strategies/od-next/initial-prompt-bundle-service.ts:295` | `run.actor` | **A** |
| 44 | `brands/kit-render.ts:175`, `brands/index.ts:248/421/1218/1877` | `req` | **A**; `brands/index.ts:2087` background render **B** |
| 45 | `import-export-routes.ts:134` (new managed project) **U**; `:806/857/1635/1691/1779 resolveProjectFilePath` | `req` | **A** |
| 46 | `trace-object-manifest.ts:439/504` | `run.actor` | **A** |
| 47 | `transcript-export.ts:167 projectDir()` | none | **U** (writes beside `project.json`) |
| 48 | `live-artifacts/refresh.ts:589/628`, `store.ts:300/310/336/702` | none | **B** skip GitLab (live artifacts for GitLab projects: F14 later) |
| 49 | `plugins/duplicate-project.ts:96` | `req` | **A** (source = requester's clone; copy is managed) |
| 50 | `media/index.ts:589 ensureProject` | job `run.actor` / `req` | **A** |
| 51 | `deck-export.ts:50` comment | — | **U** |

51 groups / ~110 expressions. Guard **"project dir actor"**: under `apps/daemon/src`, any `resolveProjectDir(`/`ensureProject(`/`resolveProjectFilePath(` statement outside an allowlist (`projects.ts` internals + the B/U rows) must contain the token `actor` on the same statement (syntactic, like "credential env readers" `guard.ts:1980`).

---

## 6. F13c integration

### 6.1 `PrepareInput` and mount rows (`container.ts:545-553`)

- `PrepareInput` (`execution-isolation/index.ts:123`) gains `projectKind: 'managed' | 'imported' | 'gitlab' | null` (graft 3) so the impl never reads metadata. `prepare` (both impls): `projectKind === 'gitlab' && !input.projectDir` → `IsolationError('ISOLATION_PROJECT_DIR_REQUIRED')` instead of the `path.join(deps.projectsDir, projectId)` fallback (`container.ts:550`).
- `scope === 'user'` (`container.ts:545`, mounts all of `PROJECTS_DIR`) with `projectKind === 'gitlab'` → `IsolationError('ISOLATION_SCOPE_UNSUPPORTED')` (graft 9). Per-user clones exist to not share a work tree.
- Per-project row unchanged in shape: `validatedBind(input.projectDir, /workspace/<projectId>, false)`. Because site #29 makes `projectDir` the clone work tree, the row is the clone. **`clones/<projectId>.git` is in no row** — `pathMap` has no entry for it, so `mapPath` throws `ISOLATION_PATH_UNMOUNTED` for any host path under it. `mountsHash` (`container.ts:569`) differs per user automatically.
- `USER_RUNTIME_TREE_NAMES` += `'clones'`.

### 6.2 uid mode (`uid.ts:263 prepare`, `:298-318`)

The existing grant block already applies `setfacl`/`chownTree` to `input.projectDir` = the work tree. `gitDir` is a sibling, never passed, stays 0700 daemon-owned. `mapPath` (`uid.ts:348-360`) refuses foreign `users/<x>` unchanged.

### 6.3 Subject env — no-credentials askpass (resolves F2)

`envOverrides` (`container.ts:593`, `uid.ts:328`, process impl) gain `GIT_TERMINAL_PROMPT: '0'`, `GIT_CONFIG_NOSYSTEM: '1'`, and `GIT_ASKPASS`:

| Mode | `GIT_ASKPASS` | Traversable by the run uid? |
|---|---|---|
| container | `/od/bin/no-credentials` (image ships `#!/bin/sh\nexit 1`, 0755; one Dockerfile line) | yes |
| uid | `users/<id>/home/.od/no-credentials` — written 0755 by `ensureUserRuntimeHomes` into the user's `home`, which `uid.ts` already chowns to the leased uid | yes (F2 fix: not `git-home/`, which is 0700 daemon-only) |
| process | `<RUNTIME_DATA_DIR>/git-home/no-credentials` (same uid as daemon) | yes |

Because they live in `envOverrides` they are applied after `mapEnv`, so an `agentCliEnv` `GIT_ASKPASS=/evil` cannot win. With I4 the primary outcome of `git push` in `/workspace/<id>` is `fatal: not a git repository`; if an agent runs `git init` itself and pushes somewhere, the askpass exits 1 and `GIT_TERMINAL_PROMPT=0` prevents a prompt — both fail fast without credentials (T7).

- Facts into the env-file (`container.ts:823`): `OD_GITLAB_PROJECT_PATH`, `OD_GITLAB_DEFAULT_BRANCH` (non-secret), set in `server.ts` run env assembly next to `OD_PROJECT_ID` when `metadata.gitlab`. `OD_GITLAB_BRANCH`/`PAGES_URL` are F14d.
- `DAEMON_ONLY_ENV_KEYS` (`runtimes/env.ts:108`) += `OD_GIT_CREDENTIAL`, `OD_GITLAB_CA_BUNDLE`, `GIT_DIR`, `GIT_WORK_TREE`; `mapEnv` (`container.ts:742`) drops them.
- `projection.test.ts` deny-list gains `git-home/`, `users/*/clones/`, `users/*/clones/*.git/` (graft 10; the projection itself is unchanged).

### 6.4 `assertOwnUserTree(realpath, hubUserId)` (graft 2)

In `prepareSubject` (container) and `prepare` (uid), after `realpath` of every rw source under `users/`: the first segment after `users/` must equal `hubUserId`, else `IsolationError('ISOLATION_PATH_UNMOUNTED', 'a run path belongs to another user')`. Closes the symlink `users/V/clones/p → users/U/clones/p` case that `validatedBind` (`container.ts:401`) accepts because both are under `realDataDir`. Also called by `verifyRepoIsOwn` v2 on `root` and `gitDir` (§4.1).

---

## 7. `classify()` and adapter — `project-history/index.ts`, `collab/`

- `Availability` (`index.ts:207`) gains `{ kind:'gitlab'; repo: RepoHandle; ref: string; defaultBranch: string }` and `{ kind:'gitlab-unmaterialized' }`. `classify()` (`:281`), before the `isImported` branch: `metadata.gitlab` → `actor` missing → `unavailable` (reason `actor-required`); `gitDirState` v2 `'absent'` → `gitlab-unmaterialized`; `'invalid'` → `invalid`; else `verifyRepoIsOwn` v2 → `gitlab` with `ref = remoteTrackingRef(defaultBranch)`. `projectRoot` (`:270`) gains `actor`; every `ProjectHistoryService` method taking `HistoryProjectRecord` gains `actor?: RunActor | null` (`routes/project/history.ts:36` already has `runActorForRequest`).
- `availability()` (`:337`) → `{ available:true, readOnly:true, remote:{ provider:'gitlab', defaultBranch, branch:null } }` in F14c; `ProjectHistoryAvailability` contract gains `remote?`.
- `commitRun`/`commitEdit` on `kind:'gitlab'` → `{ kind:'skipped', reason:'gitlab-pending' }`; the run stays `succeeded` (H2). Own-line commits are F14d (A's wiring rejected as out of slice).
- `collab/should-publish.ts:44`: first check `if (project.metadata?.gitlab) return false`.
- `collab/gitlab-resource-publish-adapter.ts` (new, honest stub of `ResourcePublishAdapter` `publish-scheduler.ts:27`): `publish` → `null` + log `team_sync_skipped{reason:'f14d'}`; `syncLatest` → `lsRemoteHeads` under op `'fetch'` → `{ version: sha, at }`; `pull` → `fetchUserClone` (requires `actor`, else `GITLAB_ACTOR_REQUIRED`; scheduler ticks skip GitLab projects); `unpublish` → no-op. Selected per project in `server.ts` where `createCollabRuntime` picks adapters (`collab/runtime.ts:182`): GitLab-backed projects use `gitlabAdapter`; non-GitLab local projects do not gain a remote collaboration adapter.

---

## 8. HTTP, contracts, CLI

`routes/project/gitlab.ts` (new, registered beside `registerProjectHistoryRoutes`):

| Route | Gate | Response |
|---|---|---|
| `GET /api/projects/:id/gitlab/status` | `authorizeProjectRequest(read)`; single-user → 409 `GITLAB_NOT_AVAILABLE_IN_LOCAL_MODE`; non-GitLab → 404 `PROJECT_NOT_GITLAB`; actor optional (absent → `clone:{ state:'absent' }`) | `ProjectGitLabStatus` — no lease, no host paths |
| `POST /api/projects/:id/gitlab/fetch` `{ force?: boolean }` | `enforceWorkspaceProjectMutation`; `runActorForRequest` else 403 `GITLAB_ACTOR_REQUIRED`; `requireGitLabScope` (428); repo lock held → 409 `WORK_LINE_BUSY` | `ensureUserClone` then `fetchUserClone` → `ProjectGitLabFetchResponse`; emits SSE `gitlab-sync-changed { projectId, at }` |

`packages/contracts/src/api/project-gitlab.ts` (new):

```ts
export interface GitLabProjectMetadata { provider:'gitlab'; projectId: number; pathWithNamespace: string; webUrl: string; defaultBranch: string }   // privileged key on ProjectMetadata (api/projects.ts, like fromTrustedPicker :258); POST/PATCH /api/projects reject it
export interface ProjectGitLabStatus {
  projectId: string; gitlab: GitLabProjectMetadata;
  clone: { state:'absent'|'ready'|'invalid'; bytes: number|null; lastFetchAt: number|null; lastPushAt: number|null; pushFailures: number; lastErrorCode: string|null };
  defaultBranchHead: string|null; ownBranch: string|null; scopeSufficient: boolean;
}
export interface ProjectGitLabFetchResponse { fetched: boolean; throttled: boolean; head: string|null; updatedRefs: string[]; materializedFiles: number; fetchedAt: number }
export const PROJECT_GITLAB_STATUS_PATH = (id: string) => `/api/projects/${id}/gitlab/status`;
export const PROJECT_GITLAB_FETCH_PATH  = (id: string) => `/api/projects/${id}/gitlab/fetch`;
```

`errors.ts` (`:280-294` region) += `GITLAB_NOT_AVAILABLE_IN_LOCAL_MODE` 409, `GITLAB_ACTOR_REQUIRED` 403, `GITLAB_SESSION_REVOKED` 401, `GITLAB_LEASE_RATE_LIMITED` 429, `GITLAB_UNAVAILABLE` 503, `GITLAB_FORBIDDEN` 403, `GITLAB_BRANCH_NOT_OWNED` 403, `GITLAB_REF_INVALID` 400, `GITLAB_PUSH_REJECTED` 409, `GITLAB_CLONE_QUOTA` 413, `WORK_LINE_BUSY` 409, `PROJECT_NOT_GITLAB` 404, `ISOLATION_PROJECT_DIR_REQUIRED` 500, `ISOLATION_SCOPE_UNSUPPORTED` 500. SSE `ProjectEvent` += `gitlab-sync-changed`.

CLI (`cli.ts:7529 runProject`, dispatch beside `history` at `:7675`): `od project gitlab status <id> [--json]`, `od project gitlab fetch <id> [--force] [--json]`. Same endpoints as the UI; human output uses "Team version" / "Your work" / "Last checked" (H9 regex extended to `gitlab.*` locale keys); exit 6 on 409/403, 3 on 428.

---

## 9. Fake GitLab harness — `e2e/lib/collab-hub-core/fake-gitlab.ts` (new)

```ts
export interface FakeGitLab {
  url: string;                                                                  // http://127.0.0.1:<port> (tests set the hub's /me.gitlab.url to it; daemon https-only rule is relaxed under OD_GITLAB_ALLOW_INSECURE_TEST=1, e2e only)
  createProject(input: { pathWithNamespace: string; defaultBranch?: string; seed?: Record<string,string>; members?: Array<{ memberId: string; accessLevel: number }> }): Promise<{ id: number; bareDir: string }>;
  pushLog: Array<{ token4: string; project: string; refspecs: string[]; result:'ok'|'rejected' }>;
  requestLog: Array<{ method; path; token4: string|null; status }>;
  failNext(kind:'auth'|'forbidden'|'conflict'|'unavailable', count?: number): void;
  hostileStderrNext(): void;                                                    // 401 whose body echoes the Authorization header (T2-d)
  setBranchProtected(project, ref): void;
  revokeToken(memberId): void; accessLevel(memberId, project, level: 0|10|20|30|40): void;   // graft 6
  headOf(project, ref): Promise<string>; close(): Promise<void>;
}
export async function startFakeGitLab(o: { root: string; gitBin?: string; validTokens: (token: string) => { memberId: string; userId: number; username: string } | null }): Promise<FakeGitLab>
```

- Smart HTTP via `git http-backend` CGI (`GIT_PROJECT_ROOT`, `GIT_HTTP_EXPORT_ALL=1`, `PATH_INFO`, `REQUEST_METHOD`, `QUERY_STRING`, `CONTENT_TYPE`, `REMOTE_USER` only after `Authorization: Basic base64(oauth2:<token>)` validates). Bare repos `init --bare` + `receive.denyNonFastForwards=true`; protection via a `pre-receive` hook (the fake's `.git` is trusted). Lives in `e2e/lib`, outside guard G1.
- `validTokens` inverts the fake hub's `gitlabTokenFor` (`e2e/lib/collab-hub-core/hub.ts:274`, `glpat-fake-<memberId>-<gen>`); `revokeToken` invalidates the current gen until the hub rotates. `accessLevel < 20` → 404 on `info/refs` (GitLab hides), `< 30` → 403 on receive-pack.
- Minimal REST `/api/v4`: `GET /projects/:id`, `POST /projects`, `protected_branches`, `repository/branches`, `pages` (404), `groups?min_access_level=`; MR endpoints 404 until F14d.
- Wiring: `startFakeCollabHub` (`e2e/lib/playwright/fake-collab-hub.ts:78`) gets `gitlab?: FakeGitLab`; helper `withGitLabProject(hub, gitlab, memberId)` seeds `metadata.gitlab` through `updateProject(db)` in the tools-dev data root before daemon start (as `imported.test.ts` seeds `baseDir`), since F14c has no create route.

---

## 10. Red specs (all red at 79dd4de739)

| ID | File | Assertion |
|---|---|---|
| **T2-a** | daemon `tests/gitlab/token-never-leaks.test.ts` (`createGitTool({ execFileImpl: spy })`, real git vs fake GitLab) | for every spied call: argv has neither `T` nor `T.slice(-8)`, no element starts `http.extraHeader`/contains `Authorization`; `env.OD_GIT_CREDENTIAL === T` iff subcommand ∈ `REMOTE_SUBCOMMANDS`; env keys ⊆ `GIT_ENV_ALLOWLIST`; `GIT_TRACE*`/`GIT_CURL_VERBOSE` absent; `calls[].env` redacted; `.od-clone.json`, `clones/p.git/config`, `remote.origin.url` token-free |
| **T2-b** | `tests/execution-isolation/container.test.ts` (docker client mocked) | env-file, `users/u1/run-tmp/**`, `users/u1/od-data/**`, `docker create`/`exec` argv contain no `T`; env-file keys ⊆ baseline ∪ `{OD_GITLAB_PROJECT_PATH, OD_GITLAB_DEFAULT_BRANCH}` |
| **T2-c** | `tests/gitlab/remote-neutralization.test.ts` | every remote argv has all I2 pairs incl. `http.proxy=`, `http.sslVerify=true`, `http.extraHeader=`; never `sslVerify=false`; CA bundle → `sslCAInfo`; relative/missing bundle → warning + absent; `credential:` on `log` throws pre-spawn |
| **T2-d** | same file, `hostileStderrNext()` | daemon log lines, `GitCommandError.message`, `history_commit_failed`/`team_sync_failed` SSE frames, `last_error_code` contain no `T`/tail; `cause === undefined` |
| **T2-e** | `tests/gitlab/token-lease.test.ts` | two calls → two reveals with `purpose.{kind:'gitlab',operation,projectId,ref,daemonInstanceId}`; recursive own-property walk of the service finds no `T`; lease zeroed after `fn`; `JSON.stringify` of any thrown error token-free |
| **T2-f** | same | first 401 → hub gets `rejectedTokenTail === tail` → gen 2 succeeds; second 401 → `GITLAB_SESSION_REVOKED` + `onSessionRevoked('u1')` once; hub 429 → 429, no revoke; `<60 s` → pre-emptive re-lease; `!multiUser` → 409, `actor:null` → 403, no hub call |
| **T2-g** | same | `askpass-credential.*` and `git-home/` mode 0700; prints `T` only with `OD_GIT_CREDENTIAL` in env, `oauth2` for the username prompt (POSIX + Windows shape) |
| **T2-h** | same (temp HOME with `credential.helper=store`, spy on `git-credential-*`) | after a successful fetch no `~/.git-credentials`, no helper spawn |
| **T3** | `tests/gitlab/refs.test.ts` | grammar table; `assertOwnBranchRef` 403 on other numeric id with same username; `pushRefspec` shape; `run('push', …)` with `--force`/`+`/`--delete`/`--mirror`/`--all`/`--tags`/unbranded → throw pre-spawn; `assertTokenFreeUrl` |
| **T4-a** | `tests/gitlab/clone.test.ts` | after `ensureUserClone`: `lstat(root/.git)` ENOENT; `gitDir` 0700, sibling `clones/p.git`; every recorded call has `env.GIT_DIR === gitDir`, `GIT_WORK_TREE === root` |
| **T4-b** | same | plant `root/.git` (dir / gitfile / symlink → `users/V/clones/p.git`) → `gitDirState` `'invalid'`, `classify` `invalid`, no spawn; plant `[url "https://attacker/"] insteadOf` in a fake in-tree config → remote argv URL unchanged and the attacker host never contacted (fake GitLab `requestLog` is the only server) |
| **T4-c** | same | init leaves no gitfile; `--separate-git-dir` path not under `root`; `verifyRepoIsOwn` v2 rejects `gitDir` under the work tree or under `users/V/` |
| **T6-a** | `tests/gitlab/clone-resolver.test.ts` | `resolveProjectDir(root,id,{gitlab},{actor:V})` = `users/V/clones/id`; `actor:U` → `users/U/…`; no actor → 403; single-user (hook not installed) → 409; no `gitlab` metadata → `path.join(root,id)` byte-identical with/without actor; `baseDir` precedence unchanged |
| **T6-b** | `tests/execution-isolation/uid.test.ts` | V's `mapPath(users/U/clones/p)` throws `ISOLATION_PATH_UNMOUNTED`; U's handle maps it; `mapPath(users/U/clones/p.git)` throws for U too (not mounted) |
| **T6-c** | `container.test.ts` | prepare for V with `projectDir=users/V/clones/p` yields exactly one `/workspace/p` row, no `users/U`, no `*.git` source; `mountsHash` differs per user; `projectKind:'gitlab'` + null `projectDir` → `ISOLATION_PROJECT_DIR_REQUIRED`; `scope:'user'` → `ISOLATION_SCOPE_UNSUPPORTED` |
| **T6-d** | both impls | `users/V/clones/p` symlinked to `users/U/clones/p` → prepare throws (`assertOwnUserTree`) |
| **T6-e** | e2e vitest `e2e/tests/gitlab/per-user-clone.test.ts` (fake hub + fake GitLab) | U fetches → `users/U/clones/p` + `p.git`; V (`accessLevel` 0) `POST fetch` → 403 `GITLAB_FORBIDDEN`, `users/V/clones/p*` absent, U's mtimes unchanged; V made member → own clone; `fs.watch` on `users/U` records zero events during V's session |
| **T6-f** | guard tests | "project dir actor" red on a fixture call without `actor` |
| **T6-g** | property table | resolver output equals pre-F14c snapshot for managed/imported/sandbox/orchestrator metadata × `allowUnavailable…` |
| **T6-h** | `library-sync` spy | no `resolveProjectDir` call for a GitLab project |
| **T7-a** | `tests/execution-isolation/subject-git-no-credentials.test.ts` | spawn env for all three impls has `GIT_ASKPASS` at the mode-specific path (§6.3), stub mode 0755 and **traversable by the run uid** (uid: under `users/<id>/home`), `GIT_TERMINAL_PROMPT='0'`, no `OD_GIT_CREDENTIAL`/`GIT_DIR`; `agentCliEnv.GIT_ASKPASS=/evil` overridden |
| **T7-b** | e2e Linux lane (F13c) + `mocks/` recording `git-push-inside-subject` | `git push` in `/workspace/<id>` exits ≠ 0 within 5 s with `not a git repository`; after `git init && git remote add x <fake> && git push x HEAD` exits ≠ 0 with `could not read Username|Authentication failed`, no prompt, fake `requestLog` has zero authenticated requests; run still `succeeded` |
| **T7-c** | image test | `/od/bin/no-credentials` present, 0755, exits 1 |
| **T-clone-a** | `clone.test.ts` | init + remote add + full fetch (`--depth`/`--filter` absent) + materialize via nofollow writer; no `checkout`/`read-tree -u` in `calls[]`; reserved segments skipped; deletions limited to prior `materializedTree` |
| **T-clone-b** | same | pre-network quota → 413 with zero HTTP; post-fetch quota → clone removed, 413; GitLab 403 → 403 and dirs absent; `invalid` never deleted |
| **T-clone-c** | `tests/gitlab/no-network-on-reads.test.ts` | `GET /files`, `GET /raw`, `POST /files` on an unfetched GitLab project make zero fake-GitLab requests and zero reveals; only `POST fetch`, run start, project open trigger `ensureUserClone` |
| **T-sql** | `tests/gitlab/project-gitlab-sync.test.ts` | upsert/read; delete cascades rows and removes `users/*/clones/<id>{,.git}`; storing a non-code `last_error_code` throws |
| **T-routes** | `tests/gitlab/routes.test.ts` | 409 local; 404 non-GitLab; status without actor 200; fetch without actor 403; busy 409; no host path in body; SSE `gitlab-sync-changed`; CLI `--json` shapes; human output passes H9 regex |
| **T-classify** | `tests/project-history/*` | `gitlab`/`gitlab-unmaterialized`; `availability.remote`; `commitRun` → `skipped:'gitlab-pending'`, run `succeeded`; `createShouldPublish` false; adapter selection |
| **T-sole** | existing F13e + F13c suites | zero diff in recorded argv/env for non-GitLab projects (snapshot of `calls[]`); no `GIT_DIR` on in-tree repos |
| **T-guard** | guard | G1 green with `git-remote.ts`/`clone.ts` present; "gitlab credential env" flags `OD_GIT_CREDENTIAL` outside `git.ts`/`git-remote.ts`/`runtimes/env.ts`; "gitlab token env" flags `process.env.GITLAB_*` |

Gates: `pnpm guard`, `pnpm typecheck`, `pnpm --filter @open-design/daemon test`, `pnpm --filter @open-design/contracts test`, e2e `gitlab` + `isolation` sets, F13c Linux CI lane.

---

## 11. Implementation order

1. `refs.ts` + T3. 2. `git.ts`: allowlist, `gitDir`, `credential:`, askpass-credential, scrub, push gate + T2-a/c/g/h. 3. `repo.ts`: `layout`, `gitDirState`/`verifyRepoIsOwn`/`ensureRepoInitialized` v2 + T4, T-sole. 4. `token-lease.ts` + T2-e/f (fake hub). 5. Fake GitLab + `git-remote.ts`. 6. Resolver hook + `ensureProject(opts)` + T6-a/g. 7. Call-site sweep (§5.2) + guard + T6-f/h + #33 delivery-target fix. 8. `clone.ts` + materializer + SQL + T-clone, T-sql, T-clone-c. 9. Isolation: `projectKind`, scope refusal, `assertOwnUserTree`, per-mode no-credentials, `USER_RUNTIME_TREE_NAMES`, env keys, projection deny-list + T6-b/c/d, T7, T2-b. 10. `classify()`/adapter/`should-publish` + T-classify. 11. Routes/contracts/CLI + T-routes, T2-d. 12. Docs: AGENTS.md data-root exception (`users/<id>/clones/`), `docs/deployment/multi-user.md` residual-risk note (first-fetch size, core dumps).

## 12. Out of scope (F14d+)

Scaffold / `POST /api/projects` gitlab mode, own-branch commits (`commitStaged(ownRef)`), push after runs, MR/publish/merge, Pages, `.gitlab-ci.yml` bootstrap, switcher/UI journeys, `merge-tree` consumers, DS repos, `github-import.ts` retirement, idle eviction, single-user PAT, SSH, streaming fetch byte watchdog, webhooks.

## 13. Decisions

| # | Judge point | Resolution |
|---|---|---|
| D1 | F1 agent-writable `.git/config` in the rw mount | **External git dir** `users/<id>/clones/<projectId>.git` (0700, unmounted) via `GIT_DIR`+`GIT_WORK_TREE`; work tree has **no** `.git` entry (init's gitfile removed; a planted one is `invalid`). `gitDirState`/`verifyRepoIsOwn`/`ensureRepoInitialized` gain `layout:'external'`; in-tree managed repos unchanged. `-c http.proxy=`, `http.sslVerify=true`, `http.extraHeader=`, `core.askPass=`, `core.sshCommand=` added anyway. F13e's "never `GIT_DIR`" sentence is amended for GitLab repos in this slice. |
| D2 | Graft 1 explicit URL vs brief's `-- origin` | Every `fetch`/`push`/`ls-remote` argv carries the rebuilt `https://` URL; `remote add origin` only names `refs/remotes/origin/*`. B's `remote get-url` compare dropped (TOCTOU, moot under D1). Recorded deviation from the brief's `push … -- origin <ref>:<ref>`. |
| D3 | F2 uid askpass not traversable | Per-mode stub: container `/od/bin/no-credentials`; uid `users/<id>/home/.od/no-credentials` (chowned tree); process `git-home/no-credentials`. T7-a asserts traversability by the run uid. `GIT_TERMINAL_PROMPT=0` remains the second mechanism. |
| D4 | F3 network inside `ensureProject` | Resolver and `ensureProject` are path math + `mkdir`. `ensureUserClone` runs only on `POST …/gitlab/fetch`, run start (#29, awaited), project open (#39, fire-and-forget). T-clone-c proves zero network on reads. |
| D5 | F4 materializer via `writeProjectFile` | Dedicated `materializeDefaultBranch` on F13e plumbing (`listTreeEntries`/`readBlob`) + `writeManagedProjectFileNoFollow`; never `checkout`/`read-tree -u`/`writeProjectFile`. |
| D6 | Graft 5 403 vs 409 | `!multiUser` → 409 before any hub call; `actor:null` in multi-user → 403. Resolver hook mirrors it (uninstalled → 409, installed + null actor → 403). |
| D7 | Grafts 2/3/9 isolation | `assertOwnUserTree` on every rw source under `users/`; `PrepareInput.projectKind` + `ISOLATION_PROJECT_DIR_REQUIRED`; `scope:'user'` + GitLab → `ISOLATION_SCOPE_UNSUPPORTED`. |
| D8 | Graft 4 scrub | `GitTool.run` scrubs stderr (token + last 8) and drops `cause` for remote verbs; no route/SSE change, T2-d asserts frames anyway. |
| D9 | Graft 8 / F6 quota | Pre-network cached check + post-fetch `count-objects` removal; first-fetch size unbounded on disk is a documented residual; watchdog is F14d. |
| D10 | Grafts 6/7/10 harness & tests | Fake GitLab gains `revokeToken`, `accessLevel`, `hostileStderrNext`; T2-b/e/h and T4 added; projection deny-list extended. |
| D11 | F7 Windows askpass | String-substitution `if /i not "%P:sername=%"=="%P%"`, no pipe. |
| D12 | A's `commitRun` on `kind:'gitlab'` | Rejected — F14d scope; F14c returns `skipped:'gitlab-pending'`. |
| D13 | A's rewrite of the shared F13e askpass stub | Rejected — second script swapped in only on credentialed calls; F13e argv/env unchanged (T-sole). |
| D14 | Keep-from-B list | `GitTool` extension not a second tool; `withRepoLock` keyed by clone git dir; B's complete call-site table incl. `byok-tools.ts` ×6, `media/index.ts:589`, `routes/runs.ts:1616` delivery-target fix. |
