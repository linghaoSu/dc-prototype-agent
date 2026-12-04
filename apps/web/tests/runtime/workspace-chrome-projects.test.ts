// The switcher is the one place the open project is named (OPEND-3128): a
// deep-linked project the ambient list has not loaded yet still needs a tab.

import { describe, expect, it } from 'vitest';

import { projectsForWorkspaceChrome } from '../../src/runtime/workspace-chrome-projects';
import type { Project } from '../../src/types';

function project(overrides: Partial<Project>): Project {
  return {
    id: 'p-1',
    name: 'Local name',
    skillId: null,
    designSystemId: null,
    createdAt: 1,
    updatedAt: 2,
    ...overrides,
  };
}

describe('projectsForWorkspaceChrome', () => {
  it('returns the same array when the open project is already listed', () => {
    const projects = [project({ id: 'p-1' })];
    expect(
      projectsForWorkspaceChrome({
        projects,
        activeProject: projects[0]!,
        activeProjectId: 'p-1',
      }),
    ).toBe(projects);
  });

  it('appends a deep-linked project the ambient list has not loaded, keeping its own name', () => {
    const deepLinked = project({ id: 'p-deep', name: 'Deep linked' });
    const rows = projectsForWorkspaceChrome({
      projects: [project({ id: 'p-1' })],
      activeProject: deepLinked,
      activeProjectId: 'p-deep',
    });
    expect(rows.map((row) => [row.id, row.name])).toEqual([
      ['p-1', 'Local name'],
      ['p-deep', 'Deep linked'],
    ]);
  });

  it('never renames any row', () => {
    const rows = projectsForWorkspaceChrome({
      projects: [project({ id: 'p-1' }), project({ id: 'p-2', name: 'Two' })],
      activeProject: null,
      activeProjectId: 'p-2',
    });
    expect(rows.map((row) => row.name)).toEqual(['Local name', 'Two']);
  });
});
