import type { Project } from '../types';

/**
 * The rows the workspace tabs chrome names its project tabs from.
 *
 * A deep-linked project the ambient list has not loaded yet is appended so its
 * tab has a name — never inserted into the ambient Home catalogue. (The hub
 * catalog-title override for another member's shared project was retired with
 * the hub-shared project lane, Q-A 2026-11-16.)
 */
export function projectsForWorkspaceChrome(input: {
  projects: Project[];
  activeProject: Project | null;
  activeProjectId: string | null;
}): Project[] {
  const { projects, activeProject } = input;
  return activeProject && !projects.some((project) => project.id === activeProject.id)
    ? [...projects, activeProject]
    : projects;
}
