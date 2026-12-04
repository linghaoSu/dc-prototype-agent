// Team-wide shared-project discovery. The native Hub is the production
// transport: it reuses the login session and keeps backend credentials out of
// the OpenDesign daemon.

import type { TeamProject } from '@open-design/contracts';
import {
  createNativeHubTeamProjectCatalog,
  shouldUseNativeHubTeamProjectCatalog,
  type NativeHubTeamProjectCatalog,
} from './native-hub-team-projects.js';

export interface CreateTeamProjectsListerOptions {
  /** Injectable native Hub catalog for tests. */
  teamProjectCatalog?: NativeHubTeamProjectCatalog;
  env?: NodeJS.ProcessEnv;
}

export function createTeamProjectsLister(
  options: CreateTeamProjectsListerOptions,
): (workspaceId: string) => Promise<TeamProject[]> {
  const env = options.env ?? process.env;
  return async (workspaceId: string) => {
    const scopedWorkspaceId = workspaceId.trim();
    if (!scopedWorkspaceId) return [];
    if (options.teamProjectCatalog) return options.teamProjectCatalog.list(workspaceId);
    if (!shouldUseNativeHubTeamProjectCatalog(env)) return [];
    return createNativeHubTeamProjectCatalog().list(scopedWorkspaceId);
  };
}
