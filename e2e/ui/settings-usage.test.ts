import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import type { Page } from '@playwright/test';
import type { UsageResponse } from '@open-design/contracts';
import { expect, test } from '@/playwright/suite';
import { openSettingsDialog, settingsSurface } from '@/playwright/app';
import { createFakeAgentRuntimes } from '@/playwright/fake-agents';
import { ensureRailOpen } from '@/playwright/rail';
import { T } from '@/timeouts';

let runtimes: Awaited<ReturnType<typeof createFakeAgentRuntimes>>;

test.beforeAll(async ({ toolsDev }) => {
  runtimes = await createFakeAgentRuntimes({ root: join(toolsDev.root, 'scratch', 'usage-fake-agents') });
});

async function resetConfig(page: Page) {
  const response = await page.request.put('/api/app-config', { data: { onboardingCompleted: true, agentId: 'mock', agentModels: {}, agentCliEnv: {}, skillId: null, designSystemId: null, odNextStrategyMode: 'off' } });
  expect(response.ok(), await response.text()).toBeTruthy();
}

test.beforeEach(async ({ page }) => {
  test.setTimeout(T.xlong);
  await resetConfig(page);
  const response = await page.request.put('/api/usage/budget', { data: { monthlyLimitUsd: null } });
  expect(response.ok(), await response.text()).toBeTruthy();
  const config = { mode: 'daemon', agentId: 'claude', agentModels: { claude: { model: 'sonnet', reasoning: 'default' } }, agentCliEnv: { claude: runtimes.claude.env }, skillId: null, designSystemId: null, onboardingCompleted: true };
  const configured = await page.request.put('/api/app-config', { data: config });
  expect(configured.ok(), await configured.text()).toBeTruthy();
  await page.addInitScript((value) => {
    localStorage.setItem('open-design:config', JSON.stringify(value));
    localStorage.setItem('open-design:locale', 'en');
  }, config);
});

test.afterEach(async ({ page }) => { await resetConfig(page); });

// Core witness: usage, prices, budgets, runs and auth all reach the real daemon.
// Only the agent executable is hermetic; no browser route replaces this ledger.
test('[P1] usage records a real run and preserves budget and frozen quotes across reload', async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 1600, height: 1100 });
  await page.goto('/', { waitUntil: 'domcontentloaded' });
  await expect(page.getByTestId('entry-rail-collapse')).toBeVisible({ timeout: T.long });
  await ensureRailOpen(page);
  const settings = await openSettingsDialog(page);
  await settings.getByTestId('settings-nav-usage').click();
  const usage = page.getByTestId('usage-section');
  await expect(usage.getByTestId('usage-budget')).toBeVisible();
  await usage.getByLabel('Monthly reminder amount (USD)').fill('25');
  const budgetSaved = page.waitForResponse((response) => new URL(response.url()).pathname === '/api/usage/budget' && response.request().method() === 'PUT', { timeout: T.medium });
  await usage.getByRole('button', { name: 'Save budget', exact: true }).click();
  expect((await budgetSaved).ok()).toBeTruthy();
  await expect(usage.getByLabel('Monthly reminder amount (USD)')).toHaveValue('25');
  await expect(usage.getByRole('button', { name: 'Refresh', exact: true })).toBeEnabled();

  const source = `Hermetic gateway ${randomUUID().slice(0, 8)}`;
  await saveQuote(page, source, '3');
  const projectId = `usage-${randomUUID()}`;
  const created = await page.request.post('/api/projects', { data: { id: projectId, name: 'Usage witness', skillId: null, designSystemId: null, metadata: { kind: 'prototype' } } });
  expect(created.ok(), await created.text()).toBeTruthy();
  const { conversationId } = await created.json() as { conversationId: string };
  const requestId = randomUUID();
  const run = await page.request.post('/api/runs', { data: { agentId: 'claude', projectId, conversationId, assistantMessageId: `assistant-${requestId}`, clientRequestId: requestId, message: 'Create the deterministic usage witness artifact', skillId: null, designSystemId: null, model: 'sonnet', reasoning: 'default' } });
  expect(run.ok(), await run.text()).toBeTruthy();
  const { runId } = await run.json() as { runId: string };
  await expect.poll(async () => {
    const status = await page.request.get(`/api/runs/${runId}`);
    expect(status.ok(), await status.text()).toBeTruthy();
    return (await status.json() as { status: string }).status;
  }, { timeout: T.long }).toBe('succeeded');
  await expect.poll(async () => (await readUsage(page)).attempts.find((attempt) => attempt.runId === runId)?.status, { timeout: T.medium }).toBe('settled');
  const recorded = (await readUsage(page)).attempts.find((attempt) => attempt.runId === runId)!;
  expect(recorded.cost).toMatchObject({ value: 0, availability: 'known', confidence: 'reported' });
  expect(recorded.tokens.input).toMatchObject({ value: 1, availability: 'known' });
  expect(recorded.tokens.output).toMatchObject({ value: 1, availability: 'known' });
  expect(recorded.tokens.total).toMatchObject({ value: null, availability: 'unknown' });
  // The fake CLI omits total/cache counters: prices alone cannot manufacture an estimate.
  expect(recorded.estimatedCost).toMatchObject({ value: null, availability: 'unknown' });
  expect(recorded.priceQuote).toMatchObject({ sourceLabel: source, inputUsdPerMillion: 3 });

  await usage.getByRole('button', { name: 'Refresh', exact: true }).click();
  const row = usage.getByRole('row').filter({ hasText: `Run ${runId.slice(0, 8)}, attempt 1` });
  await expect(row).toBeVisible();
  await expect(row.getByRole('cell').nth(3)).toContainText('$0');
  await expect(row.getByRole('cell').nth(4)).toContainText('Unknown');
  await row.locator('summary').click();
  await expect(row).toContainText(`Quote used: ${source}`);
  await expect(row).toContainText('Input $3, output $5 per million tokens');
  const screenshot = testInfo.outputPath('usage-real-ledger.png');
  await page.screenshot({ path: screenshot });
  await testInfo.attach('usage-real-ledger', { path: screenshot, contentType: 'image/png' });

  await saveQuote(page, source, '9');
  expect((await readUsage(page)).attempts.find((attempt) => attempt.runId === runId)?.priceQuote?.inputUsdPerMillion).toBe(3);
  await page.reload({ waitUntil: 'domcontentloaded' });
  const reopened = settingsSurface(page);
  await expect(reopened).toBeVisible();
  await reopened.getByTestId('settings-nav-usage').click();
  await expect(usage.getByLabel('Monthly reminder amount (USD)')).toHaveValue('25');
  await expect(usage).toContainText('Input $9, output $5 per million tokens');
  await expect(usage.getByRole('row').filter({ hasText: `Run ${runId.slice(0, 8)}, attempt 1` })).toBeVisible();
  const reloaded = testInfo.outputPath('usage-saved-reloaded.png');
  await page.screenshot({ path: reloaded });
  await testInfo.attach('usage-saved-reloaded', { path: reloaded, contentType: 'image/png' });
  expect((await readUsage(page)).budget?.monthlyLimitUsd).toBe(25);
});

async function readUsage(page: Page): Promise<UsageResponse> {
  const response = await page.request.get('/api/usage?scope=personal');
  expect(response.ok(), await response.text()).toBeTruthy();
  return await response.json() as UsageResponse;
}

async function saveQuote(page: Page, source: string, inputRate: string) {
  const usage = page.getByTestId('usage-section');
  const disclosure = usage.getByText('Add or replace a price quote', { exact: true }).locator('..');
  if (await disclosure.getAttribute('open') === null) await disclosure.locator('summary').click();
  await usage.getByLabel('Agent identifier', { exact: true }).fill('claude');
  await usage.getByLabel('Model identifier', { exact: true }).fill('sonnet');
  await usage.getByLabel('Price source or reference', { exact: true }).fill(source);
  await usage.getByLabel('Input USD per million tokens', { exact: true }).fill(inputRate);
  await usage.getByLabel('Output USD per million tokens', { exact: true }).fill('5');
  const saved = page.waitForResponse((response) => new URL(response.url()).pathname === '/api/usage/prices' && response.request().method() === 'PUT', { timeout: T.medium });
  await usage.getByRole('button', { name: 'Save price quote', exact: true }).click();
  const response = await saved;
  expect(response.ok(), await response.text()).toBeTruthy();
  expect(response.request().postDataJSON()).toEqual({ agentId: 'claude', model: 'sonnet', sourceLabel: source, inputUsdPerMillion: Number(inputRate), outputUsdPerMillion: 5, cacheReadUsdPerMillion: null, cacheWriteUsdPerMillion: null });
  await expect(usage.getByRole('button', { name: 'Refresh', exact: true })).toBeEnabled();
  await expect(usage).toContainText(source);
}
