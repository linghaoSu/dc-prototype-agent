import { designSystemBackingProjectId, designSystemDependentKind, type DesignSystemLockedDependency } from '@open-design/contracts';

/**
 * The projects that may depend on a design system: every project of the
 * design system's own workspace and of the requester's workspace (a personal
 * project can follow a team design system), each once, never the design
 * system's own backing project. `/dependents` and the count "Publish" reports
 * both start from this set, so the numbers before and after publishing agree.
 */
export function designSystemCandidateProjects<T extends { id: string }>(
  designSystemId: string,
  workspaceIds: ReadonlyArray<string | null | undefined>,
  projectsOf: (workspaceId: string) => readonly T[],
): T[] {
  const seen = new Set<string>([designSystemBackingProjectId(designSystemId)]);
  const out: T[] = [];
  for (const workspaceId of workspaceIds) {
    if (!workspaceId) continue;
    for (const project of projectsOf(workspaceId)) {
      if (seen.has(project.id)) continue;
      seen.add(project.id);
      out.push(project);
    }
  }
  return out;
}

/**
 * The number "Publish" reports as the projects now offered the new version.
 * Same candidates and rule as the dependents list: followers only — never the
 * backing project, never a local copy.
 */
export function countDesignSystemFollowers(input: {
  designSystemId: string;
  gitlabProjectId: number;
  workspaceIds: ReadonlyArray<string | null | undefined>;
  projectsOf: (workspaceId: string) => ReadonlyArray<{ id: string }>;
  lockOf: (projectId: string) => DesignSystemLockedDependency | null | undefined;
}): number {
  return designSystemCandidateProjects(input.designSystemId, input.workspaceIds, input.projectsOf).filter(({ id: projectId }) => {
    let lock: DesignSystemLockedDependency | null | undefined;
    try { lock = input.lockOf(projectId); } catch { return false; }
    return designSystemDependentKind({ projectId, lock, designSystemId: input.designSystemId, gitlabProjectId: input.gitlabProjectId }) === 'follows';
  }).length;
}
