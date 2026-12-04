import { parseNativeHubCapabilities, type NativeHubFreshDirectoryResponse } from '@open-design/contracts';
import { createHubClient, type HubClient, type HubHttpResult } from '../auth/hub-client.js';
import type { RunActor, UserPrincipal } from '../auth/principal.js';
import { parseNativeHubWorkspaceDirectory } from '../collab/native-workspace-directory.js';

export class NativeWorkspaceAuthorityError extends Error {
  constructor(readonly code: 'FORBIDDEN' | 'HUB_UNAVAILABLE', readonly status: 403 | 503) {
    super(code === 'FORBIDDEN' ? 'Current workspace access is required.' : 'Fresh workspace authority could not be verified.');
  }
}
type HubFor = (origin: string) => HubClient;
const defaultHubFor: HubFor = origin => createHubClient(origin, fetch, { requireNativeProtocol: true });
const body = (result: HubHttpResult): Record<string, unknown> | null => result.status === 200 && 'body' in result && result.body && typeof result.body === 'object' && !Array.isArray(result.body) ? result.body as Record<string, unknown> : null;
function requireAnswer(result: HubHttpResult): Record<string, unknown> {
  const value = body(result);
  if (!value) throw new NativeWorkspaceAuthorityError(result.status === 401 || result.status === 403 ? 'FORBIDDEN' : 'HUB_UNAVAILABLE', result.status === 401 || result.status === 403 ? 403 : 503);
  return value;
}
type AuthorityInput = { userId: string; hubUrl: string; key: string; kind: 'runtime' | 'control' };
async function readAuthorityInternal(input: AuthorityInput, hubFor: HubFor): Promise<NativeHubFreshDirectoryResponse> {
  const client = hubFor(input.hubUrl);
  const capabilities = client.capabilities ? parseNativeHubCapabilities(requireAnswer(await client.capabilities())) : null;
  if (!capabilities?.authentication.gitlab || !capabilities.capabilities.includes('workspace-authority-fresh-v1')) throw new NativeWorkspaceAuthorityError('HUB_UNAVAILABLE', 503);
  const me = input.kind === 'runtime' ? await client.runtimeMe?.(input.key) : await client.me(input.key);
  if (!me) throw new NativeWorkspaceAuthorityError('HUB_UNAVAILABLE', 503);
  const identity = requireAnswer(me).user;
  if (!identity || typeof identity !== 'object' || (identity as { id?: unknown }).id !== input.userId) throw new NativeWorkspaceAuthorityError('FORBIDDEN', 403);
  const result = input.kind === 'runtime' ? await client.runtimeDirectory?.(input.key) : await client.controlDirectory?.(input.key);
  if (!result) throw new NativeWorkspaceAuthorityError('HUB_UNAVAILABLE', 503);
  const directory = requireAnswer(result);
  if (directory.schemaVersion !== 1 || directory.authority !== 'fresh' || directory.userId !== input.userId || !Array.isArray(directory.items)) throw new NativeWorkspaceAuthorityError('HUB_UNAVAILABLE', 503);
  const items = parseNativeHubWorkspaceDirectory(directory);
  if (!items) throw new NativeWorkspaceAuthorityError('HUB_UNAVAILABLE', 503);
  // The directory refresh awaited GitLab. Revalidate the very same key after
  // that wait so a concurrent logout/revocation cannot promote stale access.
  const after = input.kind === 'runtime' ? await client.runtimeMe?.(input.key) : await client.me(input.key);
  if (!after) throw new NativeWorkspaceAuthorityError('HUB_UNAVAILABLE', 503);
  const afterIdentity = requireAnswer(after).user;
  if (!afterIdentity || typeof afterIdentity !== 'object' || (afterIdentity as { id?: unknown }).id !== input.userId) throw new NativeWorkspaceAuthorityError('FORBIDDEN', 403);
  return { schemaVersion: 1, authority: 'fresh', userId: input.userId, items: items as NativeHubFreshDirectoryResponse['items'] };
}
async function readAuthority(input: AuthorityInput, hubFor: HubFor): Promise<NativeHubFreshDirectoryResponse> {
  try { return await readAuthorityInternal(input, hubFor); }
  catch (error) { if (error instanceof NativeWorkspaceAuthorityError) throw error; throw new NativeWorkspaceAuthorityError('HUB_UNAVAILABLE', 503); }
}

/** Background/tool captures keep the granting Run's immutable runtime identity. */
export function freshNativeActorDirectory(actor: RunActor, hubFor: HubFor = defaultHubFor): Promise<NativeHubFreshDirectoryResponse> {
  return readAuthority({ userId: actor.hubUserId, hubUrl: actor.hubUrl, key: actor.runtimeKey, kind: 'runtime' }, hubFor);
}
/** Request-bound control identity for read-only team usage; no runtime conversion. */
export function freshNativePrincipalDirectory(principal: UserPrincipal, hubFor: HubFor = defaultHubFor): Promise<NativeHubFreshDirectoryResponse> {
  return readAuthority({ userId: principal.hubUserId, hubUrl: principal.hubUrl, key: principal.controlKey, kind: 'control' }, hubFor);
}
