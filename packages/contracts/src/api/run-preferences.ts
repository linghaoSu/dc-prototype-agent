/**
 * Run preferences — which runner a run uses and, per runner, its model and
 * reasoning effort — resolved field by field along a scope chain that mirrors
 * credential bindings (`./credentials.ts`):
 *
 *   explicit (request) > project > workspace > personal > system
 *
 * - `explicit`: a non-empty `agentId` / `model` / `reasoning` on the run request.
 * - `project` / `workspace` / `system`: team layers edited through
 *   `GET|PUT /api/run-preferences?scope=…`. `system` is the daemon's app-config
 *   (`agentId`, `agentModels[agent].{model, reasoning}`).
 * - `personal`: the caller's own defaults (multi-user: hub user settings;
 *   single-user: identical to `system`, so it never shows as its own layer).
 *
 * A layer that leaves a field empty inherits it from the next layer. When the
 * credential route for the effective runner is a Copilot / custom-provider
 * binding, the binding's model mapping decides the model: the chain's model is
 * reported with `source: 'provider-mapping'` and not used; reasoning still is.
 * Spec: `specs/current/run-preferences.md`.
 */
import type { CredentialScope } from './credentials.js';

export const RUN_PREFERENCES_PATH = '/api/run-preferences';
export const RUN_PREFERENCES_EFFECTIVE_PATH = '/api/run-preferences/effective';

export type RunPreferenceLayer = 'explicit' | 'project' | 'workspace' | 'personal' | 'system';

/** Source of an effective value: a layer, the provider mapping, or nobody set it. */
export type RunPreferenceSource = RunPreferenceLayer | 'provider-mapping' | 'default';

export interface RunPreferenceAgentEntry {
  model?: string | null;
  reasoningEffort?: string | null;
}

/** One layer's stored values. Absent / null / '' = inherit. */
export interface RunPreferences {
  runner?: string | null;
  agents?: Record<string, RunPreferenceAgentEntry>;
}

export interface RunPreferencesResponse {
  scope: CredentialScope;
  preferences: RunPreferences;
  canEdit: boolean;
  updatedAt: string | null;
  updatedBy: string | null;
}

export interface PutRunPreferencesRequest {
  scope: CredentialScope;
  preferences: RunPreferences;
}

export interface EffectiveRunPreferenceField {
  value: string | null;
  source: RunPreferenceSource;
}

export interface EffectiveRunPreferencesResponse {
  projectId: string | null;
  workspaceId: string | null;
  /** The runner the model / reasoning fields were resolved for. */
  agent: string | null;
  runner: EffectiveRunPreferenceField;
  model: EffectiveRunPreferenceField;
  reasoningEffort: EffectiveRunPreferenceField;
  /** Set when a Copilot / custom-provider binding routes `agent`: its mapping decides the model. */
  providerRoute: { credentialId: string; credentialName: string; layer: string } | null;
}

const MAX_VALUE = 200;
const VALUE_RE = /^[^\s\u0000-\u001f]{1,200}$/;
const AGENT_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;

function cleanValue(raw: unknown): string | null | undefined {
  if (raw === undefined) return undefined;
  if (raw === null || raw === '') return null;
  if (typeof raw !== 'string') return undefined;
  const value = raw.trim();
  if (!value) return null;
  return value.length <= MAX_VALUE && VALUE_RE.test(value) ? value : undefined;
}

/**
 * Validate a layer document. Returns null when anything is malformed (unknown
 * agent id shape, non-string value, whitespace in a value). Empty values are
 * dropped so a stored layer only carries what it actually sets.
 */
export function parseRunPreferences(raw: unknown): RunPreferences | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const input = raw as Record<string, unknown>;
  const out: RunPreferences = {};
  if (input.runner !== undefined) {
    const runner = cleanValue(input.runner);
    if (runner === undefined || (runner !== null && !AGENT_RE.test(runner))) return null;
    if (runner) out.runner = runner;
  }
  if (input.agents !== undefined && input.agents !== null) {
    if (typeof input.agents !== 'object' || Array.isArray(input.agents)) return null;
    const agents: Record<string, RunPreferenceAgentEntry> = {};
    for (const [agent, entryRaw] of Object.entries(input.agents as Record<string, unknown>)) {
      if (!AGENT_RE.test(agent)) return null;
      if (entryRaw === null) continue;
      if (typeof entryRaw !== 'object' || Array.isArray(entryRaw)) return null;
      const entry = entryRaw as Record<string, unknown>;
      const model = cleanValue(entry.model);
      const reasoningEffort = cleanValue(entry.reasoningEffort);
      if ((entry.model !== undefined && model === undefined) || (entry.reasoningEffort !== undefined && reasoningEffort === undefined)) return null;
      const kept: RunPreferenceAgentEntry = {};
      if (model) kept.model = model;
      if (reasoningEffort) kept.reasoningEffort = reasoningEffort;
      if (kept.model || kept.reasoningEffort) agents[agent] = kept;
    }
    if (Object.keys(agents).length > 0) out.agents = agents;
  }
  return out;
}

export interface RunPreferenceLayerInput {
  layer: RunPreferenceLayer;
  preferences: RunPreferences | null | undefined;
}

/**
 * The chain, as a pure function. `layers` is ordered nearest first (explicit,
 * project, workspace, personal, system); the first layer holding a value wins
 * each field. `runner` resolves first; model / reasoning resolve for
 * `agentOverride ?? runner`. A provider route blanks the model.
 */
export function resolveRunPreferences(
  layers: readonly RunPreferenceLayerInput[],
  options: { agentOverride?: string | null; providerRouted?: boolean } = {},
): { agent: string | null; runner: EffectiveRunPreferenceField; model: EffectiveRunPreferenceField; reasoningEffort: EffectiveRunPreferenceField } {
  const pick = (read: (p: RunPreferences) => string | null | undefined): EffectiveRunPreferenceField => {
    for (const { layer, preferences } of layers) {
      const value = preferences ? read(preferences) : null;
      if (typeof value === 'string' && value) return { value, source: layer };
    }
    return { value: null, source: 'default' };
  };
  const runner = pick((p) => p.runner);
  const agent = options.agentOverride || runner.value;
  const model: EffectiveRunPreferenceField = !agent
    ? { value: null, source: 'default' }
    : options.providerRouted
      ? { value: null, source: 'provider-mapping' }
      : pick((p) => p.agents?.[agent]?.model);
  const reasoningEffort = agent ? pick((p) => p.agents?.[agent]?.reasoningEffort) : { value: null, source: 'default' as const };
  return { agent: agent ?? null, runner, model, reasoningEffort };
}
