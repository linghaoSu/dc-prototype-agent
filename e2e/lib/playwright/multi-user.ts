/**
 * F12b · Playwright helper for a multi-user daemon: one isolated tools-dev
 * runtime pointed at a fake collaboration hub, plus a browser context. Specs
 * that need this use `clusterTest` (the worker fixture is a local runtime).
 */
import { mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';

import type { Browser, BrowserContext, Page, TestInfo } from '@playwright/test';

import { startFakeCollabHub, type FakeCollabHub } from './fake-collab-hub.ts';
import { createToolsDevSuite, e2eWorkspaceRoot } from '../tools-dev/runtime.ts';
import type { ToolsDevSuite } from '../tools-dev/types.ts';

export const MULTI_USER_MEMBER_A = {
  controlKey: 'odc_' + 'a'.repeat(40),
  memberId: 'mem-a',
  name: 'Ada Lovelace',
  role: 'owner' as const,
  userId: 'user-a',
  email: 'ada@example.test',
};
export const MULTI_USER_MEMBER_B = {
  controlKey: 'odc_' + 'b'.repeat(40),
  memberId: 'mem-b',
  name: 'Bob',
  role: 'member' as const,
  userId: 'user-b',
  email: 'bob@example.test',
};
const ENC_KEY = '11'.repeat(32);

export type MultiUserRuntime = {
  hub: FakeCollabHub;
  runtime: ToolsDevSuite;
  context: BrowserContext;
  page: Page;
  webUrl: string;
  close: () => Promise<void>;
};

/** F14d: hub shape overrides for specs that need their own members/workspace (GitLab groups, custom scopes). */
export type MultiUserHubOverrides = Partial<Pick<Parameters<typeof startFakeCollabHub>[0], 'workspaceId' | 'workspaceName' | 'clients' | 'auth' | 'adminMemberIds'>>;

export async function startMultiUserRuntime(
  browser: Browser,
  testInfo: TestInfo,
  extraEnv: Record<string, string | undefined> = {},
  hubOverrides: MultiUserHubOverrides = {},
): Promise<MultiUserRuntime> {
  const safe = testInfo.titlePath.join('-').replace(/[^A-Za-z0-9._-]+/g, '-').slice(0, 60);
  const root = join(e2eWorkspaceRoot(), '.tmp', 'e2e', `multi-user-${process.pid}-${testInfo.workerIndex}-${safe}`);
  const scratchDir = join(root, 'scratch');
  await mkdir(scratchDir, { recursive: true });

  const hub = await startFakeCollabHub({
    root: join(root, 'fake-hub'),
    workspaceId: 'ws-multi-user',
    workspaceName: 'Multi-user workspace',
    clients: [MULTI_USER_MEMBER_A, MULTI_USER_MEMBER_B],
    includePersonalWorkspace: true,
    auth: { allowedRedirectOrigins: [] },
    ...hubOverrides,
  });

  const runtime = createToolsDevSuite({
    codexHomeDir: join(scratchDir, 'codex-home'),
    dataDir: join(scratchDir, 'data'),
    namespace: `mu-${process.pid}-${testInfo.workerIndex}`,
    root,
    toolsDevRoot: join(scratchDir, 'tools-dev'),
  });

  const env = (ports: { webPort: number }) => {
    const webOrigin = `http://127.0.0.1:${ports.webPort}`;
    hub.allowRedirectOrigin(webOrigin);
    return {
      OD_MULTI_USER: '1',
      OD_HUB_URL: hub.url,
      OD_PUBLIC_ORIGIN: webOrigin,
      OD_ALLOWED_ORIGINS: webOrigin,
      OD_SESSION_ENC_KEY: ENC_KEY,
      OD_MULTI_USER_ALLOW_SHARED_PROCESS: '1',
      OD_PRINCIPAL_CACHE_MS: '1000',
      ANTHROPIC_API_KEY: undefined,
      ANTHROPIC_AUTH_TOKEN: undefined,
      OPENAI_API_KEY: undefined,
      CODEX_API_KEY: undefined,
      OD_API_TOKEN: undefined,
      OD_DISABLE_API_AUTH: undefined,
      ...extraEnv,
    };
  };

  let context: BrowserContext | null = null;
  try {
    await runtime.startWeb(env as never);
    const webUrl = runtime.url.web();
    context = await browser.newContext({ baseURL: webUrl });
    // A fresh data dir would show onboarding; the F12b surfaces sit behind it.
    await context.addInitScript(() => {
      const key = 'open-design:config';
      if (!window.localStorage.getItem(key)) {
        window.localStorage.setItem(key, JSON.stringify({
          mode: 'daemon', agentId: 'claude', onboardingCompleted: true, apiKey: '', model: 'default',
          apiProtocol: 'anthropic', baseUrl: 'https://api.anthropic.com', agentCliEnv: {}, apiProtocolConfigs: {}, mediaProviders: {},
        }));
      }
    });
    const page = await context.newPage();
    return {
      hub,
      runtime,
      context,
      page,
      webUrl,
      close: async () => {
        await context?.close().catch(() => undefined);
        await runtime.stopWeb().catch(() => undefined);
        await hub.close().catch(() => undefined);
        if (testInfo.status === testInfo.expectedStatus) await rm(root, { force: true, recursive: true });
      },
    };
  } catch (error) {
    await context?.close().catch(() => undefined);
    await runtime.stopWeb().catch(() => undefined);
    await hub.close().catch(() => undefined);
    throw error;
  }
}

/**
 * Sign the page in through the real browser flow. The daemon 302s every
 * unauthenticated SPA navigation to `/api/auth/login`, so `goto('/')` chains
 * into the fake hub; `__e2e_login_as` picks the member on the authorize hop.
 */
export async function signInThroughGate(page: Page, memberId = MULTI_USER_MEMBER_A.memberId): Promise<void> {
  await page.route('**/api/auth/login**', async (route) => {
    const resp = await route.fetch({ maxRedirects: 0 });
    const location = resp.headers()['location'];
    if (resp.status() === 302 && location) {
      const authorize = new URL(location);
      authorize.searchParams.set('__e2e_login_as', memberId);
      await route.fulfill({ status: 302, headers: { ...resp.headers(), location: authorize.toString() } });
      return;
    }
    await route.fulfill({ response: resp });
  });
  await page.goto('/');
  const gate = page.getByTestId('login-gate-signin');
  if (await gate.isVisible({ timeout: 3_000 }).catch(() => false)) await gate.click();
  await page.getByTestId('entry-nav-account').waitFor({ state: 'visible', timeout: 60_000 });
  await page.unroute('**/api/auth/login**');
}

/**
 * Force the React gate (the daemon's 302 normally wins): serve the SPA shell
 * for `/` and answer `/api/auth/me` with `principal: null`.
 */
export async function routeSignedOutMe(page: Page, hubOrigin: string): Promise<void> {
  await page.route('**/api/auth/me', async (route) => {
    await route.fulfill({
      status: 200,
      json: { principal: null, mode: 'multi-user', isolation: { kind: 'process', sharedProcessAcknowledged: true }, hubOrigin, loginPath: '/api/auth/login' },
    });
  });
}
