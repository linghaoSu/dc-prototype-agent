import { describe, expect, it } from 'vitest';
import type { WorkspaceCollabContext } from '@open-design/contracts';

import {
  buildAllProjectsList,
  buildDraftsList,
  createSharedProjectPredicate,
} from '../src/collab/all-projects-list';
import type { Project } from '../src/types';

const SELF = 'member-self';

function teamContext(overrides: Partial<WorkspaceCollabContext> = {}): WorkspaceCollabContext {
  return {
    workspaceId: 'ws-1',
    workspaceType: 'team',
    workspaceMemberId: SELF,
    role: 'owner',
    memberStatus: 'active',
    lifecycleState: 'active',
    permissions: {},
    ...overrides,
  } as WorkspaceCollabContext;
}

function localProject(
  id: string,
  name: string,
  workspaceId?: string | null,
  workspaceVisibility?: Project['workspaceVisibility'],
): Project {
  return {
    id,
    name,
    skillId: null,
    designSystemId: null,
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    ...(workspaceId === undefined ? {} : { workspaceId }),
    ...(workspaceVisibility === undefined ? {} : { workspaceVisibility }),
  } as Project;
}

/** A local row the daemon marks as shared to workspace `ws-1`. */
const teamRow = (id: string, name = id) => localProject(id, name, 'ws-1', 'team');

const build = (input: {
  projects: Project[];
  workspaceContext?: WorkspaceCollabContext | null;
  isShared?: (id: string) => boolean;
}) =>
  buildAllProjectsList({
    projects: input.projects,
    // `in` rather than `??` so an explicit `null` context reaches the builder.
    workspaceContext: 'workspaceContext' in input ? input.workspaceContext ?? null : teamContext(),
    ...(input.isShared ? { isShared: input.isShared } : {}),
  });

const drafts = (
  projects: Project[],
  ctx: WorkspaceCollabContext | null = teamContext(),
  isShared?: (id: string) => boolean,
) => buildDraftsList({ projects, workspaceContext: ctx, ...(isShared ? { isShared } : {}) });

describe('buildAllProjectsList', () => {
  it('leaves an unshared local project out', () => {
    const list = build({ projects: [localProject('p-draft', 'Draft', 'ws-1', 'personal')] });
    expect(list).toEqual([]);
  });

  it('lists a project whose current-workspace row says team', () => {
    const list = build({
      projects: [
        teamRow('p-team', 'Team project'),
        {
          ...localProject('p-ds', 'Design-system backing project', 'ws-1', 'team'),
          importedFrom: 'design-system',
        } as Project,
      ],
    });

    expect(list.map((project) => project.id)).toEqual(['p-team', 'p-ds']);
  });

  it('does not use another workspace team visibility as sharing evidence', () => {
    const list = build({ projects: [localProject('p-elsewhere', 'Elsewhere', 'ws-2', 'team')] });
    expect(list).toEqual([]);
  });

  it('keeps the local row unchanged — no catalog name or timestamp overlay', () => {
    const row = teamRow('p-team', 'Local name');
    const list = build({ projects: [row] });
    expect(list).toEqual([row]);
  });

  it('never synthesizes a card for a project that has no local row', () => {
    const list = build({
      projects: [],
      isShared: () => true,
    });
    expect(list).toEqual([]);
  });

  it('still lists shared-only in a personal workspace', () => {
    const list = build({
      projects: [teamRow('p-shared'), localProject('p-draft', 'Draft', 'ws-1', 'personal')],
      workspaceContext: teamContext({ workspaceType: 'personal' }),
    });
    expect(list.map((p) => p.id)).toEqual(['p-shared']);
  });

  it('falls back to the local list when there is no workspace context', () => {
    const projects = [localProject('p-a', 'A'), localProject('p-b', 'B')];
    const list = build({ projects, workspaceContext: null });
    expect(list.map((p) => p.id)).toEqual(['p-a', 'p-b']);
  });
});

describe('buildDraftsList', () => {
  it('drops a project once it is shared', () => {
    const list = drafts([teamRow('p-shared'), localProject('p-draft', 'Draft')]);
    expect(list.map((p) => p.id)).toEqual(['p-draft']);
  });

  it('keeps everything while nothing is shared', () => {
    const list = drafts([localProject('p-a', 'A'), localProject('p-b', 'B')]);
    expect(list.map((p) => p.id)).toEqual(['p-a', 'p-b']);
  });

  it('keeps an authoritative personal project in drafts', () => {
    const list = drafts([localProject('p-personal', 'Personal authoring project', 'ws-1', 'personal')]);
    expect(list.map((project) => project.id)).toEqual(['p-personal']);
  });

  it('drops an authoritative team project from drafts', () => {
    const list = drafts([teamRow('p-team', 'Team backing project')]);
    expect(list).toEqual([]);
  });

  // The two grids must partition the local list, never double-count.
  it('complements 全部项目 — no project appears in both', () => {
    const projects = [teamRow('p-shared'), localProject('p-draft', 'Draft')];
    const inDrafts = new Set(drafts(projects).map((p) => p.id));
    const inAll = new Set(build({ projects }).map((p) => p.id));
    for (const id of inDrafts) expect(inAll.has(id)).toBe(false);
    expect([...inDrafts, ...inAll].sort()).toEqual(['p-draft', 'p-shared']);
  });

  // THE BUG (product ruling 2026-07-21): 「草稿和分享的方案都是和 workspace 绑定
  // 的」. A draft created in workspace A must not show up in workspace B's 草稿.
  it('leaves a draft that belongs to another workspace out', () => {
    const list = drafts([
      localProject('p-here', 'Mine here', 'ws-1'),
      localProject('p-elsewhere', 'Someone else’s workspace', 'ws-2'),
    ]);
    expect(list.map((p) => p.id)).toEqual(['p-here']);
  });

  // Evidence-gated: a project the daemon has not bound yet (pre-workspace, still
  // awaiting adoption) carries no workspace. Hiding it would make it unreachable
  // in every grid, which is indistinguishable from losing it.
  it('keeps a project whose workspace is not known yet', () => {
    const list = drafts([localProject('p-unbound', 'Legacy', null), localProject('p-legacy', 'Older')]);
    expect(list.map((p) => p.id)).toEqual(['p-unbound', 'p-legacy']);
  });

  it('drops another workspace’s project from 全部项目 too, so it lands in neither grid', () => {
    const list = build({
      projects: [teamRow('p-here'), localProject('p-elsewhere', 'Elsewhere', 'ws-2', 'team')],
    });
    expect(list.map((p) => p.id)).toEqual(['p-here']);
  });

  it('partitions this workspace’s projects and excludes other workspaces’ entirely', () => {
    const projects = [
      teamRow('p-shared'),
      localProject('p-draft', 'Draft', 'ws-1'),
      localProject('p-elsewhere', 'Elsewhere', 'ws-2'),
    ];
    const inDrafts = new Set(drafts(projects).map((p) => p.id));
    const inAll = new Set(build({ projects }).map((p) => p.id));

    for (const id of inDrafts) expect(inAll.has(id)).toBe(false);
    expect([...inDrafts, ...inAll].sort()).toEqual(['p-draft', 'p-shared']);
    expect(inDrafts.has('p-elsewhere')).toBe(false);
    expect(inAll.has('p-elsewhere')).toBe(false);
  });

  it('drops a shared project in a personal workspace too', () => {
    const list = drafts(
      [teamRow('p-shared'), localProject('p-draft', 'Draft')],
      teamContext({ workspaceType: 'personal' }),
    );
    expect(list.map((p) => p.id)).toEqual(['p-draft']);
  });

  it('keeps everything when there is no workspace context — nothing can be shared', () => {
    const list = drafts([localProject('p-a', 'A', 'ws-1', 'team')], null);
    expect(list.map((p) => p.id)).toEqual(['p-a']);
  });
});

// Acceptance: 「草稿里的项目, 转入团队空间, 怎么还显示在草稿里…切到全部项目再切回
// 草稿它才消失」. The badge and both grids read one predicate, so an optimistic
// share/unshare moves the card between grids with no refetch.
describe('createSharedProjectPredicate', () => {
  it('counts a current-workspace row marked team', () => {
    const isShared = createSharedProjectPredicate({
      localProjects: [teamRow('p-team')],
      workspaceContext: teamContext(),
    });
    expect(isShared('p-team')).toBe(true);
    expect(isShared('p-other')).toBe(false);
  });

  it('ignores local visibility when there is no workspace context', () => {
    const isShared = createSharedProjectPredicate({
      localProjects: [teamRow('p-team')],
      workspaceContext: null,
    });
    expect(isShared('p-team')).toBe(false);
  });

  it('counts a project shared this session, before the workspace list catches up', () => {
    const isShared = createSharedProjectPredicate({
      sharedThisSession: new Set(['p-new']),
    });
    expect(isShared('p-new')).toBe(true);
  });

  it('lets an optimistic unshare override current-workspace team visibility', () => {
    const isShared = createSharedProjectPredicate({
      localProjects: [teamRow('p-team')],
      workspaceContext: teamContext(),
      unsharedThisSession: new Set(['p-team']),
    });
    expect(isShared('p-team')).toBe(false);
  });

  it('moves a just-shared project out of 草稿 and into 全部项目 with no refetch', () => {
    const projects = [localProject('p-mine', 'Mine', 'ws-1'), localProject('p-other', 'Other', 'ws-1')];
    const isShared = createSharedProjectPredicate({
      localProjects: projects,
      workspaceContext: teamContext(),
      sharedThisSession: new Set(['p-mine']),
    });
    expect(drafts(projects, teamContext(), isShared).map((p) => p.id)).toEqual(['p-other']);
    expect(build({ projects, isShared }).map((p) => p.id)).toEqual(['p-mine']);
  });

  it('moves a just-unshared project back into 草稿 with no refetch', () => {
    const projects = [teamRow('p-mine')];
    const isShared = createSharedProjectPredicate({
      localProjects: projects,
      workspaceContext: teamContext(),
      unsharedThisSession: new Set(['p-mine']),
    });
    expect(drafts(projects, teamContext(), isShared).map((p) => p.id)).toEqual(['p-mine']);
    expect(build({ projects, isShared })).toEqual([]);
  });
});
