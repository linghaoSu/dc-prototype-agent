import type { ConnectorProbe } from './connector-gate.js';

// The third-party connector stack was removed (docs/next/removed-connectors.md).
// Plugin manifests may still declare `od.connectors`; with no connector
// catalogue every declared connector resolves as `unavailable`, so a plugin
// that requires one is gated instead of running without its data.
const NO_CONNECTORS: ConnectorProbe = {
  get() {
    return undefined;
  },
};

export function buildConnectorProbe(): ConnectorProbe {
  return NO_CONNECTORS;
}
