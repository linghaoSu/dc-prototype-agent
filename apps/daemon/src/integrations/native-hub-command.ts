/** Native transport for resource/collaboration command adapters.
 * The command grammar stays at the boundary; no subprocess or ambient
 * identity is consulted. Background callers bind a captured authority reader.
 */
import { parseNativeHubCapabilities, NATIVE_HUB_WORKSPACE_ID_PATTERN } from '@open-design/contracts';
import { handleResource, handleTeamProjects, handleCollab, type CliResult } from '@design-loom/hub-client/commands';
import { ShimError, type FetchLike, type HubConnection } from '@design-loom/hub-client';
import { createHubClient } from '../auth/hub-client.js';
import { currentPrincipal } from '../auth/principal-context.js';
import { nativeHubContextFor } from '../collab/principal-native-hub-context.js';
import { readNativeHubControlApiContext, type NativeHubControlApiContext } from './native-hub-context.js';

type Domain = 'resource' | 'team-projects' | 'collab';

export interface NativeHubCommandOptions {
  /** Required explicit authority seam for background work. */
  readSession: () => NativeHubControlApiContext | null;
  fetch?: FetchLike;
  input?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export function createNativeHubCommandRunner(options: NativeHubCommandOptions) {
  return async (domain: Domain, args: string[], workspaceId?: string): Promise<string> => {
    const scope = [domain, args[0]].filter(Boolean).join(' ');
    const session = options.readSession();
    if (!session) throw ShimError.local(scope, 'a native Hub user session is required');
    if (!workspaceId || !NATIVE_HUB_WORKSPACE_ID_PATTERN.test(workspaceId)) {
      throw ShimError.local(scope, 'explicit workspace scope is required');
    }
    const commandTimeout = options.timeoutMs ?? (domain === 'resource'
      ? args[0] === 'push' ? 120_000 : args[0] === 'pull-batch' ? 180_000 : 30_000
      : domain === 'collab' && args[0] === 'presence' ? 10_000 : 30_000);
    const timeout = AbortSignal.timeout(commandTimeout);
    const deadline = options.signal ? AbortSignal.any([timeout, options.signal]) : timeout;
    const fetchImpl = (url: string, init: RequestInit = {}) => (options.fetch ?? fetch)(url, {
      ...init, signal: init.signal ? AbortSignal.any([init.signal, deadline]) : deadline,
    });
    // Discovery is public and sends no credential. Never use a reachable
    // unrelated endpoint as a fallback for a missing native capability.
    const discovery = await createHubClient(session.apiUrl, fetchImpl).capabilities!();
    const capabilities = 'body' in discovery && discovery.status === 200
      ? parseNativeHubCapabilities(discovery.body) : null;
    const required = domain === 'collab' ? 'collaboration-v1' : 'resources-cas-v1';
    if (!capabilities?.capabilities.includes(required)) throw ShimError.http(scope, 501, 'native_hub_capability_unavailable');
    const connection: HubConnection = {
      apiUrl: session.apiUrl,
      controlKey: session.controlKey,
      workspaceId,
      invocationSource: 'design-loom-daemon',
      signal: deadline,
      assertCurrent: () => {
        const current = options.readSession();
        if (!current || current.apiUrl !== session.apiUrl || current.controlKey !== session.controlKey) {
          throw ShimError.http(scope, 401, 'hub_session_changed');
        }
      },
    };
    await connection.assertCurrent?.();
    let result: CliResult;
    if (domain === 'resource') result = await handleResource(args, connection, async () => options.input ?? '', fetchImpl);
    else if (domain === 'team-projects') result = await handleTeamProjects(args, connection, fetchImpl);
    else result = await handleCollab(args, connection, fetchImpl);
    await connection.assertCurrent?.();
    if (result.exitCode !== 0) throw new Error(result.stderr.trim() || `${scope}: native Hub request failed`);
    return result.stdout;
  };
}

/** Request ALS is the existing principal propagation boundary. It cannot turn
 * a service/tool token or a principal-less timer into a user on multi-user Hub.
 */
function currentSession(): NativeHubControlApiContext | null {
  const principal = currentPrincipal();
  if (principal.kind === 'user') return nativeHubContextFor(principal);
  if (process.env.OD_MULTI_USER === '1') return null;
  return readNativeHubControlApiContext();
}

export function runNativeHubCommand(domain: Domain, args: string[], workspaceId?: string, input?: string, options: { signal?: AbortSignal; timeoutMs?: number } = {}): Promise<string> {
  return createNativeHubCommandRunner({ readSession: currentSession, ...(input !== undefined ? { input } : {}), ...options })(domain, args, workspaceId);
}
