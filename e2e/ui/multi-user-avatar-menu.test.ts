// F12b · P4 — avatar menu head on a multi-user daemon with shared-process
// isolation: [Multi-user][Shared process]; Sign out lands back on the gate.
import { clusterTest as test, expect } from '@/playwright/suite';
import { startMultiUserRuntime, signInThroughGate, type MultiUserRuntime } from '@/playwright/multi-user';
import { T } from '@/timeouts';

test.describe.configure({ timeout: T.xlong * 3 });

let mu: MultiUserRuntime;

test.beforeAll(async ({ browser }, testInfo) => {
  test.setTimeout(T.xlong * 4);
  mu = await startMultiUserRuntime(browser, testInfo);
  await signInThroughGate(mu.page);
});
test.afterAll(async () => {
  await mu?.close();
});

test('[P1] pills + Account & keys row + sign out', async ({}, testInfo) => {
  const { page } = mu;
  await page.getByTestId('entry-nav-account').click();
  await expect(page.getByTestId('account-mode-pill')).toHaveText('Multi-user');
  await expect(page.getByTestId('account-isolation-pill')).toContainText('Shared process');
  await expect(page.getByTestId('account-menu-account-keys')).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath('avatar-menu.png') });
  await page.getByRole('menuitem', { name: /Sign out/ }).click();
  await page.getByTestId('sign-out-confirm-accept').click();
  // The daemon's login route 302s to the hub; the fake hub without
  // `__e2e_login_as` shows its own page. Either way the session is gone.
  await page.waitForLoadState('domcontentloaded');
  const me = await page.request.get(new URL('/api/auth/me', mu.webUrl).toString());
  expect((await me.json()).principal).toBeNull();
});
