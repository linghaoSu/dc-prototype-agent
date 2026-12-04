// @vitest-environment node

/**
 * The e2e harness's readiness budget reaches tools-dev: GitLab pipeline 461256
 * lost a run to "web did not expose status in time" after tools-dev's 35 s web
 * default on a loaded runner. Under CI the harness asks for 180 s per wait
 * (or `OD_E2E_STARTUP_TIMEOUT_MS`), and the tools-dev knob it sets is the one
 * `tools/dev/src/sidecar-client.ts` reads (that side refuses to lower its
 * defaults; see tools/dev/tests/sidecar-client.test.ts).
 */

import { describe, expect, test } from 'vitest';

import {
  composeToolsDevEnv,
  e2eStartupBudgetMs,
  E2E_CI_STARTUP_TIMEOUT_MS,
  TOOLS_DEV_STARTUP_TIMEOUT_ENV,
} from '@/tools-dev/cli';
import type { ToolsDevSuiteSpec } from '@/tools-dev/types';

import { STARTUP_TIMEOUT_ENV } from '../../../tools/dev/src/sidecar-client.ts';

const SUITE: ToolsDevSuiteSpec = {
  codexHomeDir: '/tmp/od-e2e-startup-budget/codex-home',
  dataDir: '/tmp/od-e2e-startup-budget/data',
  namespace: 'e2e-startup-budget',
  root: '/tmp/od-e2e-startup-budget',
  toolsDevRoot: '/tmp/od-e2e-startup-budget/tools-dev',
};

describe('e2e tools-dev startup budget', () => {
  test('the harness sets the knob tools-dev reads', () => {
    expect(TOOLS_DEV_STARTUP_TIMEOUT_ENV).toBe(STARTUP_TIMEOUT_ENV);
  });

  test('CI gets at least 180 s per readiness wait; a developer shell keeps tools-dev defaults', () => {
    expect(e2eStartupBudgetMs({ CI: 'true' })).toBe(E2E_CI_STARTUP_TIMEOUT_MS);
    expect(E2E_CI_STARTUP_TIMEOUT_MS).toBeGreaterThanOrEqual(180_000);
    expect(e2eStartupBudgetMs({})).toBeNull();
    expect(composeToolsDevEnv(SUITE, {}, { CI: 'true' })[STARTUP_TIMEOUT_ENV]).toBe(String(E2E_CI_STARTUP_TIMEOUT_MS));
    expect(composeToolsDevEnv(SUITE, {}, {})[STARTUP_TIMEOUT_ENV]).toBeUndefined();
  });

  test('OD_E2E_STARTUP_TIMEOUT_MS overrides the budget; garbage is ignored', () => {
    expect(e2eStartupBudgetMs({ OD_E2E_STARTUP_TIMEOUT_MS: '300000' })).toBe(300_000);
    expect(e2eStartupBudgetMs({ CI: 'true', OD_E2E_STARTUP_TIMEOUT_MS: '240000' })).toBe(240_000);
    expect(e2eStartupBudgetMs({ CI: 'true', OD_E2E_STARTUP_TIMEOUT_MS: 'soon' })).toBe(E2E_CI_STARTUP_TIMEOUT_MS);
    expect(e2eStartupBudgetMs({ OD_E2E_STARTUP_TIMEOUT_MS: '0' })).toBeNull();
  });

  test('a spec can still set the knob itself', () => {
    expect(composeToolsDevEnv(SUITE, { [STARTUP_TIMEOUT_ENV]: '600000' }, { CI: 'true' })[STARTUP_TIMEOUT_ENV]).toBe('600000');
  });
});
