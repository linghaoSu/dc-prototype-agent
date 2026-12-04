/**
 * The composer's runner / model pick against the run-preference chain
 * (`specs/current/run-preferences.md`). Pure.
 *
 * The daemon resolves `explicit > project > workspace > personal > system`
 * field by field. A request that names a runner / model / reasoning is the
 * explicit layer, which beats every team layer — so the composer must not
 * send its current values on every run. Until the user changes the pick in
 * this project, the composer SHOWS the daemon's effective answer (with where
 * each value comes from) and the run leaves those fields out; a manual pick
 * becomes this run's override and is the only time they are sent.
 */
import type { EffectiveRunPreferencesResponse, RunPreferenceSource } from '@open-design/contracts';

import type { AgentModelChoice, AppConfig } from '../../types';

/** A runner / model the user picked in the composer for this project. */
export interface ComposerRunOverride {
  agentId: string;
  choice?: AgentModelChoice | null;
}

export type ComposerRunSource =
  /** The user's own pick, sent explicitly. */
  | { kind: 'override' }
  /** The daemon's effective chain decides; `runner` / `model` name the layers. */
  | { kind: 'effective'; runner: RunPreferenceSource; model: RunPreferenceSource }
  /** The effective answer is not known (yet): the local config is shown. */
  | { kind: 'local' };

/**
 * The config the composer draws from: `config` with its active runner and
 * that runner's model / reasoning replaced by the override, else by the
 * effective answer. Per-runner fields the chain does not carry (e.g.
 * `serviceTier`) are kept.
 */
export function composerRunSelection(
  config: AppConfig,
  effective: EffectiveRunPreferencesResponse | null,
  override: ComposerRunOverride | null,
): { config: AppConfig; source: ComposerRunSource } {
  if (override) {
    return {
      config: { ...config, agentId: override.agentId, agentModels: { ...(config.agentModels ?? {}), [override.agentId]: { ...(override.choice ?? {}) } } },
      source: { kind: 'override' },
    };
  }
  const agent = effective?.agent;
  if (!effective || !agent) return { config, source: { kind: 'local' } };
  const kept: AgentModelChoice = { ...(config.agentModels?.[agent] ?? {}) };
  delete kept.model;
  delete kept.reasoning;
  const choice: AgentModelChoice = {
    ...kept,
    ...(effective.model.value ? { model: effective.model.value } : {}),
    ...(effective.reasoningEffort.value ? { reasoning: effective.reasoningEffort.value } : {}),
  };
  return {
    config: { ...config, agentId: agent, agentModels: { ...(config.agentModels ?? {}), [agent]: choice } },
    source: { kind: 'effective', runner: effective.runner.source, model: effective.model.source },
  };
}

/**
 * What a run request carries: the override explicitly, or nothing — the
 * daemon's chain then decides runner, model and reasoning.
 */
export function runRequestSelection(override: ComposerRunOverride | null): { agentId: string | undefined; model: string | null; reasoning: string | null } {
  if (!override) return { agentId: undefined, model: null, reasoning: null };
  return {
    agentId: override.agentId,
    model: override.choice?.model || null,
    reasoning: override.choice?.reasoning || null,
  };
}
