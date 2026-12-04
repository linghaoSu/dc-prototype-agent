import type http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { closeDatabase } from '../src/db.js';
import { startServer } from '../src/server.js';

// #36: the project-history maintenance sweep starts at boot and walks every
// project repository, asking the run registry whether each has an active run.
// That question reads finished runs back from disk and settles their usage.
// Stopping the daemon only cleared the sweep's interval, so a pass already in
// flight kept going after the database closed: each later project logged
// `[usage] collection failed` behind "The database connection is not open".
type StartedServer = { url: string; server: http.Server; shutdown?: () => Promise<void> | void };

const PROJECTS = 40;
const seeded: string[] = [];

afterEach(() => {
  const dataDir = process.env.OD_DATA_DIR!;
  for (const id of seeded.splice(0)) {
    fs.rmSync(path.join(dataDir, 'projects', id), { recursive: true, force: true });
    fs.rmSync(path.join(dataDir, 'runs', `run-${id}`), { recursive: true, force: true });
  }
});

function seedFinishedProjects(): void {
  const dataDir = process.env.OD_DATA_DIR!;
  for (let index = 0; index < PROJECTS; index += 1) {
    const id = `stop-quiesce-${index}`;
    seeded.push(id);
    // A directory `.git` is what the sweep treats as a history repository.
    fs.mkdirSync(path.join(dataDir, 'projects', id, '.git'), { recursive: true });
    const runDir = path.join(dataDir, 'runs', `run-${id}`);
    fs.mkdirSync(runDir, { recursive: true });
    fs.writeFileSync(path.join(runDir, 'state.json'), JSON.stringify({
      schemaVersion: 1, id: `run-${id}`, projectId: id, conversationId: `conversation-${id}`,
      status: 'succeeded', createdAt: 1_000, updatedAt: 2_000, terminalAt: 2_000,
    }));
    fs.writeFileSync(path.join(runDir, 'events.jsonl'), '');
  }
}

describe('daemon stop', () => {
  it('lets no background pass read runs back or settle usage after the database is closed', async () => {
    seedFinishedProjects();
    const logged: string[] = [];
    const capture = (...args: unknown[]) => {
      logged.push(args.map((arg) => (arg instanceof Error ? arg.message : String(arg))).join(' '));
    };
    const warn = vi.spyOn(console, 'warn').mockImplementation(capture);
    const error = vi.spyOn(console, 'error').mockImplementation(capture);
    try {
      const started = await startServer({ port: 0, returnServer: true }) as StartedServer;
      await started.shutdown?.();
      await new Promise<void>((resolve) => started.server.close(() => resolve()));
      closeDatabase();
      // Give anything the daemon left running time to reach the closed database.
      await new Promise<void>((resolve) => setTimeout(resolve, 1_500));
    } finally {
      warn.mockRestore();
      error.mockRestore();
    }
    expect(logged.filter((line) => line.includes('[usage] collection failed'))).toEqual([]);
    expect(logged.filter((line) => line.includes('database connection is not open'))).toEqual([]);
  }, 30_000);
});
