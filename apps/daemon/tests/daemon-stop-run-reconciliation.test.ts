// #58 / #36 follow-up: the boot-time durable run terminal reconciliation
// walks every `runs/<id>/state.json`, reading finished runs back and settling
// their telemetry through the database. `startServer` fires it and forgets
// it, so a daemon stopped while the pass was still walking (forty seeded runs
// on a loaded Runner) kept hitting the database after `closeDatabase()`:
// `[runs] terminal reconciliation failed The database connection is not open`.
//
// Two invariants, each with its own test:
//  1. the pass can be told to stop and stops between runs (no further reads);
//  2. `shutdown()` does not resolve while the pass is still running — the
//     stop hook disarms it and waits for it to settle, so nothing of it can
//     outlive the database.

import type http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { closeDatabase, openDatabase } from '../src/db.js';
import { reconcileDurableRunTerminals } from '../src/runtimes/run-terminal-reconciliation.js';
import { startServer } from '../src/server.js';

type StartedServer = {
  url: string;
  server: http.Server;
  shutdown?: () => Promise<void> | void;
  testing?: { runTerminalReconciliation?: Promise<unknown> };
};

function seedRuns(runsDir: string, ids: string[], extra: Record<string, unknown> = {}): void {
  for (const id of ids) {
    const runDir = path.join(runsDir, `run-${id}`);
    fs.mkdirSync(runDir, { recursive: true });
    fs.writeFileSync(path.join(runDir, 'state.json'), JSON.stringify({
      schemaVersion: 1, id: `run-${id}`, projectId: id, conversationId: `conversation-${id}`,
      status: 'succeeded', createdAt: 1_000, updatedAt: 2_000, terminalAt: 2_000, ...extra,
    }));
    fs.writeFileSync(path.join(runDir, 'events.jsonl'), '');
  }
}

describe('durable run terminal reconciliation stops with the daemon', () => {
  let tempDir: string | null = null;
  afterEach(() => {
    closeDatabase();
    if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
    tempDir = null;
  });

  it('a stop request ends the pass between runs: the remaining runs are not read or reported', async () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'od-reconcile-stop-'));
    const runsDir = path.join(tempDir, 'runs');
    const ids = Array.from({ length: 12 }, (_, i) => `stop-${String(i).padStart(2, '0')}`);
    // Every run still owes its Langfuse terminal report (delivery `failed`,
    // never finalized), so each one costs a replay — the per-run step the stop
    // request must be able to interrupt.
    seedRuns(runsDir, ids, {
      telemetryDelivery: { version: 1, idempotencyKey: 'k', status: 'failed', attemptCount: 1, crashWindow: false, startedAt: 1_900 },
    });
    const db = openDatabase(tempDir, { dataDir: tempDir });
    let stop = false;
    const reported: string[] = [];
    const result = await reconcileDurableRunTerminals({
      analytics: { capture: vi.fn() },
      appVersion: 'fixture',
      db,
      reportLangfuse: vi.fn(async (args: { run?: { id?: string } }) => {
        reported.push(String(args.run?.id));
        // The daemon starts shutting down while the third run is in flight.
        if (reported.length === 3) stop = true;
        return { langfuse_expected: true, langfuse_delivery_status: 'accepted', langfuse_attempt_count: 1 };
      }),
      runsLogDir: runsDir,
      shouldStop: () => stop,
    });
    expect(reported).toEqual(ids.slice(0, 3).map((id) => `run-${id}`));
    expect(result.langfuseReplayed).toBe(3);
    expect(result.stopped).toBe(true);
  });

  it('shutdown() waits for the boot reconciliation, so closing the database afterwards is safe', async () => {
    const dataDir = process.env.OD_DATA_DIR!;
    const ids = Array.from({ length: 40 }, (_, i) => `quiesce-${String(i).padStart(2, '0')}`);
    seedRuns(path.join(dataDir, 'runs'), ids);
    try {
      const started = await startServer({ port: 0, returnServer: true }) as StartedServer;
      const reconciliation = started.testing?.runTerminalReconciliation;
      expect(reconciliation, 'startServer exposes the boot reconciliation promise for tests').toBeDefined();
      await started.shutdown?.();
      // Settled, not merely started: a pending promise here is the race.
      const settled = await Promise.race([
        reconciliation!.then(() => 'settled', () => 'settled'),
        new Promise<string>((resolve) => setTimeout(() => resolve('pending'), 0)),
      ]);
      expect(settled).toBe('settled');
      await new Promise<void>((resolve) => started.server.close(() => resolve()));
    } finally {
      for (const id of ids) fs.rmSync(path.join(dataDir, 'runs', `run-${id}`), { recursive: true, force: true });
    }
  }, 60_000);
});
