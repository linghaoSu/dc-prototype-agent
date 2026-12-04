// @vitest-environment jsdom
// Home = the workspace overview (2026-11-13): header with 新建项目, 正在生成
// from ONE `GET /api/runs/active` read, then the projects (default scope 我的).
// The composer is folded under the header and unfolds on 新建项目.

import * as React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { ActiveProjectRun, Project, WorkspaceCollabContext } from '@open-design/contracts';

import {
  filterWorkspaceHomeProjects,
  projectBelongsToWorkspaceView,
  railRecentProjectsForWorkspace,
  workspaceProjectRelation,
  runMetaLine,
  WorkspaceHome,
  WORKSPACE_HOME_PROJECT_LIMIT,
  workspaceComposerSuggestions,
} from '../../src/components/workspace-home/WorkspaceHome';
import { homeDefaultDesignSystemId } from '../../src/components/HomeView';
import { workspaceDefaultCandidates } from '../../src/components/settings/workspace/WorkspaceDefaultDesignSystemSection';
import { myRecentProjectsScope, recordMyProjectOpen } from '../../src/state/my-recent-projects';
import { I18nProvider } from '../../src/i18n';
import { resetProjectRunStatusStore } from '../../src/hooks/useProjectRunStatuses';

const NOW = Date.now();

function project(
  id: string,
  name: string,
  updatedAt: number,
  bind: { workspaceId?: string | null; visibility?: 'personal' | 'team'; gitlabPath?: string } = {},
): Project {
  return {
    id,
    name,
    skillId: null,
    designSystemId: null,
    createdAt: 0,
    updatedAt,
    workspaceId: bind.workspaceId === undefined ? 'ws-team' : bind.workspaceId,
    workspaceVisibility: bind.visibility ?? 'personal',
    ...(bind.gitlabPath
      ? {
          metadata: {
            kind: 'prototype',
            gitlab: {
              provider: 'gitlab',
              projectId: 7,
              pathWithNamespace: bind.gitlabPath,
              webUrl: '',
              defaultBranch: 'main',
              visibility: 'private',
              namespaceKind: 'group',
              namespaceId: 3,
            },
          } as Project['metadata'],
        }
      : {}),
  };
}

const PERSONAL_CONTEXT = {
  workspaceId: 'ws-personal',
  workspaceType: 'personal',
  workspaceMemberId: 'wm-me-personal',
  role: 'owner',
  gitlabAccessLevel: 50,
  memberStatus: 'active',
  lifecycleState: 'active',
  permissions: { canShareProjects: true },
  workspaceName: 'ruby.hu',
} as unknown as WorkspaceCollabContext;

const TEAM_CONTEXT = {
  workspaceId: 'ws-team',
  workspaceType: 'team',
  workspaceMemberId: 'wm-me',
  role: 'member',
  gitlabAccessLevel: 30,
  memberStatus: 'active',
  lifecycleState: 'active',
  permissions: { canShareProjects: true },
  workspaceName: 'design-test-group',
} as unknown as WorkspaceCollabContext;

const RUNNING: ActiveProjectRun = {
  projectId: 'p-running',
  projectName: '云主机交互原型',
  runId: 'run-1',
  conversationId: 'conv-1',
  status: 'running',
  startedAt: NOW - 3 * 60_000,
  updatedAt: NOW,
  startedBy: { hubUserId: 'u-ruby', username: 'ruby.hu', displayName: 'Ruby Hu' },
  startedByMe: false,
};

let activeRuns: ActiveProjectRun[] = [];
let activeReads = 0;
let perProjectReads = 0;
let activeFails = false;

beforeEach(() => {
  activeRuns = [];
  activeReads = 0;
  perProjectReads = 0;
  activeFails = false;
  vi.stubGlobal('fetch', vi.fn(async (url: RequestInfo | URL) => {
    const href = String(url);
    if (href === '/api/runs/active') {
      activeReads += 1;
      if (activeFails) return new Response('{}', { status: 503 });
      return new Response(JSON.stringify({ projects: activeRuns }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (href.startsWith('/api/runs?projectId=')) {
      perProjectReads += 1;
      return new Response(JSON.stringify({ runs: [], awaitingInputProjectIds: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    throw new Error(`unexpected fetch ${href}`);
  }));
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  resetProjectRunStatusStore();
  window.localStorage.clear();
});

function Harness(props: Partial<React.ComponentProps<typeof WorkspaceHome>> & {
  onOpenProject: (projectId: string, conversationId?: string | null) => unknown;
  onViewAll: () => void;
}) {
  const [open, setOpen] = React.useState(props.composerOpen ?? false);
  return (
    <WorkspaceHome
      active
      workspaceContext={TEAM_CONTEXT}
      projects={[
        project('p-old', 'Older project', NOW - 86_400_000),
        project('p-new', 'Newest project', NOW - 60_000, { gitlabPath: 'design-test-group/newest', visibility: 'team' }),
        project('p-running', '云主机交互原型', NOW - 3_600_000),
        project('p-teammate', 'Teammate project', NOW - 120_000, { visibility: 'team' }),
        project('p-elsewhere', 'Draft saved to another workspace', NOW, { workspaceId: 'ws-other' }),
        project('p-unbound', 'Unbound draft', NOW, { workspaceId: null }),
      ]}
      projectsLoading={false}
      composer={<div data-testid="fake-composer"><textarea aria-label="composer" /></div>}
      {...props}
      composerOpen={open}
      onComposerOpenChange={setOpen}
    />
  );
}

function renderHome(overrides: Partial<React.ComponentProps<typeof WorkspaceHome>> = {}) {
  const onOpenProject = vi.fn();
  const onViewAll = vi.fn();
  render(
    <I18nProvider initial="en">
      <Harness onOpenProject={onOpenProject} onViewAll={onViewAll} {...overrides} />
    </I18nProvider>,
  );
  return { onOpenProject, onViewAll };
}

describe('filterWorkspaceHomeProjects', () => {
  const projects = [
    project('a', 'Alpha onboarding', 10),
    project('b', 'Beta pricing', 30, { gitlabPath: 'grp/beta', visibility: 'team' }),
    project('c', 'Gamma onboarding', 20),
    project('d', 'Delta team', 40, { visibility: 'team' }),
    project('x', 'Other workspace draft', 50, { workspaceId: 'ws-other' }),
    project('u', 'Unbound draft', 60, { workspaceId: null }),
  ];
  const ids = (scope: 'all' | 'team' | 'drafts', query = '') =>
    filterWorkspaceHomeProjects(projects, { query, scope, workspaceId: 'ws-team', teamWorkspace: true })
      .map((p) => p.id);

  it('lists only this workspace’s projects, most recently updated first', () => {
    expect(ids('all')).toEqual(['d', 'b', 'c', 'a']);
  });

  it('matches the name case-insensitively', () => {
    expect(ids('all', 'ONBOARD')).toEqual(['c', 'a']);
  });

  it('counts GitLab group projects and team-visible projects as team', () => {
    expect(ids('team')).toEqual(['d', 'b']);
    expect(workspaceProjectRelation(projects[1]!)).toBe('team');
  });

  it('counts my “only me” projects saved here as drafts', () => {
    expect(ids('drafts')).toEqual(['c', 'a']);
  });

  it('gives an unbound project to the personal workspace, never a team one', () => {
    const personal = filterWorkspaceHomeProjects(projects, {
      query: '',
      scope: 'all',
      workspaceId: 'ws-personal',
      teamWorkspace: false,
    }).map((p) => p.id);
    expect(personal).toEqual(['u']);
    expect(projectBelongsToWorkspaceView(projects[5]!, { workspaceId: 'ws-team', workspaceType: 'team' })).toBe(false);
  });
});

describe('workspaceProjectRelation', () => {
  it('lets a creator-only binding win over a group repository', () => {
    expect(workspaceProjectRelation(project('g', 'g', 0, { gitlabPath: 'grp/g', visibility: 'personal' }))).toBe('draft');
    expect(workspaceProjectRelation(project('t', 't', 0, { visibility: 'team' }))).toBe('team');
  });

  it('falls back to the repository namespace only when the binding is unknown', () => {
    const unknown = { ...project('g', 'g', 0, { gitlabPath: 'grp/g' }), workspaceVisibility: undefined };
    expect(workspaceProjectRelation(unknown)).toBe('team');
    expect(workspaceProjectRelation({ ...project('p', 'p', 0), workspaceVisibility: undefined })).toBe('draft');
  });
});

describe('railRecentProjectsForWorkspace (EntryShell 最近项目)', () => {
  const rows = [
    project('here', 'here', 3),
    project('other', 'other', 2, { workspaceId: 'ws-other' }),
    project('unbound', 'unbound', 1, { workspaceId: null }),
  ];

  it('keeps a team workspace to its own projects', () => {
    expect(railRecentProjectsForWorkspace(rows, { workspaceId: 'ws-team', workspaceType: 'team' }).map((p) => p.id))
      .toEqual(['here']);
  });

  it('gives unbound projects to the personal workspace and keeps the catalogue order', () => {
    expect(railRecentProjectsForWorkspace(rows, { workspaceId: 'ws-personal', workspaceType: 'personal' }).map((p) => p.id))
      .toEqual(['unbound']);
    expect(railRecentProjectsForWorkspace(rows, null).map((p) => p.id)).toEqual(['here', 'other', 'unbound']);
  });
});

describe('runMetaLine', () => {
  const t = (key: string, vars?: Record<string, string | number>) =>
    vars ? `${key}:${JSON.stringify(vars)}` : key;

  it('says who started it, what it is doing and for how long', () => {
    expect(runMetaLine(RUNNING, NOW, t as never)).toEqual([
      'Ruby Hu',
      'designs.status.running',
      'workspaceHome.elapsedMinutes:{"n":3}',
    ]);
  });

  it('names my own run as me, and my unanswered question as waiting for my reply', () => {
    const line = runMetaLine({ ...RUNNING, startedByMe: true, status: 'awaiting_input' }, NOW, t as never);
    expect(line.slice(0, 2)).toEqual(['workspaceHome.you', 'workspaceHome.awaitingYou']);
  });

  it('leaves the name out when the daemon cannot give one', () => {
    expect(runMetaLine({ ...RUNNING, startedBy: { hubUserId: 'u-x' } }, NOW, t as never)[0]).toBe('');
  });
});

describe('WorkspaceHome', () => {
  it('puts the lists first and keeps the composer folded under the header', async () => {
    renderHome();
    await waitFor(() => expect(activeReads).toBeGreaterThan(0));
    const composer = screen.getByTestId('workspace-home-composer');
    expect(composer).toHaveAttribute('data-open', 'false');
    expect(composer).toHaveAttribute('aria-hidden', 'true');
    expect(screen.queryByText('Good work starts here')).toBeNull();
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Workspace');
    expect(screen.getByTestId('workspace-home-workspace-name').textContent).toBe('design-test-group');
    expect(screen.queryByTestId('workspace-home-running')).toBeNull();
  });

  it('unfolds the composer on 新建项目 and folds it again on Escape', async () => {
    renderHome();
    const button = screen.getByTestId('workspace-home-new-project');
    fireEvent.click(button);
    const composer = screen.getByTestId('workspace-home-composer');
    expect(composer).toHaveAttribute('data-open', 'true');
    expect(button).toHaveAttribute('aria-expanded', 'true');
    fireEvent.keyDown(screen.getByLabelText('composer'), { key: 'Escape' });
    expect(composer).toHaveAttribute('data-open', 'false');
    expect(document.activeElement).toBe(button);
  });

  it('unfolds the composer by itself for an empty workspace', () => {
    renderHome({ projects: [] });
    expect(screen.getByTestId('workspace-home-empty')).toBeTruthy();
    expect(screen.getByTestId('workspace-home-composer')).toHaveAttribute('data-open', 'true');
    expect(screen.queryByTestId('workspace-home-search')).toBeNull();
  });

  it('lists running generations before the projects and opens the running conversation', async () => {
    activeRuns = [RUNNING, { ...RUNNING, projectId: 'p-new', projectName: 'Mine', runId: 'r2', conversationId: 'c2', startedByMe: true }];
    const { onOpenProject } = renderHome();
    const section = await screen.findByTestId('workspace-home-running');
    const rows = within(section).getAllByTestId('workspace-home-running-row');
    expect(rows[0]!.textContent).toContain('Ruby Hu');
    expect(rows[1]!.textContent).toContain('Me');
    expect(rows[1]).toHaveAttribute('data-mine', 'true');
    fireEvent.click(rows[0]!);
    expect(onOpenProject).toHaveBeenCalledWith('p-running', 'conv-1');
    const projects = screen.getByTestId('workspace-home-projects');
    expect(section.compareDocumentPosition(projects) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('draws project glyphs from the single feed, without a request per project', async () => {
    activeRuns = [RUNNING];
    renderHome();
    await screen.findByTestId('workspace-home-running');
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(perProjectReads).toBe(0);
  });

  it('re-reads the active list when this client starts or ends a run', async () => {
    renderHome();
    await waitFor(() => expect(activeReads).toBe(1));
    activeRuns = [RUNNING];
    window.dispatchEvent(new Event('open-design:runs-changed'));
    expect(await screen.findByTestId('workspace-home-running')).toBeTruthy();
  });

  it('shows an error with retry when the active feed fails', async () => {
    activeFails = true;
    renderHome();
    const banner = await screen.findByTestId('workspace-home-running-error');
    activeFails = false;
    activeRuns = [RUNNING];
    fireEvent.click(within(banner).getByRole('button', { name: 'Retry' }));
    expect(await screen.findByTestId('workspace-home-running')).toBeTruthy();
    expect(screen.queryByTestId('workspace-home-running-error')).toBeNull();
  });

  it('shows an error with retry, not the empty state, when the catalogue fails', () => {
    const onRetryProjects = vi.fn();
    renderHome({ projects: [], projectsFailed: true, onRetryProjects });
    expect(screen.queryByTestId('workspace-home-empty')).toBeNull();
    fireEvent.click(within(screen.getByTestId('workspace-home-projects-error')).getByRole('button', { name: 'Retry' }));
    expect(onRetryProjects).toHaveBeenCalledTimes(1);
  });

  it('tags each project by its relation to the group and marks GitLab-backed ones', () => {
    renderHome();
    const row = (id: string) => screen.getAllByTestId('workspace-home-project-row')
      .find((candidate) => candidate.getAttribute('data-project-id') === id)!;
    expect(within(row('p-new')).getByTestId('workspace-home-relation')).toHaveAttribute('data-relation', 'team');
    expect(within(row('p-new')).getByTestId('workspace-home-gitlab')).toBeTruthy();
    expect(within(row('p-teammate')).getByTestId('workspace-home-relation').textContent).toBe('Team');
    expect(within(row('p-old')).getByTestId('workspace-home-relation').textContent).toBe('Draft · only me');
    expect(screen.queryByText('Personal')).toBeNull();
  });

  it('defaults to all of this workspace and switches scope with the arrow keys', () => {
    renderHome();
    const ids = () => screen.getAllByTestId('workspace-home-project-row').map((row) => row.getAttribute('data-project-id'));
    expect(screen.getByRole('heading', { level: 2, name: 'All projects' })).toBeTruthy();
    expect(ids()).toEqual(['p-new', 'p-teammate', 'p-running', 'p-old']);

    const all = screen.getByTestId('workspace-home-scope-all');
    expect(all).toHaveAttribute('tabindex', '0');
    expect(screen.getByTestId('workspace-home-scope-team')).toHaveAttribute('tabindex', '-1');
    fireEvent.keyDown(all, { key: 'ArrowRight' });
    expect(document.activeElement).toBe(screen.getByTestId('workspace-home-scope-team'));
    expect(ids()).toEqual(['p-new', 'p-teammate']);
    fireEvent.keyDown(screen.getByTestId('workspace-home-scope-team'), { key: 'ArrowRight' });
    expect(screen.getByRole('heading', { level: 2, name: 'My drafts' })).toBeTruthy();
    expect(ids()).toEqual(['p-running', 'p-old']);
    fireEvent.keyDown(screen.getByTestId('workspace-home-scope-drafts'), { key: 'ArrowRight' });
    expect(document.activeElement).toBe(all);
  });

  it('shows no relation tag and no scope switch in the personal workspace', () => {
    renderHome({
      workspaceContext: PERSONAL_CONTEXT,
      projects: [
        project('p-mine', 'Mine', NOW, { workspaceId: 'ws-personal' }),
        project('p-repo', 'In my GitLab', NOW - 1000, { workspaceId: 'ws-personal', gitlabPath: 'ruby.hu/repo' }),
        project('p-unbound', 'Unbound', NOW - 2000, { workspaceId: null }),
        project('p-group', 'Group draft', NOW, { workspaceId: 'ws-team' }),
      ],
    });
    expect(screen.queryByTestId('workspace-home-scope-all')).toBeNull();
    expect(screen.queryAllByTestId('workspace-home-relation')).toHaveLength(0);
    expect(screen.getAllByTestId('workspace-home-gitlab')).toHaveLength(1);
    expect(screen.getAllByTestId('workspace-home-project-row').map((row) => row.getAttribute('data-project-id')))
      .toEqual(['p-mine', 'p-repo', 'p-unbound']);
  });

  it('searches and links to 全部项目', () => {
    const { onViewAll } = renderHome();
    fireEvent.change(screen.getByTestId('workspace-home-search'), { target: { value: 'newest' } });
    expect(screen.getAllByTestId('workspace-home-project-row')).toHaveLength(1);
    fireEvent.change(screen.getByTestId('workspace-home-search'), { target: { value: 'nothing like this' } });
    expect(screen.getByTestId('workspace-home-no-match').textContent).toBe('No project matches.');
    fireEvent.click(screen.getByTestId('workspace-home-view-all'));
    expect(onViewAll).toHaveBeenCalledTimes(1);
  });

  it('caps the list and offers the rest through 全部项目', () => {
    const many = Array.from({ length: WORKSPACE_HOME_PROJECT_LIMIT + 3 }, (_, i) =>
      project(`p${i}`, `Project ${i}`, NOW - i * 1000));
    const { onViewAll } = renderHome({ projects: many });
    expect(screen.getAllByTestId('workspace-home-project-row')).toHaveLength(WORKSPACE_HOME_PROJECT_LIMIT);
    fireEvent.click(screen.getByText(`Show all ${many.length} projects`));
    expect(onViewAll).toHaveBeenCalledTimes(1);
  });

  it('hides the scope switch without a workspace', () => {
    renderHome({ workspaceContext: null });
    expect(screen.queryByTestId('workspace-home-scope-team')).toBeNull();
    expect(screen.getAllByTestId('workspace-home-project-row')).toHaveLength(6);
  });

  it('does not read the active list while another view is on screen', async () => {
    renderHome({ active: false });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(activeReads).toBe(0);
  });
});

// 2026-11-16 — suggestions come only from what the workspace holds; the
// workspace default design system preselects a new project's design system.
describe('workspaceComposerSuggestions', () => {
  const mine = project('p-mine', 'Latest draft', NOW - 1000);
  const older = project('p-older', 'Older', NOW - 90_000);

  it('offers nothing when the workspace has nothing', () => {
    expect(workspaceComposerSuggestions({ projects: [], activeRuns: [] })).toEqual([]);
  });

  it('offers my unanswered question first, then the project I opened last', () => {
    const asking: ActiveProjectRun = { ...RUNNING, projectId: 'p-older', projectName: 'Older', status: 'awaiting_input', startedByMe: true, conversationId: 'c-q' };
    const suggestions = workspaceComposerSuggestions({ projects: [mine, older], activeRuns: [asking], myRecentProjectIds: ['p-mine', 'p-older'] });
    expect(suggestions.map((s) => [s.kind, s.projectId, s.conversationId])).toEqual([
      ['answer', 'p-older', 'c-q'],
      ['continue', 'p-mine', null],
    ]);
  });

  it('never offers a teammate’s question or a project that is generating', () => {
    const theirs: ActiveProjectRun = { ...RUNNING, projectId: 'p-older', status: 'awaiting_input', startedByMe: false };
    const busy: ActiveProjectRun = { ...RUNNING, projectId: 'p-mine' };
    const suggestions = workspaceComposerSuggestions({ projects: [mine, older], activeRuns: [theirs, busy], myRecentProjectIds: ['p-mine', 'p-older'] });
    expect(suggestions.map((s) => s.kind)).toEqual(['continue']);
    expect(suggestions[0]!.projectId).toBe('p-older');
  });

  it('suggests only a project I opened — never the newest edit by someone else', () => {
    expect(workspaceComposerSuggestions({ projects: [mine, older], activeRuns: [] })).toEqual([]);
    expect(workspaceComposerSuggestions({ projects: [mine, older], activeRuns: [], myRecentProjectIds: ['p-older'] })
      .map((s) => s.projectId)).toEqual(['p-older']);
    expect(workspaceComposerSuggestions({ projects: [mine], activeRuns: [], myRecentProjectIds: ['p-elsewhere'] })).toEqual([]);
  });

  it('renders the suggestions under the open composer and opens the project', async () => {
    recordMyProjectOpen(myRecentProjectsScope(TEAM_CONTEXT), 'p-new');
    const { onOpenProject } = renderHome({ composerOpen: true });
    const row = await screen.findByTestId('workspace-home-suggestions');
    const chip = within(row).getAllByTestId('workspace-home-suggestion')[0]!;
    expect(chip.textContent).toContain('Newest project');
    fireEvent.click(chip);
    expect(onOpenProject).toHaveBeenCalledWith('p-new', null);
  });
});

describe('workspace default design system', () => {
  const teamDs = {
    id: 'user:dce', title: 'dce-design-system', category: 'Team', summary: '', status: 'published' as const,
    gitlab: { provider: 'gitlab', workspaceId: 'ws-team' } as never,
  };
  const preset = { id: 'dao-style', title: 'Dao style', category: 'Preset', summary: '' };
  const draftUser = { id: 'user:wip', title: 'WIP', category: 'Mine', summary: '', source: 'user' as const, status: 'draft' as const };

  it('wins over the per-user default when it is selectable', () => {
    expect(homeDefaultDesignSystemId([teamDs, preset], null, 'user:dce')).toBe('user:dce');
    expect(homeDefaultDesignSystemId([teamDs, preset], null, 'dao-style')).toBe('dao-style');
  });

  it('falls back when the default is gone or not usable', () => {
    expect(homeDefaultDesignSystemId([preset], null, 'user:deleted')).toBeNull();
    expect(homeDefaultDesignSystemId([draftUser], null, 'user:wip')).toBeNull();
  });

  it('offers a group only presets and its own team design systems, team ones first', () => {
    const groupTeamDs = { ...teamDs, gitlab: { workspaceId: 'ws-team' } as never };
    const adminsOwn = { id: 'user:own', title: 'Own', category: 'Mine', summary: '', source: 'user' as const, status: 'published' as const };
    const builtIn = { ...preset, source: 'built-in' as const };
    expect(workspaceDefaultCandidates([builtIn, draftUser, groupTeamDs, adminsOwn], { workspaceId: 'ws-team', workspaceType: 'team' })
      .map((s) => s.id)).toEqual(['user:dce', 'dao-style']);
    expect(workspaceDefaultCandidates([builtIn, draftUser, adminsOwn], { workspaceId: 'ws-personal', workspaceType: 'personal' })
      .map((s) => s.id)).toEqual(['dao-style', 'user:own']);
  });

  it('offers to set the sole team design system, only to someone allowed and only when unset', async () => {
    const onSet = vi.fn(async () => undefined);
    renderHome({
      designSystems: [teamDs, preset] as never,
      workspaceDefaultDesignSystem: { designSystemId: null, canEdit: true, loaded: true },
      onSetWorkspaceDefaultDesignSystem: onSet,
    });
    const banner = screen.getByTestId('workspace-home-default-ds-offer');
    expect(banner.textContent).toContain('dce-design-system');
    fireEvent.click(within(banner).getByRole('button'));
    await waitFor(() => expect(onSet).toHaveBeenCalledWith('user:dce'));
  });

  it('makes no offer to a member, or once a default exists', () => {
    renderHome({
      designSystems: [teamDs] as never,
      workspaceDefaultDesignSystem: { designSystemId: null, canEdit: false, loaded: true },
      onSetWorkspaceDefaultDesignSystem: vi.fn(),
    });
    expect(screen.queryByTestId('workspace-home-default-ds-offer')).toBeNull();
    cleanup();
    renderHome({
      designSystems: [teamDs] as never,
      workspaceDefaultDesignSystem: { designSystemId: 'user:dce', canEdit: true, loaded: true },
      onSetWorkspaceDefaultDesignSystem: vi.fn(),
    });
    expect(screen.queryByTestId('workspace-home-default-ds-offer')).toBeNull();
  });
});
