// Connector capability gate — spec §9 / §11.3 connector-gate.
//
// Resolves the `od.connectors` a plugin manifest declares. The connector
// stack itself was removed (docs/next/removed-connectors.md): the only probe
// left (connector-probe.ts) knows no connector, so every declared one
// resolves as `unavailable` and a plugin requiring one is gated.

import type {
  PluginConnectorBinding,
  PluginConnectorRef,
  PluginManifest,
} from '@open-design/contracts';

export type ConnectorGateStatus = 'connected' | 'pending' | 'unavailable';

export interface ConnectorCatalogEntry {
  id:                string;
  status:            ConnectorGateStatus;
  accountLabel?:     string;
  // Subset of tool names that may be invoked. Used to validate
  // `od.connectors.required[].tools[]`.
  allowedToolNames:  string[];
}

export interface ConnectorProbe {
  // Sync lookup over the FAST catalog + status maps. Returns undefined
  // when the id is unknown — apply.ts surfaces that as a doctor warning.
  get(connectorId: string): ConnectorCatalogEntry | undefined;
}

export interface ConnectorRefValidationIssue {
  connectorId: string;
  code:        | 'unknown-connector'
               | 'unknown-tool'
               | 'missing-capability';
  message:     string;
  // Optional unknown tool list for the unknown-tool issue.
  tools?:      string[];
}

// Resolve `od.connectors.required[] + optional[]` into apply-time bindings.
// Pure function; the caller injects the catalog probe so tests stay
// deterministic. When the probe returns no entry, the binding's status
// defaults to `unavailable` (the doctor / install path will surface
// 'unknown-connector' separately).
export function resolveConnectorBindings(
  manifest: PluginManifest,
  probe: ConnectorProbe | undefined,
): { resolved: PluginConnectorBinding[]; required: PluginConnectorRef[] } {
  const required: PluginConnectorRef[] = [
    ...(manifest.od?.connectors?.required ?? []).map((r) => ({ ...r, required: true })),
    ...(manifest.od?.connectors?.optional ?? []).map((r) => ({ ...r, required: false })),
  ];
  const resolved: PluginConnectorBinding[] = required.map((c) => {
    const tools = Array.isArray(c.tools) ? c.tools : [];
    if (!probe) {
      return { id: c.id, tools, required: c.required, status: 'pending' as const };
    }
    const entry = probe.get(c.id);
    if (!entry) {
      return { id: c.id, tools, required: c.required, status: 'unavailable' as const };
    }
    const binding: PluginConnectorBinding = {
      id:       entry.id,
      tools,
      required: c.required,
      status:   entry.status,
    };
    if (entry.accountLabel) binding.accountLabel = entry.accountLabel;
    return binding;
  });
  return { resolved, required };
}

// Validate `od.connectors.required[].tools[]` against the catalog.
// Returns issues grouped by connector. Used by `od plugin doctor` (F7).
export function validateConnectorRefs(
  manifest: PluginManifest,
  probe: ConnectorProbe,
): ConnectorRefValidationIssue[] {
  const issues: ConnectorRefValidationIssue[] = [];
  const all = [
    ...(manifest.od?.connectors?.required ?? []),
    ...(manifest.od?.connectors?.optional ?? []),
  ];
  const required = manifest.od?.connectors?.required ?? [];
  const declaredCaps = new Set(manifest.od?.capabilities ?? []);
  for (const ref of all) {
    const entry = probe.get(ref.id);
    if (!entry) {
      issues.push({
        connectorId: ref.id,
        code:        'unknown-connector',
        message:     `Unknown connector "${ref.id}" — this product has no connector catalogue`,
      });
      continue;
    }
    const tools = Array.isArray(ref.tools) ? ref.tools : [];
    const allowed = new Set(entry.allowedToolNames);
    const unknown = tools.filter((t) => !allowed.has(t));
    if (unknown.length > 0) {
      issues.push({
        connectorId: ref.id,
        code:        'unknown-tool',
        message:     `Connector "${ref.id}" tools not in allowedToolNames: ${unknown.join(', ')}`,
        tools:       unknown,
      });
    }
  }
  for (const ref of required) {
    const cap = `connector:${ref.id}`;
    if (!declaredCaps.has(cap)) {
      issues.push({
        connectorId: ref.id,
        code:        'missing-capability',
        message:     `Required connector "${ref.id}" is missing the "${cap}" capability declaration`,
      });
    }
  }
  return issues;
}
