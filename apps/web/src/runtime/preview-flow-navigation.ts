import { normalizePrototypeStateReference, SPEC_SNAPSHOT_STATE_PARAM, type ProjectFlowEdgeRequest, type PrototypeStateReference } from '@open-design/contracts';

/** Transport fields describe a click, never its authority. Only the active
 * iframe's canonical page/state/viewport becomes a persisted Flow tuple. */
export function observedPreviewNavigation(message: unknown, source: Pick<PrototypeStateReference, 'file' | 'state' | 'viewport'>): ProjectFlowEdgeRequest | null {
  if (!message || typeof message !== 'object') return null;
  const data = message as { type?: unknown; fileName?: unknown; search?: unknown };
  if (data.type !== 'od:preview-open-file' || typeof data.fileName !== 'string'
    || data.search !== undefined && (typeof data.search !== 'string' || data.search.length > 8192)) return null;
  const search = new URLSearchParams(typeof data.search === 'string' ? data.search : '');
  const states = search.getAll(SPEC_SNAPSHOT_STATE_PARAM);
  if (states.length > 1) return null;
  try {
    const from = normalizePrototypeStateReference(source);
    const to = normalizePrototypeStateReference({ file: data.fileName, state: states[0] ?? null, viewport: from.viewport });
    return { from, to, provenance: 'observed' };
  } catch { return null; }
}
