// #24b step 1 — `runtimes/run-end-hooks.ts` is the home of the run-end hooks;
// the run-termination module (step 2) only calls them. This pins the seam: the
// success chain of the child close handler calls the hooks in the order the
// module documents, the failed branch calls the spec write guard, and no hook
// body is left behind in `server.ts` or `run-termination.ts`. The behavior of each hook is covered by the real-run suites
// (project-spec/run-end-hooks, design-components/run-end-annotate,
// design-templates/templates-run, project-history/server-hook, chat-artifacts
// run-capture/run-cover) — this file is about where the code lives.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { runEndSuccessChainOrder } from '../../src/runtimes/run-end-hooks.js';

const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../src');
const serverSource = fs.readFileSync(path.join(SRC, 'server.ts'), 'utf8');
/** The close handler moved to `runtimes/run-termination.ts` in step 2; it is the caller now. */
const callerSource = fs.readFileSync(path.join(SRC, 'runtimes', 'run-termination.ts'), 'utf8');

describe('run-end hooks seam (#24b step 1)', () => {
  it('the close handler calls the success chain through the module, in the documented order', () => {
    const positions = runEndSuccessChainOrder.map((name) => {
      const call = `await ctx.runEndHooks.${name}();`;
      const first = callerSource.indexOf(call);
      expect(first, `${call} is called from run-termination.ts`).toBeGreaterThan(-1);
      return first;
    });
    const sorted = [...positions].sort((a, b) => a - b);
    expect(positions, 'success chain order matches runEndSuccessChainOrder').toEqual(sorted);
  });

  it('the failed/canceled branch still runs the spec write guard (H4 review item 3)', () => {
    expect(callerSource.match(/await ctx\.runEndHooks\.guardProjectSpecWritesBeforeSuccess\(\);/g)?.length).toBe(2);
  });

  it('no hook body is defined in server.ts any more', () => {
    for (const name of [...runEndSuccessChainOrder, 'resolveRunArtifactOutcomeBeforeFinish', 'resolveRunArtifactOutcomeBeforeFinishAsync']) {
      expect(serverSource, `${name} is defined only in runtimes/run-end-hooks.ts`).not.toMatch(new RegExp(`const ${name} = `));
      expect(callerSource, `${name} is defined only in runtimes/run-end-hooks.ts`).not.toMatch(new RegExp(`const ${name} = `));
    }
    expect(fs.readFileSync(path.join(SRC, 'runtimes', 'run-end-hooks.ts'), 'utf8')).not.toMatch(/@ts-nocheck/);
  });
});
