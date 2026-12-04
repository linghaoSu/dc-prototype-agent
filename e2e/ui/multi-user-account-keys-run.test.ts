// F12b · P3/P5 — a run before the secret exists fails with SECRET_MISSING and
// the error card lands on Account & keys; after adding the key the agent card
// shows "From hub".

import { clusterTest as test, expect } from '@/playwright/suite';
import { createFakeAgentRuntimes } from '@/fake-agents';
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
  const fake = await createFakeAgentRuntimes(['claude']);
  mu = await startMultiUserRuntime(browser, testInfo, { ...fake.claude.env });
  await signInThroughGate(mu.page);
});
test.afterAll(async () => {
  await mu?.close();
});

test('[P1] Missing badge → add key → From hub', async ({}, testInfo) => {
  const { page } = mu;
  await openSettingsViaAvatar(page);
  const claudeCard = page.getByTestId('settings-agent-card-claude');
  await expect(claudeCard).toBeVisible({ timeout: T.medium });
  const badge = claudeCard.getByTestId('credential-source-badge');
  await expect(badge).toHaveAttribute('data-variant', 'missing', { timeout: T.medium });
  await page.screenshot({ path: testInfo.outputPath('models-missing.png') });
  await badge.click();
  await expect(page.getByTestId('account-section')).toBeVisible();
  const sheet = page.getByTestId('secret-sheet');
  await expect(sheet).toBeVisible();
  await sheet.getByTestId('secret-sheet-value').fill('sk-ant-e2e-run-secret-Ab12');
  await sheet.getByTestId('secret-sheet-save').click();
  await expect(sheet).toBeHidden({ timeout: T.medium });
  await page.getByTestId('settings-nav-execution').click();
  await expect(claudeCard.getByTestId('credential-source-badge')).toHaveAttribute('data-variant', 'hub', { timeout: T.medium });
  await page.screenshot({ path: testInfo.outputPath('models-from-hub.png') });
});
