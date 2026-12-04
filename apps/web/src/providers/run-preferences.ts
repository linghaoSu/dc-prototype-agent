/**
 * Typed wrappers over `/api/run-preferences*` (`packages/contracts/src/api/run-preferences.ts`),
 * the same endpoints `od prefs …` uses.
 */
import {
  RUN_PREFERENCES_EFFECTIVE_PATH,
  RUN_PREFERENCES_PATH,
  type CredentialScope,
  type EffectiveRunPreferencesResponse,
  type RunPreferences,
  type RunPreferencesResponse,
} from '@open-design/contracts';

import { daemonJsonRequest as request } from './user-account';

export function getRunPreferences(scope: CredentialScope): Promise<RunPreferencesResponse> {
  return request<RunPreferencesResponse>(`${RUN_PREFERENCES_PATH}?scope=${encodeURIComponent(scope)}`);
}

export function putRunPreferences(scope: CredentialScope, preferences: RunPreferences): Promise<RunPreferencesResponse> {
  return request<RunPreferencesResponse>(RUN_PREFERENCES_PATH, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ scope, preferences }),
  });
}

export function getEffectiveRunPreferences(query: { projectId?: string | null; agent?: string | null }): Promise<EffectiveRunPreferencesResponse> {
  const params = new URLSearchParams();
  if (query.projectId) params.set('projectId', query.projectId);
  if (query.agent) params.set('agent', query.agent);
  const suffix = params.toString();
  return request<EffectiveRunPreferencesResponse>(`${RUN_PREFERENCES_EFFECTIVE_PATH}${suffix ? `?${suffix}` : ''}`);
}
