/**
 * P1 · revocation stops live runs. Unbinding, disabling or deleting a
 * credential (and the hub's owner sweep) must not leave a run going with a
 * credential it is no longer granted: the agent child already holds the
 * value, so only stopping the run takes it away.
 *
 * The daemon never decides that on its own. For every live run routed
 * through the affected credential / binding it asks the hub, as the run
 * actor (`odr_`), to re-check the run's OWN grant — the binding it was routed
 * through, or its explicit pick (`POST /api/v1/credentials/:id/revoked-running`).
 * Only `{revoked:true}` cancels the run, through the run service's ordinary
 * cancel path (`ExecutionIsolation` signals the child); the hub writes the
 * `credential_revoked_running` audit row itself. A hub that cannot answer
 * leaves the run alone (the periodic re-check retries).
 */
import type { HubCredentialsApi } from '../../auth/hub-client.js';
import type { RunActor } from '../../auth/principal.js';
import type { RunCredentialRouteInfo } from '../run-credentials.js';

export interface RevocableRun {
  id: string;
  agentId: string;
  status: string;
  actor?: RunActor | null;
  projectId?: string | null;
  workspaceScope?: { projectId?: string | null; workspaceId?: string | null } | null;
  credentialRoute?: RunCredentialRouteInfo | null;
}

export interface RunningCredentialRevokerDeps {
  /** Live (non-terminal) runs. */
  activeRuns(): RevocableRun[];
  /** The hub's credential API; null when this daemon has none. */
  hub(): HubCredentialsApi | null;
  /** Stop one run through the run service's cancel path; `reason` is the hub's. */
  cancel(run: RevocableRun, info: { credentialId: string; reason: string }): Promise<unknown>;
  daemonInstanceId: string;
  timeoutMs?: number;
  log?: (line: string) => void;
}

export interface RunningCredentialRevoker {
  /** Re-check the live runs routed through `match` (every routed run when omitted). */
  recheck(match?: { credentialId?: string; bindingId?: string }): Promise<{ checked: number; canceled: string[] }>;
  /** Periodic re-check of every routed live run; returns `stop()`. `intervalMs <= 0` does nothing. */
  start(intervalMs: number): () => void;
}

/** `OD_CREDENTIAL_REVOCATION_CHECK_MS`: periodic re-check interval; default 5 min, `0` = off. */
export function credentialRevocationCheckMs(raw: string | undefined): number {
  const value = (raw ?? '').trim();
  if (!value) return 5 * 60_000;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0) return 5 * 60_000;
  return parsed === 0 ? 0 : Math.max(10_000, Math.floor(parsed));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

export function createRunningCredentialRevoker(deps: RunningCredentialRevokerDeps): RunningCredentialRevoker {
  const timeoutMs = deps.timeoutMs ?? 5_000;
  const log = deps.log ?? ((line: string) => console.warn(line));
  const inFlight = new Set<string>();

  async function checkOne(run: RevocableRun): Promise<boolean> {
    const route = run.credentialRoute;
    const api = deps.hub();
    if (!route || !run.actor || !api?.revokedRunning) return false;
    const explicit = route.layer === 'explicit';
    const result = await api.revokedRunning(run.actor.runtimeKey, route.credentialId, {
      route: {
        projectId: run.workspaceScope?.projectId ?? run.projectId ?? null,
        workspaceId: run.workspaceScope?.workspaceId ?? null,
        runner: run.agentId,
        explicitCredentialId: explicit ? route.credentialId : null,
      },
      bindingId: explicit ? null : route.bindingId,
      runId: run.id,
      purpose: { kind: 'run', daemonInstanceId: deps.daemonInstanceId, runId: run.id, agentId: run.agentId },
    }, timeoutMs);
    const body = result.status === 200 && 'body' in result && isRecord(result.body) ? result.body : null;
    if (!body || body.revoked !== true) {
      if (!body) log(`[credentials] revocation re-check for run ${run.id} did not answer (status ${result.status}); the run keeps going`);
      return false;
    }
    const reason = typeof body.reason === 'string' ? body.reason : 'revoked';
    log(`[credentials] run ${run.id} lost credential ${route.credentialId} (${reason}); stopping it`);
    await deps.cancel(run, { credentialId: route.credentialId, reason });
    return true;
  }

  async function recheck(match?: { credentialId?: string; bindingId?: string }) {
    const targets = deps.activeRuns().filter((run) => {
      const route = run.credentialRoute;
      if (!route || inFlight.has(run.id)) return false;
      if (match?.credentialId && route.credentialId !== match.credentialId) return false;
      if (match?.bindingId && route.bindingId !== match.bindingId) return false;
      return true;
    });
    const canceled: string[] = [];
    let checked = 0;
    await Promise.all(targets.map(async (run) => {
      if (!run.actor) return;
      inFlight.add(run.id);
      checked += 1;
      try {
        if (await checkOne(run)) canceled.push(run.id);
      } catch (error) {
        log(`[credentials] revocation re-check for run ${run.id} failed: ${error instanceof Error ? error.message : String(error)}`);
      } finally {
        inFlight.delete(run.id);
      }
    }));
    return { checked, canceled: canceled.sort() };
  }

  return {
    recheck,
    start(intervalMs) {
      if (!(intervalMs > 0)) return () => {};
      const timer = setInterval(() => { void recheck().catch(() => {}); }, intervalMs);
      timer.unref?.();
      return () => clearInterval(timer);
    },
  };
}
