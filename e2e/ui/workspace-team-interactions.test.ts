import { randomUUID } from 'node:crypto';
import type { Page, Route } from '@playwright/test';

import { expect, test } from '@/playwright/suite';
import { applyStandardMocks } from '@/playwright/mock-factory';
import { ensureRailOpen, openTeamProjectsTab } from '@/playwright/rail';
import { T } from '@/timeouts';

type WorkspaceRole = 'owner' | 'member';

type WorkspaceFixture = {
  workspaceId: string;
  workspaceName: string;
  workspaceType: 'personal' | 'team';
  workspaceMemberId: string;
  role: WorkspaceRole;
  memberStatus: 'active';
  lifecycleState: 'active' | 'locked';
  permissions: {
    canInviteMembers: boolean;
    canViewWorkspaceSettings: boolean;
    canManageSharedResources: boolean;
    canShareProjects: boolean;
    canWriteSyncedFiles: boolean;
  };
};

const PERSONAL: WorkspaceFixture = workspace({
  workspaceId: 'ui-ws-personal',
  workspaceName: 'Ada workspace',
  workspaceType: 'personal',
  workspaceMemberId: 'ui-wm-personal',
  role: 'owner',
});

const TEAM_OWNER: WorkspaceFixture = workspace({
  workspaceId: 'ui-ws-team',
  workspaceName: 'Atlas Team',
  workspaceType: 'team',
  workspaceMemberId: 'ui-wm-owner',
  role: 'owner',
});

const TEAM_MEMBER: WorkspaceFixture = workspace({
  workspaceId: 'ui-ws-member',
  workspaceName: 'Readonly Team',
  workspaceType: 'team',
  workspaceMemberId: 'ui-wm-member',
  role: 'member',
});

const TEAM_SECOND: WorkspaceFixture = workspace({
  workspaceId: 'ui-ws-team-second',
  workspaceName: 'Beacon Team',
  workspaceType: 'team',
  workspaceMemberId: 'ui-wm-second-owner',
  role: 'owner',
});

const TEAM_LOCKED: WorkspaceFixture = {
  ...TEAM_OWNER,
  workspaceName: 'Locked Atlas Team',
  lifecycleState: 'locked',
  permissions: {
    ...TEAM_OWNER.permissions,
    canInviteMembers: false,
    canManageSharedResources: false,
    canShareProjects: false,
    canWriteSyncedFiles: false,
  },
};

const TEAM_UNLOCKED: WorkspaceFixture = {
  ...TEAM_OWNER,
  workspaceName: TEAM_LOCKED.workspaceName,
};

type WorkspaceMocks = {
  activeBodies: Array<{ workspaceId?: string; workspaceMemberId?: string }>;
  memberBodies: Array<{
    members?: Array<{
      target?: { kind?: 'username'; username?: string };
      accessRole?: 'reporter' | 'developer' | 'maintainer';
    }>;
  }>;
  activeWorkspaceId: () => string;
  setCurrent: (workspace: WorkspaceFixture) => void;
  setDirectoryUnavailable: (unavailable: boolean) => void;
};

type WorkspaceProjectMove = {
  body: { visibility?: string };
  headers: Record<string, string>;
};

const LOCAL_TEAM_DRAFT = {
  id: 'ui-team-draft',
  name: 'Workspace launch plan',
  skillId: null,
  designSystemId: null,
  createdAt: 1_720_000_000_000,
  updatedAt: 1_720_000_001_000,
  metadata: {
    kind: 'prototype',
    nameSource: 'user',
  },
};

const PERSONAL_DRAFT = {
  ...LOCAL_TEAM_DRAFT,
  id: 'ui-personal-draft',
  name: 'Personal roadmap',
};

const SWITCHED_TEAM_DRAFT = {
  ...LOCAL_TEAM_DRAFT,
  id: 'ui-switched-team-draft',
  name: 'Atlas launch board',
};

test.describe.configure({ timeout: T.xlong });

test.beforeEach(async ({ page }) => {
  await applyStandardMocks(page);
});

test('[P0] workspace switcher changes identity, returns Home, and exposes team navigation', async ({
  page,
}) => {
  const mocks = await wireWorkspaceMocks(page, PERSONAL, [PERSONAL, TEAM_OWNER]);
  await gotoHome(page);
  await ensureRailOpen(page);

  await expect(page.getByTestId('workspace-switcher')).toContainText('Ada workspace');
  await expect(page.getByTestId('entry-nav-drafts')).toContainText('All projects');
  await expect(page.getByTestId('entry-nav-all-projects')).toHaveCount(0);

  await page.getByTestId('entry-nav-design-systems').click();
  await expect(page).toHaveURL(/\/design-systems$/);

  await page.getByTestId('workspace-switcher').click();
  const menu = page.getByRole('menu');
  await expect(menu.getByRole('menuitem', { name: 'Ada workspace' })).toHaveAttribute(
    'aria-current',
    'true',
  );
  await menu.getByRole('menuitem', { name: 'Atlas Team' }).click();

  await expect.poll(() => mocks.activeBodies).toEqual([
    {
      workspaceId: TEAM_OWNER.workspaceId,
      workspaceMemberId: TEAM_OWNER.workspaceMemberId,
    },
  ]);
  await expect(page.getByTestId('workspace-switcher')).toContainText('Atlas Team');
  await expect(page.getByTestId('entry-view-home')).toBeVisible();
  await expect(page).toHaveURL(/\/$/);
  // One 全部项目 entry in a team workspace too (OPEND-3108): 团队项目 is a tab
  // on that page, not a second rail destination.
  await expect(page.getByTestId('entry-nav-drafts')).toContainText('All projects');
  await expect(page.getByTestId('entry-nav-all-projects')).toHaveCount(0);

  await page.getByTestId('workspace-switcher').click();
  await expect(
    page.getByRole('menu').getByRole('menuitem', { name: 'Atlas Team' }),
  ).toHaveAttribute('aria-current', 'true');
});

test('[P1] New team adopts a GitLab group and activates the native Workspace', async ({
  page,
}) => {
  const directory = [PERSONAL];
  const mocks = await wireWorkspaceMocks(page, PERSONAL, directory);
  const createBodies: Array<Record<string, unknown>> = [];
  await page.route('**/api/user/gitlab/groups**', async (route) => {
    await route.fulfill({
      json: {
        personal: {
          workspaceId: PERSONAL.workspaceId,
          fullPath: 'ada',
          mergePolicy: 'direct_merge',
        },
        items: [
          {
            id: 3001,
            fullPath: 'platform/beacon',
            fullName: 'Platform / Beacon',
            accessLevel: 50,
            workspaceId: TEAM_SECOND.workspaceId,
            mergePolicy: 'requires_approval',
            requiredApprovals: 1,
            parentId: 3000,
            isWorkspace: false,
          },
        ],
        page: 1,
        perPage: 100,
        total: 1,
      },
    });
  });
  await page.route('**/api/workspaces', async (route) => {
    const body = route.request().postDataJSON() as Record<string, unknown>;
    createBodies.push(body);
    directory.push(TEAM_SECOND);
    await route.fulfill({
      status: 200,
      json: {
        workspace: TEAM_SECOND,
        gitlab: {
          id: 3001,
          fullPath: 'platform/beacon',
          webUrl: 'https://gitlab.example.test/platform/beacon',
          visibility: 'private',
        },
      },
    });
  });
  await gotoHome(page);
  await ensureRailOpen(page);

  await page.getByTestId('workspace-switcher').click();
  const createTeam = page.getByTestId('entry-nav-create-team');
  await expect(createTeam).not.toHaveAttribute('href');
  await createTeam.click();
  await expect(page.getByTestId('create-workspace-dialog')).toBeVisible();
  await page.getByTestId('create-workspace-group').selectOption('3001');
  await page.getByTestId('create-workspace-submit').click();

  await expect.poll(() => createBodies).toEqual([{ groupId: 3001 }]);
  await expect.poll(() => mocks.activeBodies).toEqual([{
    workspaceId: TEAM_SECOND.workspaceId,
    workspaceMemberId: TEAM_SECOND.workspaceMemberId,
  }]);
  await expect(page.getByTestId('workspace-switcher')).toContainText(
    TEAM_SECOND.workspaceName,
  );
});

test('[P0] failed workspace switch stays on the original identity and keeps retry available', async ({
  page,
}) => {
  await wireWorkspaceMocks(page, PERSONAL, [PERSONAL, TEAM_OWNER]);
  let failedSwitches = 0;
  await page.route('**/api/workspace/active', async (route) => {
    failedSwitches += 1;
    await route.fulfill({ status: 503, json: { error: 'workspace_switch_unavailable' } });
  });
  await gotoHome(page);
  await ensureRailOpen(page);

  await page.getByTestId('entry-nav-design-systems').click();
  await expect(page).toHaveURL(/\/design-systems$/);
  await page.getByTestId('workspace-switcher').click();
  const menu = page.getByRole('menu');
  await menu.getByRole('menuitem', { name: 'Atlas Team' }).click();

  await expect.poll(() => failedSwitches).toBe(1);
  await expect(page.getByTestId('workspace-switcher')).toContainText('Ada workspace');
  await expect(page.getByTestId('entry-nav-all-projects')).toHaveCount(0);
  await expect(page).toHaveURL(/\/design-systems$/);
  await expect(menu).toBeVisible();
  await expect(menu.getByRole('menuitem', { name: 'Atlas Team' })).toBeEnabled();
  await expect(menu.getByRole('menuitem', { name: 'Ada workspace' })).toHaveAttribute(
    'aria-current',
    'true',
  );
});

test('[P0] workspace switch clears the previous project list before the next scope resolves', async ({
  page,
}) => {
  await wireWorkspaceMocks(page, PERSONAL, [PERSONAL, TEAM_OWNER]);
  let releaseTeamProjects!: () => void;
  const teamProjectsGate = new Promise<void>((resolve) => {
    releaseTeamProjects = resolve;
  });
  let teamProjectsRequested = false;

  await page.route('**/api/workspaces/*/projects**', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (request.method() !== 'GET' || !url.pathname.endsWith('/projects')) {
      await route.fallback();
      return;
    }
    if (url.pathname.includes(`/${PERSONAL.workspaceId}/`)) {
      await route.fulfill({
        json: {
          projects: [
            scopedProjectSummary(PERSONAL_DRAFT, PERSONAL, 'personal'),
          ],
        },
      });
      return;
    }
    if (url.pathname.includes(`/${TEAM_OWNER.workspaceId}/`)) {
      teamProjectsRequested = true;
      await teamProjectsGate;
      await route.fulfill({
        json: {
          projects: [
            scopedProjectSummary(SWITCHED_TEAM_DRAFT, TEAM_OWNER, 'personal'),
          ],
        },
      });
      return;
    }
    await route.fallback();
  });
  await page.route('**/api/projects/*/files**', async (route) => {
    await route.fulfill({ json: { files: [] } });
  });

  await gotoHome(page);
  await ensureRailOpen(page);
  // A workspace-bound Home carries no project grid any more (#7635 /
  // OPEND-2683); 草稿 is the grid the switch has to clear.
  await page.getByTestId('entry-nav-drafts').click();
  await expect(visibleProjectCard(page, PERSONAL_DRAFT.id)).toBeVisible();

  await page.getByTestId('workspace-switcher').click();
  await page.getByRole('menu').getByRole('menuitem', { name: 'Atlas Team' }).click();

  await expect.poll(() => teamProjectsRequested).toBe(true);
  await expect(page.getByTestId('workspace-switcher')).toContainText('Atlas Team');
  await expect(visibleProjectCard(page, PERSONAL_DRAFT.id)).toHaveCount(0);
  await expect(visibleProjectCard(page, SWITCHED_TEAM_DRAFT.id)).toHaveCount(0);

  releaseTeamProjects();
  // The switch lands on Home; the new scope's grid is on 草稿 again.
  await ensureRailOpen(page);
  await page.getByTestId('entry-nav-drafts').click();
  await expect(visibleProjectCard(page, SWITCHED_TEAM_DRAFT.id)).toBeVisible();
  await expect(visibleProjectCard(page, PERSONAL_DRAFT.id)).toHaveCount(0);
});

test('[P1] an unnamed legacy workspace row keeps the switcher usable with a stable id fallback', async ({
  page,
}) => {
  await page.addInitScript(
    ({ workspaceId, workspaceMemberId }) => {
      window.sessionStorage.setItem(
        'od.workspaceSelection.v1',
        JSON.stringify({ workspaceId, workspaceMemberId }),
      );
    },
    {
      workspaceId: TEAM_OWNER.workspaceId,
      workspaceMemberId: TEAM_OWNER.workspaceMemberId,
    },
  );
  await wireWorkspaceMocks(page, TEAM_OWNER, [PERSONAL, TEAM_OWNER]);
  await page.route('**/api/workspace/directory', async (route) => {
    const unnamed = { ...TEAM_OWNER } as Partial<typeof TEAM_OWNER>;
    delete unnamed.workspaceName;
    await route.fulfill({
      json: {
        items: [PERSONAL, unnamed],
        activeWorkspaceId: null,
      },
    });
  });
  await page.route('**/api/workspace/context', async (route) => {
    const context: Partial<WorkspaceFixture> = { ...TEAM_OWNER };
    delete context.workspaceName;
    await route.fulfill({ json: { context } });
  });

  await gotoHome(page);
  await ensureRailOpen(page);
  await expect(page.getByTestId('workspace-switcher')).toContainText(TEAM_OWNER.workspaceId);
  await page.getByTestId('workspace-switcher').click();
  const menu = page.getByRole('menu');
  await expect(menu).toBeVisible();
  await expect(menu.getByRole('menuitem', { name: TEAM_OWNER.workspaceId })).toHaveAttribute(
    'aria-current',
    'true',
  );
  await expect(menu.getByRole('menuitem', { name: PERSONAL.workspaceName })).toBeVisible();
});

test('[P0] account replacement never paints the previous account workspace or projects while the new scope loads', async ({
  page,
}) => {
  const accountA = {
    workspace: TEAM_OWNER,
    user: {
      id: 'ui-account-a',
      email: 'account-a@example.com',
      name: 'Account A',
    },
    project: {
      ...SWITCHED_TEAM_DRAFT,
      id: 'ui-account-a-project',
      name: 'Account A confidential launch',
    },
  };
  const accountBWorkspace = workspace({
    workspaceId: 'ui-account-b-workspace',
    workspaceName: 'Account B workspace',
    workspaceType: 'personal',
    workspaceMemberId: 'ui-account-b-member',
    role: 'owner',
  });
  const accountB = {
    workspace: accountBWorkspace,
    user: {
      id: 'ui-account-b',
      email: 'account-b@example.com',
      name: 'Account B',
    },
    project: {
      ...PERSONAL_DRAFT,
      id: 'ui-account-b-project',
      name: 'Account B private roadmap',
    },
  };
  let activeAccount = accountA;
  let releaseAccountBProjects!: () => void;
  const accountBProjectsGate = new Promise<void>((resolve) => {
    releaseAccountBProjects = resolve;
  });
  let accountBProjectsRequested = false;

  await page.route('**/api/workspace/**', async (route) => {
    const request = route.request();
    const { pathname } = new URL(request.url());
    if (pathname === '/api/workspace/context' && request.method() === 'GET') {
      await route.fulfill({ json: { context: activeAccount.workspace } });
      return;
    }
    if (pathname === '/api/workspace/directory' && request.method() === 'GET') {
      await route.fulfill({
        json: {
          items: [directoryItem(activeAccount.workspace)],
          activeWorkspaceId: activeAccount.workspace.workspaceId,
        },
      });
      return;
    }
    await route.fallback();
  });
  await page.route('**/api/workspaces/*/projects**', async (route) => {
    const request = route.request();
    if (request.method() !== 'GET') {
      await route.fallback();
      return;
    }
    const accountAtRequest = activeAccount;
    if (accountAtRequest === accountB) {
      accountBProjectsRequested = true;
      await accountBProjectsGate;
    }
    await route.fulfill({
      json: {
        projects: [
          scopedProjectSummary(
            accountAtRequest.project,
            accountAtRequest.workspace,
            'personal',
          ),
        ],
      },
    });
  });
  await page.route('**/api/projects/*/files**', async (route) => {
    await route.fulfill({ json: { files: [] } });
  });

  await gotoHome(page);
  await ensureRailOpen(page);
  // Same reason as above: the grid lives on 草稿 for a workspace-bound Home.
  await page.getByTestId('entry-nav-drafts').click();
  await expect(visibleProjectCard(page, accountA.project.id)).toBeVisible();
  await expect(page.getByTestId('workspace-switcher')).toContainText(
    accountA.workspace.workspaceName,
  );

  activeAccount = accountB;
  await page.reload({ waitUntil: 'domcontentloaded' });
  await expect.poll(() => accountBProjectsRequested).toBe(true);

  // Account A's warm cache must be discarded synchronously. Holding B's
  // project response open makes any stale-frame leak deterministic.
  await expect(visibleProjectCard(page, accountA.project.id)).toHaveCount(0);
  await expect(page.getByText(accountA.workspace.workspaceName, { exact: true })).toHaveCount(0);
  await expect(page.getByText(accountA.project.name, { exact: true })).toHaveCount(0);

  releaseAccountBProjects();
  await page.getByText('Loading OpenDesign…').waitFor({
    state: 'hidden',
    timeout: T.long,
  });
  await ensureRailOpen(page);
  await expect(page.getByTestId('workspace-switcher')).toContainText(
    accountB.workspace.workspaceName,
  );
  // The reload lands on Home; account B's grid is on 草稿 again.
  await page.getByTestId('entry-nav-drafts').click();
  await expect(visibleProjectCard(page, accountB.project.id)).toBeVisible();
  await expect(visibleProjectCard(page, accountA.project.id)).toHaveCount(0);
});

test('[P0] team owner adds GitLab members with explicit roles', async ({ page }) => {
  await page.addInitScript(
    ({ workspaceId, workspaceMemberId }) => {
      window.sessionStorage.setItem(
        'od.workspaceSelection.v1',
        JSON.stringify({ workspaceId, workspaceMemberId }),
      );
    },
    {
      workspaceId: TEAM_OWNER.workspaceId,
      workspaceMemberId: TEAM_OWNER.workspaceMemberId,
    },
  );
  const mocks = await wireWorkspaceMocks(page, TEAM_OWNER, [PERSONAL, TEAM_OWNER]);
  await gotoHome(page);
  await ensureRailOpen(page);
  await expect(page.getByTestId('workspace-switcher')).toContainText(TEAM_OWNER.workspaceName);

  await page.getByTestId('workspace-switcher').click();
  await page.getByRole('menu').getByRole('menuitem', { name: 'Invite colleague' }).click();

  const dialog = page.getByRole('dialog', { name: 'Invite members' });
  await expect(dialog).toBeVisible();
  const usernameInputs = dialog.getByPlaceholder('Enter an existing username, for example @alice');
  await usernameInputs.first().fill('@ada-reporter');

  await dialog.getByRole('button', { name: 'Assign GitLab role' }).first().click();
  await page.getByRole('listbox').getByRole('option', { name: 'Reporter' }).click();

  await dialog.getByRole('button', { name: 'Add member' }).click();
  await expect(usernameInputs).toHaveCount(2);
  await usernameInputs.nth(1).fill('grace-developer');

  await dialog.getByRole('button', { name: 'Add member' }).click();
  await expect(usernameInputs).toHaveCount(3);
  await usernameInputs.nth(2).fill('linus-maintainer');
  await dialog.getByRole('button', { name: 'Assign GitLab role' }).nth(2).click();
  await page.getByRole('listbox').getByRole('option', { name: 'Maintainer' }).click();
  await dialog.getByRole('button', { name: 'Add to GitLab group' }).click();

  await expect.poll(() => mocks.memberBodies).toEqual([
    {
      members: [
        {
          target: { kind: 'username', username: 'ada-reporter' },
          accessRole: 'reporter',
        },
        {
          target: { kind: 'username', username: 'grace-developer' },
          accessRole: 'developer',
        },
        {
          target: { kind: 'username', username: 'linus-maintainer' },
          accessRole: 'maintainer',
        },
      ],
    },
  ]);
  await expect(dialog.getByRole('button', { name: 'Added to GitLab group' })).toBeVisible();
  await expect(dialog).toHaveCount(0, { timeout: 5_000 });
});

test('[P1] stale invite success timer does not close a reopened dialog', async ({ page }) => {
  await page.addInitScript(
    ({ workspaceId, workspaceMemberId }) => {
      window.sessionStorage.setItem(
        'od.workspaceSelection.v1',
        JSON.stringify({ workspaceId, workspaceMemberId }),
      );
    },
    {
      workspaceId: TEAM_OWNER.workspaceId,
      workspaceMemberId: TEAM_OWNER.workspaceMemberId,
    },
  );
  await wireWorkspaceMocks(page, TEAM_OWNER, [PERSONAL, TEAM_OWNER]);
  await gotoHome(page);
  await ensureRailOpen(page);
  await page.clock.install();
  await page.clock.pauseAt((await page.evaluate(() => Date.now())) + 60_000);

  await page.getByTestId('workspace-switcher').click();
  await page.getByRole('menu').getByRole('menuitem', { name: 'Invite colleague' }).click();

  const dialog = page.getByRole('dialog', { name: 'Invite members' });
  const usernameInput = dialog
    .getByPlaceholder('Enter an existing username, for example @alice')
    .first();
  await usernameInput.fill('first-user');
  await dialog.getByRole('button', { name: 'Add to GitLab group' }).click();
  await expect(dialog.getByRole('button', { name: 'Added to GitLab group' })).toBeVisible();

  await dialog.getByRole('button', { name: 'Close' }).click();
  await page.getByTestId('workspace-switcher').click();
  await page.getByRole('menu').getByRole('menuitem', { name: 'Invite colleague' }).click();
  await expect(dialog).toBeVisible();
  await usernameInput.fill('second-user');

  await page.clock.fastForward(999);
  await expect(dialog).toBeVisible();
  await expect(usernameInput).toHaveValue('second-user');

  await page.clock.fastForward(1);

  await expect(dialog).toBeVisible();
  await expect(usernameInput).toHaveValue('second-user');
});

test('[P0] ordinary team member sees team projects but no invite actions', async ({
  page,
}) => {
  await wireWorkspaceMocks(page, TEAM_MEMBER, [TEAM_MEMBER]);
  await gotoHome(page);
  await ensureRailOpen(page);

  await expect(page.getByTestId('entry-nav-drafts')).toBeVisible();

  await page.getByTestId('workspace-switcher').click();
  const menu = page.getByRole('menu');
  await expect(menu.getByRole('menuitem', { name: 'Readonly Team' })).toHaveAttribute(
    'aria-current',
    'true',
  );
  await expect(menu.getByRole('menuitem', { name: 'Invite colleague' })).toHaveCount(0);
});

test('[P0] locked workspace removes invite and sharing capabilities and keeps the projects entry', async ({
  page,
}) => {
  await wireWorkspaceMocks(page, TEAM_LOCKED, [TEAM_LOCKED]);
  await gotoHome(page);
  await ensureRailOpen(page);

  await expect(page.getByTestId('workspace-switcher')).toContainText('Locked Atlas Team');
  await page.getByTestId('workspace-switcher').click();
  await expect(
    page.getByRole('menu').getByRole('menuitem', { name: 'Invite colleague' }),
  ).toHaveCount(0);

  await expect(page.getByTestId('entry-nav-drafts')).toBeVisible();
});

test('[P0] an already-open locked workspace restores invite and sharing actions when authority unlocks', async ({
  page,
}) => {
  const workspaceMocks = await wireWorkspaceMocks(page, TEAM_LOCKED, [TEAM_LOCKED]);
  await wireWorkspaceProjectMocks(page);
  await gotoHome(page);
  await ensureRailOpen(page);

  await page.getByTestId('workspace-switcher').click();
  await expect(
    page.getByRole('menu').getByRole('menuitem', { name: 'Invite colleague' }),
  ).toHaveCount(0);
  await page.locator('.entry-nav-rail__menu-backdrop').click({ position: { x: 2, y: 2 } });
  await page.getByTestId('entry-nav-drafts').click();
  const card = projectCard(page);
  await openProjectMenu(card);
  await expect(card.getByRole('menuitem', { name: 'Move to team space' })).toHaveCount(0);
  await card.getByRole('button', { name: 'More actions' }).click();
  await expect(card.getByRole('menu')).toHaveCount(0);

  // The same membership becomes active again while the shell stays mounted.
  // The next authoritative ambient refresh must restore capabilities without
  // treating this as an account/workspace identity replacement or reloading.
  workspaceMocks.setCurrent(TEAM_UNLOCKED);
  await page.evaluate(() => {
    window.dispatchEvent(new Event('focus'));
  });

  await expect(page.getByTestId('workspace-switcher')).toContainText('Locked Atlas Team', {
    timeout: T.long,
  });
  await page.getByTestId('workspace-switcher').click();
  await expect(
    page.getByRole('menu').getByRole('menuitem', { name: 'Invite colleague' }),
  ).toBeVisible({ timeout: T.long });
  await page.locator('.entry-nav-rail__menu-backdrop').click({ position: { x: 2, y: 2 } });
  await page.getByTestId('entry-nav-drafts').click();
  await expect(card).toBeVisible({ timeout: T.long });
  await expect(card.getByRole('button', { name: 'More actions' })).toBeVisible({
    timeout: T.long,
  });
  await openProjectMenu(card);
  await expect(page.getByRole('menuitem', { name: 'Move to team space' })).toBeVisible();
});

test('[P0] an already-open move flow fails closed when the workspace locks before commit', async ({
  page,
}) => {
  const workspaceMocks = await wireWorkspaceMocks(page, TEAM_OWNER, [TEAM_OWNER]);
  await wireWorkspaceProjectMocks(page);
  let rejectedMoves = 0;
  await page.route(
    `**/api/workspaces/${TEAM_OWNER.workspaceId}/projects/${LOCAL_TEAM_DRAFT.id}/move`,
    async (route) => {
      rejectedMoves += 1;
      await route.fulfill({
        status: 403,
        json: { error: { code: 'WORKSPACE_LOCKED', message: 'workspace_locked' } },
      });
    },
  );
  await gotoHome(page);
  await ensureRailOpen(page);
  await page.getByTestId('entry-nav-drafts').click();

  const card = projectCard(page);
  await openProjectMenu(card);
  await page.getByRole('menuitem', { name: 'Move to team space' }).click();
  const dialog = page.getByRole('alertdialog', { name: 'Move to team space' });
  await expect(dialog).toBeVisible();

  // The dialog was authorized by the old frame, but the daemon authority has
  // locked the workspace before the mutation reaches it.
  workspaceMocks.setCurrent(TEAM_LOCKED);
  await dialog.getByRole('button', { name: 'Confirm move' }).click();
  await expect.poll(() => rejectedMoves).toBe(1);
  await expect(card).toBeVisible();
  await expect(card.getByRole('alert')).toContainText(
    'Could not move to team space. Try again.',
  );

  await page.evaluate(() => {
    window.dispatchEvent(new Event('od:workspace-context-refresh'));
  });
  await expect(page.getByTestId('workspace-switcher')).toContainText('Locked Atlas Team');
  // Locking revokes Team move/share authority, but this is still the caller's
  // own local project: rename, duplicate and delete remain reachable from the
  // same menu. Pin the capability that must disappear instead of treating the
  // entire owner-actions surface as Team-only.
  await openProjectMenu(card);
  await expect(card.getByRole('menuitem', { name: 'Move to team space' })).toHaveCount(0);
});

test('[P0] plugin owner shares, syncs, and removes a workspace resource from the real catalog controls', async ({
  page,
}) => {
  await wireWorkspaceMocks(page, TEAM_OWNER, [TEAM_OWNER]);
  const resourceMocks = await wirePluginResourceMocks(page);
  await gotoHome(page);
  await ensureRailOpen(page);

  await page.getByTestId('entry-nav-plugins').click();
  const pluginsView = page.getByTestId('entry-view-plugins');
  await pluginsView.getByTestId('plugins-tab-installed').click();
  const card = pluginsView.getByTestId(`plugins-card-${LOCAL_PLUGIN.id}`);
  await expect(card).toBeVisible();

  await card.getByTestId(`plugins-card-more-${LOCAL_PLUGIN.id}`).click();
  await card.getByRole('menuitem', { name: 'Share with team' }).click();

  await expect.poll(() => resourceMocks.mutations).toEqual(['POST']);
  await expect(card.getByText('Shared with team', { exact: true })).toBeVisible();
  await card.getByTestId(`plugins-card-more-${LOCAL_PLUGIN.id}`).click();
  await expect(card.getByRole('menuitem', { name: 'Sync to team' })).toBeVisible();
  await card.getByRole('menuitem', { name: 'Remove from team' }).click();

  await expect.poll(() => resourceMocks.mutations).toEqual(['POST', 'DELETE']);
  await expect(card.getByText('Shared with team', { exact: true })).toHaveCount(0);
  await card.getByTestId(`plugins-card-more-${LOCAL_PLUGIN.id}`).click();
  await expect(card.getByRole('menuitem', { name: 'Share with team' })).toBeVisible();
});

test('[P1] same-id Personal plugin stays masked by Team projection until retraction', async ({
  page,
}) => {
  await wireWorkspaceMocks(page, TEAM_MEMBER, [TEAM_MEMBER]);
  const resourceMocks = await wireTeammatePluginResourceMocks(page);
  await gotoHome(page);
  await ensureRailOpen(page);
  await page.getByTestId('entry-nav-plugins').click();
  const pluginsView = page.getByTestId('entry-view-plugins');

  await pluginsView.getByTestId('plugins-tab-installed').click();
  const card = pluginsView.getByTestId(`plugins-card-${LOCAL_PLUGIN.id}`);
  await expect(card).toHaveCount(0);

  await pluginsView.getByRole('button', { name: 'Team', exact: true }).click();
  await expect(card).toContainText(LOCAL_PLUGIN.title);
  const more = card.getByTestId(`plugins-card-more-${LOCAL_PLUGIN.id}`);
  if (await more.isVisible().catch(() => false)) {
    await more.click();
    await expect(card.getByRole('menuitem', { name: 'Sync to team' })).toHaveCount(0);
    await expect(card.getByRole('menuitem', { name: 'Remove from team' })).toHaveCount(0);
    await page.keyboard.press('Escape');
  }

  resourceMocks.retract();
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(card).toHaveCount(0, { timeout: 15_000 });
  await page.getByTestId('entry-nav-plugins').click();
  await expect(pluginsView).toBeVisible();
  await pluginsView.getByTestId('plugins-tab-installed').click();
  await expect(card).toBeVisible();
  await expect(card.getByText('Shared with team', { exact: true })).toHaveCount(0);
  await card.getByTestId(`plugins-card-more-${LOCAL_PLUGIN.id}`).click();
  // Active members may publish their own Personal resources; managing or
  // removing somebody else's Team projection remains owner/admin-only.
  await expect(card.getByRole('menuitem', { name: 'Share with team' })).toBeVisible();
  await expect(card.getByRole('menuitem', { name: 'Remove from team' })).toHaveCount(0);
});

test('[P1] skill owner share and removal returns the skill to Personal without stale team attribution', async ({
  page,
}) => {
  await wireWorkspaceMocks(page, TEAM_OWNER, [TEAM_OWNER]);
  const resourceMocks = await wirePluginResourceMocks(page);
  await gotoHome(page);
  await ensureRailOpen(page);

  await page.getByTestId('entry-nav-plugins').click();
  const pluginsView = page.getByTestId('entry-view-plugins');
  await pluginsView.getByRole('button', { name: 'Skills', exact: true }).click();
  await pluginsView.getByTestId('plugins-tab-installed').click();
  const card = pluginsView.getByTestId(`plugins-card-${LOCAL_SKILL.id}`);
  await expect(card).toBeVisible();

  await card.getByTestId(`plugins-card-more-${LOCAL_SKILL.id}`).click();
  await card.getByRole('menuitem', { name: 'Share with team' }).click();
  await expect.poll(() => resourceMocks.skillMutations).toEqual(['POST']);
  await expect(card.getByText('Shared with team', { exact: true })).toBeVisible();

  await card.getByTestId(`plugins-card-more-${LOCAL_SKILL.id}`).click();
  await card.getByRole('menuitem', { name: 'Remove from team' }).click();
  await expect.poll(() => resourceMocks.skillMutations).toEqual(['POST', 'DELETE']);
  await expect(card).toBeVisible();
  await expect(card.getByText('Shared with team', { exact: true })).toHaveCount(0);
  await card.getByTestId(`plugins-card-more-${LOCAL_SKILL.id}`).click();
  await expect(card.getByRole('menuitem', { name: 'Share with team' })).toBeVisible();
});

test('[P1] design-system owner shares, syncs, and removes the resource from its independent detail menu', async ({
  page,
}) => {
  await wireWorkspaceMocks(page, TEAM_OWNER, [TEAM_OWNER]);
  const resourceMocks = await wireDesignSystemResourceMocks(page);
  await gotoHome(page);
  await ensureRailOpen(page);

  await page.getByTestId('entry-nav-design-systems').click();
  await page.getByRole('tab', { name: 'Your systems' }).click();
  const card = page.getByTestId(`design-system-card-${LOCAL_DESIGN_SYSTEM.id}`);
  await expect(card).toBeVisible();
  await card.click();
  const detail = page.getByTestId(`design-system-detail-${LOCAL_DESIGN_SYSTEM.id}`);

  await detail.getByTestId('design-kit-more-actions').click();
  await page.getByRole('menuitem', { name: 'Share to team' }).click();
  await expect.poll(() => resourceMocks.mutations).toEqual(['POST']);

  await expect(card).toHaveCount(0);
  await page.getByRole('tab', { name: 'Team' }).click();
  await expect(card).toBeVisible();
  await card.click();
  const teamDetail = page.getByTestId(`design-system-detail-${LOCAL_DESIGN_SYSTEM.id}`);
  await teamDetail.getByTestId('design-kit-more-actions').click();
  await expect(page.getByRole('menuitem', { name: 'Sync to team' })).toBeVisible();
  await page.getByRole('menuitem', { name: 'Remove from team' }).click();
  await expect.poll(() => resourceMocks.mutations).toEqual(['POST', 'DELETE']);

  await expect(card).toHaveCount(0);
  await page.getByRole('tab', { name: 'Your systems' }).click();
  await expect(card).toBeVisible();
  await card.click();
  const personalDetail = page.getByTestId(`design-system-detail-${LOCAL_DESIGN_SYSTEM.id}`);
  await personalDetail.getByTestId('design-kit-more-actions').click();
  await expect(page.getByRole('menuitem', { name: 'Share to team' })).toBeVisible();
});

test('[P0] project card moves into team space and back with scoped requests and immediate list updates', async ({
  page,
}) => {
  await wireWorkspaceMocks(page, TEAM_OWNER, [TEAM_OWNER]);
  const projectMocks = await wireWorkspaceProjectMocks(page);
  await gotoHome(page);
  await ensureRailOpen(page);

  // 全部项目 opens on 最近浏览过, which spans both sides of the share; the
  // 个人项目 tab is where a move must take the card away from (OPEND-3108).
  await page.getByTestId('entry-nav-drafts').click();
  await page.getByTestId('recent-projects-collection-personalProjects').click();
  const card = projectCard(page);
  await expect(card).toBeVisible();

  await openProjectMenu(card);
  await page.getByRole('menuitem', { name: 'Move to team space' }).click();
  const moveInDialog = page.getByRole('alertdialog', { name: 'Move to team space' });
  await expect(moveInDialog).toContainText('all team members can view and comment');
  await moveInDialog.getByRole('button', { name: 'Confirm move' }).click();

  await expect.poll(() => projectMocks.moves.map((move) => move.body)).toEqual([
    { visibility: 'team' },
  ]);
  expect(projectMocks.moves[0]?.headers).toMatchObject({
    'x-od-workspace-id': TEAM_OWNER.workspaceId,
    'x-od-workspace-member-id': TEAM_OWNER.workspaceMemberId,
    'x-od-workspace-role': TEAM_OWNER.role,
    'x-od-workspace-can-share-projects': 'true',
  });
  await expect(card).toHaveCount(0);

  await openTeamProjectsTab(page);
  const sharedCard = projectCard(page);
  await expect(sharedCard).toBeVisible();
  await expect(sharedCard.getByText('Shared', { exact: true }).first()).toBeVisible();

  await openProjectMenu(sharedCard);
  await page.getByRole('menuitem', { name: 'Move out of team space' }).click();
  const moveOutDialog = page.getByRole('alertdialog', { name: 'Move out of team space' });
  await expect(moveOutDialog).toContainText('only you can view and edit it');
  await moveOutDialog.getByRole('button', { name: 'Confirm move' }).click();

  await expect.poll(() => projectMocks.moves.map((move) => move.body)).toEqual([
    { visibility: 'team' },
    { visibility: 'personal' },
  ]);
  await expect(sharedCard).toHaveCount(0);

  await page.getByTestId('recent-projects-collection-personalProjects').click();
  await expect(projectCard(page)).toBeVisible();
  await expect(projectCard(page).getByText('Shared', { exact: true })).toHaveCount(0);
});

test('[P0] project owner conflict keeps the draft in place and exposes the non-retryable reason', async ({
  page,
}) => {
  await wireWorkspaceMocks(page, TEAM_OWNER, [TEAM_OWNER]);
  const projectMocks = await wireWorkspaceProjectMocks(page, { ownerConflict: true });
  await gotoHome(page);
  await ensureRailOpen(page);

  await page.getByTestId('entry-nav-drafts').click();
  const card = projectCard(page);
  await openProjectMenu(card);
  await page.getByRole('menuitem', { name: 'Move to team space' }).click();
  await page
    .getByRole('alertdialog', { name: 'Move to team space' })
    .getByRole('button', { name: 'Confirm move' })
    .click();

  await expect.poll(() => projectMocks.moves.map((move) => move.body)).toEqual([
    { visibility: 'team' },
  ]);
  await expect(card).toBeVisible();
  await expect(
    card.getByRole('alert').getByText(
      'Could not move to team space: another member already shares this project with the team.',
    ),
  ).toBeVisible();
  await expect(card.getByRole('menuitem', { name: 'Move to team space' })).toBeEnabled();
});

test('[P0] an open Team project stays usable while Workspace authority retries a 503', async ({
  page,
}) => {
  // The ambient shell has already switched to B while this still-open project
  // remains bound to A. That mismatch is what makes the project route own an
  // independent directory revalidation instead of borrowing ambient context.
  await pinWindowWorkspace(page, TEAM_SECOND);
  const workspaceMocks = await wireWorkspaceMocks(
    page,
    TEAM_SECOND,
    [TEAM_OWNER, TEAM_SECOND],
  );

  const projectId = randomUUID();
  const created = await page.request.post('/api/projects', {
    headers: {
      'x-od-workspace-id': TEAM_OWNER.workspaceId,
      'x-od-workspace-type': TEAM_OWNER.workspaceType,
      'x-od-workspace-member-id': TEAM_OWNER.workspaceMemberId,
      'x-od-workspace-role': TEAM_OWNER.role,
      'x-od-workspace-member-status': TEAM_OWNER.memberStatus,
      'x-od-workspace-lifecycle-state': TEAM_OWNER.lifecycleState,
      'x-od-workspace-can-share-projects': 'true',
      'x-od-workspace-can-write-synced-files': 'true',
    },
    data: {
      id: projectId,
      name: 'Workspace authority continuity',
      designSystemId: null,
      skillId: null,
      metadata: { kind: 'prototype' },
      pendingPrompt: null,
    },
  });
  expect(created.ok()).toBe(true);

  await page.goto(`/projects/${projectId}`, { waitUntil: 'domcontentloaded' });
  await expect(page.getByTestId('file-workspace')).toBeVisible({ timeout: T.long });

  workspaceMocks.setDirectoryUnavailable(true);
  const failedRevalidation = page.waitForResponse((response) => {
    const url = new URL(response.url());
    return response.request().method() === 'GET'
      && url.pathname === '/api/workspace/directory'
      && response.status() === 503;
  });
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));

  await failedRevalidation;
  await expect(page.getByTestId('project-workspace-recovery-tip')).toBeVisible();
  await expect(page.getByTestId('file-workspace')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Retry', exact: true })).toHaveCount(0);

  workspaceMocks.setDirectoryUnavailable(false);
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));

  await expect(page.getByTestId('project-workspace-recovery-tip')).toHaveCount(0, {
    timeout: T.long,
  });
  await expect(page.getByTestId('file-workspace')).toBeVisible();
});

function workspace(
  input: Pick<
    WorkspaceFixture,
    | 'workspaceId'
    | 'workspaceName'
    | 'workspaceType'
    | 'workspaceMemberId'
    | 'role'
  >,
): WorkspaceFixture {
  const isTeam = input.workspaceType === 'team';
  const owner = input.role === 'owner';
  return {
    ...input,
    memberStatus: 'active',
    lifecycleState: 'active',
    permissions: {
      canInviteMembers: isTeam && owner,
      canViewWorkspaceSettings: owner,
      canManageSharedResources: isTeam && owner,
      canShareProjects: isTeam,
      canWriteSyncedFiles: owner,
    },
  };
}

async function wireWorkspaceMocks(
  page: Page,
  initial: WorkspaceFixture,
  directory: WorkspaceFixture[],
): Promise<WorkspaceMocks> {
  let current = initial;
  let directoryUnavailable = false;
  const activeBodies: WorkspaceMocks['activeBodies'] = [];
  const memberBodies: WorkspaceMocks['memberBodies'] = [];

  await page.route('**/api/workspace/**', async (route) => {
    const request = route.request();
    const { pathname } = new URL(request.url());
    const method = request.method();

    if (pathname === '/api/workspace/context' && method === 'GET') {
      const headers = await request.allHeaders();
      if (
        headers['x-od-workspace-id'] !== current.workspaceId ||
        headers['x-od-workspace-member-id'] !== current.workspaceMemberId
      ) {
        await route.fulfill({
          status: headers['x-od-workspace-id'] ? 403 : 400,
          json: { error: 'workspace_context_not_authorized' },
        });
        return;
      }
      await route.fulfill({ json: { context: current } });
      return;
    }
    if (pathname === '/api/workspace/directory' && method === 'GET') {
      if (directoryUnavailable) {
        await route.fulfill({
          status: 503,
          json: { error: 'workspace authority temporarily unavailable' },
        });
        return;
      }
      await route.fulfill({
        json: {
          items: directory.map(directoryItem),
          activeWorkspaceId: null,
        },
      });
      return;
    }
    if (pathname === '/api/workspace/active' && method === 'PUT') {
      const body = request.postDataJSON() as {
        workspaceId?: string;
        workspaceMemberId?: string;
      };
      activeBodies.push(body);
      const selected = directory.find(
        (candidate) =>
          candidate.workspaceId === body.workspaceId &&
          candidate.workspaceMemberId === body.workspaceMemberId,
      );
      if (!selected) {
        await route.fulfill({ status: 404, json: { error: 'workspace_not_visible' } });
        return;
      }
      current = selected;
      await route.fulfill({ json: { context: current } });
      return;
    }
    if (pathname === '/api/workspace/members' && method === 'POST') {
      const body = request.postDataJSON() as WorkspaceMocks['memberBodies'][number];
      memberBodies.push(body);
      await route.fulfill({
        json: {
          results: (body.members ?? []).map((membership, index) => ({
            target: membership.target,
            ok: true,
            member: {
              gitlabUserId: index + 1,
              gitlabUsername: membership.target?.username ?? '',
              displayName: membership.target?.username ?? '',
              accessRole: membership.accessRole ?? 'developer',
              accessLevel: membership.accessRole === 'reporter'
                ? 20
                : membership.accessRole === 'maintainer'
                  ? 40
                  : 30,
            },
            outcome: 'added',
          })),
        },
      });
      return;
    }
    await route.fallback();
  });

  return {
    activeBodies,
    memberBodies,
    activeWorkspaceId: () => current.workspaceId,
    setCurrent: (workspaceFixture) => {
      current = workspaceFixture;
      const directoryIndex = directory.findIndex(
        (item) =>
          item.workspaceId === workspaceFixture.workspaceId &&
          item.workspaceMemberId === workspaceFixture.workspaceMemberId,
      );
      if (directoryIndex >= 0) directory[directoryIndex] = workspaceFixture;
    },
    setDirectoryUnavailable: (unavailable) => {
      directoryUnavailable = unavailable;
    },
  };
}

function directoryItem(workspaceFixture: WorkspaceFixture) {
  const {
    workspaceId,
    workspaceName,
    workspaceType,
    workspaceMemberId,
    role,
    memberStatus,
    lifecycleState,
  } = workspaceFixture;
  return {
    workspaceId,
    workspaceName,
    workspaceType,
    workspaceMemberId,
    role,
    gitlabAccessLevel: role === 'owner' ? 50 as const : 30 as const,
    memberStatus,
    lifecycleState,
  };
}

async function pinWindowWorkspace(
  page: Page,
  workspaceFixture: WorkspaceFixture,
): Promise<void> {
  await page.addInitScript(
    ({ workspaceId, workspaceMemberId }) => {
      window.sessionStorage.setItem(
        'od.workspaceSelection.v1',
        JSON.stringify({ workspaceId, workspaceMemberId }),
      );
    },
    {
      workspaceId: workspaceFixture.workspaceId,
      workspaceMemberId: workspaceFixture.workspaceMemberId,
    },
  );
}

async function gotoHome(page: Page): Promise<void> {
  await page.goto('/', { waitUntil: 'domcontentloaded' });
  await page.getByText('Loading OpenDesign…').waitFor({
    state: 'hidden',
    timeout: T.long,
  });
  await expect(page.getByTestId('home-hero')).toBeVisible({ timeout: T.medium });
  await ensureRailOpen(page);
  await expect(page.getByTestId('workspace-switcher')).toBeAttached();
}

async function wireWorkspaceProjectMocks(
  page: Page,
  options: { ownerConflict?: boolean } = {},
): Promise<{ moves: WorkspaceProjectMove[] }> {
  const moves: WorkspaceProjectMove[] = [];
  let visibility: 'personal' | 'team' = 'personal';

  await page.route(`**/api/workspaces/${TEAM_OWNER.workspaceId}/projects**`, async (route) => {
    const request = route.request();
    const { pathname } = new URL(request.url());
    if (request.method() === 'GET' && pathname.endsWith('/projects')) {
      await route.fulfill({
        json: { projects: [workspaceProjectSummary(visibility)] },
      });
      return;
    }
    if (
      request.method() === 'POST' &&
      pathname ===
        `/api/workspaces/${TEAM_OWNER.workspaceId}/projects/${LOCAL_TEAM_DRAFT.id}/move`
    ) {
      const body = request.postDataJSON() as WorkspaceProjectMove['body'];
      moves.push({ body, headers: await request.allHeaders() });
      if (options.ownerConflict && body.visibility === 'team') {
        await route.fulfill({
          status: 409,
          json: {
            error: {
              code: 'TEAM_PROJECT_OWNER_CONFLICT',
              message: 'team_project_owner_conflict',
            },
          },
        });
        return;
      }
      visibility = body.visibility === 'team' ? 'team' : 'personal';
      await route.fulfill({
        json: {
          project: workspaceProjectSummary(visibility),
        },
      });
      return;
    }
    await route.fallback();
  });

  await page.route(`**/api/projects/${LOCAL_TEAM_DRAFT.id}/files**`, async (route) => {
    await route.fulfill({ json: { files: [] } });
  });

  return { moves };
}

function workspaceProjectSummary(visibility: 'personal' | 'team') {
  return scopedProjectSummary(LOCAL_TEAM_DRAFT, TEAM_OWNER, visibility);
}

function scopedProjectSummary(
  project: typeof LOCAL_TEAM_DRAFT,
  workspaceFixture: WorkspaceFixture,
  visibility: 'personal' | 'team',
) {
  return {
    ...project,
    workspaceId: workspaceFixture.workspaceId,
    visibility,
    resourceState: 'active',
    createdByWorkspaceMemberId: workspaceFixture.workspaceMemberId,
    updatedByWorkspaceMemberId: workspaceFixture.workspaceMemberId,
    resourceHubResourceId: visibility === 'team' ? 'ui-team-resource' : null,
    cloudTombstonedAt: visibility === 'team' ? null : 1_720_000_002_000,
    syncState: visibility === 'team' ? 'synced' : 'local_only',
    currentUserAccess: {
      canOpen: true,
      canRename: true,
      canDelete: true,
      canDuplicate: true,
      canMoveToTeam: visibility === 'personal',
      canMoveToPersonal: visibility === 'team',
      canExport: true,
      canSendTo: true,
      canRestoreVersion: true,
    },
    project: {
      ...project,
      workspaceId: workspaceFixture.workspaceId,
    },
  };
}

const LOCAL_PLUGIN = {
  id: 'ui-workspace-plugin',
  title: 'Workspace Brief Builder',
  version: '1.0.0',
  trust: 'trusted',
  sourceKind: 'local',
  source: '/tmp/ui-workspace-plugin',
  capabilitiesGranted: ['prompt:inject'],
  fsPath: '/tmp/ui-workspace-plugin',
  installedAt: 1_722_384_000_000,
  updatedAt: 1_722_384_001_000,
  manifest: {
    name: 'ui-workspace-plugin',
    title: 'Workspace Brief Builder',
    version: '1.0.0',
    description: 'Build a concise workspace brief.',
    tags: ['workspace'],
    od: {
      kind: 'scenario',
      taskKind: 'new-generation',
      mode: 'prototype',
      useCase: { query: { en: 'Build a workspace brief.' } },
    },
  },
};

const LOCAL_SKILL = {
  id: 'ui-workspace-skill',
  name: 'ui-workspace-skill',
  displayName: { en: 'Workspace Research Skill' },
  description: 'Research a workspace decision.',
  triggers: [],
  mode: 'prototype',
  source: 'user',
  previewType: 'none',
  designSystemRequired: false,
  defaultFor: [],
  upstream: null,
  hasBody: true,
  examplePrompt: 'Research this workspace decision.',
};

const LOCAL_DESIGN_SYSTEM = {
  id: 'ui-workspace-design-system',
  title: 'Workspace Brand System',
  category: 'Productivity & SaaS',
  summary: 'A workspace-owned brand system.',
  surface: 'web',
  source: 'user',
  status: 'published',
  updatedAt: '2026-07-31T00:00:00.000Z',
  swatches: ['#111827', '#F97316'],
};

async function wirePluginResourceMocks(
  page: Page,
): Promise<{ mutations: string[]; skillMutations: string[] }> {
  let shared = false;
  let skillShared = false;
  const mutations: string[] = [];
  const skillMutations: string[] = [];

  await page.route('**/api/plugins**', async (route) => {
    if (route.request().method() === 'GET') {
      await route.fulfill({ json: { plugins: [LOCAL_PLUGIN] } });
      return;
    }
    await route.fallback();
  });
  await page.route('**/api/marketplaces**', async (route) => {
    await route.fulfill({ json: { marketplaces: [] } });
  });
  await page.route('**/api/skills**', async (route) => {
    await route.fulfill({ json: { skills: [LOCAL_SKILL] } });
  });
  await page.route('**/api/workspace/plugins/team', async (route) => {
    await route.fulfill({
      json: {
        ids: shared ? [LOCAL_PLUGIN.id] : [],
        resources: shared
          ? [{
              id: LOCAL_PLUGIN.id,
              title: LOCAL_PLUGIN.title,
              canUnshare: true,
              ownerMemberId: TEAM_OWNER.workspaceMemberId,
            }]
          : [],
      },
    });
  });
  await page.route('**/api/workspace/skills/team', async (route) => {
    await route.fulfill({
      json: {
        ids: skillShared ? [LOCAL_SKILL.id] : [],
        resources: skillShared
          ? [{
              id: LOCAL_SKILL.id,
              title: LOCAL_SKILL.displayName.en,
              canUnshare: true,
              ownerMemberId: TEAM_OWNER.workspaceMemberId,
            }]
          : [],
      },
    });
  });
  await page.route(
    `**/api/workspace/plugins/${LOCAL_PLUGIN.id}/share`,
    async (route) => {
      const method = route.request().method();
      mutations.push(method);
      if (method === 'POST') {
        shared = true;
        await route.fulfill({ json: { shared: true } });
        return;
      }
      if (method === 'DELETE') {
        shared = false;
        await route.fulfill({ json: { unshared: true } });
        return;
      }
      await route.fallback();
    },
  );

  await page.route(
    `**/api/workspace/skills/${LOCAL_SKILL.id}/share`,
    async (route) => {
      const method = route.request().method();
      skillMutations.push(method);
      if (method === 'POST') {
        skillShared = true;
        await route.fulfill({ json: { shared: true } });
        return;
      }
      if (method === 'DELETE') {
        skillShared = false;
        await route.fulfill({ json: { unshared: true } });
        return;
      }
      await route.fallback();
    },
  );

  return { mutations, skillMutations };
}

async function wireTeammatePluginResourceMocks(
  page: Page,
): Promise<{ retract: () => void }> {
  let shared = true;

  await page.route('**/api/plugins**', async (route) => {
    if (route.request().method() === 'GET') {
      // Model a pre-existing Personal install with the same id as the Team
      // projection. Retraction removes only the Team projection, revealing
      // this independent local resource; it does not reclassify a Team mirror.
      await route.fulfill({ json: { plugins: [LOCAL_PLUGIN] } });
      return;
    }
    await route.fallback();
  });
  await page.route('**/api/marketplaces**', async (route) => {
    await route.fulfill({ json: { marketplaces: [] } });
  });
  await page.route('**/api/skills**', async (route) => {
    await route.fulfill({ json: { skills: [] } });
  });
  await page.route('**/api/workspace/plugins/team', async (route) => {
    await route.fulfill({
      json: {
        ids: shared ? [LOCAL_PLUGIN.id] : [],
        resources: shared
          ? [{
              id: LOCAL_PLUGIN.id,
              title: LOCAL_PLUGIN.title,
              canUnshare: false,
              ownerMemberId: TEAM_OWNER.workspaceMemberId,
            }]
          : [],
      },
    });
  });
  await page.route('**/api/workspace/skills/team', async (route) => {
    await route.fulfill({ json: { ids: [], resources: [] } });
  });

  return {
    retract: () => {
      shared = false;
    },
  };
}

async function wireDesignSystemResourceMocks(
  page: Page,
): Promise<{ mutations: string[] }> {
  let shared = false;
  const mutations: string[] = [];

  await page.route('**/api/design-systems', async (route) => {
    await route.fulfill({ json: { designSystems: [LOCAL_DESIGN_SYSTEM] } });
  });
  await page.route(`**/api/design-systems/${LOCAL_DESIGN_SYSTEM.id}`, async (route) => {
    await route.fulfill({
      json: {
        designSystem: {
          ...LOCAL_DESIGN_SYSTEM,
          body: `# ${LOCAL_DESIGN_SYSTEM.title}`,
        },
      },
    });
  });
  await page.route('**/api/workspace/design-systems/team', async (route) => {
    await route.fulfill({
      json: {
        ids: shared ? [LOCAL_DESIGN_SYSTEM.id] : [],
        resources: shared
          ? [{ id: LOCAL_DESIGN_SYSTEM.id, canUnshare: true }]
          : [],
      },
    });
  });
  await page.route(
    `**/api/workspace/design-systems/${LOCAL_DESIGN_SYSTEM.id}/share`,
    async (route) => {
      const method = route.request().method();
      mutations.push(method);
      if (method === 'POST') {
        shared = true;
        await route.fulfill({ json: { shared: true } });
        return;
      }
      if (method === 'DELETE') {
        shared = false;
        await route.fulfill({ json: { unshared: true } });
        return;
      }
      await route.fallback();
    },
  );

  return { mutations };
}

function projectCard(page: Page) {
  return visibleProjectCard(page, LOCAL_TEAM_DRAFT.id);
}

function visibleProjectCard(page: Page, projectId: string) {
  return page.locator(`.recent-projects__card[data-project-id="${projectId}"]:visible`);
}

async function openProjectMenu(card: ReturnType<typeof projectCard>): Promise<void> {
  await card.getByRole('button', { name: 'More actions' }).click();
  await expect(card.getByRole('menu')).toBeVisible();
}
