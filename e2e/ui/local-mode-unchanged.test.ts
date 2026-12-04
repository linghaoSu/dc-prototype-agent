// F12b · Invariant 1 — a local daemon: Account & keys shows the callout with no
// button, the avatar menu shows [Local], exactly one `/api/user/*` request is
// made (a 404), and Models & providers renders without credential badges.
import { expect, test } from '@/playwright/suite';
import { applyStandardMocks } from '@/playwright/mock-factory';
import { ensureRailOpen } from '@/playwright/rail';
import { T } from '@/timeouts';

/** Open Settings through the avatar menu (the rail's settings entry when signed in / local). */
async function openSettingsViaAvatar(page: import('@playwright/test').Page): Promise<boolean> {
  await page.getByText('Loading OpenDesign…').waitFor({ state: 'hidden', timeout: T.long }).catch(() => {});
  const account = page.getByTestId('entry-nav-account');
  const signedIn = await account.isVisible({ timeout: 2_000 }).catch(() => false);
  if (signedIn) {
    await account.click();
    await expect(page.getByTestId('account-mode-pill')).toHaveText('Local');
    await page.getByRole('menuitem', { name: /Settings/ }).first().click();
  } else {
    // Signed out, the rail item is the only settings entry (e2e contract).
    await ensureRailOpen(page);
    await page.getByTestId('entry-settings-button').click();
  }
  await expect(page.getByTestId('settings-nav-execution')).toBeVisible({ timeout: T.long });
  return signedIn;
}


test.describe.configure({ timeout: T.xlong });

test('[P0] local mode: callout, Local pill, single /api/user call, no badges', async ({ page }, testInfo) => {
  const userCalls: string[] = [];
  page.on('request', (req) => {
    if (new URL(req.url()).pathname.startsWith('/api/user/')) userCalls.push(req.url());
  });
  await applyStandardMocks(page);
  await page.goto('/');
  await openSettingsViaAvatar(page);
  await expect(page.getByTestId('credential-source-badge')).toHaveCount(0);
  await page.screenshot({ path: testInfo.outputPath('models-providers-local.png') });

  await page.getByTestId('settings-nav-account').click();
  const callout = page.getByTestId('account-hub-connect-callout');
  await expect(callout).toBeVisible({ timeout: T.medium });
  await expect(callout).toContainText('Connect to a hub');
  await expect(callout.locator('button')).toHaveCount(0);
  await expect(page.getByTestId('account-secrets-table')).toHaveCount(0);
  await expect(page.getByTestId('account-devices-table')).toHaveCount(0);
  await expect(page.getByTestId('account-mode-pill')).toHaveText('Local');
  await page.screenshot({ path: testInfo.outputPath('account-local.png') });

  // ALL `/api/user/*` traffic, not just the settings path: the one settings
  // GET that 404s is the entire budget in local mode (spec §1.1 Invariant 1).
  expect(userCalls.map((u) => new URL(u).pathname)).toEqual(['/api/user/settings']);
});
