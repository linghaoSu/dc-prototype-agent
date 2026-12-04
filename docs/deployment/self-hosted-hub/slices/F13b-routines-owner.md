# F13b — Routines (Automations) owner binding for the multi-user daemon

Status: synthesized slice spec (lightweight slice: one design, one implementation, one review).
Parent: `docs/deployment/self-hosted-hub/multi-user-design.md` §4.7, §5.2 row P6, §6, §7, §9 row F13b.
Reuses: F10c principal layer + `SessionStore`, F11c `RunCredentialSource` strict mode and the
`ScheduledRunGate` placeholder, F12a `/api/user/*` route patterns, F12b web multi-user patterns.

## 1. Goal & invariants

A routine in multi-user mode is a standing authorization for the daemon to spend ONE user's hub
credentials while that user is not present. F13b makes that authorization explicit, visible and
revocable.

Today: `backgroundRunActor()` returns `null` in multi-user (`apps/daemon/src/server.ts:3295`), so
the scheduler gate skips every slot with `actor_required` (`server.ts:18598-18603`,
`apps/daemon/src/routines.ts:125-131`) and manual "Run now" dispatches with a null actor and dies
at `RUN_ACTOR_REQUIRED` as failed-run history.

Invariants (all enforced server-side; the UI only mirrors them):

- **I1 Owner = the person whose keys are spent.** `routines.owner_hub_user_id` names exactly one hub
  user. A scheduled slot runs with the owner's most recent VALID daemon session runtime key
  (definition in §3), sealed into a `RunActor` with `origin:'principal'`, and handed to the single
  choke point `internalRunCreation.start(run, analytics, starter, actor)`.
- **I2 Consent and spend are the same principal.** The only owner mutation is
  `POST /api/routines/:id/claim`, which always writes `req.principal.hubUserId`. There is no
  "assign to user X" for anyone, admins included. `POST`/`PATCH` bodies never carry `owner`.
- **I3 Manual run never borrows the stored session of someone else.** "Run now" runs as the
  requester (`runActorForRequest(req)`), and only the owner may request it.
- **I4 Editing an automation is editing what the owner's key will execute.** In multi-user, only the
  owner may `PATCH`/run/crystallize. Anyone visible may read; anyone visible may claim
  (takeover = "it now spends MY keys"); admins (`OD_ADMIN_USERS`) may additionally delete.
- **I5 A routine consumes session validity but never extends it.** The gate performs no
  `SessionStore.touch()` and no hub call.
- **I6 Skips are not runs.** No owner / owner signed out produce a skip event persisted on the
  routine row plus a log line; no `routine_runs` row, no placeholder project, no failed-run history.
- **I7 Self-heal after hub-side revoke.** A routine run failing `RUNTIME_KEY_REJECTED` revokes the
  owner's local sessions (`hub_401`) and invalidates the principal cache, so the next slot is a clean
  `owner_signed_out` skip rather than a failed run every slot.
- **I8 Local mode is byte-for-byte unchanged.** Owner stays NULL, gate returns
  `{ skip:false, actor: backgroundRunActor() }`, `/claim` answers `409 NOT_AVAILABLE_IN_LOCAL_MODE`,
  `ownerState` is `'not_applicable'`, P6 is not rendered.
- **I9 Legacy rows (NULL owner) in multi-user refuse to run** (scheduled → `no_owner` skip; manual →
  `409 ROUTINE_NO_OWNER`) and render P6 red until claimed. No backfill.

## 2. Data model & migration

### 2.1 SQL (`apps/daemon/src/db.ts`)

Add to the `CREATE TABLE IF NOT EXISTS routines` block (`db.ts:354-368`) so fresh DBs match, and to
`migrate()` next to the existing `PRAGMA table_info(routines)`-guarded adds (`db.ts:571-577`):

```sql
ALTER TABLE routines ADD COLUMN owner_hub_user_id TEXT;     -- NULL = unowned (local mode; legacy multi-user rows)
ALTER TABLE routines ADD COLUMN owner_user_json   TEXT;     -- HubUserSummary snapshot {id,email,name?,image?}; never keys
ALTER TABLE routines ADD COLUMN owner_claimed_at  INTEGER;
ALTER TABLE routines ADD COLUMN last_skip_at      INTEGER;  -- wall clock of the most recent skip
ALTER TABLE routines ADD COLUMN last_skip_slot_at INTEGER;  -- the scheduled slot that was skipped
ALTER TABLE routines ADD COLUMN last_skip_reason  TEXT;     -- 'no_owner' | 'owner_signed_out'
ALTER TABLE routine_runs ADD COLUMN actor_user_id TEXT;     -- audit: hub user whose key the run used (NULL local)
CREATE INDEX IF NOT EXISTS idx_routines_owner ON routines(owner_hub_user_id);
```

`routine_runs.actor_user_id` duplicates `run_finished.userId` in analytics; it is kept for offline
audit of `od automation runs` without an analytics sink. Idempotent (guarded by table_info).

### 2.2 db.ts helpers

- `ROUTINE_COLS` (`:4764-4770`) gains `ownerHubUserId, ownerUserJson, ownerClaimedAt, lastSkipAt,
  lastSkipSlotAt, lastSkipReason`; `ROUTINE_RUN_COLS` (`:4772-4775`) gains `actorUserId`.
- `insertRoutine` / `updateRoutine` (`:4791-4849`) accept the new fields. `updateRoutine` is a
  merge-then-full-UPDATE: `...patch` copies only present keys, so a name-only patch preserves owner
  and skip columns (red spec D4 asserts this).
- New narrow writers used on the hot scheduler path:

```ts
export function setRoutineOwner(db, id, owner: { hubUserId: string; userJson: string; claimedAt: number }): void
export function recordRoutineSkip(db, id, skip: { at: number; slotAt: number; reason: RoutineSkipReason }): void
export function clearRoutineLastSkip(db, id): void
```

- `insertRoutineRun` / `updateRoutineRun` accept `actorUserId`.

### 2.3 Daemon model (`apps/daemon/src/routines.ts`, mirror of contracts per `:11-14`)

```ts
export type RoutineSkipReason = 'no_owner' | 'owner_signed_out';
export interface RoutineOwnerSnapshot { hubUserId: string; user: HubUserSummary | null; claimedAt: number | null }
export interface Routine { /* existing :48-62 */ owner: RoutineOwnerSnapshot | null;
  lastSkip: { at: number; slotAt: number; reason: RoutineSkipReason } | null }
export interface RoutineRun { /* existing :64-77 */ actorUserId: string | null }

/** F13b — replaces the F11c placeholder at :125-131. Per-routine, yields the approved actor. */
export type ScheduledRunGateResult =
  | { skip: false; actor: RunActor | null }          // local: backgroundRunActor(); multi-user: owner actor
  | { skip: true; reason: RoutineSkipReason };
export type ScheduledRunGate = (routine: Routine, slotAt: number) => ScheduledRunGateResult;
export interface RoutineSkipped { routineId: string; slotAt: number; reason: RoutineSkipReason; ownerHubUserId: string | null }

export type RoutineRunHandler = (input: { routine: Routine; trigger: RoutineRunTrigger; startedAt: number;
  runId: string; actor: RunActor | null }) => Promise<RoutineRunHandlerStart>;

interface RoutinePersistence { /* existing :133-138 */ recordSkip(routineId: string, skip: RoutineSkipped, at: number): void;
  clearSkip(routineId: string): void }

class RoutineService {
  setScheduledRunGate(gate: ScheduledRunGate | null, onSkipped?: (s: RoutineSkipped) => void): void; // unchanged shape
  runNow(routineId: string, options: { actor: RunActor | null }): Promise<RoutineRunHandlerStart>;  // was runNow(id)
  private start_(routineId, trigger, options: { scheduledSlotAt?: number; actor: RunActor | null });
}
```

`scheduleRoutineAt` (`:526-568`): `gate(routine, slotAt)`; on skip → `persistence.recordSkip`,
`onSkipped`, `rescheduleOne`, return; else `start_` with `gate.actor`. Inside `start_`, the
`RoutineRun` row gets `actorUserId = actor?.hubUserId ?? null`; on a successful scheduled
`insertRun`, `persistence.clearSkip` so P6 turns green on the next healthy fire. `RunActor` is a
type-only import from `auth/principal.js`.

## 3. Owner session resolution at trigger time

New pure module `apps/daemon/src/services/routine-owner-actor.ts` (no Express, no db beyond
`SessionStore`):

```ts
export type OwnerSessionState = 'present' | 'signed_out' | 'absent';
export type RoutineOwnerResolution =
  | { ok: true; actor: RunActor; sessionId: string }
  | { ok: false; reason: RoutineSkipReason; state: OwnerSessionState };

export function createRoutineOwnerActorResolver(deps: {
  sessions: () => SessionStore;              // server.ts:3258
  hubUrl: string;                            // principalAuth.hub.hubUrl
  linkUrlFor: (hubUrl: string) => string;    // server.ts:3268
  now?: () => number;
}): (owner: RoutineOwnerSnapshot | null) => RoutineOwnerResolution
```

### 3.1 Definition of VALID (single source: `SessionStore.liveSessionsForUser`)

A `daemon_sessions` row is valid for owner `U` at instant `now` iff
`hub_user_id = U AND revoked_at IS NULL AND expires_at > now AND created_at + absoluteMaxMs > now`
(sliding 30 d TTL and 90 d absolute cap, `session-store.ts:20-22, 98-104`) AND its
`runtime_key_enc` decrypts under the current cipher (`:197-199`; undecryptable rows are not live).
Rows revoked by `logout | hub_401 | hub_403 | admin | undecryptable` are therefore not valid.
"Most recent" = greatest `last_seen_at`.

`SessionStore` changes (`apps/daemon/src/auth/session-store.ts`):

```ts
liveSessionsForUser(hubUserId: string, nowMs: number): Array<{ id: string; runtimeKey: string; lastSeenAt: number; user: HubUserSummary }>;
  // liveForUserStmt (:134-136) gains ORDER BY last_seen_at DESC
hasLiveSessionForUser(hubUserId: string, nowMs: number): boolean;
  // LIMIT 1 existence query WITHOUT decrypting; used for read-time ownerState in list responses
```

### 3.2 Resolution

1. `owner === null` → `{ ok:false, reason:'no_owner', state:'absent' }`.
2. `liveSessionsForUser(owner.hubUserId, now())` empty → `{ ok:false, reason:'owner_signed_out', state:'signed_out' }`.
3. Else first row → `sealRunActor({ hubUserId, hubUrl, linkUrl: linkUrlFor(hubUrl),
   username: row.user.email ?? hubUserId, runtimeKey: row.runtimeKey, origin: 'principal' })`
   (`principal.ts:78-97`; key non-enumerable, dropped by JSON). `origin:'principal'` guarantees the
   F11d local fallback never applies to a routine.

Only cookie sessions populate `daemon_sessions` (`routes/auth.ts:223`); a bearer-only `od` CLI
principal has `runtimeKey === null` and creates no row. A routine whose owner has only ever used the
CLI is skipped `owner_signed_out` until that user signs in through the browser once — surfaced in
the claim response warning, the P6 hint and CLI help.

Not verified here, by design: whether the hub revoked the key since the row was written. The strict
credential path catches it (`RUNTIME_KEY_REJECTED`, `run-credentials.ts:401-405`) and I7 self-heals.

### 3.3 server.ts wiring

Replace the gate at `server.ts:18598-18603`:

```ts
const resolveRoutineOwnerActor = createRoutineOwnerActorResolver({ sessions, hubUrl: principalAuth!.hub.hubUrl, linkUrlFor });
routineService.setScheduledRunGate(
  (routine) => {
    if (!multiUser) return { skip: false, actor: backgroundRunActor() };
    const r = resolveRoutineOwnerActor(routine.owner);
    return r.ok ? { skip: false, actor: r.actor } : { skip: true, reason: r.reason };
  },
  (s) => console.info(`[routines] routine_skipped_${s.reason} ${JSON.stringify(s)}`),
);
```

- Run handler (`:18894-18899`): `internalRunCreation.start(run, {...}, () => startChatRun(body, run), actor)`
  with `actor` from the handler input; set `run.credentialPurpose = 'routine'`, and the credential
  seam at `:11965-11966` forwards `purpose: run.credentialPurpose ?? 'run'` (`RunCredentialPurpose`
  already lists `'routine'`, `run-credentials.ts:56`), so hub `secret_read` audit rows distinguish
  scheduled from interactive spend.
- Completion block (`:18920-`): when `errorCode === 'RUNTIME_KEY_REJECTED'` and `run.actorUserId`
  is set → `sessions().revokeAllForUser(actorUserId, 'hub_401')` + the existing `onUserInvalidated`
  closure (`:3715-3720`); log `[routines] routine_owner_key_rejected {routineId, runId, ownerHubUserId}`.
  No skip row is written (a failed run row already exists).
- Orbit call site (`:18460-18466`) keeps `backgroundRunActor()`; out of scope (Adjacent issues).

### 3.4 Manual "Run now" (multi-user)

`POST /api/routines/:id/run` → after authorization (§4):
`actor = runActorForRequest(req)`; if `null` (bearer-only owner) → fall back to
`resolveRoutineOwnerActor(routine.owner)` (still the requester's own browser session since the
requester IS the owner); if that fails → `409 ROUTINE_OWNER_SIGNED_OUT`. Failure happens BEFORE any
project/conversation is created. Local mode: `runActorForRequest(req)` is `readImplicitActor()` —
identical to today.

### 3.5 Mid-run behaviour (decision)

A routine run that outlives its owner's session is NOT terminated. Credentials are revealed once per
attempt into the run closure/child env (F11c "keys never rest"); logout revokes the local row and hub
keys, and F13c defers isolation teardown while runs are live. Any re-resolution (F11d same-run retry,
tool-token reveals) fails at the hub. Killing live runs on `hub_401|hub_403|admin` is a follow-up.

## 4. Per-route authorization table

Existing workspace-scope partition (`authorizeRoutineRecord`, `routes/routine.ts:195-239`; list
filter `:328-364`) applies first in both modes. F13b layers an owner check on top in multi-user only.
"admin" = `hubUserId ∈ OD_ADMIN_USERS` (`server.ts:8410-8412`), hoisted into a shared
`isAdminUser(hubUserId)` helper; AGENTS.md notes the set now also grants routine DELETE.
Service principals (`OD_API_TOKEN`, tool token) may only read; every mutation and claim →
`403 USER_PRINCIPAL_REQUIRED`.

| Route | Local | MU: owner == me | MU: admin (not owner) | MU: other visible user | MU: owner NULL (legacy) |
|---|---|---|---|---|---|
| `GET /api/routines`, `GET /:id`, `GET /:id/runs` | unchanged | 200 (DTO incl. `owner`, `ownerState`, `lastSkip`) | 200 | 200 | 200, `ownerState:'absent'` |
| `POST /api/routines` | owner NULL | owner := `req.principal` (+ `owner_user_json`); body `owner` → 400 `INVALID_REQUEST` | creates as self | creates as self | n/a |
| `PATCH /:id` | unchanged | 200 (body `owner` → 400) | 403 `ROUTINE_NOT_OWNER` (claim first) | 403 `ROUTINE_NOT_OWNER` | 409 `ROUTINE_NO_OWNER` |
| `POST /:id/run` | unchanged | 202, actor = requester (§3.4) | 403 `ROUTINE_NOT_OWNER` | 403 `ROUTINE_NOT_OWNER` | 409 `ROUTINE_NO_OWNER` |
| `POST /:id/runs/:runId/crystallize` | unchanged | 200 | 403 | 403 | 409 `ROUTINE_NO_OWNER` |
| `DELETE /:id` | unchanged | 204 | 204 | 403 `ROUTINE_NOT_OWNER` | admin 204; others 409 `ROUTINE_NO_OWNER` |
| `POST /:id/claim` (new, body `{}`) | 409 `NOT_AVAILABLE_IN_LOCAL_MODE` | 200 no-op | 200 → owner := admin (spends admin's own keys) | 200 → owner := me | 200 → owner := me |

Claim: requires user principal; idempotent; sets `owner`, `owner_user_json`, `owner_claimed_at`,
clears `last_skip_*`, `rescheduleOne`; logs `[routines] routine_claimed {routineId, from, to, via:'cookie'|'bearer'}`.
When the claimant has no live browser session the response carries
`warnings:['owner_has_no_browser_session']` and `ownerState:'signed_out'`.
`owner_user_json` is refreshed on claim and on every successful owner run.

Rationale for owner-only PATCH: a non-owner editing prompt/agent/target pre-stages what the owner's
credentials will execute — a credential-confusion vector. The escape hatch is Change to me.
Admins are not exempt for PATCH/run because the audit trail would still name the owner.

New failures use `sendApiError(res, status, code, message, { details: { routineId, ownerHubUserId } })`
(`http/api-errors.ts`) so the web can switch on `code`. Existing routine error bodies are unchanged.

## 5. Events & DTOs (contracts)

### 5.1 Events

Routines have no project, so `emitProjectEvent` does not apply; visibility = row state + log line.

| Event | Log line (`console.info`) | Persistence |
|---|---|---|
| `routine_skipped_no_owner` | `[routines] routine_skipped_no_owner {"routineId","slotAt","reason":"no_owner","ownerHubUserId":null}` | `last_skip_at/slot_at/reason='no_owner'` |
| `routine_skipped_owner_signed_out` | `[routines] routine_skipped_owner_signed_out {"routineId","slotAt","reason":"owner_signed_out","ownerHubUserId"}` | `last_skip_*` with `'owner_signed_out'` |
| `routine_claimed` | `[routines] routine_claimed {"routineId","from","to","via"}` | `owner_claimed_at` |
| `routine_owner_key_rejected` | `[routines] routine_owner_key_rejected {"routineId","runId","ownerHubUserId"}` | none (failed run row exists); triggers I7 |

Never in any event/log/DTO: runtime key, cookie value, full session id. Existing `credential_source`
diagnostic (`server.ts:11979`) now carries `purpose:'routine'`; hub `secret_read` rows show
`purpose.kind='routine'`.

### 5.2 `packages/contracts/src/api/routines.ts`

```ts
export type RoutineSkipReason = 'no_owner' | 'owner_signed_out';
/** 'not_applicable' local daemon · 'present' owner has a valid session · 'signed_out' owner, no valid session · 'absent' no owner. */
export type RoutineOwnerState = 'not_applicable' | 'present' | 'signed_out' | 'absent';
export interface RoutineOwner { hubUserId: string; user: AuthHubUser | null; claimedAt: number | null } // AuthHubUser from ./auth
export interface RoutineLastSkip { at: number; slotAt: number; reason: RoutineSkipReason }
export interface Routine { /* existing :92-106 */ owner: RoutineOwner | null; ownerState: RoutineOwnerState; lastSkip: RoutineLastSkip | null }
export interface RoutineRun { /* existing :116-129 */ actorUserId: string | null }
export interface RoutineLastRunSummary { /* existing :78-90 */ actorUserId?: string | null }
export interface RoutineClaimResponse { routine: Routine; warnings?: Array<'owner_has_no_browser_session'> }
export const ROUTINE_CLAIM_PATH = (id: string) => `/api/routines/${encodeURIComponent(id)}/claim`;
```

`CreateRoutineRequest` / `UpdateRoutineRequest` gain NO owner field. `ownerState` is computed at read
time in `routineDbRowToContract(row, latestRun, ctx)` (`routes/routine.ts:95-144`) via
`hasLiveSessionForUser` — so P6 turns red immediately after logout, before the first skipped slot.

`packages/contracts/src/errors.ts` (append after `BYOK_PROFILE_UNKNOWN`, `:252`):
`ROUTINE_NO_OWNER` (409), `ROUTINE_NOT_OWNER` (403), `ROUTINE_OWNER_SIGNED_OUT` (409).
Web `runtime/run-failure-ui.ts` maps `ROUTINE_NO_OWNER` / `ROUTINE_OWNER_SIGNED_OUT` → P5 copy with CTA
`open-automations`.

## 6. Web P6

Surfaces: Automations tab `apps/web/src/components/TasksView.tsx` (rows `:756-812`; chip mounts
after `automation-row__meta`, `:779-788`) and Settings `RoutinesSection.tsx` (cards `:855-955`).
Shared component `apps/web/src/components/automations/RoutineOwnerChip.tsx` + `.module.css`,
consuming `useAuthSession()` / `isMultiUser` / `principalUser` (`runtime/auth/use-auth-session.ts:139-172`),
F12b `StatusPill` and the `Button` primitive from `@open-design/components`.

Pure model `apps/web/src/runtime/automations/routine-owner.ts`:

```ts
export type OwnerChipModel =
  | { kind: 'hidden' }
  | { kind: 'present'; owner: RoutineOwner; isMe: boolean }
  | { kind: 'signed_out'; owner: RoutineOwner; isMe: boolean; lastSkip: RoutineLastSkip | null }
  | { kind: 'absent'; lastSkip: RoutineLastSkip | null };
export function ownerChipModel(routine: Routine, me: AuthMeResponse | null): OwnerChipModel; // not_applicable → hidden
export function canClaim(model: OwnerChipModel, me: PrincipalUser | null): boolean;          // me && !(present && isMe)
export function canOperate(routine: Routine, me: PrincipalUser | null): boolean;             // local → true; MU → isOwner
```

| state | chip | hint | action |
|---|---|---|---|
| `present` | avatar (`owner.user.image` or initial) + name/email, `StatusPill success` "Owner: {name}" | `runsWithCredentials` (owner is me: `runsWithYou`) | [Change to me] when not me |
| `signed_out` | `StatusPill danger` "Owner signed out" | `signedOut` + `skippedAt {when}` (or `willSkip` if no skip yet); when me: `signInAgain` | [Change to me] primary |
| `absent` | `StatusPill danger` "No owner" | `absentHint` + `skippedAt`/`willSkip` | [Change to me] primary |
| `hidden` | not rendered | | |

[Change to me] (`data-testid="routine-claim-<id>"`) opens the existing confirm pattern used by
delete (`TasksView.tsx:678`) with `claimConfirm`, then `claimRoutine(id)` (new in
`apps/web/src/providers/daemon.ts`, POST `ROUTINE_CLAIM_PATH`), then refetch; disabled while pending;
`PRINCIPAL_REQUIRED` → existing login redirect; other errors → inline `claimFailed`. Edit/Run/Delete
hidden when `!canOperate` (server enforces); History stays; Run failures `ROUTINE_*` show
`notOwnerHint` inline. `NewAutomationModal.tsx` shows a static `createHint` line in multi-user.
Other test ids: `routine-owner-<id>`, `routine-owner-state-<id>` (text = ownerState).

i18n (`apps/web/src/i18n/types.ts` + all 19 locales), 16 keys under `automations.owner.*`:
`label` Owner · `runsWithCredentials` Runs with this user's credentials · `runsWithYou` Runs with
your credentials · `absent` No owner · `absentHint` This automation has no credentials to run with.
Take it over to run it with yours. · `signedOut` Owner signed out · `skippedAt` Skipped {when} ·
`willSkip` Scheduled runs are skipped until an owner signs in · `changeToMe` Change to me ·
`claiming` Changing… · `claimConfirm` Take over "{name}"? It will run on your schedule using your
account's keys. · `claimFailed` Could not change owner: {reason} · `signInAgain` Sign in again in
this browser to resume scheduled runs · `notOwnerHint` Only the owner can edit or run this
automation · `createHint` Will run with your credentials ({email}) · `noBrowserSession` Sign in once
through the browser so scheduled runs have a key to use. Plus `chat.runError.routineNoOwner.{title,message,cta}`.

## 7. CLI (`apps/daemon/src/cli.ts`, `od automation …` at `:12183+`)

- `list [--json]`: header (`:12733`) becomes `# id\tname\tschedule\ttarget\tstatus\tnextRun\towner\tlastSkip`;
  `formatAutomationRow` (`:12324-12336`) prints owner `-` (local) · `<email|hubUserId>` · `(none)`,
  and lastSkip `no_owner@<iso>` · `owner_signed_out@<iso>` · `-`. `--json` = raw `RoutinesResponse`.
- `get <id> [--json]` ("show"): before the JSON dump (`:12736-12749`) print `owner: <email> (<state>)`
  and `last skip: <reason> @ <iso>` when present.
- `claim <id> [--json]` (new case beside `pause`/`resume`, `:12930-12952`): POST claim path with the
  standard bearer headers (`OD_CONTROL_KEY` / `OD_AUTH_PROFILE`, `:1208`); prints
  `[automation] owner is now <email>`; on `owner_has_no_browser_session` prints `note: sign in once
  through the browser so scheduled runs have a session key to use`. On `NOT_AVAILABLE_IN_LOCAL_MODE`
  prints `daemon is single-user; automations have no owner` (mirrors `od auth` wording) and exits 2
  (non-zero so scripts do not read silent success). `--json` writes `RoutineClaimResponse`.
- `run <id>`: `describeRunFailureHint` (`:8067-8069`) gains `ROUTINE_NOT_OWNER`, `ROUTINE_NO_OWNER`,
  `ROUTINE_OWNER_SIGNED_OUT` → `hint: run \`od automation claim <id>\` to run it with your credentials`
  (for `OWNER_SIGNED_OUT`: sign-in hint).
- Help (`:12359-12406`): `od automation claim <id>   Become the owner (scheduled runs use your
  credentials; multi-user only).` plus one paragraph on the browser-session requirement.

## 8. Red specs (IDs)

Daemon vitest (`apps/daemon/tests/`):

- **D1 `routines.test.ts`** (update F11c gate cases `:238-272` to the new signature): gate
  `{skip:true, reason:'no_owner'}` → `persistence.recordSkip` + `onSkipped` payload, no `insertRun`,
  rescheduled; `owner_signed_out` likewise; gate with actor → handler receives the same `actor` and
  `RoutineRun.actorUserId === actor.hubUserId`; successful scheduled start → `clearSkip`; local
  shape `{skip:false, actor:null}` → handler called with `actor:null` exactly as today.
- **D2 `routine-owner-actor.test.ts`** (real `createSessionStore` on tmp SQLite): picks the greater
  `last_seen_at`; revoked most-recent → older live one; all expired (virtual clock) → `owner_signed_out`;
  past 90 d absolute cap → `owner_signed_out`; undecryptable row → not live; `JSON.stringify(actor)`
  lacks `runtimeKey`; `origin==='principal'`; resolution does NOT change `last_seen_at`/`expires_at`.
- **D3 `session-store.test.ts`** (extend): `liveSessionsForUser` ordered DESC, returns `lastSeenAt` +
  `user`; `hasLiveSessionForUser` true/false without decrypt side effects.
- **D4 `db-routines-owner.test.ts`**: `migrate()` twice on a pre-F13b DB is idempotent; legacy row
  reads `owner:null, lastSkip:null`; `setRoutineOwner`/`recordRoutineSkip`/`clearRoutineLastSkip`
  round-trip; name-only `updateRoutine` preserves owner and skip columns; `routine_runs.actor_user_id`.
- **D5 `routine-routes.test.ts`** (extend, harness `:19-144`, `multiUser:true`, principals A/B/admin/service):
  full §4 table incl. body `owner` → 400, run by A → `runNow` spy gets A's actor, bearer-only A with
  no session → 409 `ROUTINE_OWNER_SIGNED_OUT` and `runNow` not called, admin PATCH → 403, admin
  DELETE of legacy row → 204, claim by service → 403 `USER_PRINCIPAL_REQUIRED`, claim in local → 409,
  `ownerState` flips `present`→`signed_out` after `revokeAllForUser(A)`; all existing local cases pass.
- **D6 `routine-owner-key-rejected.test.ts`**: completion with `RUNTIME_KEY_REJECTED` →
  `revokeAllForUser(owner,'hub_401')` + `onUserInvalidated(owner)` once; other codes → not invoked.
  Extend `run-credentials.test.ts` with `purpose:'routine'` forwarded in the reveal body.
- **C1 `cli-automation-owner.test.ts`** (stub daemon): `list` prints owner/lastSkip columns, `--json`
  untouched; `claim --json` POSTs the claim path with bearer header, prints the no-browser-session
  note, exits 2 on local; `run` prints the claim hint on `ROUTINE_NOT_OWNER`.

e2e HTTP (`e2e/tests/automations/multi-user-routine-owner.test.ts`; harness `multiUserDaemonEnv` +
`startFakeCollabHub` + `browserLogin` + mock claude env dump as in
`e2e/tests/auth/multi-user-credentials.test.ts:75-121`). Scheduled fires use a test-only knob
`OD_ROUTINES_TEST_FIRE_NOW=1` honoured only under the existing test-mode flag; if unavailable, E3's
slot assertions degrade to `ownerState` + D1/D2 coverage while E1/E2/E4 stay exact.

- **E1** A and B logged in with `SK_A`/`SK_B`; A's routine fires → exactly one env dump with `SK_A`,
  no `SK_B`; hub reveal `purpose.kind==='routine'`; `GET /:id/runs` row `actorUserId===A`.
- **E2** B `POST /run` → 403; B `PATCH` → 403; B `POST /claim` → 200 owner B; next fire dumps `SK_B`.
- **E3** A logs out → `ownerState:'signed_out'` immediately; next slot: no new run row,
  `lastSkip.reason==='owner_signed_out'`, daemon log has `routine_skipped_owner_signed_out`;
  A logs back in → next slot runs, `lastSkip` null.
- **E4** hub revokes A's key while local session is live → first slot fails `RUNTIME_KEY_REJECTED`,
  second slot skips `owner_signed_out` (self-heal).
- **E5** legacy + local in one file: routine created before enabling `OD_MULTI_USER` → `'absent'`,
  skip `no_owner`, `/run` 409, claim → runs; local daemon → `owner:null`, `'not_applicable'`,
  claim 409, scheduled run fires as today. Update the F11c placeholder at
  `multi-user-credentials.test.ts:376-381` (owned routines now run).

Web vitest (`apps/web/tests/`):

- **W1 `runtime/routine-owner.test.ts`**: `ownerChipModel` matrix (hidden/present-me/present-other/
  signed_out ± lastSkip/absent), `canClaim`, `canOperate`.
- **W2 `components/RoutineOwnerChip.test.tsx`**: name/avatar, hints, danger pill + skip text,
  confirm → POST claim → `onChanged`; hidden in local; no button when present && me.
- **W3 `components/TasksView.owner.test.tsx`**: chip in row; Edit/Run/Delete hidden for non-owner in
  multi-user, visible in local; existing `TasksView.routines.test.tsx` unmodified.
- **W4 `runtime/run-failure-ui.test.ts`** (extend): `ROUTINE_NO_OWNER` → automations CTA.

Playwright (optional, `e2e/ui/multi-user-automations-owner.test.ts`): B sees A's routine red after
A logs out, clicks Change to me, pill turns green with B's avatar; screenshots for the PR.

## 9. Implementation order

1. Contracts: `routines.ts` DTOs, `errors.ts` codes. `pnpm --filter @open-design/contracts typecheck`.
2. db.ts migration + helpers; D4 red → green.
3. `session-store.ts` ORDER BY / richer return / `hasLiveSessionForUser`; D3.
4. `services/routine-owner-actor.ts`; D2.
5. `routines.ts` gate/handler/`runNow` signatures + persistence hooks; D1 (update F11c cases).
6. `routes/routine.ts`: owner write on POST, auth helper + `RoutineOwnerError`, claim route,
   `ownerState` at read time, `sendApiError`; D5.
7. `server.ts`: gate replacement, handler actor + `credentialPurpose`, self-heal, deps into
   `registerRoutineRoutes`, `isAdminUser` hoist; D6; `pnpm guard` (run start choke point unchanged).
8. cli.ts `list`/`get`/`claim`/`run` hints; C1.
9. Web: pure model, chip, TasksView + RoutinesSection mount, NewAutomationModal hint, daemon
   provider, run-failure UI, i18n types + 19 locales; W1–W4; `pnpm --filter @open-design/web typecheck`.
10. e2e E1–E5; update F11c placeholder.
11. Docs: design doc §4.7/§9 → landed; AGENTS.md "Starting a physical Run" sentence: routines pass
    the owner's session actor from `services/routine-owner-actor.ts`, manual runs pass
    `runActorForRequest`, Orbit still passes `backgroundRunActor()`.

## 10. Out of scope

- Orbit owner model (`server.ts:18460-18466` keeps `backgroundRunActor()`).
- Terminating live routine runs on `hub_401|hub_403|admin` revocation.
- A `routine_skips` history table (skip state is one slot deep on the row; log lines are the trace).
- Hub liveness probe inside the gate.
- Assigning ownership to a third party; hub role-based admin beyond `OD_ADMIN_USERS` DELETE.

## 11. Decisions

- **D-1 Owner-only edit/run; anyone visible may claim; admin adds DELETE only.** Editing shapes what
  the owner's key executes; admins operating without claiming would leave the audit trail naming the
  owner. `OD_ADMIN_USERS` is documented as also granting routine DELETE.
- **D-2 Manual run = requester's actor, with fallback to the requester's own browser session.**
  Never the stored session of another user; keeps `od automation run` usable from a control-key CLI.
- **D-3 No touch, no hub call in the gate.** Validity is `liveSessionsForUser`; an idle browser session
  must not be kept alive by its own automation.
- **D-4 Self-heal on `RUNTIME_KEY_REJECTED`** bounds revoke latency for idle owners to one slot.
- **D-5 Skips persist on the routine row, not as runs**; `ownerState` computed at read time.
- **D-6 Live runs are not killed by owner sign-out** (consistent with F11c C3 / F13c deferred destroy).
- **D-7 `purpose:'routine'` through `run.credentialPurpose`** for hub `secret_read` audit.
- **D-8 `od automation claim` exits 2 in local mode** with `od auth`-style single-user wording.
- **D-9 Bearer-only owners are `signed_out` until one browser login**; surfaced via warning + hint.
- **D-10 Multi-daemon:** a skip writes no `routine_schedule_claims` row, so a sibling daemon holding a
  valid owner session may still run the slot.
