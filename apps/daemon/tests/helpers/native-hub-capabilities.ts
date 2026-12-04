import { NATIVE_HUB_WORKSPACE_HEADER, NATIVE_HUB_INVOCATION_SOURCE_HEADER, type NativeHubCapabilitiesResponse } from '@open-design/contracts';

export const nativeHubCapabilities: NativeHubCapabilitiesResponse = {
  schemaVersion: 1,
  protocol: 'design-loom-hub',
  capabilities: ['gitlab-authority-v1', 'workspace-authority-fresh-v1', 'user-settings-cas-v1', 'user-secrets-v1', 'resources-cas-v1', 'collaboration-v1', 'review-events-v1'],
  workspaceHeader: NATIVE_HUB_WORKSPACE_HEADER,
  invocationSourceHeader: NATIVE_HUB_INVOCATION_SOURCE_HEADER,
  authentication: { gitlab: true, controlKeys: true },
};
