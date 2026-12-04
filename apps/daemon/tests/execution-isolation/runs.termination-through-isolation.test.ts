// F13c §6 / §10 — every termination step in `createChatRunService` dispatches
// through the injected `ExecutionIsolation`; a string (container) ownership
// token never reaches `process.kill`, and the process-kind numeric path keeps
// the historical shape (covered separately by runs.test.ts, unedited).
import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createChatRunService } from '../../src/runtimes/runs.js';
import type { ExecutionIsolation, RunOwnership } from '../../src/services/execution-isolation/index.js';

function fakeChild(pid = 4242) {
  const child = new EventEmitter() as EventEmitter & {
    pid: number; exitCode: number | null; signalCode: NodeJS.Signals | null; killed: boolean;
    kill: (s?: NodeJS.Signals) => boolean; stdin: null; stdout: null; stderr: null;
  };
  child.pid = pid;
  child.exitCode = null;
  child.signalCode = null;
  child.killed = false;
  child.stdin = null;
  child.stdout = null;
  child.stderr = null;
  child.kill = vi.fn(() => true);
  return child;
}

function spyIsolation(): ExecutionIsolation & { calls: Array<{ method: string; ownership: RunOwnership; signal?: string }>; alive: boolean } {
  const state = { alive: true };
  const calls: Array<{ method: string; ownership: RunOwnership; signal?: string }> = [];
  const iso = {
    kind: 'kubernetes' as const,
    calls,
    get alive() { return state.alive; },
    set alive(v: boolean) { state.alive = v; },
    async signal(ownership: RunOwnership, signal: NodeJS.Signals) {
      calls.push({ method: 'signal', ownership, signal });
      if (signal === 'SIGKILL' || signal === 'SIGTERM') state.alive = false;
      return true;
    },
    async isAlive(ownership: RunOwnership) {
      calls.push({ method: 'isAlive', ownership });
      return state.alive;
    },
    async waitForExit(ownership: RunOwnership) {
      calls.push({ method: 'waitForExit', ownership });
      return !state.alive;
    },
    terminateWin32Tree: async () => null,
    classifyExecExit: async () => null,
  } as unknown as ExecutionIsolation & { calls: typeof calls; alive: boolean };
  return iso;
}

const sse = {
  createSseResponse: () => ({ send() {}, end() {} }),
  createSseErrorPayload: (code: string, message: string) => ({ code, message }),
};

describe('runs termination dispatches through ExecutionIsolation', () => {
  afterEach(() => vi.restoreAllMocks());

  it('string token: terminateProcessTree / signalChild / reapProcessGroup / shutdownActive call only isolation.*; process.kill never', async () => {
    const isolation = spyIsolation();
    const runs = createChatRunService({ ...sse, isolation } as any);
    const kill = vi.spyOn(process, 'kill');
    const run = runs.create({ projectId: 'p', conversationId: 'c', assistantMessageId: 'a' } as any) as any;
    const child = fakeChild();
    run.child = child;
    run.childPid = child.pid;
    run.processGroupId = 'od-pod:od-user-alice:pod-uid-1:run-1:0';
    run.status = 'running';

    // terminateProcessTree with the CAPTURED token
    const result = await runs.terminateProcessTree(run, child, run.processGroupId, { termGraceMs: 10, killGraceMs: 10, reason: 'test' });
    expect(result.quiescent).toBe(true);
    expect(isolation.calls.map((c) => c.method)).toContain('signal');
    for (const c of isolation.calls) {
      expect(c.ownership).toMatchObject({ kind: 'kubernetes', subjectId: 'od-user-alice', runId: 'run-1', attempt: 0 });
    }
    expect(child.kill).not.toHaveBeenCalled();
    expect(kill).not.toHaveBeenCalled();

    // signalChild (killChild) + reapProcessGroup
    isolation.calls.length = 0;
    isolation.alive = true;
    expect(await runs.signalChild(run, 'SIGTERM')).toBe(true);
    expect(isolation.calls).toEqual([{ method: 'signal', ownership: expect.objectContaining({ kind: 'kubernetes' }), signal: 'SIGTERM' }]);
    expect(child.kill).not.toHaveBeenCalled();
    isolation.calls.length = 0;
    expect(await runs.reapProcessGroup(run.processGroupId)).toBe(true);
    expect(isolation.calls[0]).toMatchObject({ method: 'signal', signal: 'SIGTERM' });
    expect(kill).not.toHaveBeenCalled();

    // shutdownActive
    isolation.calls.length = 0;
    isolation.alive = true;
    run.status = 'running';
    await runs.shutdownActive({ graceMs: 10 });
    expect(isolation.calls.some((c) => c.method === 'signal')).toBe(true);
    expect(run.status).toBe('canceled');
    expect(kill).not.toHaveBeenCalled();
  });

  it('terminateProcessTree keys the barrier by the captured token, so a dead generation never targets its successor', async () => {
    const isolation = spyIsolation();
    const runs = createChatRunService({ ...sse, isolation } as any);
    const run = runs.create({ projectId: 'p', conversationId: 'c', assistantMessageId: 'a' } as any) as any;
    const gen0 = fakeChild(1);
    run.child = gen0;
    run.processGroupId = 'od-pod:od-user-alice:pod-uid-1:run-1:0';
    const captured = run.processGroupId;
    // retry swaps the generation
    run.child = fakeChild(2);
    run.processGroupId = 'od-pod:od-user-alice:pod-uid-1:run-1:1';
    await runs.terminateProcessTree(run, gen0, captured, { termGraceMs: 5, killGraceMs: 5 });
    for (const c of isolation.calls) expect((c.ownership as { attempt: number }).attempt).toBe(0);
  });

  it('a garbage string token is treated as no ownership (child fallback only, never a host signal)', async () => {
    const isolation = spyIsolation();
    const runs = createChatRunService({ ...sse, isolation } as any);
    const kill = vi.spyOn(process, 'kill');
    const run = runs.create({ projectId: 'p', conversationId: 'c', assistantMessageId: 'a' } as any) as any;
    const child = fakeChild(7);
    run.child = child;
    run.processGroupId = 'not-a-token';
    child.kill = vi.fn(() => { child.exitCode = 0; child.emit('close', 0, null); return true; });
    await runs.terminateProcessTree(run, child, run.processGroupId, { termGraceMs: 5, killGraceMs: 5 });
    expect(isolation.calls.filter((c) => c.method === 'signal')).toEqual([]);
    expect(kill).not.toHaveBeenCalled();
    expect(child.kill).toHaveBeenCalled();
  });

  it('statusBody exposes the isolation summary and the opaque token', () => {
    const isolation = spyIsolation();
    const runs = createChatRunService({ ...sse, isolation } as any);
    const run = runs.create({ projectId: 'p', conversationId: 'c', assistantMessageId: 'a' } as any) as any;
    run.processGroupId = 'od-pod:od-user-alice:pod-uid-1:run-1:0';
    run.isolationHandle = { kind: 'kubernetes', subjectId: 'od-user-alice' };
    const body = runs.statusBody(run);
    expect(body.processGroupId).toBe('od-pod:od-user-alice:pod-uid-1:run-1:0');
    expect(body.isolation).toEqual({ kind: 'kubernetes', subjectId: 'od-user-alice' });
  });
});
