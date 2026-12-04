import { describe, expect, it, vi } from 'vitest';
import type { CopilotDevicePollResponse, CredentialSummary } from '@open-design/contracts';

import { runCopilotDeviceFlow, type CopilotFlowState } from '../../src/runtime/credentials/copilot-device-flow';

const credential = { id: 'cred_1', name: 'GitHub Copilot (octo)', kind: 'copilot' } as CredentialSummary;

/** A fake clock: `sleep` advances `now` instead of waiting. */
function harness(polls: Array<CopilotDevicePollResponse | Error>, opts: { expiresIn?: number; interval?: number } = {}) {
  let now = 1_000_000;
  const slept: number[] = [];
  const states: CopilotFlowState[] = [];
  const controller = new AbortController();
  const poll = vi.fn(async () => {
    const next = polls.shift();
    if (!next) throw new Error('no more polls scripted');
    if (next instanceof Error) throw next;
    return next;
  });
  const deps = {
    start: vi.fn(async () => ({ flowId: 'flow-1', userCode: 'ABCD-1234', verificationUri: 'https://github.com/login/device', expiresIn: opts.expiresIn ?? 900, interval: opts.interval ?? 5 })),
    poll,
    sleep: vi.fn(async (ms: number) => { slept.push(ms); now += ms; }),
    now: () => now,
    onState: (s: CopilotFlowState) => states.push(s),
    signal: controller.signal,
  };
  return { deps, states, slept, controller, poll };
}

describe('runCopilotDeviceFlow', () => {
  it('shows the user code, polls at the server interval and ends authorized', async () => {
    const h = harness([
      { status: 'pending', interval: 5 },
      { status: 'authorized', credentialId: 'cred_1', credential, login: 'octo', fingerprint: 'abc' },
    ]);
    const final = await runCopilotDeviceFlow(h.deps);
    expect(final).toEqual({ phase: 'authorized', credential, login: 'octo' });
    expect(h.states.map((s) => s.phase)).toEqual(['starting', 'waiting', 'waiting', 'authorized']);
    expect(h.states[1]).toMatchObject({ phase: 'waiting', userCode: 'ABCD-1234', verificationUri: 'https://github.com/login/device', interval: 5 });
    expect(h.slept).toEqual([5000, 5000]);
    expect(h.poll).toHaveBeenCalledWith('flow-1');
  });

  it('slows down when the server raises the interval (GitHub slow_down)', async () => {
    const h = harness([
      { status: 'pending', interval: 10 },
      { status: 'pending', interval: 10 },
      { status: 'denied' },
    ]);
    const final = await runCopilotDeviceFlow(h.deps);
    expect(final.phase).toBe('denied');
    expect(h.slept).toEqual([5000, 10000, 10000]);
  });

  it('expires on the client once the user code lifetime has passed, without another poll', async () => {
    const h = harness([{ status: 'pending', interval: 5 }, { status: 'pending', interval: 5 }], { expiresIn: 10, interval: 5 });
    const final = await runCopilotDeviceFlow(h.deps);
    expect(final.phase).toBe('expired');
    expect(h.poll).toHaveBeenCalledTimes(1);
    expect(h.states.at(-1)?.phase).toBe('expired');
  });

  it('passes a server-side expiry through', async () => {
    const h = harness([{ status: 'expired' }]);
    expect((await runCopilotDeviceFlow(h.deps)).phase).toBe('expired');
  });

  it('tolerates a transient network failure and gives up after three in a row', async () => {
    const ok = harness([new Error('offline'), { status: 'authorized', credentialId: 'cred_1', credential, login: null, fingerprint: 'x' }]);
    expect((await runCopilotDeviceFlow(ok.deps)).phase).toBe('authorized');
    const bad = harness([new Error('a'), new Error('b'), new Error('c')]);
    const final = await runCopilotDeviceFlow(bad.deps);
    expect(final).toEqual({ phase: 'error', message: 'c' });
  });

  it('reports a failed start as an error', async () => {
    const h = harness([]);
    h.deps.start.mockRejectedValueOnce(new Error('PROVIDER_RUNTIME_UNAVAILABLE'));
    expect(await runCopilotDeviceFlow(h.deps)).toEqual({ phase: 'error', message: 'PROVIDER_RUNTIME_UNAVAILABLE' });
  });

  it('stops quietly when aborted (dialog closed): no further polls or states', async () => {
    const h = harness([{ status: 'pending', interval: 5 }, { status: 'pending', interval: 5 }]);
    h.deps.sleep.mockImplementation(async () => {
      if (h.slept.push(1) === 2) h.controller.abort();
    });
    const final = await runCopilotDeviceFlow(h.deps);
    expect(final.phase).toBe('idle');
    expect(h.poll).toHaveBeenCalledTimes(1);
    expect(h.states.map((s) => s.phase)).toEqual(['starting', 'waiting', 'waiting']);
  });
});
