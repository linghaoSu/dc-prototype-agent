import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { appendFile, mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { finished } from 'node:stream/promises';
import type { Browser, BrowserContext, Page, TestInfo } from '@playwright/test';
import { expect } from '@playwright/test';
import { ensureRailOpen } from './rail.js';
import { createToolsDevSuite, e2eWorkspaceRoot } from '../tools-dev/runtime.ts';
import { allocateToolsDevPorts } from '../tools-dev/ports.ts';
import { T } from '../timeouts.ts';

/** Real od-hub CLI + daemon/web, with GitLab as the only external fixture. */
export async function startNativeGitLabRuntime(browser: Browser, testInfo: TestInfo, gitlabUrl: string, options: { locale?: 'en' | 'zh-CN' } = {}) {
  const namespace = `native-gitlab-${process.pid}-${testInfo.workerIndex}-${randomBytes(4).toString('hex')}`;
  const root = join(e2eWorkspaceRoot(), '.tmp', 'e2e', namespace);
  await mkdir(root, { recursive: true });
  const ports = await allocateToolsDevPorts();
  const publicOrigin = `http://127.0.0.1:${ports.webPort}`;
  const hubLogPath = join(root, 'native-hub.log');
  const hubLog = createWriteStream(hubLogPath);
  // Preserve process output immediately, including failed/interrupted startup.
  hubLog.on('error', () => {});
  let log = '';
  const hub = spawn(process.execPath, [join(e2eWorkspaceRoot(), 'tools/od-hub/bin/od-hub.mjs'), 'start', '--port', '0', '--sqlite', join(root, 'hub.sqlite'), '--blob-dir', join(root, 'hub-blobs')], {
    cwd: e2eWorkspaceRoot(),
    env: { ...process.env, GITLAB_URL: gitlabUrl, GITLAB_OAUTH_CLIENT_ID: 'native-browser-fixture', GITLAB_OAUTH_CLIENT_SECRET: 'native-browser-fixture-secret', TOKEN_ENC_KEY: randomBytes(32).toString('base64'), HUB_REQUIRE_TOKEN_ENC_KEY: '1', HUB_ALLOWED_DAEMON_REDIRECTS: publicOrigin },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let hubClosed = false;
  const hubExit = new Promise<void>((resolve) => {
    const done = () => { hubClosed = true; resolve(); };
    hub.once('close', done);
    hub.once('error', done);
  });
  const waitForHubExit = async (timeoutMs: number) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([hubExit.then(() => true), new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(false), timeoutMs); })]);
    } finally { clearTimeout(timer); }
  };
  const runtime = createToolsDevSuite({ root, namespace, toolsDevRoot: join(root, 'tools-dev'), codexHomeDir: join(root, 'codex-home'), dataDir: join(root, 'data') }, { allocatePorts: async () => ports });
  let context: BrowserContext | null = null;
  let closed = false;
  const close = async (preserve = false) => {
    if (closed) return;
    closed = true;
    const stopped = await Promise.allSettled([context?.close(), runtime.stopWeb(), ports.release()]);
    if (!hubClosed) hub.kill('SIGTERM');
    if (!await waitForHubExit(T.medium / 2) && !hubClosed) hub.kill('SIGKILL');
    const hubStopped = await waitForHubExit(T.medium / 2);
    hubLog.end();
    const logResult = await Promise.allSettled([finished(hubLog)]);
    await testInfo.attach('native-hub-runtime', { path: hubLogPath, contentType: 'text/plain' });
    const cleanupError = [...stopped, ...logResult].find((result) => result.status === 'rejected');
    if (!preserve && hubStopped && !cleanupError && testInfo.status === testInfo.expectedStatus) await rm(root, { recursive: true, force: true });
    if (cleanupError?.status === 'rejected') throw cleanupError.reason;
    if (!hubStopped) throw new Error('native Hub did not close within the infrastructure cleanup deadline');
  };
  try {
    const hubUrl = await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('native Hub did not publish its listening origin')), T.medium);
      const append = (chunk: Buffer) => {
        log += chunk.toString();
        hubLog.write(chunk);
        const match = /od-hub listening on (http:\/\/127\.0\.0\.1:\d+)/u.exec(log);
        if (match) { clearTimeout(timer); resolve(match[1]!); }
      };
      hub.stdout.on('data', append); hub.stderr.on('data', append);
      hub.once('error', (error) => { clearTimeout(timer); reject(error); });
      hub.once('exit', (code) => { clearTimeout(timer); reject(new Error(`native Hub exited before listening (${code}): ${log}`)); });
    });
    const capabilities = await fetch(`${hubUrl}/api/v1/capabilities`).then((response) => response.json()) as { protocol?: string; capabilities?: string[] };
    if (capabilities.protocol !== 'design-loom-hub' || !capabilities.capabilities?.includes('gitlab-authority-v1')) throw new Error('native Hub capability discovery failed');
    await runtime.startWeb({ OD_MULTI_USER: '1', OD_HUB_URL: hubUrl, OD_PUBLIC_ORIGIN: publicOrigin, OD_ALLOWED_ORIGINS: publicOrigin, OD_SESSION_ENC_KEY: randomBytes(32).toString('hex'), OD_MULTI_USER_ALLOW_SHARED_PROCESS: '1', OD_GITLAB_ALLOW_INSECURE_TEST: '1', OD_PRINCIPAL_CACHE_MS: '1000', ANTHROPIC_API_KEY: undefined, ANTHROPIC_AUTH_TOKEN: undefined, OPENAI_API_KEY: undefined, CODEX_API_KEY: undefined, OD_API_TOKEN: undefined, OD_DISABLE_API_AUTH: undefined });
    context = await browser.newContext({ baseURL: runtime.url.web() });
    await context.addInitScript(({ locale, origin }) => {
      if (window !== window.top || window.location.origin !== origin) return;
      localStorage.setItem('open-design:config', JSON.stringify({ mode: 'daemon', agentId: 'claude', onboardingCompleted: true, apiKey: '', model: 'default', apiProtocol: 'anthropic', baseUrl: 'https://api.anthropic.com', agentCliEnv: {}, apiProtocolConfigs: {}, mediaProviders: {} }));
      localStorage.setItem('open-design:locale', locale);
      localStorage.setItem('open-design:locale-source', 'manual');
    }, { locale: options.locale ?? 'en', origin: publicOrigin });
    const page = await context.newPage();
    await writeFile(testInfo.outputPath('native-runtime.json'), JSON.stringify({ nativeHub: true, externalGitLab: 'fixture', hubUrl, webUrl: publicOrigin, namespace: runtime.namespace, root, capabilityDiscovery: capabilities, productApiRoutesMocked: false }, null, 2));
    return { runtime, page, context, webUrl: publicOrigin, hubUrl, close };
  } catch (error) {
    await close(true);
    throw error;
  }
}

/** The native browser login traverses daemon → Hub → GitLab → Hub → daemon. */
export async function signInThroughNativeGitLab(page: Page, testInfo: TestInfo, expectedHubUserId: number) {
  await page.goto('/?legacy=1');
  const started = Date.now();
  const deadline = started + T.long;
  const remaining = () => Math.max(1, deadline - Date.now());
  const observedPageUrl = () => { const url = new URL(page.url()); return url.origin + url.pathname; };
  const gate = page.getByTestId('login-gate-signin');
  const account = page.getByTestId('entry-nav-account');
  let click: 'not-needed' | 'completed' | 'retired-locator' = 'not-needed';
  let status: number | null = null;
  let principalPresent = false;
  let principalKind: string | null = null;
  let hubUserId: string | null = null;
  let mode: string | null = null;
  let observedDom: unknown = null;
  const readOwnAuth = async () => {
    try {
      const response = await page.request.get('/api/auth/me', { timeout: Math.min(T.short, remaining()) });
      status = response.status();
      if (!response.ok()) return false;
      const me = await response.json() as { mode?: string; principal?: { kind?: string; hubUserId?: string } | null };
      mode = me.mode ?? null;
      principalPresent = me.principal != null;
      principalKind = me.principal?.kind ?? null;
      hubUserId = me.principal?.hubUserId ?? null;
      return mode === 'multi-user' && principalKind === 'user' && hubUserId === String(expectedHubUserId);
    } catch { return false; }
  };
  try {
  if (await page.locator('.entry').isVisible()) await ensureRailOpen(page);
  // The signed-in account lives in a collapsed rail by default. Its mount is
  // enough to choose the auth branch; successful login still needs the real
  // principal and an account the user can see after opening that rail.
  await expect.poll(async () => {
    await readOwnAuth();
    try {
    observedDom = await page.evaluate(() => {
      if (!document.documentElement || !document.body) return null;
      return {
      url: window.location.origin + window.location.pathname,
      mounted: document.documentElement.getAttribute('data-od-app-mounted'),
      gateState: document.querySelector('[data-testid="login-gate"]')?.getAttribute('data-state') ?? null,
      accountCount: document.querySelectorAll('[data-testid="entry-nav-account"]').length,
      accountLabels: Array.from(document.querySelectorAll('[data-testid="entry-nav-account"]')).map((element) => element.getAttribute('aria-label')),
      railOpen: document.querySelector('.entry')?.classList.contains('entry--rail-open') ?? false,
      text: document.body.innerText.slice(0, 3000),
      };
    });
    if (observedDom === null) return false;
    } catch (error) {
      // A document retiring during the native redirect has no settled UI yet.
      // Keep polling this same page within the original login deadline.
      if (error instanceof Error && error.message.includes('Execution context was destroyed')) return false;
      throw error;
    }
    return (await account.count()) > 0 || ((await gate.isVisible()) && (await gate.isEnabled()));
  }, { timeout: remaining() }).toBe(true);
  if (await account.count() === 0) {
    try {
      await gate.click({ timeout: Math.min(T.short, remaining()) });
      click = 'completed';
    } catch {
      // The daemon's normal SPA redirect can finish OAuth while this locator
      // retires. Only the real authenticated API + signed-in UI may satisfy it.
      click = 'retired-locator';
    }
  }
  await expect.poll(readOwnAuth, { timeout: remaining(), message: 'native GitLab login must authenticate this page as its expected Hub user' }).toBe(true);
  await expect.poll(async () => (await account.isVisible()) || (await page.getByTestId('entry-rail-collapse').isVisible()), {
    timeout: remaining(), message: 'The authenticated entry must mount before opening its account rail',
  }).toBe(true);
  if (!await account.isVisible()) {
    await page.getByTestId('entry-rail-collapse').click({ timeout: Math.min(T.short, remaining()) });
  }
  await expect(account).toBeVisible({ timeout: remaining() });
  await appendFile(testInfo.outputPath('native-auth-events.jsonl'), JSON.stringify({ api: '/api/auth/me', status, principalPresent, principalKind, hubUserId, mode, expectedHubUserId, pageUrl: observedPageUrl(), signedInUi: await account.isVisible(), gateClick: click, elapsedMs: Date.now() - started, totalDeadlineMs: T.long, externalOAuth: 'fixture', nativeHub: true }) + '\n');
  } catch (error) {
    await appendFile(testInfo.outputPath('native-auth-failures.jsonl'), JSON.stringify({ api: '/api/auth/me', status, principalPresent, principalKind, hubUserId, mode, expectedHubUserId, pageUrl: observedPageUrl(), observedDom, gateClick: click, elapsedMs: Date.now() - started, totalDeadlineMs: T.long, externalOAuth: 'fixture', nativeHub: true }) + '\n');
    throw error;
  }
}
