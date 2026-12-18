/**
 * `GET /api/agents/access` (docs/next/agent-access.md, step 3): for the
 * requesting user, is each of the three shipped agents connected, how, and is
 * any of them usable at all. The same answer gates run creation: a user with
 * no usable agent gets HTTP 424 `AGENT_NOT_CONNECTED` instead of a run that
 * fails later inside the agent CLI.
 *
 * Multi-user: reads names-only facts — the user's hub secrets and login-file
 * metadata (`GET /api/v1/me/settings`), the system-scope credential route
 * preview (no reveal), and the daemon's `login_expired` verdicts
 * (`agent-login-health.ts`). Single-user: the detected CLIs on this machine.
 * Never reads or returns a secret value.
 */
import {
  ACCESS_AGENT_IDS,
  AGENT_INTEGRATE_PATH,
  AGENT_LOGIN_AGENTS,
  type AccessAgentId,
  type AgentAccessEntry,
  type AgentAccessResponse,
  type AgentAccessVia,
  type AgentNotConnectedDetails,
  type CredentialRouteDeniedReason,
  type HubCredentialFileMeta,
} from '@open-design/contracts';

import type { HubHttpResult } from '../auth/hub-client.js';
import type { HubTarget } from '../auth/hub-target.js';
import { credentialEnvNamesForAgent } from '../app-config.js';
import type { AgentLoginHealthStore } from './agent-login-health.js';
import type { CredentialRouter } from './credentials/router.js';

export const ACCESS_AGENT_NAMES: Record<AccessAgentId, string> = {
  codex: 'Codex',
  claude: 'Claude Code',
  'cursor-agent': 'Cursor',
  antigravity: 'Antigravity',
};

/** One user's raw facts; each list is names / kinds only. */
export interface AgentAccessFacts {
  /** Hub secret names the user has set (e.g. `OPENAI_API_KEY`). */
  secretNames: readonly string[];
  /** Login-file metadata (agent, method, disabledReason, fingerprint tail). */
  credentialFiles: ReadonlyArray<Pick<HubCredentialFileMeta, 'agent' | 'method' | 'disabledReason' | 'fingerprintTail'>>;
  /**
   * Credential route per agent (project → workspace → system): the routed
   * credential's kind and whether its owner is someone else, or the route's
   * refusal (reason + hint key).
   */
  routes: Partial<Record<AccessAgentId, { kind: string; shared: boolean } | { refused: CredentialRouteDeniedReason; hintKey: string } | null>>;
  /** `enforce`: only routed credentials count (personal keys are not a fallback). */
  enforce: boolean;
  /** `login_expired` verdicts for this user. */
  loginHealth: ReadonlyArray<{ agent: string; reason: 'LOGIN_EXPIRED' | 'LOGIN_INVALID'; fingerprintTail: string | null }>;
  complete: boolean;
}

function viaForRouteKind(kind: string): AgentAccessVia {
  if (kind === 'native-api-key') return 'api_key';
  if (kind === 'native-login-json') return 'login';
  return 'provider';
}

/** Pure: facts → the access answer. */
export function computeAgentAccess(facts: AgentAccessFacts): AgentAccessResponse {
  const agents = ACCESS_AGENT_IDS.map((agent): AgentAccessEntry => {
    const via = new Set<AgentAccessVia>();
    const route = facts.routes[agent];
    // A refused layer never falls through to personal keys; under enforce no
    // binding means no credential at all (services/credentials/router.ts).
    const refusal = route && 'refused' in route && (facts.enforce || route.refused !== 'no_binding')
      ? { reason: route.refused, hintKey: route.hintKey }
      : null;
    if (route && 'kind' in route) via.add(route.shared ? 'shared' : viaForRouteKind(route.kind));
    let loginFile: (typeof facts.credentialFiles)[number] | undefined;
    if (!facts.enforce && !refusal) {
      const keyNames = credentialEnvNamesForAgent(agent).names;
      if (keyNames.some((name) => facts.secretNames.includes(name))) via.add('api_key');
      loginFile = facts.credentialFiles.find((file) => file.agent === agent && file.method === 'oauth_file' && !file.disabledReason);
    }
    const verdict = facts.loginHealth.find((row) => row.agent === agent);
    // A login whose fingerprint changed since the verdict is a new login.
    const loginExpired = Boolean(loginFile && verdict && (!verdict.fingerprintTail || verdict.fingerprintTail === loginFile.fingerprintTail));
    if (loginFile && !loginExpired) via.add('login');
    const state = via.size > 0 ? 'connected' : loginExpired ? 'login_expired' : 'not_connected';
    return {
      agent,
      name: ACCESS_AGENT_NAMES[agent],
      state,
      via: [...via],
      ...(state === 'login_expired' && verdict ? { loginProblem: verdict.reason } : {}),
      ...(refusal && state !== 'connected' ? { routeRefusal: refusal } : {}),
      interactiveLogin: (AGENT_LOGIN_AGENTS as readonly string[]).includes(agent),
    };
  });
  return { agents, usable: agents.some((entry) => entry.state === 'connected'), complete: facts.complete };
}

/**
 * Single-user (a developer machine): an installed CLI counts as connected. Its
 * sign-in is the machine owner's own and is checked when the run starts (an
 * auth probe can be wrong offline), so only a missing CLI makes it unusable.
 */
export function computeLocalAgentAccess(detected: ReadonlyArray<{ id: string; available: boolean; authStatus?: 'ok' | 'missing' | 'unknown' }>): AgentAccessResponse {
  const agents = ACCESS_AGENT_IDS.map((agent): AgentAccessEntry => {
    const row = detected.find((candidate) => candidate.id === agent);
    const connected = Boolean(row?.available);
    return {
      agent,
      name: ACCESS_AGENT_NAMES[agent],
      state: connected ? 'connected' : 'not_connected',
      via: connected ? ['local'] : [],
      interactiveLogin: false,
    };
  });
  return { agents, usable: agents.some((entry) => entry.state === 'connected'), complete: true };
}

export function agentNotConnectedDetails(access: AgentAccessResponse, agent: string | null): AgentNotConnectedDetails {
  return { agent, integratePath: AGENT_INTEGRATE_PATH, agents: access.agents };
}

/** HTTP 424 `AGENT_NOT_CONNECTED`; `details` is the contract's `AgentNotConnectedDetails`. */
export class AgentNotConnectedError extends Error {
  readonly code = 'AGENT_NOT_CONNECTED';
  readonly status = 424;
  constructor(readonly details: AgentNotConnectedDetails) {
    super(details.agent
      ? `${ACCESS_AGENT_NAMES[details.agent as AccessAgentId] ?? details.agent} is not connected for you; connect it (or pick a connected agent) before starting a run`
      : 'connect Codex, Claude or Cursor before starting a run');
    this.name = 'AgentNotConnectedError';
  }
}

const isShippedAgent = (id: string | null | undefined): id is AccessAgentId =>
  typeof id === 'string' && (ACCESS_AGENT_IDS as readonly string[]).includes(id);

/**
 * The one agent-selection rule for a run a user asks for (docs/next/agent-access.md):
 * - an explicitly requested shipped agent must be `connected`, else 424 naming it;
 * - otherwise the preferred agent (team / personal / daemon default) if connected,
 *   else the first connected one in display order, else 424;
 * - a requested id that is not shipped (a removed agent from stale settings,
 *   e.g. `byok-opencode`) counts as no request;
 * - an incomplete answer (hub did not answer) never blocks: the requested or
 *   preferred agent passes through unchanged.
 * Returns the agent id to run, or null when nothing is known (caller's default applies).
 */
export function selectRunAgent(
  access: AgentAccessResponse | null,
  input: { requested: string | null; explicit: boolean; preferred?: string | null },
): string | null {
  const requested = isShippedAgent(input.requested) ? input.requested : null;
  const preferred = isShippedAgent(input.preferred) ? input.preferred : null;
  if (!access || !access.complete) return requested ?? preferred ?? null;
  const stateOf = (id: AccessAgentId) => access.agents.find((entry) => entry.agent === id)?.state;
  const refusedByRoute = (id: AccessAgentId) => Boolean(access.agents.find((entry) => entry.agent === id)?.routeRefusal);
  if (requested && input.explicit) {
    // A route refusal is reported by the route itself when the run starts.
    if (stateOf(requested) === 'connected' || refusedByRoute(requested)) return requested;
    throw new AgentNotConnectedError(agentNotConnectedDetails(access, requested));
  }
  const candidates = [requested, preferred, ...ACCESS_AGENT_IDS].filter((id): id is AccessAgentId => Boolean(id));
  for (const candidate of candidates) {
    if (stateOf(candidate) === 'connected') return candidate;
  }
  // Nothing connected, but the credential route refused an agent: its own
  // refusal (BLOCKED_CREDENTIAL_SCOPE:<reason>, with its hint and audit row)
  // tells the user more than a generic "connect an agent".
  const routed = candidates.find((id) => refusedByRoute(id));
  if (routed) return routed;
  throw new AgentNotConnectedError(agentNotConnectedDetails(access, null));
}

const isRecord = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

/** The project / workspace a run belongs to: their credential bindings count too. */
export interface AgentAccessScope {
  projectId?: string | null;
  workspaceId?: string | null;
}

export interface AgentAccessServiceDeps {
  multiUser: boolean;
  credentialRouter: Pick<CredentialRouter, 'mode' | 'preview'> | null;
  loginHealth: () => AgentLoginHealthStore | null;
  /** Single-user detection (`detectAgents` with auth probing). */
  detectLocal: () => Promise<ReadonlyArray<{ id: string; available: boolean; authStatus?: 'ok' | 'missing' | 'unknown' }>>;
  /** Short per-user cache for the run-start gate. */
  cacheMs?: number;
  /** Single-user detection cache (it probes the CLIs, `cursor-agent models` included). */
  localCacheMs?: number;
  now?: () => number;
}

export function createAgentAccessService(deps: AgentAccessServiceDeps) {
  const cache = new Map<string, { at: number; value: AgentAccessResponse }>();
  const cacheMs = deps.cacheMs ?? 10_000;
  const now = () => deps.now?.() ?? Date.now();

  async function factsFor(target: HubTarget, scope: AgentAccessScope): Promise<AgentAccessFacts> {
    let complete = true;
    let secretNames: string[] = [];
    let credentialFiles: AgentAccessFacts['credentialFiles'] = [];
    let settings: HubHttpResult | null = null;
    try {
      settings = await target.hub.settings(target.controlKey, 5_000);
    } catch {
      settings = null;
    }
    if (settings && settings.status === 401) target.onUnauthorized();
    const body = settings && settings.status >= 200 && settings.status < 300 && 'body' in settings ? settings.body : null;
    if (isRecord(body)) {
      secretNames = Array.isArray(body.secrets)
        ? body.secrets.map((row) => (isRecord(row) && typeof row.name === 'string' ? row.name : null)).filter((name): name is string => Boolean(name))
        : [];
      credentialFiles = Array.isArray(body.credentialFiles)
        ? body.credentialFiles.filter(isRecord).map((row) => ({
          agent: String(row.agent) as HubCredentialFileMeta['agent'],
          method: row.method === 'config' ? 'config' : 'oauth_file',
          disabledReason: typeof row.disabledReason === 'string' ? row.disabledReason as HubCredentialFileMeta['disabledReason'] : null,
          fingerprintTail: typeof row.fingerprintTail === 'string' ? row.fingerprintTail : '',
        }))
        : [];
    } else {
      complete = false;
    }
    const routes: AgentAccessFacts['routes'] = {};
    const router = deps.credentialRouter;
    if (router && router.mode !== 'off') {
      await Promise.all(ACCESS_AGENT_IDS.map(async (agent) => {
        try {
          const { result, route } = await router.preview(target.controlKey, agent, { projectId: scope.projectId ?? null, workspaceId: scope.workspaceId ?? null });
          if (route?.ok) {
            routes[agent] = { kind: route.credential.kind, shared: route.credential.ownerHubUserId !== target.hubUserId };
          } else if (route && !route.ok && typeof route.reason === 'string') {
            routes[agent] = { refused: route.reason, hintKey: route.hintKey };
          } else if (!route && result.status >= 500) {
            complete = false;
          }
        } catch {
          complete = false;
        }
      }));
    }
    const health = deps.loginHealth();
    return {
      secretNames,
      credentialFiles,
      routes,
      enforce: router?.mode === 'enforce',
      loginHealth: health ? health.list(target.hubUserId) : [],
      complete,
    };
  }

  let local: { at: number; value: AgentAccessResponse } | null = null;
  const localCacheMs = deps.localCacheMs ?? 30_000;
  async function localAccess(fresh: boolean): Promise<AgentAccessResponse> {
    if (!fresh && local && now() - local.at < localCacheMs) return local.value;
    const value = computeLocalAgentAccess(await deps.detectLocal());
    local = { at: now(), value };
    return value;
  }
  const keyOf = (hubUserId: string, scope: AgentAccessScope) => `${hubUserId}|${scope.projectId ?? ''}|${scope.workspaceId ?? ''}`;

  return {
    /** Answer for `GET /api/agents/access` (always re-read for a user; local detection is cached). */
    async forTarget(target: HubTarget | null, scope: AgentAccessScope = {}): Promise<AgentAccessResponse> {
      if (!deps.multiUser || !target) return localAccess(false);
      const value = computeAgentAccess(await factsFor(target, scope));
      cache.set(keyOf(target.hubUserId, scope), { at: now(), value });
      return value;
    },
    /**
     * Cached answer for the run-start gate; a failed lookup is null and never
     * blocks a run. Single-user daemons are not gated: the machine owner's CLI
     * sign-in is checked when the run starts, as before (AGENT_UNAVAILABLE /
     * auth codes on the run).
     */
    async gate(target: HubTarget | null, scope: AgentAccessScope = {}): Promise<AgentAccessResponse | null> {
      if (!deps.multiUser) return null;
      if (!target) return null;
      const hit = cache.get(keyOf(target.hubUserId, scope));
      if (hit && now() - hit.at < cacheMs) return hit.value;
      try {
        return await this.forTarget(target, scope);
      } catch {
        return null;
      }
    },
    /** Drop a user's cached answers (a credential, login or binding changed). */
    forget(hubUserId?: string): void {
      if (!hubUserId) {
        cache.clear();
        local = null;
        return;
      }
      for (const key of [...cache.keys()]) if (key.startsWith(`${hubUserId}|`)) cache.delete(key);
    },
  };
}

export type AgentAccessService = ReturnType<typeof createAgentAccessService>;
