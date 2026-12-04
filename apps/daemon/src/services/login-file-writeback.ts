/**
 * Post-attempt write-back of user login files (F15 §5.3 items 3–4, L6/L7).
 *
 * `afterAttempt(run)` runs after the terminal frame: fd-only read-back of every
 * file this attempt materialized, then one CAS PUT per changed file through
 * `RunCredentialSource.writeBackLoginFile`. The outcome is emitted as a
 * value-free `login_writeback` diagnostic and NEVER affects run status.
 *
 * Read-back + write-back are serialized per `(login, agent, fileKey)` through
 * the same lock `materializeLoginFiles` takes (M4, #89 — keyed on the login,
 * not the actor), so neither a retry attempt nor another user's run on a
 * shared login can re-materialize the stale hub copy while the rotated bytes
 * are in flight. Every attempt that materialized an oauth file gets one
 * `login_writeback` outcome, `unchanged` and `missing` included.
 *
 * #89 one live home per rotating login: `claim(subject, home, runId)` is the
 * admission check `run-credentials` asks before it materializes a codex /
 * claude login. A claim is held from materialize until this attempt's
 * write-back settled (`expectWriteBack` covers the gap between the child's
 * exit and `afterAttempt`); a claim whose run is no longer active and owes no
 * write-back is stale and dropped, so a run that failed before spawn never
 * wedges a login. A borrowed login (routed from another owner) is removed from
 * the borrower's home once its write-back settled.
 * Pending records are keyed per attempt (identity-checked on delete): a retry
 * that noted its own materialization while the previous attempt's write-back
 * was still running keeps its record. A read-back that had to be `deferred`
 * (uid Tier B with a sibling live run) or a PUT the hub could not take
 * (`unavailable`) stays recorded so `flushPending(hubUserId)` — awaited by
 * `ExecutionIsolation.destroy` before any tree is touched (G5) — gets one more
 * chance.
 *
 * Nothing here logs bytes: `ReadBack.value` is passed straight to the source
 * and dropped there.
 */
import type { RunActor } from '../auth/principal.js';
import type { LoginWritebackDiagnostic } from '@open-design/contracts';

import type { LoginFileHomeAccess } from './execution-isolation/index.js';
import { discardBorrowedLoginFile, loginFileLockKey, loginFileLockSubject, readBackLoginFiles, withLoginFileLock, type MaterializedLoginFile, type ReadBack } from './login-files.js';
import type { LoginFileWriteBackResult, RunCredentialPurpose, RunCredentialSource } from './run-credentials.js';
import { userRuntimeHomes } from './user-runtime-homes.js';

export interface LoginFileWriteBackRun {
  id: string;
  actor?: RunActor | null;
  credentialPurpose?: 'run' | 'routine';
}

export interface LoginFileWriteBackDeps {
  dataDir: string;
  runCredentials: RunCredentialSource;
  homeAccess: (hubUserId: string, runId: string | null) => LoginFileHomeAccess;
  emit: (run: LoginFileWriteBackRun, diagnostic: LoginWritebackDiagnostic) => void;
  warn?: (line: string) => void;
  /** #89: is this run still queued/running? Absent → a claim lives only while its write-back is owed. */
  isRunActive?: (runId: string) => boolean;
  now?: () => number;
}

/** #89: a write-back owed longer than this (a hung isolation release) no longer blocks other homes. */
export const LOGIN_CLAIM_OWED_MAX_MS = 10 * 60_000;

interface Pending {
  run: LoginFileWriteBackRun;
  materialized: MaterializedLoginFile[];
}

export interface LoginFileWriteBacks {
  /** Record what an attempt put on disk (call right after `resolve`). Value-free. */
  noteMaterialized(run: LoginFileWriteBackRun, materialized: readonly MaterializedLoginFile[] | undefined): void;
  /** After the terminal frame. Never throws. */
  afterAttempt(run: LoginFileWriteBackRun): Promise<void>;
  /** G5: before `destroy` touches the user's trees. Never throws. */
  flushPending(hubUserId: string): Promise<void>;
  /**
   * #89 admission: may `runId` put the rotating login `subject`
   * (`loginFileLockSubject`) into `homeUserId`'s home? `false` when a live
   * run (or an owed write-back) holds it in ANOTHER home. Synchronous, so the
   * check and the claim are one step.
   */
  claim(subject: string, homeUserId: string, runId: string): boolean;
  /** #89: the attempt's child exited; its claim stays until `afterAttempt` settles the write-back. */
  expectWriteBack(runId: string): void;
  /** Test seam. */
  pendingCount(hubUserId: string): number;
}

export function createLoginFileWriteBacks(deps: LoginFileWriteBackDeps): LoginFileWriteBacks {
  const warn = deps.warn ?? (() => {});
  /** runId → what the CURRENT attempt materialized (one record per attempt; deleted only by identity). */
  const byRun = new Map<string, Pending>();
  /** hubUserId → runIds with a deferred read-back (or an unavailable hub) still owed. */
  const deferredByUser = new Map<string, Set<string>>();
  const now = deps.now ?? Date.now;
  /** #89: login subject → runId → the home it was materialized into. */
  const claims = new Map<string, Map<string, string>>();
  /** #89: runId → when its child exited with a write-back owed (`expectWriteBack`). */
  const owed = new Map<string, number>();
  /** #89: runIds whose read-back/write-back is running right now. */
  const settling = new Set<string>();

  function claimLive(runId: string): boolean {
    if (settling.has(runId)) return true;
    const since = owed.get(runId);
    if (since !== undefined && now() - since < LOGIN_CLAIM_OWED_MAX_MS) return true;
    return deps.isRunActive?.(runId) ?? false;
  }

  function dropClaims(runId: string): void {
    owed.delete(runId);
    for (const [subject, holders] of claims) {
      holders.delete(runId);
      if (holders.size === 0) claims.delete(subject);
    }
  }

  async function process(pending: Pending, runIdForAccess: string | null): Promise<'done' | 'deferred'> {
    const { run, materialized } = pending;
    const actor = run.actor ?? null;
    if (!actor || materialized.length === 0) return 'done';
    const access = deps.homeAccess(actor.hubUserId, runIdForAccess);
    const homes = userRuntimeHomes(deps.dataDir, actor.hubUserId);
    let deferred = false;
    for (const m of materialized) {
      if (m.spec.method !== 'oauth_file') continue;
      // One lock section per file: read-back AND the hub PUT, so no materialize of this file interleaves (M4).
      await withLoginFileLock(loginFileLockKey(loginFileLockSubject(actor.hubUserId, m.credentialRef), m.spec), async () => {
        let rb: ReadBack | undefined;
        try {
          rb = (await readBackLoginFiles(homes, [m], { access }))[0];
        } catch (error) {
          warn(`[login-files] read-back failed for run ${run.id}: ${(error as Error).message}`);
          return;
        }
        if (!rb) return;
        const base = { type: 'login_writeback' as const, agent: rb.spec.agent, fileKey: rb.spec.fileKey };
        if (rb.outcome === 'deferred') {
          deferred = true;
          deps.emit(run, { ...base, outcome: 'deferred' });
          return;
        }
        const borrowed = !!m.credentialRef?.ownerHubUserId && m.credentialRef.ownerHubUserId !== actor.hubUserId;
        // #89: the borrowed copy goes once the hub holds what it holds; a deferred/unavailable PUT keeps it for the flush.
        const discard = async (fingerprint: string) => {
          if (!borrowed) return;
          try {
            await discardBorrowedLoginFile(homes, m, fingerprint, { access });
          } catch (error) {
            warn(`[login-files] borrowed login cleanup failed for run ${run.id}: ${(error as Error).message}`);
          }
        };
        if (rb.outcome === 'unchanged' || rb.outcome === 'missing') {
          deps.emit(run, { ...base, outcome: rb.outcome });
          if (rb.outcome === 'unchanged') await discard(rb.fingerprint);
          return;
        }
        if (rb.outcome === 'tampered' || rb.outcome === 'rejected' || rb.outcome === 'invalid') {
          // Same user-facing outcome; the finer read-back verdict rides along for diagnostics only.
          deps.emit(run, { ...base, outcome: 'invalid', reason: rb.outcome });
          return;
        }
        const purpose: RunCredentialPurpose = run.credentialPurpose ?? 'run';
        const rotatedFingerprint = rb.newFingerprint;
        let result: LoginFileWriteBackResult;
        try {
          result = await deps.runCredentials.writeBackLoginFile(actor, rb, { runId: run.id, purpose });
        } catch (error) {
          warn(`[login-files] write-back failed for run ${run.id} ${rb.spec.agent}/${rb.spec.fileKey}: ${(error as Error).message}`);
          result = { kind: 'unavailable' };
        } finally {
          delete rb.value;
        }
        // The hub could not take the bytes: keep the record so the destroy-time flush retries once more.
        if (result.kind === 'unavailable') deferred = true;
        deps.emit(run, { ...base, outcome: result.kind });
        if (result.kind !== 'unavailable' && rotatedFingerprint) await discard(rotatedFingerprint);
      });
    }
    return deferred ? 'deferred' : 'done';
  }

  async function settleAttempt(run: LoginFileWriteBackRun): Promise<void> {
    const pending = byRun.get(run.id);
    if (!pending) return;
    // Delete by identity only: a retry attempt's `noteMaterialized` may have replaced the record meanwhile.
    const forget = () => {
      if (byRun.get(run.id) === pending) byRun.delete(run.id);
    };
    try {
      const outcome = await process(pending, run.id);
      const userId = pending.run.actor?.hubUserId;
      if (outcome === 'deferred' && userId) {
        if (byRun.get(run.id) === pending) {
          const set = deferredByUser.get(userId) ?? new Set<string>();
          set.add(run.id);
          deferredByUser.set(userId, set);
        }
      } else {
        if (userId && byRun.get(run.id) === pending) deferredByUser.get(userId)?.delete(run.id);
        forget();
      }
    } catch (error) {
      warn(`[login-files] afterAttempt failed for run ${run.id}: ${(error as Error).message}`);
      forget();
    }
  }

  return {
    noteMaterialized(run, materialized) {
      if (!materialized || materialized.length === 0) {
        byRun.delete(run.id);
        return;
      }
      byRun.set(run.id, { run, materialized: [...materialized] });
    },
    claim(subject, homeUserId, runId) {
      const holders = claims.get(subject) ?? new Map<string, string>();
      for (const [other, home] of [...holders]) {
        if (other === runId) continue;
        if (!claimLive(other)) {
          holders.delete(other);
          continue;
        }
        if (home !== homeUserId) return false;
      }
      holders.set(runId, homeUserId);
      claims.set(subject, holders);
      return true;
    },
    expectWriteBack(runId) {
      owed.set(runId, now());
    },
    async afterAttempt(run) {
      settling.add(run.id);
      try {
        await settleAttempt(run);
      } finally {
        settling.delete(run.id);
        // A same-run retry that already claimed again keeps its claim; a stale one is purged on the next `claim`.
        owed.delete(run.id);
        if (!(deps.isRunActive?.(run.id) ?? false)) dropClaims(run.id);
      }
    },
    async flushPending(hubUserId) {
      const runIds = deferredByUser.get(hubUserId);
      if (!runIds || runIds.size === 0) return;
      for (const runId of [...runIds]) {
        const pending = byRun.get(runId);
        if (!pending) {
          runIds.delete(runId);
          continue;
        }
        try {
          // `null`: none of the caller's runs is live; a Tier B home that is
          // still busy with another run re-defers and the record survives.
          const outcome = await process(pending, null);
          if (outcome === 'deferred') continue;
        } catch (error) {
          warn(`[login-files] flush failed for run ${runId}: ${(error as Error).message}`);
        }
        runIds.delete(runId);
        if (byRun.get(runId) === pending) byRun.delete(runId);
      }
      if (runIds.size === 0) deferredByUser.delete(hubUserId);
    },
    pendingCount(hubUserId) {
      return deferredByUser.get(hubUserId)?.size ?? 0;
    },
  };
}
