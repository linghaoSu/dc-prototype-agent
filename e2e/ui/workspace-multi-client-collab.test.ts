import { mkdir } from 'node:fs/promises';

import type { Page } from '@playwright/test';

import {
  createCollabCluster,
  type CollabCluster,
} from '@/playwright/collab-cluster';
import { startFakeCollabHub } from '@/playwright/fake-collab-hub';
import { applyStandardMocks } from '@/playwright/mock-factory';
import { ensureRailOpen, openTeamProjectsTab } from '@/playwright/rail';
import { clusterTest as test, expect } from '@/playwright/suite';
import { clickPreviewToolbarAction } from '@/playwright/workspace';
import { T } from '@/timeouts';

const WORKSPACE_ID = 'ws-multi-client';
const PROJECT_NAME = 'Realtime shared workspace';
// A freshly pulled read-only mirror uses the compact design-file iframe before
// the richer FileViewer test-id variants mount. There is exactly one visible
// artifact iframe in this flow.
const PREVIEW_SELECTOR = 'iframe:visible';
const COLLAB_COMMENT_NOTE = 'Member asks for a clearer shared headline.';
const COLLAB_COMMENT_TARGET = {
  filePath: 'index.html',
  elementId: 'shared-heading',
  selector: '[data-od-id="shared-heading"]',
  label: 'h1',
  text: 'Owner version 1',
  htmlHint: '<h1>',
  position: { x: 0, y: 0, width: 0, height: 0 },
};

const OWNER = {
  controlKey: 'multi-client-owner-key',
  memberId: 'mem-multi-owner',
  name: 'Olivia Owner',
  role: 'owner' as const,
};
const MEMBER = {
  controlKey: 'multi-client-member-key',
  memberId: 'mem-multi-viewer',
  name: 'Mina Member',
  role: 'member' as const,
};

const ADAPTIVE_AUTHORITY_HEALTHY_SERIES =
  'open_design_workspace_authority_decisions_total' +
  '{mode="adaptive",source="sse",reason="healthy",outcome="allow"}';
const ADAPTIVE_AUTHORITY_UNHEALTHY_SERIES =
  'open_design_workspace_authority_decisions_total' +
  '{mode="adaptive",source="sse",reason="unhealthy",outcome="fallback"}';

test.describe.configure({ timeout: T.xlong * 5 });

test('[P0] strict SSE health suppresses authority reads and bounds event storms per account', async ({
  browser,
}, testInfo) => {
  const hubRoot = testInfo.outputPath('fake-authority-cache-hub');
  await mkdir(hubRoot, { recursive: true });
  const hub = await startFakeCollabHub({
    root: hubRoot,
    workspaceId: WORKSPACE_ID,
    workspaceName: 'Multi-client team',
    clients: [OWNER, MEMBER],
    strictAuthorityEvents: true,
  });
  const commonEnv = {
    OD_COLLAB_TRANSPORT: 'hub',
    OD_RESOURCE_TRANSPORT: 'hub',
    OD_TEAM_PROJECTS_TRANSPORT: 'hub',
    OD_WORKSPACE_AUTHORITY_CACHE_MODE: 'adaptive',
    OD_WORKSPACE_CONTEXT_SOURCE: 'hub',
    OD_HUB_URL: hub.url,
  };
  let cluster: CollabCluster | undefined;
  let failed = false;
  try {
    cluster = await test.step('start isolated owner and member clients', async () =>
      await createCollabCluster(browser, testInfo, [
        {
          id: 'authority-owner',
          env: {
            ...commonEnv,
            OD_HUB_CONTROL_KEY: OWNER.controlKey,
          },
        },
        {
          id: 'authority-member',
          env: {
            ...commonEnv,
            OD_HUB_CONTROL_KEY: MEMBER.controlKey,
          },
        },
      ]));
    const owner = cluster.clients['authority-owner']!;
    const member = cluster.clients['authority-member']!;

    await test.step('establish active workspaces and strict producer health', async () => {
      await Promise.all([
        pinWorkspace(owner.page, OWNER.memberId),
        pinWorkspace(member.page, MEMBER.memberId),
      ]);
      await expect.poll(
        () => [
          hub.eventSubscriberCount(OWNER.memberId),
          hub.eventSubscriberCount(MEMBER.memberId),
        ],
        { timeout: T.long },
      ).toEqual([1, 1]);
      await Promise.all([
        expectMetricGreaterThan(
          owner.runtime.url.daemon(),
          ADAPTIVE_AUTHORITY_HEALTHY_SERIES,
          0,
        ),
        expectMetricGreaterThan(
          member.runtime.url.daemon(),
          ADAPTIVE_AUTHORITY_HEALTHY_SERIES,
          0,
        ),
      ]);
      await Promise.all([
        waitForHubRequestCountToSettle(hub, OWNER.memberId, '/api/v1/workspaces'),
        waitForHubRequestCountToSettle(hub, MEMBER.memberId, '/api/v1/workspaces'),
      ]);
    });

    await test.step('serve concurrent exact-scoped display reads through the native Hub', async () => {
      const before = workspaceDirectoryCounts(hub);
      await Promise.all([
        readWorkspaceContextBurst(owner.page, OWNER, 50),
        readWorkspaceContextBurst(member.page, MEMBER, 50),
        readWorkspaceTeamDataBurst(owner.page, OWNER, 25),
        readWorkspaceTeamDataBurst(member.page, MEMBER, 25),
      ]);
      expect(workspaceDirectoryCounts(hub)).toEqual(before);
    });

    await test.step('bound duplicate workspace invalidations and return to zero-read steady state', async () => {
      const beforeStorm = workspaceDirectoryCounts(hub);
      for (let index = 0; index < 100; index += 1) {
        hub.emitEvent({
          type: 'workspace-context-changed',
          workspaceId: WORKSPACE_ID,
          revision: 'workspace-storm-1',
        });
      }
      await Promise.all([
        waitForHubRequestCountToSettle(hub, OWNER.memberId, '/api/v1/workspaces'),
        waitForHubRequestCountToSettle(hub, MEMBER.memberId, '/api/v1/workspaces'),
      ]);
      // An event can invalidate the exact cache after its leading refresh has
      // already started. The first post-storm read is then the one bounded
      // trailing revalidation; include it in the storm budget.
      await Promise.all([
        readWorkspaceContextBurst(owner.page, OWNER, 50),
        readWorkspaceContextBurst(member.page, MEMBER, 50),
      ]);
      await Promise.all([
        waitForHubRequestCountToSettle(hub, OWNER.memberId, '/api/v1/workspaces'),
        waitForHubRequestCountToSettle(hub, MEMBER.memberId, '/api/v1/workspaces'),
      ]);
      const afterRecovery = workspaceDirectoryCounts(hub);
      expect((afterRecovery[OWNER.memberId] ?? 0) - (beforeStorm[OWNER.memberId] ?? 0))
        .toBeLessThanOrEqual(3);
      expect((afterRecovery[MEMBER.memberId] ?? 0) - (beforeStorm[MEMBER.memberId] ?? 0))
        .toBeLessThanOrEqual(3);

      await Promise.all([
        readWorkspaceContextBurst(owner.page, OWNER, 50),
        readWorkspaceContextBurst(member.page, MEMBER, 50),
      ]);
      expect(workspaceDirectoryCounts(hub)).toEqual(afterRecovery);
    });

    await test.step('degrade only the disconnected account to the legacy authority floor', async () => {
      const ownerUnhealthyBefore = await readMetricCounter(
        owner.runtime.url.daemon(),
        ADAPTIVE_AUTHORITY_UNHEALTHY_SERIES,
      );
      hub.setEventsAvailable(OWNER.memberId, false);
      await expect.poll(
        () => hub.eventSubscriberCount(OWNER.memberId),
        { timeout: T.long },
      ).toBe(0);
      await expectMetricGreaterThan(
        owner.runtime.url.daemon(),
        ADAPTIVE_AUTHORITY_UNHEALTHY_SERIES,
        ownerUnhealthyBefore,
      );

      const before = workspaceDirectoryCounts(hub);
      // Keep asking the exact same read. The first requests may still use the
      // valid 15s lease; once it expires, the disconnected account must resume
      // a real directory verification instead of trusting stale SSE state.
      await expect.poll(
        async () => {
          await readWorkspaceContextBurst(owner.page, OWNER, 1);
          return workspaceDirectoryCounts(hub)[OWNER.memberId] ?? 0;
        },
        { timeout: T.long },
      ).toBeGreaterThan(before[OWNER.memberId] ?? 0);

      const memberBefore = workspaceDirectoryCounts(hub)[MEMBER.memberId] ?? 0;
      await readWorkspaceContextBurst(member.page, MEMBER, 50);
      expect(workspaceDirectoryCounts(hub)[MEMBER.memberId] ?? 0).toBe(memberBefore);
    });

    await test.step('reconnect, catch up, and restore the zero-read steady state', async () => {
      const ownerHealthyBefore = await readMetricCounter(
        owner.runtime.url.daemon(),
        ADAPTIVE_AUTHORITY_HEALTHY_SERIES,
      );
      hub.setEventsAvailable(OWNER.memberId, true);
      await expect.poll(
        () => hub.eventSubscriberCount(OWNER.memberId),
        { timeout: T.long },
      ).toBe(1);
      await expectMetricGreaterThan(
        owner.runtime.url.daemon(),
        ADAPTIVE_AUTHORITY_HEALTHY_SERIES,
        ownerHealthyBefore,
      );
      await waitForHubRequestCountToSettle(
        hub,
        OWNER.memberId,
        '/api/v1/workspaces',
      );

      const before = workspaceDirectoryCounts(hub)[OWNER.memberId] ?? 0;
      await readWorkspaceContextBurst(owner.page, OWNER, 50);
      expect(workspaceDirectoryCounts(hub)[OWNER.memberId] ?? 0).toBe(before);
    });
  } catch (error) {
    failed = true;
    await testInfo.attach('fake-authority-cache-hub-log', {
      body: JSON.stringify({
        commands: hub.commandLog,
        events: hub.eventLog,
        requests: hub.requestLog,
      }, null, 2),
      contentType: 'application/json',
    });
    throw error;
  } finally {
    await cluster?.close({ preserve: failed });
    await hub.close();
  }
});

test('[P0] two isolated clients converge shared plugins and skills without scope leaks', async ({
  browser,
}, testInfo) => {
  const hubRoot = testInfo.outputPath('fake-team-extension-hub');
  await mkdir(hubRoot, { recursive: true });
  const hub = await startFakeCollabHub({
    root: hubRoot,
    workspaceId: WORKSPACE_ID,
    workspaceName: 'Multi-client team',
    clients: [OWNER, MEMBER],
    includePersonalWorkspace: true,
  });
  const commonEnv = {
    OD_COLLAB_TRANSPORT: 'hub',
    OD_RESOURCE_TRANSPORT: 'hub',
    OD_TEAM_PROJECTS_TRANSPORT: 'hub',
    OD_WORKSPACE_CONTEXT_SOURCE: 'hub',
    OD_HUB_URL: hub.url,
  };
  let cluster: CollabCluster | undefined;
  let failed = false;
  const pluginId = `shared-plugin-${testInfo.workerIndex}-${Date.now()}`;
  const skillId = `shared-skill-${testInfo.workerIndex}-${Date.now()}`;
  try {
    cluster = await createCollabCluster(browser, testInfo, [
      {
        id: 'extension-owner',
        env: {
            ...commonEnv,
            OD_HUB_CONTROL_KEY: OWNER.controlKey,
          },
      },
      {
        id: 'extension-member',
        env: {
            ...commonEnv,
            OD_HUB_CONTROL_KEY: MEMBER.controlKey,
          },
      },
    ]);
    const ownerPage = cluster.clients['extension-owner']!.page;
    const memberPage = cluster.clients['extension-member']!.page;
    await Promise.all([
      applyStandardMocks(ownerPage),
      applyStandardMocks(memberPage),
      pinWorkspace(ownerPage, OWNER.memberId),
      pinWorkspace(memberPage, MEMBER.memberId),
    ]);
    await expect.poll(
      () => [
        hub.eventSubscriberCount(OWNER.memberId),
        hub.eventSubscriberCount(MEMBER.memberId),
      ],
      { timeout: T.long },
    ).toEqual([1, 1]);

    const projectId = await createProject(ownerPage);
    await writeProjectTextFile(
      ownerPage,
      projectId,
      'plugin-source/open-design.json',
      JSON.stringify({
        $schema: 'https://open-design.ai/schemas/plugin.v1.json',
        name: pluginId,
        title: 'Realtime Shared Plugin',
        version: '0.1.0',
        description: 'A real two-daemon extension fixture.',
        license: 'MIT',
        od: { kind: 'atom', capabilities: ['prompt:inject'] },
      }),
    );
    await writeProjectTextFile(
      ownerPage,
      projectId,
      'plugin-source/SKILL.md',
      `---\nname: ${pluginId}\ndescription: E2E shared plugin fixture.\n---\n# Fixture\n`,
    );
    const installPlugin = await ownerPage.request.post(
      `/api/projects/${projectId}/plugins/install-folder`,
      {
        data: { path: 'plugin-source' },
        headers: workspaceHeaders(OWNER),
        timeout: T.long,
      },
    );
    expect(installPlugin.ok(), await installPlugin.text()).toBeTruthy();
    const importSkill = await ownerPage.request.post('/api/skills/import', {
      data: {
        name: skillId,
        description: 'A real two-daemon Skill fixture.',
        body: '# Shared Skill\n\nReturn the shared skill fixture.',
      },
      headers: workspaceHeaders(OWNER),
      timeout: T.long,
    });
    expect(importSkill.ok(), await importSkill.text()).toBeTruthy();

    for (const [kind, resourceId] of [
      ['plugins', pluginId],
      ['skills', skillId],
    ] as const) {
      const shareStartedAt = Date.now();
      const share = await ownerPage.request.post(
        `/api/workspace/${kind}/${encodeURIComponent(resourceId)}/share`,
        { headers: workspaceHeaders(OWNER), timeout: T.long },
      );
      expect(share.ok(), await share.text()).toBeTruthy();
      await expect.poll(
        () => readTeamResourceIds(memberPage, MEMBER, kind),
        { timeout: T.medium },
      ).toContain(resourceId);
      expect(Date.now() - shareStartedAt).toBeLessThan(T.medium);
      await expect.poll(
        () => readLocalResourceIds(memberPage, MEMBER, kind),
        { timeout: T.medium },
      ).toContain(resourceId);

      if (kind === 'plugins') {
        const unshareStartedAt = Date.now();
        const unshare = await ownerPage.request.delete(
          `/api/workspace/${kind}/${encodeURIComponent(resourceId)}/share`,
          { headers: workspaceHeaders(OWNER), timeout: T.long },
        );
        expect(unshare.ok(), await unshare.text()).toBeTruthy();
        await expect.poll(
          () => readTeamResourceIds(memberPage, MEMBER, kind),
          { timeout: T.medium },
        ).not.toContain(resourceId);
        expect(Date.now() - unshareStartedAt).toBeLessThan(T.medium);
      }
    }

    await openHome(memberPage);
    await ensureRailOpen(memberPage);
    const remoteWorkspaceId = 'ws-created-remotely';
    const remoteWorkspaceName = 'Remote-created team';
    await expect(memberPage.getByRole('menu')).toHaveCount(0);
    const workspaceCreatedAt = Date.now();
    hub.addWorkspace(MEMBER.memberId, remoteWorkspaceId, remoteWorkspaceName);

    // The account event refreshes the rail cache even while the switcher is
    // closed. Opening it is only how this test observes the already-updated
    // state; it is not what triggers discovery.
    await expect.poll(
      async () => {
        const directory = await memberPage.request.get(
          '/api/workspace/directory',
          { timeout: T.long },
        );
        if (!directory.ok()) return [];
        const body = await directory.json() as {
          items?: Array<{ workspaceId?: string }>;
        };
        return body.items?.map((item) => item.workspaceId) ?? [];
      },
      { timeout: T.short },
    ).toContain(remoteWorkspaceId);
    const workspaceDirectoryLatencyMs = Date.now() - workspaceCreatedAt;
    expect(workspaceDirectoryLatencyMs).toBeLessThan(T.short);
    await testInfo.attach('remote-workspace-directory-latency', {
      body: JSON.stringify({ workspaceDirectoryLatencyMs }),
      contentType: 'application/json',
    });
    await memberPage.getByTestId('workspace-switcher').click();
    await expect(
      memberPage.getByRole('menu').getByRole('menuitem', { name: remoteWorkspaceName }),
    ).toBeVisible({ timeout: T.medium });
    expect(Date.now() - workspaceCreatedAt).toBeLessThan(T.medium);

    const ownerDirectory = await ownerPage.request.get('/api/workspace/directory', {
      timeout: T.long,
    });
    expect(ownerDirectory.ok(), await ownerDirectory.text()).toBeTruthy();
    const ownerDirectoryBody = await ownerDirectory.json() as {
      items?: Array<{ workspaceId?: string }>;
    };
    expect(ownerDirectoryBody.items?.map((item) => item.workspaceId) ?? [])
      .not.toContain(remoteWorkspaceId);

    await memberPage
      .getByRole('menu')
      .getByRole('menuitem', { name: remoteWorkspaceName })
      .click();
    await expect(memberPage.getByTestId('workspace-switcher')).toContainText(
      remoteWorkspaceName,
      { timeout: T.medium },
    );
    const remoteHeaders = addedWorkspaceHeaders(
      MEMBER,
      remoteWorkspaceId,
    );
    await expect(
      readTeamResourceIds(memberPage, MEMBER, 'skills', remoteHeaders),
    ).resolves.not.toContain(skillId);
    await expect(
      readLocalResourceIds(
        memberPage,
        MEMBER,
        'plugins',
        remoteHeaders,
      ),
    ).resolves.not.toContain(pluginId);
    await expect(
      readLocalResourceIds(
        memberPage,
        MEMBER,
        'skills',
        remoteHeaders,
      ),
    ).resolves.not.toContain(skillId);
    const unshareSkill = await ownerPage.request.delete(
      `/api/workspace/skills/${encodeURIComponent(skillId)}/share`,
      { headers: workspaceHeaders(OWNER), timeout: T.long },
    );
    expect(unshareSkill.ok(), await unshareSkill.text()).toBeTruthy();

    // The member was subscribed to the remote workspace while the original
    // team's retraction event fired. Switching back must catch up the missed
    // removal without reviving either resource from a different scope.
    await ensureRailOpen(memberPage);
    await memberPage.getByTestId('workspace-switcher').click();
    await memberPage
      .getByRole('menu')
      .getByRole('menuitem', { name: 'Multi-client team' })
      .click();
    await expect(memberPage.getByTestId('workspace-switcher')).toContainText(
      'Multi-client team',
      { timeout: T.medium },
    );
    await expect.poll(
      () => readTeamResourceIds(memberPage, MEMBER, 'skills'),
      { timeout: T.medium },
    ).not.toContain(skillId);
    await expect.poll(
      () => readLocalResourceIds(memberPage, MEMBER, 'skills'),
      { timeout: T.medium },
    ).not.toContain(skillId);
  } catch (error) {
    failed = true;
    await testInfo.attach('fake-team-extension-hub-log', {
      body: JSON.stringify({
        commands: hub.commandLog,
        events: hub.eventLog,
        requests: hub.requestLog,
      }, null, 2),
      contentType: 'application/json',
    });
    throw error;
  } finally {
    await cluster?.close({ preserve: failed });
    await hub.close();
  }
});

async function pinWorkspace(page: Page, workspaceMemberId: string): Promise<void> {
  const response = await page.request.put('/api/workspace/active', {
    data: { workspaceId: WORKSPACE_ID, workspaceMemberId },
    timeout: T.long,
  });
  expect(response.ok(), await response.text()).toBeTruthy();
}

async function openHome(page: Page): Promise<void> {
  await page.bringToFront();
  await page.goto('/', { waitUntil: 'domcontentloaded', timeout: T.xlong });
  await expect(page.getByText('Loading OpenDesign…')).toHaveCount(0, {
    timeout: T.xlong,
  });
  // Do not wait on the long-lived SSE response itself: Chromium may not emit
  // a response event until the stream yields its first chunk. The live
  // convergence assertions below are the actual connection contract.
  const privacyDialog = page
    .getByRole('dialog')
    .filter({ hasText: 'Help us improve OpenDesign' });
  if (await privacyDialog.isVisible().catch(() => false)) {
    await privacyDialog
      .getByRole('button', { name: /I get it|not now|got it|don't share/i })
      .click();
  }
}

async function expectWorkspaceRole(
  page: Page,
  role: 'admin' | 'member',
  canInviteMembers: boolean,
): Promise<void> {
  await expect.poll(
    async () => {
      const response = await page.request.get('/api/workspace/context', {
        // Keep the request identity fixed at the member's original role. The
        // expected role must come from the refreshed native Hub context, not from a
        // test header that mirrors the assertion.
        headers: workspaceHeaders(MEMBER),
        timeout: T.long,
      });
      if (!response.ok()) return null;
      const body = await response.json() as {
        context?: { role?: string; permissions?: { canInviteMembers?: boolean } } | null;
      };
      return body.context ?? null;
    },
    { timeout: T.long },
  ).toMatchObject({ role, permissions: { canInviteMembers } });
}

async function expectRosterRole(page: Page, role: 'admin' | 'member'): Promise<void> {
  await expect.poll(
    async () => {
      const response = await page.request.get('/api/workspace/members', {
        headers: workspaceHeaders(OWNER),
        timeout: T.long,
      });
      if (!response.ok()) return null;
      const body = await response.json() as {
        members?: Array<{ memberId?: string; role?: string }>;
      };
      return body.members?.find((entry) => entry.memberId === MEMBER.memberId) ?? null;
    },
    { timeout: T.long },
  ).toMatchObject({ memberId: MEMBER.memberId, role });
}

async function readWorkspaceContextBurst(
  page: Page,
  identity: typeof OWNER | typeof MEMBER,
  count: number,
): Promise<void> {
  const responses = await Promise.all(
    Array.from({ length: count }, () => page.request.get('/api/workspace/context', {
      headers: workspaceHeaders(identity),
      timeout: T.long,
    })),
  );
  for (const response of responses) {
    const raw = await response.text();
    expect(response.ok(), raw).toBeTruthy();
    const body = JSON.parse(raw) as {
      context?: { workspaceId?: string; workspaceMemberId?: string } | null;
    };
    expect(body.context).toMatchObject({
      workspaceId: WORKSPACE_ID,
      workspaceMemberId: identity.memberId,
    });
  }
}

async function readWorkspaceTeamDataBurst(
  page: Page,
  client: typeof OWNER | typeof MEMBER,
  count: number,
): Promise<void> {
  const responses = await Promise.all(
    Array.from({ length: count }, () => page.request.get(
      '/api/workspace/members',
      {
        headers: workspaceHeaders(client),
        timeout: T.long,
      },
    )),
  );
  for (const response of responses) {
    const raw = await response.text();
    expect(response.ok(), raw).toBeTruthy();
  }
}

function workspaceDirectoryCounts(hub: Awaited<ReturnType<typeof startFakeCollabHub>>):
  Record<string, number> {
  const counts: Record<string, number> = {};
  for (const request of hub.requestLog) {
    if (request.path !== '/api/v1/workspaces' || !request.memberId) continue;
    counts[request.memberId] = (counts[request.memberId] ?? 0) + 1;
  }
  return counts;
}

async function waitForHubRequestCountToSettle(
  hub: Awaited<ReturnType<typeof startFakeCollabHub>>,
  memberId: string,
  path: string,
): Promise<void> {
  let previous = -1;
  let stableSamples = 0;
  await expect.poll(
    () => {
      const current = hub.requestLog.filter(
        (request) => request.memberId === memberId && request.path === path,
      ).length;
      stableSamples = current === previous ? stableSamples + 1 : 0;
      previous = current;
      return stableSamples;
    },
    // Require a real quiescence window after leading and trailing refreshes,
    // rather than sampling only the first short gap between them.
    { intervals: [100], timeout: T.medium },
  ).toBeGreaterThanOrEqual(20);
}

async function readMetricCounter(
  daemonUrl: string,
  series: string,
): Promise<number> {
  const response = await fetch(new URL('/api/metrics', daemonUrl));
  if (!response.ok) {
    throw new Error(`metrics ${response.status}: ${await response.text()}`);
  }
  const line = (await response.text())
    .split('\n')
    .find((entry) => entry.startsWith(`${series} `));
  return Number(line?.slice(series.length + 1).trim() ?? 0);
}

async function expectMetricGreaterThan(
  daemonUrl: string,
  series: string,
  floor: number,
): Promise<void> {
  await expect.poll(
    () => readMetricCounter(daemonUrl, series),
    { timeout: T.long },
  ).toBeGreaterThan(floor);
}

async function createProject(page: Page): Promise<string> {
  const id = `multi-client-${Date.now()}`;
  const response = await page.request.post('/api/projects', {
    data: {
      id,
      name: PROJECT_NAME,
      skillId: null,
      designSystemId: null,
      metadata: { kind: 'prototype' },
    },
    headers: workspaceHeaders(OWNER),
    timeout: T.long,
  });
  expect(response.ok(), await response.text()).toBeTruthy();
  const body = await response.json() as { project?: { id?: string } };
  if (!body.project?.id) {
    throw new Error(`project create response missing id: ${JSON.stringify(body)}`);
  }
  return body.project.id;
}

async function firstConversationId(
  page: Page,
  projectId: string,
  identity: typeof OWNER | typeof MEMBER,
): Promise<string> {
  const response = await page.request.get(`/api/projects/${projectId}/conversations`, {
    headers: workspaceHeaders(identity),
    timeout: T.long,
  });
  expect(response.ok(), await response.text()).toBeTruthy();
  const body = await response.json() as {
    conversations?: Array<{ id?: string; updatedAt?: number }>;
  };
  const conversation = [...(body.conversations ?? [])]
    .sort((left, right) => (right.updatedAt ?? 0) - (left.updatedAt ?? 0))[0];
  if (!conversation?.id) {
    throw new Error(`project ${projectId} has no routable conversation`);
  }
  return conversation.id;
}

async function writeHtml(page: Page, projectId: string, content: string): Promise<void> {
  const response = await page.request.post(`/api/projects/${projectId}/files`, {
    data: {
      name: 'index.html',
      content,
      artifactManifest: {
        version: 1,
        kind: 'html',
        title: PROJECT_NAME,
        entry: 'index.html',
        renderer: 'html',
        exports: ['html'],
      },
    },
    headers: workspaceHeaders(OWNER),
    timeout: T.long,
  });
  expect(response.ok(), await response.text()).toBeTruthy();
}

async function writeProjectTextFile(
  page: Page,
  projectId: string,
  name: string,
  content: string,
): Promise<void> {
  const response = await page.request.post(`/api/projects/${projectId}/files`, {
    data: { name, content },
    headers: workspaceHeaders(OWNER),
    timeout: T.long,
  });
  expect(response.ok(), await response.text()).toBeTruthy();
}

async function readTeamResourceIds(
  page: Page,
  identity: typeof OWNER | typeof MEMBER,
  kind: 'plugins' | 'skills',
  headers = workspaceHeaders(identity),
): Promise<string[]> {
  const response = await page.request.get(`/api/workspace/${kind}/team`, {
    headers,
    timeout: T.long,
  });
  if (!response.ok()) return [];
  const body = await response.json() as { ids?: string[] };
  return body.ids ?? [];
}

async function readLocalResourceIds(
  page: Page,
  identity: typeof OWNER | typeof MEMBER,
  kind: 'plugins' | 'skills',
  headers = workspaceHeaders(identity),
): Promise<string[]> {
  const response = await page.request.get(`/api/${kind}`, {
    headers,
    timeout: T.long,
  });
  if (!response.ok()) return [];
  const body = await response.json() as {
    plugins?: Array<{ id?: string }>;
    skills?: Array<{ id?: string }>;
  };
  return (kind === 'plugins' ? body.plugins : body.skills)
    ?.flatMap((resource) => resource.id ? [resource.id] : []) ?? [];
}

function workspaceHeaders(identity: typeof OWNER | typeof MEMBER): Record<string, string> {
  return {
    'x-od-workspace-id': WORKSPACE_ID,
    'x-od-workspace-type': 'team',
    'x-od-workspace-member-id': identity.memberId,
    'x-od-workspace-role': identity.role,
    'x-od-workspace-member-status': 'active',
    'x-od-workspace-lifecycle-state': 'active',
    'x-od-workspace-can-share-projects': 'true',
    'x-od-workspace-can-write-synced-files': 'true',
  };
}

function addedWorkspaceHeaders(
  identity: typeof OWNER | typeof MEMBER,
  workspaceId: string,
): Record<string, string> {
  return {
    'x-od-workspace-id': workspaceId,
    'x-od-workspace-type': 'team',
    'x-od-workspace-member-id': `member-${identity.memberId}-${workspaceId}`,
    'x-od-workspace-role': 'owner',
    'x-od-workspace-member-status': 'active',
    'x-od-workspace-lifecycle-state': 'active',
  };
}

function htmlFor(heading: string): string {
  return `<!doctype html><html><body><main><h1 data-od-id="shared-heading">${heading}</h1></main></body></html>`;
}

function isProjectPull(args: readonly string[]): boolean {
  return (
    (args[0] === 'team-projects' && args[1] === 'pull') ||
    (args[0] === 'resource' && args[1] === 'pull')
  );
}

function projectPullVersion(args: readonly string[]): number {
  const flagIndex = args.indexOf('--expected-version');
  if (flagIndex >= 0) return Number(args[flagIndex + 1] ?? 0);
  return 0;
}
