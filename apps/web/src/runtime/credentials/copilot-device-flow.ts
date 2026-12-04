/**
 * P3 — the GitHub Copilot device-code flow as an explicit state machine.
 *
 *   idle → starting → waiting(userCode, interval) ⟲ pending
 *                         ↘ authorized(credential) | expired | denied | error
 *
 * The driver is pure apart from the injected `start` / `poll` / `sleep` /
 * `now`, so the whole loop runs under a fake clock in tests. It honours the
 * server's `interval` (which grows after a GitHub `slow_down`), stops on its
 * own when the user code's `expiresIn` has passed, and stops immediately when
 * the caller aborts (dialog closed).
 */
import type { CopilotDevicePollResponse, CopilotDeviceStartResponse, CredentialSummary } from '@open-design/contracts';

export type CopilotFlowState =
  | { phase: 'idle' }
  | { phase: 'starting' }
  | { phase: 'waiting'; userCode: string; verificationUri: string; expiresAt: number; interval: number; polls: number }
  | { phase: 'authorized'; credential: CredentialSummary; login: string | null }
  | { phase: 'expired' }
  | { phase: 'denied' }
  | { phase: 'error'; message: string };

export interface CopilotFlowDeps {
  start: () => Promise<CopilotDeviceStartResponse>;
  poll: (flowId: string) => Promise<CopilotDevicePollResponse>;
  sleep: (ms: number, signal: AbortSignal) => Promise<void>;
  now: () => number;
  onState: (state: CopilotFlowState) => void;
  signal: AbortSignal;
  /** Polls that fail on the network before the flow gives up. */
  maxNetworkFailures?: number;
}

const MIN_INTERVAL_S = 1;

export async function runCopilotDeviceFlow(deps: CopilotFlowDeps): Promise<CopilotFlowState> {
  const emit = (state: CopilotFlowState): CopilotFlowState => {
    if (!deps.signal.aborted) deps.onState(state);
    return state;
  };
  emit({ phase: 'starting' });
  let started: CopilotDeviceStartResponse;
  try {
    started = await deps.start();
  } catch (error) {
    return emit({ phase: 'error', message: error instanceof Error ? error.message : String(error) });
  }
  const expiresAt = deps.now() + started.expiresIn * 1000;
  let waiting: Extract<CopilotFlowState, { phase: 'waiting' }> = {
    phase: 'waiting',
    userCode: started.userCode,
    verificationUri: started.verificationUri,
    expiresAt,
    interval: Math.max(MIN_INTERVAL_S, started.interval),
    polls: 0,
  };
  emit(waiting);
  let networkFailures = 0;
  const maxNetworkFailures = deps.maxNetworkFailures ?? 3;
  for (;;) {
    try {
      await deps.sleep(waiting.interval * 1000, deps.signal);
    } catch {
      return { phase: 'idle' };
    }
    if (deps.signal.aborted) return { phase: 'idle' };
    if (deps.now() >= expiresAt) return emit({ phase: 'expired' });
    let outcome: CopilotDevicePollResponse;
    try {
      outcome = await deps.poll(started.flowId);
      networkFailures = 0;
    } catch (error) {
      networkFailures += 1;
      if (networkFailures >= maxNetworkFailures) {
        return emit({ phase: 'error', message: error instanceof Error ? error.message : String(error) });
      }
      continue;
    }
    if (deps.signal.aborted) return { phase: 'idle' };
    switch (outcome.status) {
      case 'pending':
        waiting = { ...waiting, interval: Math.max(MIN_INTERVAL_S, outcome.interval || waiting.interval), polls: waiting.polls + 1 };
        emit(waiting);
        break;
      case 'authorized':
        return emit({ phase: 'authorized', credential: outcome.credential, login: outcome.login });
      case 'expired':
        return emit({ phase: 'expired' });
      case 'denied':
        return emit({ phase: 'denied' });
      default:
        return emit({ phase: 'error', message: 'unexpected device-flow answer' });
    }
  }
}

/** `setTimeout` sleep that rejects when the signal aborts. */
export function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new Error('aborted'));
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error('aborted'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}
