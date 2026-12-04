/**
 * P3 — typed wrappers over the P1 credential-scope routes and the P2 provider
 * routes (`packages/contracts/src/api/credentials.ts`, `providers.ts`). The
 * same endpoints back `od credential …` and `od provider …`.
 *
 * A secret value only ever leaves the browser in a create request
 * (`createCredential`, `saveCustomProvider`, `testCustomProvider`); nothing
 * here reads one back.
 */
import {
  AUTH_CAPABILITIES_PATH,
  COPILOT_DEVICE_POLL_PATH,
  COPILOT_DEVICE_START_PATH,
  CREDENTIAL_BINDINGS_PATH,
  CREDENTIAL_ROUTE_PATH,
  CREDENTIALS_PATH,
  CUSTOM_PROVIDER_SAVE_PATH,
  CUSTOM_PROVIDER_TEST_PATH,
  providerModelMappingPath,
  providerModelsPath,
  type AuthCapabilitiesResponse,
  type CopilotDevicePollResponse,
  type CopilotDeviceStartResponse,
  type CreateCredentialRequest,
  type CredentialAuditResponse,
  type CredentialBindingListResponse,
  type CredentialListResponse,
  type CredentialRouteResponse,
  type CredentialScope,
  type CredentialSummary,
  type CustomProviderInput,
  type CustomProviderSaveResponse,
  type CustomProviderTestResponse,
  type ProviderAgent,
  type ProviderModelCatalog,
  type ProviderModelMappingResponse,
  type PutCredentialBindingRequest,
  type PutCredentialBindingResponse,
  type UpdateCredentialRequest,
  type VerifyCredentialResponse,
} from '@open-design/contracts';

import { daemonJsonRequest as request } from './user-account';

const json = (method: string, body: unknown): RequestInit => ({
  method,
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(body),
});

const credentialPath = (id: string) => `${CREDENTIALS_PATH}/${encodeURIComponent(id)}`;

export function listCredentials(): Promise<CredentialListResponse> {
  return request<CredentialListResponse>(CREDENTIALS_PATH);
}

export function createCredential(body: CreateCredentialRequest): Promise<CredentialSummary> {
  return request<CredentialSummary>(CREDENTIALS_PATH, json('POST', body));
}

export function updateCredential(id: string, patch: UpdateCredentialRequest): Promise<CredentialSummary> {
  return request<CredentialSummary>(credentialPath(id), json('PATCH', patch));
}

export function deleteCredential(id: string): Promise<void> {
  return request<void>(credentialPath(id), { method: 'DELETE' });
}

export function verifyCredential(id: string, agent?: string): Promise<VerifyCredentialResponse> {
  return request<VerifyCredentialResponse>(`${credentialPath(id)}/verify`, json('POST', agent ? { agent } : {}));
}

export function getCredentialAudit(id: string): Promise<CredentialAuditResponse> {
  return request<CredentialAuditResponse>(`${credentialPath(id)}/audit`);
}

export function listCredentialBindings(scope: CredentialScope): Promise<CredentialBindingListResponse> {
  return request<CredentialBindingListResponse>(`${CREDENTIAL_BINDINGS_PATH}?scope=${encodeURIComponent(scope)}`);
}

export function putCredentialBinding(body: PutCredentialBindingRequest): Promise<PutCredentialBindingResponse> {
  return request<PutCredentialBindingResponse>(CREDENTIAL_BINDINGS_PATH, json('PUT', body));
}

export function deleteCredentialBinding(id: string): Promise<void> {
  return request<void>(`${CREDENTIAL_BINDINGS_PATH}/${encodeURIComponent(id)}`, { method: 'DELETE' });
}

/** What the caller may administer (`isSystemAdmin` = OD_ADMIN_USERS here AND HUB_ADMIN_USERS on the hub). */
export function getAuthCapabilities(): Promise<AuthCapabilitiesResponse> {
  return request<AuthCapabilitiesResponse>(AUTH_CAPABILITIES_PATH);
}

export function getCredentialRoute(query: { agent: string; projectId?: string | null; workspaceId?: string | null }): Promise<CredentialRouteResponse> {
  const params = new URLSearchParams({ agent: query.agent });
  if (query.projectId) params.set('projectId', query.projectId);
  else if (query.workspaceId) params.set('workspaceId', query.workspaceId);
  return request<CredentialRouteResponse>(`${CREDENTIAL_ROUTE_PATH}?${params.toString()}`);
}

export function startCopilotDeviceFlow(): Promise<CopilotDeviceStartResponse> {
  return request<CopilotDeviceStartResponse>(COPILOT_DEVICE_START_PATH, json('POST', {}));
}

export function pollCopilotDeviceFlow(flowId: string, name?: string): Promise<CopilotDevicePollResponse> {
  return request<CopilotDevicePollResponse>(COPILOT_DEVICE_POLL_PATH, json('POST', name ? { flowId, name } : { flowId }));
}

export function testCustomProvider(input: CustomProviderInput): Promise<CustomProviderTestResponse> {
  return request<CustomProviderTestResponse>(CUSTOM_PROVIDER_TEST_PATH, json('POST', input));
}

export function saveCustomProvider(input: CustomProviderInput & { name?: string }): Promise<CustomProviderSaveResponse> {
  return request<CustomProviderSaveResponse>(CUSTOM_PROVIDER_SAVE_PATH, json('POST', input));
}

export function getProviderModels(credentialId: string, refresh = false): Promise<ProviderModelCatalog> {
  return request<ProviderModelCatalog>(`${providerModelsPath(credentialId)}${refresh ? '?refresh=1' : ''}`);
}

export function getModelMapping(bindingId: string): Promise<ProviderModelMappingResponse> {
  return request<ProviderModelMappingResponse>(providerModelMappingPath(bindingId));
}

export function putModelMapping(
  bindingId: string,
  runner: ProviderAgent,
  mapping: Record<string, string>,
): Promise<ProviderModelMappingResponse & { warning: string | null }> {
  return request<ProviderModelMappingResponse & { warning: string | null }>(providerModelMappingPath(bindingId), json('PUT', { runner, mapping }));
}
