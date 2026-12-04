import type { AppConfigPrefs, AgentModelPrefs } from '../app-config.js';
import type { HubHttpResult } from '../auth/hub-client.js';
import type { RunActor } from '../auth/principal.js';
import { RunCredentialError } from './run-credentials-error.js';

export interface RoutineExecutionSelection {
  readonly agentId: string;
  readonly model: string | null;
  readonly reasoning: string | null;
  readonly serviceTier: string | null;
  readonly byokProfileRef?: Readonly<{ id: string }>;
}

function record(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function string(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

/** The shipped agents (docs/next/agent-access.md); a stored id of a removed agent is no choice at all. */
const SHIPPED_AGENT_IDS: ReadonlySet<string> = new Set(['codex', 'claude', 'cursor-agent']);
function shipped(value: unknown): string | null {
  const id = string(value);
  return id && SHIPPED_AGENT_IDS.has(id) ? id : null;
}

function selection(agentId: string, prefs: AgentModelPrefs): RoutineExecutionSelection {
  return Object.freeze({ agentId, model: prefs.model ?? null, reasoning: prefs.reasoning ?? null, serviceTier: prefs.serviceTier ?? null });
}

/** Resolve once, before routine preparation. Native executions use only the
 * captured owner's settings; credentials remain in the existing run resolver. */
export function createRoutineExecutionSelectionResolver(deps: {
  multiUser: boolean;
  readOwnerSettings: (actor: RunActor) => Promise<HubHttpResult>;
  readLocalAppConfig: () => Promise<AppConfigPrefs>;
  detectLocalAgents: (config: AppConfigPrefs) => Promise<ReadonlyArray<{ id: string; available: boolean }>>;
}): (input: { agentId: string | null; actor: RunActor | null }) => Promise<RoutineExecutionSelection> {
  return async ({ agentId: explicitAgentId, actor }) => {
    if (!deps.multiUser) {
      const config = await deps.readLocalAppConfig();
      const agentId = shipped(explicitAgentId) || shipped(config.agentId)
        || (await deps.detectLocalAgents(config).catch(() => [])).find(agent => agent.available)?.id;
      if (!agentId) throw new Error('No available agent is configured. Choose an agent in Settings first.');
      return selection(agentId, config.agentModels?.[agentId] ?? {});
    }

    if (!actor) throw new RunCredentialError('RUN_ACTOR_REQUIRED', 'a routine owner actor is required to select an agent');
    let response: HubHttpResult;
    try { response = await deps.readOwnerSettings(actor); }
    catch { throw new RunCredentialError('HUB_UNAVAILABLE', 'routine owner settings are unavailable'); }
    if (response.status === 401 || response.status === 403) {
      throw new RunCredentialError('RUNTIME_KEY_REJECTED', 'the routine owner runtime key was rejected');
    }
    const body = response.status === 200 && 'body' in response ? response.body : null;
    if (!record(body) || !record(body.settings) || !record(body.settings.agentModels)) {
      throw new RunCredentialError('HUB_UNAVAILABLE', 'routine owner settings are unavailable');
    }
    const agentId = shipped(explicitAgentId) || shipped(body.settings.defaultAgentId);
    if (!agentId) {
      throw new Error(explicitAgentId || string(body.settings.defaultAgentId)
        ? 'The automation names an agent this build no longer ships; choose Codex, Claude or Cursor.'
        : 'No available agent is configured. Choose an agent in Settings first.');
    }

    const prefs = body.settings.agentModels[agentId];
    return selection(agentId, record(prefs) ? {
      ...(string(prefs.model) ? { model: string(prefs.model)! } : {}),
      ...(string(prefs.reasoning) ? { reasoning: string(prefs.reasoning)! } : {}),
      ...(string(prefs.serviceTier) ? { serviceTier: string(prefs.serviceTier)! } : {}),
    } : {});
  };
}
