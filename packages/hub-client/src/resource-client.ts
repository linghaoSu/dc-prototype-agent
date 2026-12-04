import type { HubConnection, FetchLike } from './http.js';
import { hubRequest } from './http.js';
import { publishResource, pullResource, resourceHead, pullTeamProject, type PublishResourceInput, type PullResourceInput, type PullTeamProjectInput } from './resources.js';

/** One immutable actor/workspace binding. Roots are supplied to each operation, never guessed. */
export function createResourceClient(connection: HubConnection, fetchImpl?: FetchLike) {
  const ctx = Object.freeze({ ...connection });
  return {
    publish: (input: PublishResourceInput) => publishResource(input, ctx, fetchImpl),
    head: (resourceId: string) => resourceHead({ resourceId }, ctx, fetchImpl),
    pull: (input: PullResourceInput) => pullResource(input, ctx, fetchImpl),
    pullTeamProject: (input: PullTeamProjectInput) => pullTeamProject(input, ctx, fetchImpl),
    remove: (resourceId: string) => hubRequest(ctx, 'resource remove', `/api/v1/resources/${encodeURIComponent(resourceId)}`, { method: 'DELETE' }, fetchImpl),
    shared: () => hubRequest(ctx, 'resource shared', '/api/v1/resources/shared', {}, fetchImpl),
  };
}
export type ResourceClient = ReturnType<typeof createResourceClient>;
export type { PublishResourceInput, PullResourceInput, PullTeamProjectInput } from './resources.js';
