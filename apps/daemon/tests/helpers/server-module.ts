/**
 * Budget for a hook or test that imports the daemon's server module itself.
 *
 * Importing `src/server.js` evaluates the whole server graph inside the
 * hook that asks for it (after `vi.resetModules()` every time, since the
 * registry is empty), and on a developer machine under load (> 20 on 8
 * cores) that import alone takes 8–10 s — Vitest's entire default hook
 * budget, before the daemon has even booted. A shared `globalSetup` cannot
 * pay it once for everyone: it runs in the main process and every test file
 * gets its own module registry. So the hook states a failure budget instead,
 * with the rule `subprocessBudgetMs` uses for a cold Node start: 60 s here,
 * twice that under `CI`. `tests/server-import-budget.test.ts` keeps every
 * such hook on an explicit budget.
 */

import { subprocessBudgetMs } from './subprocess.js';

export const SERVER_IMPORT_HOOK_BUDGET_MS = subprocessBudgetMs(60_000);
