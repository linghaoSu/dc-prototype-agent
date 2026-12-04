/**
 * Settings → Runners & models: what one runner row says about the credential a
 * run would use here, and the editable shape of a run-preference layer. Pure;
 * the components only draw it (`components/settings/run-preferences/`).
 */
import {
  isCredentialRunner,
  type CredentialRouteLayer,
  type CredentialRouteResponse,
  type RunPreferenceSource,
  type RunPreferences,
} from '@open-design/contracts';

import type { Dict } from '../../i18n/types';

import { describeRoute } from '../credentials/route-view';

/** Settings section that manages a layer's Runner credentials. */
export type CredentialManageTarget = 'projectCredentials' | 'workspace' | 'systemCredentials' | 'account';

export type RunnerCredentialLineView =
  | { kind: 'hidden' }
  | { kind: 'loading' }
  | { kind: 'unknown' }
  | { kind: 'routed'; credentialName: string; layer: CredentialRouteLayer; provider: boolean; manage: CredentialManageTarget }
  | { kind: 'personal'; manage: CredentialManageTarget }
  | { kind: 'blocked'; hintKey: string; manage: CredentialManageTarget };

export function manageTargetForLayer(layer: CredentialRouteLayer | null, context: { projectId?: string | null; workspaceId?: string | null }): CredentialManageTarget {
  if (layer === 'project') return 'projectCredentials';
  if (layer === 'workspace') return 'workspace';
  if (layer === 'system') return 'systemCredentials';
  // Nothing bound: bind at the nearest scope the caller is looking at.
  if (context.projectId) return 'projectCredentials';
  if (context.workspaceId) return 'workspace';
  return 'systemCredentials';
}

export function runnerCredentialLine(
  agent: string,
  state: { status: 'idle' | 'loading' | 'ready' | 'error'; data: CredentialRouteResponse | null },
  context: { projectId?: string | null; workspaceId?: string | null },
): RunnerCredentialLineView {
  if (!isCredentialRunner(agent)) return { kind: 'hidden' };
  if (state.status === 'error') return { kind: 'unknown' };
  if (!state.data) return state.status === 'idle' ? { kind: 'hidden' } : { kind: 'loading' };
  if (!state.data.route) return { kind: 'unknown' };
  const view = describeRoute(state.data);
  if (view.state === 'routed') {
    return { kind: 'routed', credentialName: view.credentialName, layer: view.layer, provider: view.provider, manage: manageTargetForLayer(view.layer, context) };
  }
  if (view.state === 'personal') return { kind: 'personal', manage: manageTargetForLayer(null, context) };
  return { kind: 'blocked', hintKey: view.hintKey, manage: manageTargetForLayer(view.layer, context) };
}

/** Draft of one layer: `''` = inherit. */
export interface RunPreferencesDraft {
  runner: string;
  agents: Record<string, { model: string; reasoningEffort: string }>;
}

export function draftFromPreferences(preferences: RunPreferences | null | undefined): RunPreferencesDraft {
  const agents: RunPreferencesDraft['agents'] = {};
  for (const [agent, entry] of Object.entries(preferences?.agents ?? {})) {
    agents[agent] = { model: entry.model ?? '', reasoningEffort: entry.reasoningEffort ?? '' };
  }
  return { runner: preferences?.runner ?? '', agents };
}

export function preferencesFromDraft(draft: RunPreferencesDraft): RunPreferences {
  const agents: NonNullable<RunPreferences['agents']> = {};
  for (const [agent, entry] of Object.entries(draft.agents)) {
    const model = entry.model.trim();
    const reasoningEffort = entry.reasoningEffort.trim();
    if (model || reasoningEffort) agents[agent] = { ...(model ? { model } : {}), ...(reasoningEffort ? { reasoningEffort } : {}) };
  }
  return { ...(draft.runner ? { runner: draft.runner } : {}), ...(Object.keys(agents).length ? { agents } : {}) };
}

export function draftsEqual(a: RunPreferencesDraft, b: RunPreferencesDraft): boolean {
  return JSON.stringify(preferencesFromDraft(a)) === JSON.stringify(preferencesFromDraft(b));
}

/** The label of each place an effective run preference can come from. */
export const RUN_PREFERENCE_SOURCE_KEYS: Record<RunPreferenceSource, keyof Dict> = {
  explicit: 'credentials.layer.explicit',
  project: 'credentials.layer.project',
  workspace: 'credentials.layer.workspace',
  personal: 'runPrefs.layer.personal',
  system: 'credentials.layer.system',
  'provider-mapping': 'runPrefs.layer.providerMapping',
  default: 'runPrefs.layer.default',
};
