import { describe, expect, it } from 'vitest';
import { normalizePrototypeStateReference, type ProjectFlowNode, type ProjectFlowResponse } from '@open-design/contracts';
import { FLOW_AUTO_CAPTURE_COOLDOWN_MS, flowAutoCaptureDue, flowCaptureIdentity, pendingLiveCaptureIds } from '../../src/runtime/project-flow-live';

function node(status: ProjectFlowNode['capture']['status'], index = 0, sourceDigest: string | null = 'source-1'): ProjectFlowNode {
  return { ...normalizePrototypeStateReference({ file: `page-${index}.html`, state: null, viewport: { width: 1280, height: 800 } }), title: `Page ${index}`, sourceDigest,
    capture: { status, imageUrl: null, capturedDigest: null, capturedAt: null, error: null } };
}
function flow(nodes: ProjectFlowNode[], captureAvailable = true): ProjectFlowResponse {
  return { version: 1, revision: 'r1', sourceDigest: 'project-1', nodes, edges: [], layout: { revision: 0, positions: {} }, captureAvailable, entry: null, observation: { status: 'none' as const, observedAt: null, pages: [] } };
}

describe('selective live Flow scheduling', () => {
  it('captures changed, missing and failed states while excluding fresh, broken and active captures', () => {
    const nodes = (['fresh', 'stale', 'missing', 'failed', 'broken', 'capturing'] as const).map((status, index) => node(status, index));
    expect(pendingLiveCaptureIds(flow(nodes), new Set())).toEqual(nodes.slice(1, 4).map(value => value.id));
    expect(pendingLiveCaptureIds(flow([node('missing', 6, null)]), new Set())).toEqual([]);
    expect(pendingLiveCaptureIds(flow(nodes, false), new Set())).toEqual([]);
  });

  it('does not repeatedly capture the same failed content and schedules a new source digest', () => {
    const original = node('failed'); const attempted = new Set([flowCaptureIdentity(original)]);
    expect(pendingLiveCaptureIds(flow([original]), attempted)).toEqual([]);
    const changed = { ...original, sourceDigest: 'source-2' };
    expect(pendingLiveCaptureIds(flow([changed]), attempted)).toEqual([changed.id]);
    expect(flowCaptureIdentity({ ...original, title: 'Renamed' })).toBe(flowCaptureIdentity(original));
  });

  it('uses the latest valid attempt or authenticated capture with an exact 24-hour boundary', () => {
    const now = 1_800_000_000_000; const nodes = [node('fresh'), node('stale'), node('failed')];
    nodes[0]!.capture.capturedAt = now - FLOW_AUTO_CAPTURE_COOLDOWN_MS;
    nodes[1]!.capture.capturedAt = now - 1_000;
    nodes[2]!.capture.capturedAt = Number.NaN;
    const data = flow(nodes);
    expect(flowAutoCaptureDue(data, 0, now)).toBe(false);
    expect(flowAutoCaptureDue(data, 0, now - 1_000 + FLOW_AUTO_CAPTURE_COOLDOWN_MS - 1)).toBe(false);
    expect(flowAutoCaptureDue(data, 0, now - 1_000 + FLOW_AUTO_CAPTURE_COOLDOWN_MS)).toBe(true);
    expect(flowAutoCaptureDue(data, now, now - 1_000 + FLOW_AUTO_CAPTURE_COOLDOWN_MS)).toBe(false);
    nodes[0]!.capture.capturedAt = -1; nodes[1]!.capture.capturedAt = Number.POSITIVE_INFINITY;
    expect(flowAutoCaptureDue(data, Number.NaN, now)).toBe(true);
  });
});
