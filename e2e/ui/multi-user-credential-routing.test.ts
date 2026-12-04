// P1/P3 · credential routing in the browser on a multi-user daemon
// (OD_CREDENTIAL_SCOPES=enforce) against the fake hub's credential endpoints:
//
//   A: Settings → Account & keys → My credentials → New → API key (pasted)
//      → a run in A's team project fails with "Bind a credential"
//      → that button opens the project's Runner credentials
//      → binding the new key flips the Claude row's "In effect" line.
//   B: a project nobody bound → the failure card names the problem and
//      offers "Bind a credential".
//
// Projects live in each member's personal workspace: a team workspace's
// project list needs the hub's team-project catalog, which the fake hub does
// not serve. Team-scope routing (workspace bindings, a teammate's run through
// someone else's credential, revocation) is pinned at the daemon boundary.
//
// The daemon-boundary contract (child env, revocation, provider runtime) is
// pinned by e2e/tests/auth/multi-user-credential-routing.test.ts; this spec is
// the browser witness of the panels and the failure card.
import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import type { APIRequestContext, Page } from '@playwright/test';

import { clusterTest as test, expect } from '@/playwright/suite';
import {
  MULTI_USER_MEMBER_A,
  MULTI_USER_MEMBER_B,
  signInThroughGate,
  startMultiUserRuntime,
  type MultiUserRuntime,
} from '@/playwright/multi-user';
import { e2eWorkspaceRoot } from '@/tools-dev/runtime';
import { T } from '@/timeouts';

const TRACE_ID = 'e2ecred1-0000-4000-8000-000000000002';
const SECRET = 'sk-ui-routed-key-value-9Zq4';

async function writeRecording(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true });
  const lines = [
    { type: 'meta', source: { provider: 'e2e', trace_id: TRACE_ID }, agent: 'claude', model: 'mock', outcome: 'succeeded', duration_ms: 10, tool_call_count: 0, error_count: 0, total_tokens: 8, tags: ['e2e'], user_input: 'credential routing ui', timestamp: '2026-10-31T00:00:00.000Z', session_id: TRACE_ID },
    { type: 'report', content: 'Done.' },
  ];
  await writeFile(join(dir, `${TRACE_ID}.jsonl`), lines.map((line) => JSON.stringify(line)).join('\n') + '\n');
}

/**
 * A project in the caller's own (personal) workspace. Team-workspace project
 * lists need the hub's team-project catalog, which the fake hub does not
 * serve; team-scope routing is pinned by the vitest daemon-boundary spec.
 */
async function createProject(request: APIRequestContext, webUrl: string, name: string): Promise<string> {
  const response = await request.post(new URL('/api/projects', webUrl).toString(), {
    headers: { origin: new URL(webUrl).origin },
    data: { designSystemId: null, id: randomUUID(), metadata: { kind: 'prototype' }, name, pendingPrompt: null, skillId: null },
  });
  expect(response.status(), await response.text()).toBe(200);
  return ((await response.json()) as { project: { id: string } }).project.id;
}

async function sendPrompt(page: Page, prompt: string): Promise<void> {
  const input = page.getByTestId('chat-composer-input');
  await expect(input).toBeVisible({ timeout: T.xlong });
  await input.click();
  await input.fill(prompt);
  const send = page.getByTestId('chat-send');
  await expect(send).toBeEnabled({ timeout: T.long });
  await Promise.all([
    page.waitForResponse((r) => r.request().method() === 'POST' && new URL(r.url()).pathname === '/api/runs', { timeout: T.long }),
    send.click({ timeout: T.long }),
  ]);
}

/** The API-key field is paste-only (typed keystrokes are swallowed): paste like a user would. */
async function pasteInto(page: Page, testId: string, value: string): Promise<void> {
  await page.getByTestId(testId).evaluate((element, text) => {
    const data = new DataTransfer();
    data.setData('text/plain', text);
    element.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
  }, value);
}

// First visits compile Next dev routes (settings, project, a second browser context).
test.describe.configure({ timeout: T.xlong * 5 });

let mu: MultiUserRuntime;

test.beforeAll(async ({ browser }, testInfo) => {
  test.setTimeout(T.xlong * 4);
  const recordings = join(e2eWorkspaceRoot(), '.tmp', 'e2e', `credential-routing-ui-${process.pid}-${testInfo.workerIndex}`, 'recordings');
  await writeRecording(recordings);
  mu = await startMultiUserRuntime(browser, testInfo, {
    OD_CREDENTIAL_SCOPES: 'enforce',
    PATH: `${join(e2eWorkspaceRoot(), 'mocks', 'bin')}:${process.env.PATH ?? ''}`,
    OD_MOCKS_TRACE: TRACE_ID,
    OD_MOCKS_RECORDINGS_DIR: recordings,
    OD_MOCKS_NO_DELAY: '1',
  });
});

test.afterAll(async () => {
  await mu?.close();
});

test('[P1] My credentials → Bind a credential → In effect; a teammate without a binding sees the failure card', async ({}, testInfo) => {
  const { page, context, webUrl } = mu;

  // ---- A: new API key credential in My credentials ----------------------------------------
  await signInThroughGate(page, MULTI_USER_MEMBER_A.memberId);
  const projectA = await createProject(context.request, webUrl, 'A credential routing');

  // `/settings` is the full-page Settings surface (the rail may be collapsed at this viewport).
  await page.goto('/settings', { waitUntil: 'domcontentloaded', timeout: T.xlong });
  await page.getByTestId('settings-nav-account').click({ timeout: T.xlong });
  await page.getByTestId('my-credentials-new').click({ timeout: T.long });
  await page.getByTestId('new-credential-source-api-key').click();
  await page.getByTestId('new-credential-name').fill('Team Claude key');
  await page.getByTestId('new-credential-runner').selectOption('claude');
  await pasteInto(page, 'new-credential-secret', SECRET);
  await page.getByTestId('new-credential-save').click();
  await expect(page.getByTestId('new-credential-dialog')).toBeHidden({ timeout: T.long });
  const row = page.getByTestId('my-credential-row').filter({ hasText: 'Team Claude key' });
  await expect(row).toBeVisible({ timeout: T.long });
  expect(await page.content()).not.toContain(SECRET);
  const credential = mu.hub.credentialsOf(MULTI_USER_MEMBER_A.memberId).find((c) => c.name === 'Team Claude key');
  expect(credential).toMatchObject({ kind: 'native-api-key', agents: ['claude'], envName: 'ANTHROPIC_API_KEY', tail: SECRET.slice(-4) });
  await page.screenshot({ path: testInfo.outputPath('my-credentials.png') });

  // ---- A: a run without a binding fails; "Bind a credential" opens the project panel --------
  await page.goto(`/projects/${projectA}`, { waitUntil: 'domcontentloaded', timeout: T.xlong });
  await sendPrompt(page, 'Make a landing page');
  const bindCta = page.getByTestId('chat-error-bind-credential');
  await expect(bindCta).toBeVisible({ timeout: T.xlong });
  await expect(page.getByText('No usable credential for this run')).toBeVisible();
  await bindCta.click();

  const panel = page.getByTestId('project-runner-credentials');
  await expect(panel).toBeVisible({ timeout: T.long });
  const claudeRow = panel.locator('[data-testid="runner-credential-row"][data-runner="claude"]');
  const effective = claudeRow.getByTestId('runner-credential-effective');
  await expect(effective).toHaveAttribute('data-state', 'blocked', { timeout: T.long });
  await claudeRow.getByTestId('runner-credential-select').selectOption(`credential:${credential!.id}`);
  await expect(effective).toHaveAttribute('data-state', 'routed', { timeout: T.long });
  await expect(effective).toContainText('Team Claude key');
  await expect(effective).toContainText(/In effect/);
  expect(mu.hub.credentialBindings()).toEqual(expect.arrayContaining([expect.objectContaining({ scopeKind: 'project', scopeRef: projectA, workspaceId: `personal-${MULTI_USER_MEMBER_A.memberId}`, runner: 'claude', credentialId: credential!.id })]));
  await page.screenshot({ path: testInfo.outputPath('project-runner-credentials.png') });

  // ---- B: an unbound project → the failure card offers to bind -----------------------------
  // Same browser, B's session: sign A out, then through the gate as B.
  const logout = await context.request.post(new URL('/api/auth/logout', webUrl).toString(), { headers: { origin: new URL(webUrl).origin } });
  expect(logout.ok(), await logout.text()).toBe(true);
  await signInThroughGate(page, MULTI_USER_MEMBER_B.memberId);
  const projectB = await createProject(context.request, webUrl, 'B unbound project');
  await page.goto(`/projects/${projectB}`, { waitUntil: 'domcontentloaded', timeout: T.xlong });
  await sendPrompt(page, 'Make a pricing page');
  await expect(page.getByTestId('chat-error-bind-credential')).toBeVisible({ timeout: T.xlong });
  await expect(page.getByText('No usable credential for this run')).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath('teammate-failure-card.png') });
});
