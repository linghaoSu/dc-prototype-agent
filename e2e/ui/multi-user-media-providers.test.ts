// F13a · U1 — Settings → Media providers on a multi-user daemon against the
// fake hub: the OpenAI card shows a "Missing" badge and no key input; the badge
// deep-links into Account & keys with `MEDIA_API_KEY:openai` pre-filled; saving
// the secret flips the badge to "From hub". Screenshot pair for the PR.
import { clusterTest as test, expect } from '@/playwright/suite';
import { startMultiUserRuntime, signInThroughGate, type MultiUserRuntime } from '@/playwright/multi-user';
import { T } from '@/timeouts';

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

test('[P1] OpenAI card: Missing badge, no key input → sheet pre-filled → From hub after save', async ({}, testInfo) => {
  const { page } = mu;
  await openSettingsViaAvatar(page);
  await page.getByTestId('settings-nav-media').click();
  await page.getByRole('tab', { name: /OpenAI/ }).first().click();

  const badge = page.getByTestId('credential-source-badge');
  await expect(badge).toBeVisible({ timeout: T.long });
  await expect(badge).toHaveAttribute('data-variant', 'missing');
  await expect(badge).toContainText('MEDIA_API_KEY:openai');
  await expect(page.getByLabel('OpenAI API key')).toHaveCount(0);
  await expect(page.getByTestId('media-provider-key-managed')).toContainText('MEDIA_API_KEY:openai');
  // Base URL / Model stay editable.
  await expect(page.getByLabel('OpenAI Base URL')).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath('media-provider-missing.png') });

  // Badge → Account & keys, sheet pre-filled with the media prefix + provider id.
  await badge.click();
  await expect(page.getByTestId('account-section')).toBeVisible({ timeout: T.medium });
  const sheet = page.getByTestId('secret-sheet');
  await expect(sheet).toBeVisible();
  await expect(sheet.getByTestId('secret-sheet-name')).toHaveValue('MEDIA_API_KEY');
  await expect(sheet.getByTestId('secret-sheet-profile-id')).toHaveValue('openai');
  await expect(sheet.getByTestId('secret-sheet-preview')).toContainText('MEDIA_API_KEY:openai');
  await page.screenshot({ path: testInfo.outputPath('media-provider-secret-sheet.png') });
  await sheet.getByTestId('secret-sheet-value').fill('sk-media-e2e-secret-value-Ab12');
  await sheet.getByTestId('secret-sheet-save').click();
  await expect(sheet).toBeHidden({ timeout: T.medium });
  await expect(page.locator('[data-secret-name="MEDIA_API_KEY:openai"]').getByTestId('account-secret-tail')).toHaveText('••••Ab12');
  expect(await page.content()).not.toContain('sk-media-e2e-secret-value');

  // Back on the card: From hub, still no key input, no tail anywhere.
  await page.getByTestId('settings-nav-media').click();
  await page.getByRole('tab', { name: /OpenAI/ }).first().click();
  await expect(page.getByTestId('credential-source-badge')).toHaveAttribute('data-variant', 'hub', { timeout: T.medium });
  await expect(page.getByTestId('credential-source-badge')).toContainText('MEDIA_API_KEY:openai');
  await expect(page.getByLabel('OpenAI API key')).toHaveCount(0);
  await page.screenshot({ path: testInfo.outputPath('media-provider-from-hub.png') });
});
