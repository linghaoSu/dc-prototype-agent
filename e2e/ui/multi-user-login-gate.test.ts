// F12b · P1 — the React login gate on a multi-user daemon: unauthenticated →
// card; CTA → fake hub → back with an avatar; `?auth_error` banner; hub down →
// state B with Retry now.
import { clusterTest as test, expect } from '@/playwright/suite';
import { routeSignedOutMe, startMultiUserRuntime, signInThroughGate, type MultiUserRuntime } from '@/playwright/multi-user';
import { T } from '@/timeouts';

test.describe.configure({ mode: 'serial', timeout: T.xlong * 3 });

let mu: MultiUserRuntime;

test.beforeAll(async ({ browser }, testInfo) => {
  test.setTimeout(T.xlong * 4);
  mu = await startMultiUserRuntime(browser, testInfo);
});
test.afterAll(async () => {
  await mu?.close();
});

test('[P1] signed in, then hot expiry shows the sign-in card; CTA lands back with an avatar', async ({}, testInfo) => {
  const { page } = mu;
  await signInThroughGate(page);
  await expect(page.getByTestId('entry-nav-account')).toBeVisible();
  // Hot expiry: the mounted SPA learns from `/api/auth/me` that the principal
  // is gone; the daemon's SPA 302 never ran, so the React gate must.
  await routeSignedOutMe(page, mu.hub.url);
  await page.reload({ waitUntil: 'domcontentloaded' });
  const gate = page.getByTestId('login-gate');
  await expect(gate).toBeVisible({ timeout: T.medium });
  await expect(gate).toHaveAttribute('data-state', 'sign_in');
  await expect(gate).toContainText('Sign in to continue');
  await expect(gate).toContainText('hub:');
  await page.screenshot({ path: testInfo.outputPath('login-gate.png') });
  await page.unroute('**/api/auth/me');
  await page.getByTestId('login-gate-signin').click();
  await expect(page.getByTestId('entry-nav-account')).toBeVisible({ timeout: T.long });
});

test('[P1] ?auth_error=state_mismatch renders the banner once and strips the param', async () => {
  // Same (signed-in) context: the daemon serves the SPA shell; the stubbed `/api/auth/me` drives the gate.
  const page = await mu.context.newPage();
  try {
    await routeSignedOutMe(page, mu.hub.url);
    await page.goto('/?auth_error=state_mismatch');
    const gate = page.getByTestId('login-gate');
    await expect(gate).toBeVisible({ timeout: T.medium });
    await expect(page.getByTestId('login-gate-banner')).toContainText('The sign-in link expired or was opened in another tab');
    expect(new URL(page.url()).searchParams.get('auth_error')).toBeNull();
  } finally {
    await page.close();
  }
});

test('[P1] hub down → state B with countdown and Retry now', async () => {
  // Same (signed-in) context: the daemon serves the SPA shell; the stubbed `/api/auth/me` drives the gate.
  const page = await mu.context.newPage();
  try {
    await page.route('**/api/auth/me', async (route) => {
      await route.fulfill({ status: 503, json: { error: { code: 'HUB_UNAVAILABLE', message: 'down', details: { retryable: true } } } });
    });
    await page.goto('/?x=1');
    const gate = page.getByTestId('login-gate');
    await expect(gate).toHaveAttribute('data-state', 'hub_unavailable', { timeout: T.medium });
    await expect(page.getByTestId('login-gate-signin')).toBeDisabled();
    await expect(page.getByTestId('login-gate-retry')).toContainText('Retry now');
    await page.unroute('**/api/auth/me');
    await routeSignedOutMe(page, mu.hub.url);
    await page.getByTestId('login-gate-retry').click();
    await expect(gate).toHaveAttribute('data-state', 'sign_in', { timeout: T.medium });
  } finally {
    await page.close();
  }
});
