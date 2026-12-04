/**
 * Which workspace-context source this daemon runs against.
 *
 * `OD_WORKSPACE_CONTEXT_SOURCE=hub` opts a single-user daemon into the native
 * Hub-backed provider. A multi-user daemon (`OD_MULTI_USER=1`) has no other
 * legitimate source: every request carries a hub principal, so the dev/static
 * header authority (whose `set` is spoofable) must be unreachable there
 * (F10d I-G). This module is the ONLY place the literal env name may appear.
 */
export function workspaceContextSourceIsHub(
  env: NodeJS.ProcessEnv = process.env,
  multiUser: boolean = env.OD_MULTI_USER === '1',
): boolean {
  const source = env.OD_WORKSPACE_CONTEXT_SOURCE?.trim();
  return multiUser || !!env.OD_HUB_URL?.trim() || source === 'hub';
}

/** Whether `env` describes a multi-user daemon (`OD_MULTI_USER=1`). */
export function multiUserModeEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.OD_MULTI_USER === '1';
}
