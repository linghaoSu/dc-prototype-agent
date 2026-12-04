// F12b · P2 — Settings → Account & keys on a multi-user daemon against the fake
// hub: empty → add → tail row → replace → delete; devices show "This device".
import { clusterTest as test, expect } from '@/playwright/suite';
import { startMultiUserRuntime, signInThroughGate, type MultiUserRuntime } from '@/playwright/multi-user';
import { T } from '@/timeouts';

/** Open Settings through the avatar menu (the rail's settings entry when signed in / local). */
async function openSettingsViaAvatar(page: import('@playwright/test').Page) {
  await page.getByText('Loading OpenDesign…').waitFor({ state: 'hidden', timeout: T.long }).catch(() => {});
  await page.getByTestId('entry-nav-account').click();
  await page.getByRole('menuitem', { name: /Settings/ }).first().click();
  await expect(page.getByTestId('settings-nav-execution')).toBeVisible({ timeout: T.long });
}


test.describe.configure({ mode: 'serial', timeout: T.xlong * 3 });

let mu: MultiUserRuntime;

test.beforeAll(async ({ browser }, testInfo) => {
  test.setTimeout(T.xlong * 4);
  mu = await startMultiUserRuntime(browser, testInfo);
  await signInThroughGate(mu.page);
});
test.afterAll(async () => {
  await mu?.close();
});

test('[P1] identity card reads the hub principal; hub-down banner + Retry', async ({}, testInfo) => {
  const { page } = mu;
  await openSettingsViaAvatar(page);
  await page.getByTestId('settings-nav-account').click();
  const section = page.getByTestId('account-section');
  await expect(section).toBeVisible();
  await expect(section).toContainText('Ada Lovelace');
  await expect(section).toContainText('ada@example.test');
  await expect(page.getByTestId('account-mode-pill')).toHaveText('Multi-user');
  await page.screenshot({ path: testInfo.outputPath('account-identity.png') });

  // Hub down mid-session: red banner with Retry, mutations disabled.
  await page.route('**/api/user/settings', (route) =>
    route.fulfill({ status: 503, json: { error: { code: 'HUB_UNAVAILABLE', message: 'down', details: { retryable: true, hubStatus: 503 } } } }));
  await page.getByTestId('settings-nav-execution').click();
  await page.getByTestId('settings-nav-account').click();
  await expect(page.getByTestId('account-banner-hub')).toBeVisible({ timeout: T.long });
  await expect(page.getByTestId('account-secrets-add')).toBeDisabled();
  await page.screenshot({ path: testInfo.outputPath('account-hub-down.png') });
  await page.unroute('**/api/user/settings');
});

test('[P1] add, replace and delete a secret; devices list this device', async () => {
  const { page } = mu;
  await openSettingsViaAvatar(page);
  await page.getByTestId('settings-nav-account').click();
  await expect(page.getByTestId('account-secrets-empty')).toBeVisible({ timeout: T.medium });
  await page.getByTestId('account-secrets-add').click();
  const sheet = page.getByTestId('secret-sheet');
  await sheet.getByTestId('secret-sheet-name').selectOption('ANTHROPIC_API_KEY');
  await sheet.getByTestId('secret-sheet-value').fill('sk-ant-e2e-secret-value-k9Qz');
  await sheet.getByTestId('secret-sheet-save').click();
  await expect(sheet).toBeHidden({ timeout: T.medium });
  const row = page.locator('[data-secret-name="ANTHROPIC_API_KEY"]');
  await expect(row.getByTestId('account-secret-tail')).toHaveText('••••k9Qz');
  expect(await page.content()).not.toContain('sk-ant-e2e-secret-value');
  await row.getByTestId('account-secret-replace').click();
  await expect(page.getByTestId('secret-sheet-locked-name')).toHaveText('ANTHROPIC_API_KEY');
  await page.getByTestId('secret-sheet-value').fill('sk-ant-e2e-replacement-Zz99');
  await page.getByTestId('secret-sheet-save').click();
  await expect(row.getByTestId('account-secret-tail')).toHaveText('••••Zz99');
  await row.getByTestId('account-secret-delete').click();
  await page.getByTestId('confirm-danger-accept').click();
  await expect(row).toHaveCount(0, { timeout: T.medium });
  await expect(page.getByTestId('account-devices-table')).toContainText('This device');
});
