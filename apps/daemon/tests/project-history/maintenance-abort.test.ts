import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { sweepRepositories } from '../../src/services/project-history/maintenance.js';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe('history maintenance sweep', () => {
  // #36: the daemon aborts the pass when it stops. A repository the pass has
  // not reached yet must not be asked about, because answering reads runs back
  // from stores the daemon is closing.
  it('asks about no further repository once its signal is aborted', async () => {
    const projectsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'od-history-sweep-abort-'));
    roots.push(projectsDir);
    for (const id of ['a', 'b', 'c']) fs.mkdirSync(path.join(projectsDir, id, '.git'), { recursive: true });
    const controller = new AbortController();
    const asked: string[] = [];

    const result = await sweepRepositories({
      git: {} as never,
      projectsDir,
      lockKeyFor: async (root) => root,
      signal: controller.signal,
      hasActiveRun: (projectId) => {
        asked.push(projectId);
        controller.abort();
        return true;
      },
      externalRepos: async function* () {
        throw new Error('an aborted pass must not open the clone walk');
      },
    });

    expect(asked).toHaveLength(1);
    expect(result.inspected).toBe(1);
  });
});
