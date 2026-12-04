// #24b step 2 — `runtimes/run-termination.ts` owns how an attempt ends: the
// child close handler, the retry decision and the continuation hand-off.
// `startChatRun` builds `RunAttemptContext` and only calls the module. This
// pins that seam; the behavior of the termination code is covered by the
// real-run suites (tests/runtimes, run-request-idempotency,
// od-next-automatic-simple-server, strategies/od-next, chat-route,
// native-session-recovery, project-history/server-hook).

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../src');
const serverSource = fs.readFileSync(path.join(SRC, 'server.ts'), 'utf8');
// #24b step 5.1: the attempt (spawn, `attemptContext`, the close-handler registration) moved
// from `startServer` to `runtimes/chat-run-start.ts`; the seam is the same, read there.
const starterSource = fs.readFileSync(path.join(SRC, 'runtimes', 'chat-run-start.ts'), 'utf8');
const moduleSource = fs.readFileSync(path.join(SRC, 'runtimes', 'run-termination.ts'), 'utf8');

describe('run termination seam (#24b step 2)', () => {
  it('server.ts registers the module close handler and takes the termination functions from it', () => {
    expect(starterSource).toContain("child.on('close', runTermination.onChildClose);");
    expect(starterSource).toContain('const runTermination = createRunTermination(attemptContext);');
    expect(serverSource).not.toContain('createRunTermination(');
    for (const name of ['markRpcCloseReason', 'finishStrategyAwarePhysicalRun', 'finishWithRetryDecision', 'startPendingContinuation']) {
      for (const [file, source] of [['server.ts', serverSource], ['chat-run-start.ts', starterSource]] as const) {
        expect(source, `${name} is defined only in runtimes/run-termination.ts (not ${file})`).not.toMatch(new RegExp(`const ${name} = `));
      }
      expect(moduleSource).toMatch(new RegExp(`const ${name} = `));
    }
    expect(serverSource).not.toContain("child.on('close', async (rawCode, rawSignal)");
    expect(starterSource).not.toContain("child.on('close', async (rawCode, rawSignal)");
    expect(moduleSource).not.toMatch(/@ts-nocheck/);
  });

  it('the attempt context reads late-assigned spawn state through getters, not snapshots', () => {
    // These are `let`s the spawn path assigns after the context is built; a
    // plain property would freeze their initial value (null / '' / false).
    for (const name of ['child', 'capturedSessionId', 'agentStderrTail', 'agentStdoutTail', 'acpSession', 'strategyProtocolResult', 'pendingStrategyContinuation', 'spawnedAgentEnv', 'jsonEventStreamHandler', 'watchdogRetryRestarted']) {
      // Step 5.2: `acpSession` is returned through an `as` assertion (the codex
      // session has no `hasFatalError`); still a getter over the live `let`.
      expect(starterSource, `${name} is a getter on attemptContext`).toMatch(new RegExp(`get ${name}\\(\\) \\{ return ${name}(?: as [^;]+)?; \\}`));
    }
    for (const name of ['strategyProtocolResult', 'pendingStrategyContinuation', 'loginFileWriteBackDue']) {
      expect(starterSource, `${name} is written back through a setter`).toContain(`set ${name}(value) { ${name} = value; }`);
    }
  });

  it('every closure value the module reads is declared on RunAttemptContext', () => {
    // A `ctx.<name>` read with no matching member would be a compile error in
    // the module; this keeps the two lists honest for a reader of the diff.
    const reads = new Set([...moduleSource.matchAll(/\bctx\.([A-Za-z_$][\w$]*)/g)].map((m) => m[1]));
    const iface = moduleSource.slice(moduleSource.indexOf('export interface RunAttemptContext'), moduleSource.indexOf('export interface RunTerminationRunService'));
    for (const name of reads) {
      expect(iface, `RunAttemptContext declares ${name}`).toMatch(new RegExp(`(^|\\s)(readonly )?${name}\\b`, 'm'));
    }
  });
});
