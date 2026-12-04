/** Native Hub command grammar shared by the daemon's in-process adapters. */
export * from './args.js';
export { handleResource, handleTeamProjects, TEAM_PROJECTS_HELP, type CliResult } from './resources.js';
export { ShimError, hubRequest, hubFetchBinary, hubHeaders, type FetchLike, type HubRequestOptions } from './http.js';
export { handleCollab, PRESENCE_HTTP_TIMEOUT_MS } from './collab-command.js';
