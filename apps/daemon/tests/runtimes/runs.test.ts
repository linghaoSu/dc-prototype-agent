import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const platformMocks = vi.hoisted(() => ({
  listProcessSnapshots: vi.fn(),
  stopProcesses: vi.fn(),
  actualListProcessSnapshots: null as null | typeof import('@open-design/platform').listProcessSnapshots,
  actualStopProcesses: null as null | typeof import('@open-design/platform').stopProcesses,
}));

vi.mock('@open-design/platform', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@open-design/platform')>();
  platformMocks.actualListProcessSnapshots = actual.listProcessSnapshots;
  platformMocks.actualStopProcesses = actual.stopProcesses;
  platformMocks.listProcessSnapshots.mockImplementation(actual.listProcessSnapshots);
  platformMocks.stopProcesses.mockImplementation(actual.stopProcesses);
  return {
    ...actual,
    listProcessSnapshots: platformMocks.listProcessSnapshots,
    stopProcesses: platformMocks.stopProcesses,
  };
});

import { createChatRunService } from '../../src/runtimes/runs.js';

afterEach(() => {
  platformMocks.listProcessSnapshots.mockReset();
  platformMocks.stopProcesses.mockReset();
  platformMocks.listProcessSnapshots.mockImplementation(
    platformMocks.actualListProcessSnapshots as typeof import('@open-design/platform').listProcessSnapshots,
  );
  platformMocks.stopProcesses.mockImplementation(
    platformMocks.actualStopProcesses as typeof import('@open-design/platform').stopProcesses,
  );
});

describe('chat run service shutdown', () => {

  it('publishes the authoritative artifact count in status and terminal events', async () => {
    const runs = createRuns();
    const run = runs.create({ projectId: 'project-1', conversationId: 'conv-1' });

    run.artifactCount = 2;
    const wait = runs.wait(run);
    runs.finish(run, 'succeeded', 0, null);

    expect(runs.statusBody(run)).toMatchObject({ status: 'succeeded', artifactCount: 2 });
    expect(run.events.at(-1)).toMatchObject({
      event: 'end',
      data: { status: 'succeeded', artifactCount: 2 },
    });
    await expect(wait).resolves.toMatchObject({ status: 'succeeded', artifactCount: 2 });
  });

  it('publishes authoritative project-relative artifact paths in status and terminal events', async () => {
    const runs = createRuns();
    const run = runs.create({ projectId: 'project-1', conversationId: 'conv-1' });

    run.artifactCount = 2;
    run.artifactPaths = ['existing.png', 'renders/new.png'];
    const wait = runs.wait(run);
    runs.finish(run, 'succeeded', 0, null);

    expect(runs.statusBody(run)).toMatchObject({
      artifactPaths: ['existing.png', 'renders/new.png'],
    });
    expect(run.events.at(-1)).toMatchObject({
      event: 'end',
      data: { artifactPaths: ['existing.png', 'renders/new.png'] },
    });
    await expect(wait).resolves.toMatchObject({
      artifactPaths: ['existing.png', 'renders/new.png'],
    });
  });

  it('retains structured error details on failed run status bodies', async () => {
    const runs = createRuns();
    const run = runs.create({ projectId: 'project-1', conversationId: 'conv-1' });

    const wait = runs.wait(run);
    runs.emit(run, 'error', {
      message: 'Agent stalled without emitting any new output for 1s.',
      error: {
        code: 'AGENT_EXECUTION_FAILED',
        message: 'Agent stalled without emitting any new output for 1s.',
        retryable: true,
      },
    });
    runs.finish(run, 'failed', 1, null);

    expect(runs.statusBody(run)).toMatchObject({
      status: 'failed',
      errorCode: 'AGENT_EXECUTION_FAILED',
      error: 'Agent stalled without emitting any new output for 1s.',
    });
    await expect(wait).resolves.toMatchObject({
      status: 'failed',
      errorCode: 'AGENT_EXECUTION_FAILED',
      error: 'Agent stalled without emitting any new output for 1s.',
    });
  });



  it('ignores subsequent finish attempts after the run reaches a terminal state', async () => {
    const runs = createRuns();
    const run = runs.create({ projectId: 'project-1', conversationId: 'conv-1' });

    const wait = runs.wait(run);
    runs.finish(run, 'succeeded', 0, null);
    runs.finish(run, 'failed', 1, 'SIGTERM');

    expect(run.status).toBe('succeeded');
    expect(run.exitCode).toBe(0);
    expect(run.signal).toBeNull();
    expect(run.events.filter((event: { event: string }) => event.event === 'end')).toHaveLength(1);
    await expect(wait).resolves.toMatchObject({ status: 'succeeded', exitCode: 0, signal: null });
  });

  it('retains duplicate and late terminal claims while process-tree teardown is pending', async () => {
    const childPid = 40_500;
    const child = new FakeChildProcess({ closeOn: 'SIGTERM', pid: childPid });
    let releaseInitialSnapshots: (
      snapshots: Array<{ pid: number; ppid: number; command: string }>,
    ) => void = () => undefined;
    const initialSnapshots = new Promise<Array<{
      pid: number;
      ppid: number;
      command: string;
    }>>((resolve) => {
      releaseInitialSnapshots = resolve;
    });
    platformMocks.listProcessSnapshots
      .mockReturnValueOnce(initialSnapshots)
      .mockResolvedValueOnce([{ pid: childPid, ppid: 1, command: 'agent' }])
      .mockResolvedValueOnce([{ pid: process.pid, ppid: 1, command: 'vitest' }]);
    platformMocks.stopProcesses.mockResolvedValue({
      alreadyStopped: false,
      forcedPids: [],
      matchedPids: [childPid],
      remainingPids: [],
      stoppedPids: [childPid],
    });
    const runs = createRuns();
    const run = runs.create({ projectId: 'project-1', conversationId: 'conv-1' });
    run.status = 'running';

    const teardown = runs.terminateProcessTree(run, child, null);
    runs.finish(run, 'failed', 1, null);
    runs.finish(run, 'failed', 1, null);
    runs.finish(run, 'succeeded', 0, null);

    expect(run.status).toBe('running');
    releaseInitialSnapshots([{ pid: childPid, ppid: 1, command: 'agent' }]);
    await teardown;

    expect(runs.statusBody(run)).toMatchObject({
      status: 'failed',
      exitCode: 1,
      terminalLifecycle: {
        terminalIntegrity: 'late',
        duplicateTerminalCount: 1,
        lateTerminalCount: 1,
      },
    });
  });

  it('reports a daemon signal to a completed child that outlives the grace wait', async () => {
    const childPid = 40_600;
    const child = new FakeChildProcess({ closeOn: 'SIGTERM', pid: childPid });
    platformMocks.listProcessSnapshots.mockResolvedValue([{ pid: childPid, ppid: 1, command: 'acp-agent' }]);
    platformMocks.stopProcesses.mockImplementation(async (_pids, options) => {
      options?.onSignal?.(childPid, 'SIGTERM');
      child.exitCode = 1;
      child.emit('exit', 1, null);
      child.emit('close', 1, null);
      return { alreadyStopped: false, forcedPids: [], matchedPids: [childPid], remainingPids: [], stoppedPids: [childPid] };
    });
    const runs = createRuns();
    const run = runs.create({ projectId: 'project-1', conversationId: 'conv-1' });
    run.status = 'running';
    const onChildSignal = vi.fn();

    await runs.terminateProcessTree(run, child, null, { gracefulWaitMs: 20, onChildSignal });

    expect(onChildSignal).toHaveBeenCalledTimes(1);
    expect(platformMocks.stopProcesses).toHaveBeenCalledWith([childPid], expect.anything());
  });

  it('does not report a daemon signal when the child exits on its own during the grace wait', async () => {
    const childPid = 40_700;
    const child = new FakeChildProcess({ closeOn: 'SIGTERM', pid: childPid });
    platformMocks.listProcessSnapshots.mockResolvedValue([{ pid: childPid, ppid: 1, command: 'acp-agent' }]);
    platformMocks.stopProcesses.mockResolvedValue({
      alreadyStopped: true, forcedPids: [], matchedPids: [], remainingPids: [], stoppedPids: [],
    });
    const runs = createRuns();
    const run = runs.create({ projectId: 'project-1', conversationId: 'conv-1' });
    run.status = 'running';
    const onChildSignal = vi.fn();
    setTimeout(() => {
      child.exitCode = 1;
      child.emit('exit', 1, null);
      child.emit('close', 1, null);
    }, 5);

    await runs.terminateProcessTree(run, child, null, { gracefulWaitMs: 200, onChildSignal });

    expect(onChildSignal).not.toHaveBeenCalled();
  });

  it('reports a daemon signal on the pid-less path only while the child is alive', async () => {
    const runs = createRuns();
    const alive = new FakeChildProcess({ closeOn: 'SIGTERM' });
    const aliveRun = runs.create({ projectId: 'project-1', conversationId: 'conv-1' });
    const signalled = vi.fn();
    await runs.terminateProcessTree(aliveRun, alive, null, { gracefulWaitMs: 10, onChildSignal: signalled });
    expect(signalled).toHaveBeenCalledTimes(1);
    expect(alive.signals).toEqual(['SIGTERM']);

    const exiting = new FakeChildProcess({ closeOn: 'SIGTERM' });
    const exitingRun = runs.create({ projectId: 'project-1', conversationId: 'conv-2' });
    const notSignalled = vi.fn();
    setTimeout(() => {
      exiting.exitCode = 1;
      exiting.emit('exit', 1, null);
      exiting.emit('close', 1, null);
    }, 5);
    await runs.terminateProcessTree(exitingRun, exiting, null, { gracefulWaitMs: 200, onChildSignal: notSignalled });
    expect(notSignalled).not.toHaveBeenCalled();
    expect(exiting.signals).toEqual([]);
  });

  // A signal the daemon only attempted is not a daemon-caused exit: the child
  // may still die of its own failure afterwards, which must stay a failure.
  it('does not report a daemon signal when the Windows stop path fails to dispatch it', async () => {
    const childPid = 40_800;
    const child = new FakeChildProcess({ closeOn: 'SIGTERM', pid: childPid });
    platformMocks.listProcessSnapshots.mockResolvedValue([{ pid: childPid, ppid: 1, command: 'acp-agent' }]);
    platformMocks.stopProcesses.mockRejectedValue(Object.assign(new Error('operation not permitted'), { code: 'EPERM' }));
    const runs = createRuns();
    const run = runs.create({ projectId: 'project-1', conversationId: 'conv-1' });
    run.status = 'running';
    const onChildSignal = vi.fn();

    await runs.terminateProcessTree(run, child, null, { gracefulWaitMs: 10, onChildSignal });

    expect(onChildSignal).not.toHaveBeenCalled();
  });

  it('does not report a daemon signal when the child is gone before the Windows stop path signals it', async () => {
    const childPid = 40_900;
    const child = new FakeChildProcess({ closeOn: 'SIGTERM', pid: childPid });
    platformMocks.listProcessSnapshots.mockResolvedValue([{ pid: childPid, ppid: 1, command: 'acp-agent' }]);
    // process.kill hit ESRCH: nothing was delivered, so no dispatch is reported.
    platformMocks.stopProcesses.mockResolvedValue({
      alreadyStopped: false, forcedPids: [], matchedPids: [childPid], remainingPids: [], stoppedPids: [childPid],
    });
    const runs = createRuns();
    const run = runs.create({ projectId: 'project-1', conversationId: 'conv-1' });
    run.status = 'running';
    const onChildSignal = vi.fn();

    await runs.terminateProcessTree(run, child, null, { gracefulWaitMs: 10, onChildSignal });

    expect(onChildSignal).not.toHaveBeenCalled();
  });

  it('does not report a daemon signal when the pid-less kill is not delivered', async () => {
    const child = new FakeChildProcess({ closeOn: 'SIGKILL' });
    child.kill = (signal: string) => { child.signals.push(signal); return false; };
    const runs = createRuns();
    const run = runs.create({ projectId: 'project-1', conversationId: 'conv-1' });
    const onChildSignal = vi.fn();
    setTimeout(() => {
      child.exitCode = 1;
      child.emit('exit', 1, null);
      child.emit('close', 1, null);
    }, 40);

    await runs.terminateProcessTree(run, child, null, { gracefulWaitMs: 10, termGraceMs: 200, onChildSignal });

    expect(child.signals[0]).toBe('SIGTERM');
    expect(onChildSignal).not.toHaveBeenCalled();
  });

  it('filters active runs by conversation within the same project', () => {
    const runs = createRuns();
    const runA = runs.create({ projectId: 'project-1', conversationId: 'conv-a' });
    const runB = runs.create({ projectId: 'project-1', conversationId: 'conv-b' });
    runA.status = 'running';
    runB.status = 'running';

    expect(
      runs.list({ projectId: 'project-1', conversationId: 'conv-b', status: 'active' }),
    ).toEqual([runB]);
  });

  it('normalizes session mode and run context metadata at creation', () => {
    const runs = createRuns();
    const workspaceContext = {
      workspaceItems: [{ id: 'active-file:index.html', label: 'index.html', kind: 'file' }],
    };

    const valid = runs.create({ sessionMode: 'plan', context: workspaceContext });
    expect(valid.sessionMode).toBe('plan');
    expect(valid.context).toEqual(workspaceContext);

    const invalid = runs.create({ sessionMode: 'review', context: [] });
    expect(invalid.sessionMode).toBeNull();
    expect(invalid.context).toBeNull();
  });

  it('cancels a queued run immediately without waiting for child process shutdown', async () => {
    const runs = createRuns();
    const run = runs.create({ projectId: 'project-1', conversationId: 'conv-queued' });

    const wait = runs.wait(run);
    await runs.cancel(run, 'user_stop');

    expect(run.status).toBe('canceled');
    expect(run.cancelRequested).toBe(true);
    expect(runs.statusBody(run).cancelOrigin).toBe('user_stop');
    expect(run.signal).toBe('SIGTERM');
    expect(run.events.at(-1)).toMatchObject({
      event: 'end',
      data: { status: 'canceled', signal: 'SIGTERM' },
    });
    await expect(wait).resolves.toMatchObject({
      status: 'canceled',
      signal: 'SIGTERM',
    });
  });

  describe('cancel kill fallback', () => {
    afterEach(() => {
      vi.useRealTimers();
      vi.unstubAllEnvs();
    });

    it('sends SIGTERM immediately and escalates to SIGKILL after the cancel grace window', async () => {
      vi.useFakeTimers();
      vi.stubEnv('OD_CHAT_RUN_CANCEL_GRACE_MS', '25');
      const runs = createRuns();
      const child = new FakeChildProcess({ closeOn: 'SIGKILL' });
      const run = runs.create();
      run.status = 'running';
      (run as any).child = child;

      const cancelPromise = runs.cancel(run);

      expect(run.cancelRequested).toBe(true);
      expect(child.signals).toEqual(['SIGTERM']);

      await vi.advanceTimersByTimeAsync(24);
      expect(child.signals).toEqual(['SIGTERM']);

      await vi.advanceTimersByTimeAsync(1);
      expect(child.signals).toEqual(['SIGTERM', 'SIGKILL']);
      await cancelPromise;
      expect(run.status).toBe('canceled');
      expect(run.signal).toBe('SIGKILL');
    });

    it('closes child stdin before signaling a canceled run', async () => {
      const runs = createRuns();
      const child = new FakeChildProcess({ closeOn: 'SIGTERM' });
      const run = runs.create();
      run.status = 'running';
      run.stdinOpen = true;
      (run as any).child = child;

      await runs.cancel(run);

      expect(child.stdin.end).toHaveBeenCalledTimes(1);
      expect(run.stdinOpen).toBe(false);
      expect(child.lifecycle.slice(0, 2)).toEqual(['stdin.end', 'SIGTERM']);
      expect(child.signals).toEqual(['SIGTERM']);
    });

    it('uses ACP abort before falling back to process signals', async () => {
      vi.useFakeTimers();
      vi.stubEnv('PI_ABORT_GRACE_MS', '30');
      const runs = createRuns();
      const child = new FakeChildProcess({ closeOn: 'SIGKILL' });
      const order: string[] = [];
      const originalKill = child.kill.bind(child);
      vi.spyOn(child, 'kill').mockImplementation((signal: string) => {
        order.push(signal);
        return originalKill(signal);
      });
      const run = runs.create();
      run.status = 'running';
      run.stdinOpen = true;
      (run as any).child = child;
      (run as any).acpSession = {
        abort: vi.fn(() => {
          order.push('abort');
          expect(child.stdin.end).not.toHaveBeenCalled();
          expect(run.stdinOpen).toBe(true);
        }),
      };

      const cancelPromise = runs.cancel(run);

      expect((run as any).acpSession.abort).toHaveBeenCalledTimes(1);
      expect(order).toEqual(['abort']);
      expect(child.stdin.end).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(30);
      expect(order).toEqual(['abort', 'SIGTERM']);
      expect(child.stdin.end).toHaveBeenCalledTimes(1);
      expect(run.stdinOpen).toBe(false);

      await vi.advanceTimersByTimeAsync(30);
      expect(order).toEqual(['abort', 'SIGTERM', 'SIGKILL']);
      await cancelPromise;
      expect(run.status).toBe('canceled');
      expect(run.signal).toBe('SIGKILL');
    });

    it('includes descendants created during ACP abort grace in no-pgid teardown', async () => {
      vi.useFakeTimers();
      vi.stubEnv('PI_ABORT_GRACE_MS', '30');
      const childPid = 41_000;
      const descendantPid = 41_001;
      const child = new FakeChildProcess({ closeOn: 'SIGKILL', pid: childPid });
      platformMocks.listProcessSnapshots
        .mockResolvedValueOnce([{ pid: childPid, ppid: 1, command: 'wrapper' }])
        .mockResolvedValueOnce([
          { pid: childPid, ppid: 1, command: 'wrapper' },
          { pid: descendantPid, ppid: childPid, command: 'late descendant' },
        ])
        .mockResolvedValueOnce([{ pid: process.pid, ppid: 1, command: 'vitest' }]);
      platformMocks.stopProcesses.mockResolvedValue({
        alreadyStopped: false,
        forcedPids: [childPid, descendantPid],
        matchedPids: [childPid, descendantPid],
        remainingPids: [],
        stoppedPids: [childPid, descendantPid],
      });
      const runs = createRuns();
      const run = runs.create() as any;
      run.status = 'running';
      run.child = child;
      run.acpSession = { abort: vi.fn() };

      const cancelPromise = runs.cancel(run);
      await vi.advanceTimersByTimeAsync(30);
      await cancelPromise;

      expect(platformMocks.stopProcesses).toHaveBeenCalledWith(
        [descendantPid, childPid],
        { termGraceMs: 30, killGraceMs: 500, onSignal: expect.any(Function) },
      );
      expect(run.events).not.toContainEqual(expect.objectContaining({
        event: 'diagnostic',
        data: expect.objectContaining({ type: 'termination_failed' }),
      }));
    });

    it('records termination_failed when no-pgid process enumeration is unverifiable', async () => {
      const childPid = 42_000;
      const child = new FakeChildProcess({ closeOn: 'SIGTERM', pid: childPid });
      platformMocks.listProcessSnapshots.mockResolvedValue([]);
      platformMocks.stopProcesses.mockResolvedValue({
        alreadyStopped: false,
        forcedPids: [],
        matchedPids: [childPid],
        remainingPids: [],
        stoppedPids: [childPid],
      });
      const runs = createRuns();
      const run = runs.create() as any;
      run.status = 'running';
      run.child = child;

      await runs.cancel(run);

      expect(run.events).toContainEqual(expect.objectContaining({
        event: 'diagnostic',
        data: expect.objectContaining({
          type: 'termination_failed',
          reason: 'run_cancel',
          child_pid: childPid,
        }),
      }));
      expect(run.events.at(-1)).toMatchObject({ event: 'end', data: { status: 'canceled' } });
    });

    it('waits for a real process group to exit before returning canceled status', async () => {
      if (process.platform === 'win32') return;
      vi.stubEnv('OD_CHAT_RUN_CANCEL_GRACE_MS', '25');
      vi.stubEnv('OD_CHAT_RUN_CANCEL_FORCE_WAIT_MS', '250');
      const script = [
        "const { spawn } = require('node:child_process');",
        "process.on('SIGTERM', () => {});",
        "const child = spawn(process.execPath, ['-e', \"process.on('SIGTERM',()=>{}); setInterval(()=>{}, 1000);\"], { stdio: 'ignore' });",
        "process.stdout.write(JSON.stringify({ pid: process.pid, childPid: child.pid }) + '\\n');",
        "setInterval(() => {}, 1000);",
      ].join('\n');
      const child = spawn(process.execPath, ['-e', script], {
        detached: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      try {
        const line = await readOneLine(child.stdout);
        const payload = JSON.parse(line) as { childPid: number };
        const runs = createRuns();
        const run = runs.create();
        run.status = 'running';
        (run as any).child = child;
        (run as any).childPid = child.pid;
        (run as any).processGroupId = child.pid;

        const status = await runs.cancel(run);

        expect(status.status).toBe('canceled');
        expect(status.childPid).toBe(child.pid);
        expect(status.processGroupId).toBe(child.pid);
        expect(status.childExited).toBe(true);
        expect(status.signal).toBe('SIGKILL');
        await expectPidGone(payload.childPid);
      } finally {
        try {
          if (typeof child.pid === 'number') process.kill(-child.pid, 'SIGKILL');
        } catch {
          // already gone
        }
      }
    });
  });



  it('stores effective media execution policy on run status bodies', () => {
    const runs = createRuns();
    const defaultRun = runs.create({ projectId: 'project-1', conversationId: 'conv-a' });
    const scopedRun = runs.create({
      projectId: 'project-1',
      conversationId: 'conv-b',
      mediaExecution: { mode: 'enabled', allowedSurfaces: ['image'] },
    });

    expect(runs.statusBody(defaultRun)).toMatchObject({
      mediaExecution: { mode: 'enabled' },
    });
    expect(runs.statusBody(scopedRun)).toMatchObject({
      mediaExecution: { mode: 'enabled', allowedSurfaces: ['image'] },
    });
  });

  it('stores Browser Use availability on run status bodies', () => {
    const runs = createRuns();
    const run = runs.create({
      projectId: 'project-1',
      conversationId: 'conv-a',
      browserUse: {
        requested: true,
        available: false,
        reason: 'no-matching-browser-backend',
        diagnostics: {
          registryPath: '/tmp/codex-browser-use',
          registryExists: false,
          socketCount: 0,
          candidateCount: 0,
          staleCount: 0,
          currentSessionIdPresent: null,
          probeFailureCategory: 'registry-missing',
          staleThresholdMs: 600_000,
        },
      },
    });

    expect(runs.statusBody(run)).toMatchObject({
      browserUse: {
        requested: true,
        available: false,
        reason: 'no-matching-browser-backend',
        diagnostics: {
          registryPath: '/tmp/codex-browser-use',
          probeFailureCategory: 'registry-missing',
        },
      },
    });
  });

  it('stores native session recovery metadata on run status bodies', () => {
    const runs = createRuns();
    const run = runs.create({ projectId: 'project-1', conversationId: 'conv-a' });
    (run as any).nativeSessionRecovery = {
      agentId: 'codex',
      state: 'captured_not_resumed',
      acquisition: 'stream-captured',
      continuation: 'native-resume-by-id',
      handle: {
        present: true,
        kind: 'cli-thread-id',
        display: null,
        sha256: 'a'.repeat(64),
        redacted: true,
      },
      guardReason: null,
      fallbackReason: null,
      updatedAt: 123,
    };

    expect(runs.statusBody(run)).toMatchObject({
      nativeSessionRecovery: {
        agentId: 'codex',
        state: 'captured_not_resumed',
        handle: {
          display: null,
          sha256: 'a'.repeat(64),
          redacted: true,
        },
      },
    });
  });

  it('summarizes OD-owned project storage on run status bodies', () => {
    const runs = createRuns();
    const run = runs.create({ projectId: 'project-1', conversationId: 'conv-a' });

    expect(runs.statusBody(run).workspace).toEqual({
      storage: {
        kind: 'od-owned',
        baseDir: null,
      },
      provenance: null,
    });
  });

  it('summarizes user-local folder provenance on run status bodies', () => {
    const runs = createRuns();
    const run = runs.create({
      projectId: 'project-1',
      conversationId: 'conv-a',
      projectMetadata: {
        importedFrom: 'folder',
        baseDir: '/Users/alice/site',
      },
    });

    expect(runs.statusBody(run).workspace).toEqual({
      storage: {
        kind: 'folder-backed',
        baseDir: '/Users/alice/site',
      },
      provenance: {
        kind: 'user-local',
        writeback: 'in-place',
      },
    });
  });

  it('recomputes workspace from updated project metadata on status bodies', () => {
    const runs = createRuns();
    const run = runs.create({
      projectId: 'routine-pending-project',
      conversationId: 'routine-pending-conversation',
    });

    expect(runs.statusBody(run).workspace).toEqual({
      storage: {
        kind: 'od-owned',
        baseDir: null,
      },
      provenance: null,
    });

    run.projectId = 'real-project';
    run.projectMetadata = {
      importedFrom: 'folder',
      baseDir: '/Users/alice/reused-project',
    };

    expect(runs.statusBody(run).workspace).toEqual({
      storage: {
        kind: 'folder-backed',
        baseDir: '/Users/alice/reused-project',
      },
      provenance: {
        kind: 'user-local',
        writeback: 'in-place',
      },
    });
  });

  it('summarizes orchestrator scratch workspace provenance on run status bodies', () => {
    const runs = createRuns();
    const run = runs.create({
      projectId: 'project-1',
      conversationId: 'conv-a',
      projectMetadata: {
        importedFrom: 'folder',
        baseDir: '/tmp/od-scratch',
        orchestratorWorkspace: {
          kind: 'scratch',
          sourceLabel: 'checkout:main',
          sourceRef: 'main@abc123',
          baseRevision: 'abc123',
          writeback: 'external',
        },
      },
    });

    expect(runs.statusBody(run).workspace).toEqual({
      storage: {
        kind: 'folder-backed',
        baseDir: '/tmp/od-scratch',
      },
      provenance: {
        kind: 'orchestrator-scratch',
        sourceLabel: 'checkout:main',
        sourceRef: 'main@abc123',
        baseRevision: 'abc123',
        writeback: 'external',
      },
    });
  });

  it('neither stores nor reports a run-scoped tool bundle (external MCP servers were removed)', () => {
    const runs = createRuns();
    const run = runs.create({
      projectId: 'project-1',
      conversationId: 'conv-a',
      toolBundle: {
        mcpServers: [{ id: 'run-tools', transport: 'stdio', command: 'node', env: { API_TOKEN: 'secret' } }],
      },
    }) as any;

    expect(run.toolBundle).toBeUndefined();
    const status = runs.statusBody(run);
    expect(status).not.toHaveProperty('toolBundle');
    expect(JSON.stringify(status)).not.toContain('secret');
  });

  it('cancels active runs and terminates their child process during daemon shutdown', async () => {
    const runs = createRuns();
    const child = new FakeChildProcess({ closeOn: 'SIGTERM' });
    const run = runs.create({ projectId: 'project-1', conversationId: 'conv-1' });
    run.status = 'running';
    (run as any).child = child;

    const wait = runs.wait(run);
    await runs.shutdownActive({ graceMs: 10 });

    expect(child.signals).toEqual(['SIGTERM']);
    expect(run.status).toBe('canceled');
    expect(run.cancelRequested).toBe(true);
    expect(runs.statusBody(run).cancelOrigin).toBe('daemon_shutdown');
    expect(run.signal).toBe('SIGTERM');
    await expect(wait).resolves.toMatchObject({ status: 'canceled', signal: 'SIGTERM' });
    expect(run.events.at(-1)).toMatchObject({
      event: 'end',
      data: { status: 'canceled', signal: 'SIGTERM' },
    });
  });

  it('runs durable terminal convergence before shutdown publishes the physical end event', async () => {
    const observed: string[] = [];
    const runs = createChatRunService({
      createSseResponse: () => ({ send: vi.fn(() => true), end: vi.fn(), cleanup: vi.fn() }),
      createSseErrorPayload: (code: string, message: string) => ({ error: { code, message } }),
      shutdownGraceMs: 10,
      ttlMs: 60_000,
      beforeFinish: ((run: any, status: string, _code: unknown, _signal: unknown, terminalAt: number) => {
        observed.push(`before:${status}:${run.status}`);
        observed.push(`terminal:${terminalAt}`);
        run.strategyTask = { outcome: 'canceled', terminal: true };
      }) as unknown as null,
    });
    const run = runs.create() as any;
    run.status = 'running';

    await runs.shutdownActive({ graceMs: 10 });

    expect(observed).toEqual([
      'before:canceled:running',
      `terminal:${run.terminalAt}`,
    ]);
    expect(run.events.at(-1)).toMatchObject({
      event: 'end',
      data: {
        status: 'canceled',
        strategyTask: { outcome: 'canceled', terminal: true },
      },
    });
  });

  it('escalates to SIGKILL when a child ignores the shutdown SIGTERM grace window', async () => {
    const runs = createRuns();
    const child = new FakeChildProcess({ closeOn: 'SIGKILL' });
    const run = runs.create();
    run.status = 'running';
    (run as any).child = child;

    await runs.shutdownActive({ graceMs: 1 });

    expect(child.signals).toEqual(['SIGTERM', 'SIGKILL']);
    expect(run.status).toBe('canceled');
  });

  it('uses adapter abort before process signals for ACP-style runs', async () => {
    const runs = createRuns();
    const child = new FakeChildProcess({ closeOn: 'SIGTERM' });
    const run = runs.create();
    run.status = 'running';
    run.stdinOpen = true;
    (run as any).child = child;
    (run as any).acpSession = {
      abort: vi.fn(() => {
        expect(child.stdin.end).not.toHaveBeenCalled();
        expect(run.stdinOpen).toBe(true);
      }),
    };

    await runs.shutdownActive({ graceMs: 10 });

    expect((run as any).acpSession.abort).toHaveBeenCalledTimes(1);
    expect(child.lifecycle.slice(0, 2)).toEqual(['stdin.end', 'SIGTERM']);
    expect(child.signals).toEqual(['SIGTERM']);
    expect(run.status).toBe('canceled');
  });

  it('closes child stdin for active runs during shutdown before signaling them', async () => {
    const runs = createRuns();
    const child = new FakeChildProcess({ closeOn: 'SIGTERM' });
    const run = runs.create();
    run.status = 'running';
    run.stdinOpen = true;
    (run as any).child = child;

    await runs.shutdownActive({ graceMs: 10 });

    expect(child.stdin.end).toHaveBeenCalledTimes(1);
    expect(run.stdinOpen).toBe(false);
    expect(child.lifecycle.slice(0, 2)).toEqual(['stdin.end', 'SIGTERM']);
    expect(child.signals).toEqual(['SIGTERM']);
  });
});

describe('chat run service stream replay', () => {
  it('always replays the final event when a reattaching client cursor is at the end of a terminal run', () => {
    const sendCalls: Array<{ event: string; data: unknown; id: number }> = [];
    const endCalls: number[] = [];
    const runs = createChatRunService({
      createSseResponse: () => ({
        send: vi.fn((event: string, data: unknown, id: number) => {
          sendCalls.push({ event, data, id });
          return true;
        }),
        end: vi.fn(() => endCalls.push(1)),
        cleanup: vi.fn(),
      }),
      createSseErrorPayload: (code: string, message: string) => ({ error: { code, message } }),
      shutdownGraceMs: 10,
      ttlMs: 60_000,
    });

    const run = runs.create({ projectId: 'p', conversationId: 'c' }) as any;
    runs.emit(run, 'stdout', { text: 'hello' });
    runs.finish(run, 'succeeded', 0, null);

    const finalEventId = run.events.at(-1).id;
    const fakeReq = {
      get: () => null,
      query: { after: String(finalEventId) },
    } as never;
    const fakeRes = { on: () => {} } as never;

    sendCalls.length = 0;
    runs.stream(run, fakeReq, fakeRes);

    expect(sendCalls.length).toBeGreaterThanOrEqual(1);
    expect(sendCalls.at(-1)?.event).toBe('end');
    expect(endCalls.length).toBe(1);
  });

  it('does not duplicate events when the cursor sits before the final event', () => {
    const sendCalls: Array<{ event: string; data: unknown; id: number }> = [];
    const runs = createChatRunService({
      createSseResponse: () => ({
        send: vi.fn((event: string, data: unknown, id: number) => {
          sendCalls.push({ event, data, id });
          return true;
        }),
        end: vi.fn(),
        cleanup: vi.fn(),
      }),
      createSseErrorPayload: (code: string, message: string) => ({ error: { code, message } }),
      shutdownGraceMs: 10,
      ttlMs: 60_000,
    });

    const run = runs.create() as any;
    runs.emit(run, 'stdout', { text: 'a' });
    runs.emit(run, 'stdout', { text: 'b' });
    runs.finish(run, 'succeeded', 0, null);

    const cursor = run.events[0].id;
    runs.stream(
      run,
      { get: () => null, query: { after: String(cursor) } } as never,
      { on: () => {} } as never,
    );

    expect(sendCalls.map((c) => c.id)).toEqual(
      run.events.filter((e: { id: number }) => e.id > cursor).map((e: { id: number }) => e.id),
    );
  });
});

function createRuns() {
  return createChatRunService({
    createSseResponse: () => ({
      send: vi.fn(() => true),
      end: vi.fn(),
      cleanup: vi.fn(),
    }),
    createSseErrorPayload: (code: string, message: string) => ({ error: { code, message } }),
    shutdownGraceMs: 10,
    ttlMs: 60_000,
  });
}

function readOneLine(stream: NodeJS.ReadableStream | null): Promise<string> {
  if (!stream) return Promise.reject(new Error('missing stdout'));
  return new Promise((resolve, reject) => {
    let buffer = '';
    const timeout = setTimeout(() => reject(new Error('timed out waiting for child readiness')), 1000);
    stream.setEncoding('utf8');
    stream.on('data', (chunk) => {
      buffer += String(chunk);
      const newline = buffer.indexOf('\n');
      if (newline >= 0) {
        clearTimeout(timeout);
        resolve(buffer.slice(0, newline));
      }
    });
    stream.on('error', reject);
  });
}

async function expectPidGone(pid: number): Promise<void> {
  for (let i = 0; i < 20; i++) {
    try {
      process.kill(pid, 0);
    } catch {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`expected pid ${pid} to be gone`);
}

class FakeChildProcess extends EventEmitter {
  pid: number | undefined;
  exitCode: number | null = null;
  signalCode: string | null = null;
  killed = false;
  signals: string[] = [];
  lifecycle: string[] = [];
  stdin = {
    destroyed: false,
    end: vi.fn(() => {
      this.lifecycle.push('stdin.end');
      this.stdin.destroyed = true;
    }),
  };

  constructor(private readonly options: { closeOn: 'SIGTERM' | 'SIGKILL'; pid?: number }) {
    super();
    this.pid = options.pid;
  }

  kill(signal: string): boolean {
    this.killed = true;
    this.signals.push(signal);
    this.lifecycle.push(signal);
    if (signal === this.options.closeOn) {
      this.signalCode = signal;
      queueMicrotask(() => {
        this.emit('exit', null, signal);
        this.emit('close', null, signal);
      });
    }
    return true;
  }
}

// Persist every SSE event the daemon emits to a per-run JSONL file at
// <runsLogDir>/<runId>/events.jsonl. The path is surfaced on statusBody
// as `eventsLogPath`, which is what the MCP `get_run` tool returns to
// the external coding agent — so Codex / Cursor / Zed can `tail` the
// file in their own shell during a long-running OD generation, instead
// of cancelling the run because polling shows nothing changing.
describe('run event log persistence', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'od-runs-log-test-'));
  });
  afterEach(() => {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* best-effort */ }
  });

  function createRunsWithLog(runsLogDir: string | null) {
    return createChatRunService({
      createSseResponse: () => ({ send: vi.fn(() => true), end: vi.fn(), cleanup: vi.fn() }),
      createSseErrorPayload: (code: string, message: string) => ({ error: { code, message } }),
      shutdownGraceMs: 10,
      ttlMs: 60_000,
      // runs.ts is `// @ts-nocheck`, so the inferred type for the
      // `runsLogDir = null` default narrows to literal `null` from the
      // outside; cast to bypass and pass the real string. Production
      // callers (server.ts) use a string path directly.
      runsLogDir: runsLogDir as unknown as null,
    });
  }

  it('writes each emitted event as a JSONL line under runsLogDir/<runId>/events.jsonl', async () => {
    const runs = createRunsWithLog(tmpDir);
    const run = runs.create({ projectId: 'p1' });

    runs.emit(run, 'agent', { type: 'text_delta', delta: 'hello' });
    runs.emit(run, 'agent', { type: 'text_delta', delta: ' world' });
    runs.finish(run, 'succeeded', 0, null);

    // Wait for the write stream to fully flush to disk. The stream is
    // buffered through libuv; .end() is async and only resolves once
    // the kernel has accepted everything. Poll for the expected line
    // count with a short cap to keep the test snappy.
    const logPath = path.join(tmpDir, run.id, 'events.jsonl');
    let lines: string[] = [];
    for (let i = 0; i < 50; i++) {
      if (fs.existsSync(logPath)) {
        const text = fs.readFileSync(logPath, 'utf8').trim();
        lines = text ? text.split('\n') : [];
        if (lines.length >= 3) break;
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    expect(fs.existsSync(logPath)).toBe(true);
    expect(lines.length).toBe(3); // 2 agent + 1 end
    const parsed = lines.map((l) => JSON.parse(l));
    expect(parsed[0]).toMatchObject({ event: 'agent', data: { type: 'text_delta', delta: 'hello' } });
    expect(parsed[1]).toMatchObject({ event: 'agent', data: { type: 'text_delta', delta: ' world' } });
    expect(parsed[2]).toMatchObject({ event: 'end', data: { status: 'succeeded' } });
  });

  it('persists syntax evidence and emits it alongside the terminal failure verdict', () => {
    const runs = createRunsWithLog(tmpDir);
    const run = runs.create({ projectId: 'p1', conversationId: 'c1' }) as any;
    run.deliverableSyntaxRepair = {
      schema: 'open-design.deliverable-syntax-repair/v1',
      attempt: 1,
      maxAttempts: 3,
      checker: 'web-syntax@1',
      candidateHash: 'sha256:failed',
    };
    run.deliverableSyntaxValidation = {
      schema: 'open-design.deliverable-syntax-tool/v1',
      status: 'repairable',
      checkedAt: 1_725_000_000_000,
    };
    runs.persistState(run);

    const statePath = path.join(tmpDir, run.id, 'state.json');
    expect(JSON.parse(fs.readFileSync(statePath, 'utf8'))).toMatchObject({
      deliverableSyntaxRepair: { attempt: 1, maxAttempts: 3 },
      deliverableSyntaxValidation: { status: 'repairable' },
    });
    expect(runs.statusBody(run)).toMatchObject({
      deliverableSyntaxRepair: { attempt: 1, maxAttempts: 3 },
      deliverableSyntaxValidation: { status: 'repairable' },
    });
    run.failureAction = 'none';
    run.retryable = false;
    runs.finish(run, 'failed', 1, null);
    expect(run.events.at(-1)).toMatchObject({
      event: 'end',
      data: {
        status: 'failed',
        failureAction: 'none',
        retryable: false,
        deliverableSyntaxRepair: { attempt: 1, maxAttempts: 3 },
        deliverableSyntaxValidation: { status: 'repairable' },
      },
    });
  });

  it('persists a restart-safe terminal state and telemetry checkpoints', () => {
    const runs = createRunsWithLog(tmpDir);
    const run = runs.create({
      projectId: 'p1',
      conversationId: 'c1',
      assistantMessageId: 'm1',
      agentId: 'claude',
      workspaceScope: {
        schemaVersion: 1,
        projectId: 'p1',
        workspaceId: 'workspace-a',
        workspaceMemberId: 'member-a',
        source: 'persisted_project_binding',
      },
    });
    const statePath = path.join(tmpDir, run.id, 'state.json');

    expect(JSON.parse(fs.readFileSync(statePath, 'utf8'))).toMatchObject({
      schemaVersion: 1,
      id: run.id,
      status: 'queued',
      assistantMessageId: 'm1',
      workspaceScope: {
        schemaVersion: 1,
        projectId: 'p1',
        workspaceId: 'workspace-a',
        workspaceMemberId: 'member-a',
        source: 'persisted_project_binding',
      },
    });

    runs.setAnalyticsRecovery(run, {
      context: {
        deviceId: 'device-1',
        sessionId: 'session-1',
        clientType: 'desktop',
        locale: 'zh-CN',
      },
      properties: {
        page_name: 'chat_panel',
        area: 'chat_panel',
        project_id: 'p1',
        conversation_id: 'c1',
        run_id: run.id,
      },
      insertId: 'run-created-1',
    });
    run.status = 'running';
    runs.emit(run, 'start', { status: 'running' });
    runs.finish(run, 'failed', 1, null);
    runs.markAnalyticsCompleted(run);
    runs.beginTelemetryDelivery(run);
    runs.recordTelemetryDeliveryAttempt(run);
    runs.recordTelemetryDeliveryAttempt(run);
    runs.finalizeTelemetryDelivery(run, {
      langfuse_expected: true,
      langfuse_delivery_status: 'failed',
      langfuse_drop_reason: 'network_error',
      langfuse_attempt_count: 2,
    });

    const failedDeliveryState = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    expect(failedDeliveryState).toMatchObject({
      status: 'failed',
      exitCode: 1,
      analyticsRecovery: {
        insertId: 'run-created-1',
        completedAt: expect.any(Number),
      },
      telemetryDelivery: {
        version: 1,
        idempotencyKey: expect.stringMatching(/^od-run-telemetry-v1-[a-f0-9]{64}$/u),
        status: 'failed',
        attemptCount: 2,
        crashWindow: false,
        dropReason: 'network_error',
      },
    });
    expect(failedDeliveryState).not.toHaveProperty('langfuseCompletedAt');
    expect(failedDeliveryState.telemetryDelivery).not.toHaveProperty('finalizedAt');
  });

  // OPEND-2629: `GET /api/runs?projectId` is what the Home entry rail folds
  // into one status per project. After a restart nothing is in memory, so the
  // project-scoped list has to be rebuilt from durable history — every
  // persisted run of the queried project, and only that project's runs.
  describe('project-scoped list after restart', () => {
    it('lists every persisted run of the project without loading other projects', () => {
      const before = createRunsWithLog(tmpDir);
      const failed = before.create({ projectId: 'p1', conversationId: 'c1' });
      before.finish(failed, 'failed', 1, null);
      const succeeded = before.create({ projectId: 'p1', conversationId: 'c1' });
      before.finish(succeeded, 'succeeded', 0, null);
      const other = before.create({ projectId: 'p2', conversationId: 'c2' });
      before.finish(other, 'succeeded', 0, null);

      const restarted = createRunsWithLog(tmpDir);
      const listed = restarted.list({ projectId: 'p1' });
      expect(listed.map((run) => run.id).sort()).toEqual([failed.id, succeeded.id].sort());
      expect(listed.map((run) => run.status).sort()).toEqual(['failed', 'succeeded']);
      expect(listed.every((run) => run.projectId === 'p1')).toBe(true);

      // Hydration is scoped to the queried project: p2 stays on disk until
      // something asks for it, so a project-scoped list never loads the
      // whole run history.
      expect(restarted.list().map((run) => run.id)).not.toContain(other.id);
      expect(restarted.get(other.id)).toMatchObject({ id: other.id, projectId: 'p2' });
    });

    it('applies conversation and status filters on top of the hydrated project history', () => {
      const before = createRunsWithLog(tmpDir);
      const failed = before.create({ projectId: 'p1', conversationId: 'c1' });
      before.finish(failed, 'failed', 1, null);
      const succeeded = before.create({ projectId: 'p1', conversationId: 'c2' });
      before.finish(succeeded, 'succeeded', 0, null);

      const restarted = createRunsWithLog(tmpDir);
      expect(
        restarted.list({ projectId: 'p1', status: 'succeeded' }).map((run) => run.id),
      ).toEqual([succeeded.id]);
      expect(
        restarted.list({ projectId: 'p1', conversationId: 'c1' }).map((run) => run.id),
      ).toEqual([failed.id]);
      expect(restarted.list({ projectId: 'p1', status: 'active' })).toEqual([]);
    });

    it('lists runs created after the restart alongside hydrated history and forgets dropped runs', () => {
      const before = createRunsWithLog(tmpDir);
      const persisted = before.create({ projectId: 'p1', conversationId: 'c1' });
      before.finish(persisted, 'succeeded', 0, null);

      const restarted = createRunsWithLog(tmpDir);
      const fresh = restarted.create({ projectId: 'p1', conversationId: 'c1' });
      restarted.finish(fresh, 'succeeded', 0, null);
      const dropped = restarted.create({ projectId: 'p1', conversationId: 'c1' });
      restarted.drop(dropped);

      expect(restarted.list({ projectId: 'p1' }).map((run) => run.id).sort()).toEqual(
        [persisted.id, fresh.id].sort(),
      );
    });

    it('re-lists a terminal run the in-memory TTL already evicted', () => {
      vi.useFakeTimers();
      try {
        const runs = createRunsWithLog(tmpDir);
        const run = runs.create({ projectId: 'p1', conversationId: 'c1' });
        runs.finish(run, 'succeeded', 0, null);
        vi.advanceTimersByTime(60_001);
        // The unscoped list is a view of what is in memory and still forgets
        // the run after the TTL; the project-scoped list is the durable one.
        expect(runs.list().map((entry) => entry.id)).not.toContain(run.id);
        expect(runs.list({ projectId: 'p1' }).map((entry) => entry.id)).toEqual([run.id]);
      } finally {
        vi.useRealTimers();
      }
    });
  });

  it('retains the cancellation cause when hydrating durable status after restart', async () => {
    const beforeRestart = createRunsWithLog(tmpDir);
    const canceled = beforeRestart.create({ projectId: 'p1' });
    await beforeRestart.cancel(canceled, 'user_stop');

    const afterRestart = createRunsWithLog(tmpDir);
    const hydrated = afterRestart.get(canceled.id);

    expect(hydrated).not.toBeNull();
    expect(afterRestart.statusBody(hydrated)).toMatchObject({
      id: canceled.id,
      status: 'canceled',
      cancelOrigin: 'user_stop',
    });
  });

  it('exposes eventsLogPath on statusBody when runsLogDir is configured', () => {
    const runs = createRunsWithLog(tmpDir);
    const run = runs.create({ projectId: 'p1' });

    const body = runs.statusBody(run);
    expect(body.eventsLogPath).toBe(path.join(tmpDir, run.id, 'events.jsonl'));
  });

  it('reports eventsLogPath: null when runsLogDir is not configured (back-compat)', () => {
    const runs = createRunsWithLog(null);
    const run = runs.create({ projectId: 'p1' });

    const body = runs.statusBody(run);
    expect(body.eventsLogPath).toBeNull();
  });

  it('does not touch the filesystem when runsLogDir is not configured', () => {
    const runs = createRunsWithLog(null);
    const run = runs.create({ projectId: 'p1' });
    runs.emit(run, 'agent', { type: 'text_delta', delta: 'x' });
    runs.finish(run, 'succeeded', 0, null);

    // The tmpDir we'd otherwise have written under stays empty
    // because we configured runsLogDir=null.
    expect(fs.readdirSync(tmpDir)).toEqual([]);
  });

  it('does not re-open the event log stream for events emitted after the run finished (FD-leak guard)', () => {
    // finish() closes the per-run events.jsonl write stream and nulls it. The
    // stream is opened lazily on emit, so an event emitted AFTER finish (a late
    // async child-close diagnostic, a trailing tool callback, telemetry) would
    // re-open a NEW write stream that finish() — guarded against re-running on a
    // terminal run — never closes. Each such late emit then leaks one file
    // descriptor; over a long-lived daemon this exhausts the fd table and
    // posix_spawn starts returning EBADF (#3408 P1, distinct from the stdio
    // leak fixed in #4163).
    const runs = createRunsWithLog(tmpDir);
    const run = runs.create({ projectId: 'p1' });

    runs.emit(run, 'agent', { type: 'text_delta', delta: 'hi' }); // opens the stream
    runs.finish(run, 'succeeded', 0, null); // closes + nulls the stream
    expect(run.eventsLogStream).toBeNull();

    // A late event must NOT lazily re-open a stream that will never be closed.
    runs.emit(run, 'diagnostic', { type: 'runtime_close' });
    expect(run.eventsLogStream).toBeNull();
  });

  it("still writes finish()'s own end event for a run that finished with no prior events", async () => {
    // Regression for the FD-leak guard: finish() sets status terminal before
    // emitting `end`, so the guard must NOT block that in-progress emit — a
    // no-output failure / queued-run cancellation, where `end` is the only
    // event, must still leave a forensic events.jsonl on disk.
    const runs = createRunsWithLog(tmpDir);
    const run = runs.create({ projectId: 'p1' });

    runs.finish(run, 'canceled', null, 'SIGTERM'); // no prior emit; end is the only event

    const logPath = path.join(tmpDir, run.id, 'events.jsonl');
    let lines: string[] = [];
    for (let i = 0; i < 50; i++) {
      if (fs.existsSync(logPath)) {
        const text = fs.readFileSync(logPath, 'utf8').trim();
        lines = text ? text.split('\n') : [];
        if (lines.length >= 1) break;
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    expect(fs.existsSync(logPath)).toBe(true);
    expect(lines.length).toBe(1);
    expect(JSON.parse(lines[0] ?? '')).toMatchObject({ event: 'end', data: { status: 'canceled' } });
    // …but the stream is closed and a later emit still must not re-open it.
    expect(run.eventsLogStream).toBeNull();
    runs.emit(run, 'diagnostic', { type: 'runtime_close' });
    expect(run.eventsLogStream).toBeNull();
  });

  it('does not leak real file descriptors across many finished runs with late emits', async () => {
    // fd-level proof of the leak (the actual cause of spawn EBADF), not just the
    // JS-object proxy above. Repeatedly: open the log, finish, then emit late.
    // On the buggy code each late emit re-opens a WriteStream whose fd stays
    // open as long as the run object is referenced — so N iterations leak ~N
    // fds. With the fix the count stays flat. Linux/macOS expose the process's
    // open fds at /dev/fd; skip elsewhere (Windows has no equivalent dir).
    const fdDir = '/dev/fd';
    if (!fs.existsSync(fdDir)) return;
    const countFds = () => fs.readdirSync(fdDir).length;

    const runs = createRunsWithLog(tmpDir);
    const kept: unknown[] = []; // hold run refs so leaked streams can't be GC'd
    const ITER = 60;
    const before = countFds();
    for (let i = 0; i < ITER; i++) {
      const run = runs.create({ projectId: 'p1', conversationId: `c${i}` });
      kept.push(run);
      runs.emit(run, 'agent', { type: 'text_delta', delta: 'x' });
      runs.finish(run, 'succeeded', 0, null);
      runs.emit(run, 'diagnostic', { type: 'runtime_close' }); // late — must not re-open
    }
    // createWriteStream opens its fd asynchronously, so any leaked streams from
    // the late emits only hold their fd a tick later — wait for opens to settle
    // before counting, otherwise the leak is invisible to a synchronous count.
    await new Promise((resolve) => setTimeout(resolve, 250));
    const after = countFds();
    // Generous noise margin, far below ITER. On the buggy code this grows by
    // ~ITER (each late emit re-opened a never-closed stream).
    expect(after - before).toBeLessThan(15);
    expect(kept.length).toBe(ITER);
  });

  it('#89: a diagnostic emitted after finish() (the login-file write-back) is still appended to events.jsonl, after `end`', async () => {
    // The F15 write-back runs after the isolation release, i.e. after finish()
    // closed the log. Before #89 its `login_writeback` outcome reached memory
    // and SSE only, so a run that rotated a login left no trace on disk.
    const runs = createRunsWithLog(tmpDir);
    const run = runs.create({ projectId: 'p1' });
    runs.emit(run, 'agent', { type: 'text_delta', delta: 'hi' });
    runs.finish(run, 'succeeded', 0, null);
    runs.emit(run, 'diagnostic', { type: 'login_writeback', agent: 'codex', fileKey: 'auth.json', outcome: 'ok' });
    runs.emit(run, 'diagnostic', { type: 'login_writeback', agent: 'codex', fileKey: 'auth.json', outcome: 'unchanged' });
    expect(run.eventsLogStream).toBeNull();
    await run.eventsLogLateAppend;
    const lines = fs.readFileSync(path.join(tmpDir, run.id, 'events.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    expect(lines.map((r) => r.event)).toEqual(['agent', 'end', 'diagnostic', 'diagnostic']);
    expect(lines.slice(2).map((r) => r.data.outcome)).toEqual(['ok', 'unchanged']);
    // Ids stay monotonic, so a hydrated run replays them in order.
    expect(lines.map((r) => r.id)).toEqual([...lines.map((r) => r.id)].sort((a, b) => a - b));
  });
});

describe('work completeness vs a settled OD Next verdict', () => {
  function createRuns() {
    return createChatRunService({
      createSseResponse: () => ({ send: vi.fn(() => true), end: vi.fn(), cleanup: vi.fn() }),
      createSseErrorPayload: (code: string, message: string) => ({ error: { code, message } }),
      shutdownGraceMs: 10,
      ttlMs: 60_000,
    });
  }

  /** A settled OD Next task projection. `completed` is only reachable once the
   *  coordinator saw BOTH a succeeded process AND a resolvable canonical
   *  deliverable, so it is the strongest completion evidence the daemon holds. */
  function completedStrategyTask() {
    return {
      taskExecutionId: 'odnext_8979d0a7452e4e65a51c666ad89f864d',
      strategy: {
        id: 'od-next-strategy',
        version: '2.0.0',
        packageHash: 'a'.repeat(64),
        snapshotId: 'snapshot-1',
      },
      inputStage: 'production',
      outcome: 'completed',
      route: 'full_plan',
      executionMode: 'simple',
      activeRunId: 'run-1',
      terminal: true,
    };
  }

  it('does not report unfinished work when OD Next settled the task as completed', () => {
    const runs = createRuns();
    const run = runs.create({ projectId: 'p1', conversationId: 'c1' }) as any;
    // The agent delivered index.html plus six images and declared the task
    // complete, but its LAST TodoWrite snapshot still carried two pending
    // items — the exact shape QA captured on project 3ffc55f1.
    run.lastTodoSnapshot = [
      { content: '生成品牌视觉资产', status: 'completed' },
      { content: '写入响应式交互原型', status: 'pending' },
      { content: '交付根目录运行入口', status: 'pending' },
    ];
    run.strategyTask = completedStrategyTask();
    run.deliverableValid = true;

    runs.finish(run, 'succeeded', 0, null);

    expect(run.endedWithUnfinishedWork).toBe(false);
  });

  it('still reports unfinished work when the OD Next task did not complete', () => {
    const runs = createRuns();
    const run = runs.create({ projectId: 'p1', conversationId: 'c1' }) as any;
    run.lastTodoSnapshot = [{ content: '写入响应式交互原型', status: 'pending' }];
    run.strategyTask = { ...completedStrategyTask(), outcome: 'blocked' };

    runs.finish(run, 'succeeded', 0, null);

    expect(run.endedWithUnfinishedWork).toBe(true);
  });

  it('still reports unfinished work for a non-strategy run', () => {
    const runs = createRuns();
    const run = runs.create({ projectId: 'p1', conversationId: 'c1' }) as any;
    run.lastTodoSnapshot = [{ content: 'ship it', status: 'in_progress' }];

    runs.finish(run, 'succeeded', 0, null);

    expect(run.endedWithUnfinishedWork).toBe(true);
  });

  it('lets an authenticated done conclusion finish a succeeded non-strategy run with a stale plan', () => {
    const runs = createRuns();
    const run = runs.create({ projectId: 'p1', conversationId: 'c1' }) as any;
    run.lastTodoSnapshot = [{ content: '简短总结新图', status: 'in_progress' }];
    run.authenticatedDoneConclusion = true;

    runs.finish(run, 'succeeded', 0, null);

    expect(run.endedWithUnfinishedWork).toBe(false);
  });

  it('does not let a done marker erase unfinished work from a failed run', () => {
    const runs = createRuns();
    const run = runs.create({ projectId: 'p1', conversationId: 'c1' }) as any;
    run.lastTodoSnapshot = [{ content: 'ship it', status: 'in_progress' }];
    run.authenticatedDoneConclusion = true;

    runs.finish(run, 'failed', 1, null);

    expect(run.endedWithUnfinishedWork).toBe(true);
  });

  /*
   * 「问完就交棒」的那一轮。
   *
   * 真机 run 441ff961-bd66-4c4a-91e7-812f1d489668(打包版 beta 0.21.1-beta.7):
   * 清单刚写下(1 条 in_progress + 3 条 pending),正文以一个可渲染的
   * `<question-form>` 收尾,进程 exit 0、无 signal、无 error。没有任何东西
   * 停过它 —— 用户答完表单后的下一轮交付了 34 个产物。这个 flag 一旦被置上,
   * 项目卡和 Pet 任务中心就把这一轮画成 `incomplete`。
   */
  const RENDERABLE_FORM = [
    '开始之前先确认几件事。',
    '<question-form id="brand-brief" title="Brand brief">',
    '{"questions":[{"id":"brand_name","label":"Brand name","type":"text"}]}',
    '</question-form>',
  ].join('\n');

  function clarificationPlan() {
    return [
      { content: 'Collect the brand brief', status: 'in_progress' },
      { content: 'Decide the imagery strategy', status: 'pending' },
      { content: 'Fill inputs.json', status: 'pending' },
      { content: 'Render the landing page', status: 'pending' },
    ];
  }

  it('does not report unfinished work when the turn ended by asking the user', () => {
    const runs = createRuns();
    const run = runs.create({ projectId: 'p1', conversationId: 'c1' }) as any;
    run.lastTodoSnapshot = clarificationPlan();
    run.askUserScanText = RENDERABLE_FORM;

    runs.finish(run, 'succeeded', 0, null);

    expect(run.endedWithUnfinishedWork).toBe(false);
  });

  // 量法能看见缺陷:同一份清单,把表单换成只是被引用的裸标记就必须重新变红。
  // 产物 HTML / 代码示例里出现这段文本的回合不许因此被静音。
  it('still reports unfinished work when the markup was quoted, never rendered', () => {
    const runs = createRuns();
    const run = runs.create({ projectId: 'p1', conversationId: 'c1' }) as any;
    run.lastTodoSnapshot = clarificationPlan();
    run.askUserScanText = '演示一下 <question-form> 这个标记怎么写。';

    runs.finish(run, 'succeeded', 0, null);

    expect(run.endedWithUnfinishedWork).toBe(true);
  });

  // 用户按了停 —— 它路过时问了什么不改变这件事,和 done marker 那一档同理。
  it('does not let a rendered form erase unfinished work from a canceled run', () => {
    const runs = createRuns();
    const run = runs.create({ projectId: 'p1', conversationId: 'c1' }) as any;
    run.lastTodoSnapshot = clarificationPlan();
    run.askUserScanText = RENDERABLE_FORM;

    runs.finish(run, 'canceled', null, 'SIGTERM');

    expect(run.endedWithUnfinishedWork).toBe(true);
  });

  it('keeps a max_tokens truncation unfinished even under a rendered form', () => {
    const runs = createRuns();
    const run = runs.create({ projectId: 'p1', conversationId: 'c1' }) as any;
    run.lastTodoSnapshot = clarificationPlan();
    run.askUserScanText = RENDERABLE_FORM;
    run.truncatedMidTurn = true;

    runs.finish(run, 'succeeded', 0, null);

    expect(run.endedWithUnfinishedWork).toBe(true);
  });

  it('keeps a max_tokens truncation unfinished even under a completed verdict', () => {
    const runs = createRuns();
    const run = runs.create({ projectId: 'p1', conversationId: 'c1' }) as any;
    run.truncatedMidTurn = true;
    run.authenticatedDoneConclusion = true;
    run.strategyTask = completedStrategyTask();
    run.deliverableValid = true;

    runs.finish(run, 'succeeded', 0, null);

    expect(run.endedWithUnfinishedWork).toBe(true);
  });
});
