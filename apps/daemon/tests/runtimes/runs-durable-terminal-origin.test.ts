import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createChatRunService } from '../../src/runtimes/runs.js';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function service(onTerminal: (...args: unknown[]) => void, runsLogDir: string) {
  return createChatRunService({
    createSseResponse: () => ({ send: () => true, end() {}, cleanup() {} }),
    createSseErrorPayload: (code: string, message: string) => ({ error: { code, message } }),
    runsLogDir: runsLogDir as unknown as null,
    // The ts-nocheck service infers its null default; this is its existing hook API.
    onTerminal: onTerminal as unknown as null,
  });
}

describe('terminal finalization origin', () => {
  // #33: after a daemon restart a finished Run is read back from state.json and
  // handed to onTerminal so usage can be settled. That record is not a live
  // Run (no event ring, no clients); a hook that treats it as one and emits on
  // it throws `Cannot read properties of undefined (reading 'push')` from a
  // microtask nobody catches.
  it('tells onTerminal that a run read back from disk is not live', () => {
    const runsLogDir = fs.mkdtempSync(path.join(os.tmpdir(), 'od-durable-terminal-'));
    roots.push(runsLogDir);
    const id = 'run-from-a-previous-daemon';
    fs.mkdirSync(path.join(runsLogDir, id));
    fs.writeFileSync(path.join(runsLogDir, id, 'state.json'), JSON.stringify({
      schemaVersion: 1, id, projectId: 'project-1', conversationId: 'conversation-1',
      status: 'succeeded', createdAt: 1_000, updatedAt: 2_000, terminalAt: 2_000,
    }));
    fs.writeFileSync(path.join(runsLogDir, id, 'events.jsonl'), '');
    const onTerminal = vi.fn();

    service(onTerminal, runsLogDir).get(id);

    expect(onTerminal).toHaveBeenCalledWith(
      expect.objectContaining({ id, status: 'succeeded' }),
      'succeeded',
      2_000,
      { live: false },
    );
    expect(Array.isArray((onTerminal.mock.calls[0]?.[0] as { events?: unknown }).events)).toBe(false);
  });
});
