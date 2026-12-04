import type { ProjectFlowNode, ProjectFlowResponse } from '@open-design/contracts';

export const FLOW_AUTO_CAPTURE_COOLDOWN_MS = 24 * 60 * 60 * 1_000;
const STORAGE_PREFIX = 'design-loom:flow-auto-capture:';
const timestamp = (value: unknown): number => typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : 0;

/** A non-secret scheduling preference, never a capture fact or an authority. */
export function readFlowAutoCaptureAttempt(key: string | null): number {
  if (!key || typeof window === 'undefined') return 0;
  try {
    const raw = window.localStorage.getItem(STORAGE_PREFIX + key);
    if (!raw) return 0;
    const record = JSON.parse(raw) as { version?: unknown; lastAutoAttemptAt?: unknown };
    return record?.version === 1 ? timestamp(record.lastAutoAttemptAt) : 0;
  } catch { return 0; }
}

export function writeFlowAutoCaptureAttempt(key: string, lastAutoAttemptAt: number): void {
  if (!key || typeof window === 'undefined' || !timestamp(lastAutoAttemptAt)) return;
  try { window.localStorage.setItem(STORAGE_PREFIX + key, JSON.stringify({ version: 1, lastAutoAttemptAt })); }
  catch { /* Disabled/full preference storage must not interrupt the editor. */ }
}

/** Only the caller's authenticated Flow DTO can supply successful captures. */
export function flowAutoCaptureDue(flow: ProjectFlowResponse, lastAutoAttemptAt: number, now = Date.now()): boolean {
  const latest = Math.max(timestamp(lastAutoAttemptAt), ...flow.nodes.map(node => timestamp(node.capture.capturedAt)));
  return latest === 0 || now - latest >= FLOW_AUTO_CAPTURE_COOLDOWN_MS;
}

/** A failed capture is retried for changed content, never once per metadata scan.
 * This identity is scheduling state only and never grants project access. */
export function flowCaptureIdentity(node: ProjectFlowNode): string {
  return JSON.stringify([node.id, node.sourceDigest]);
}

export function pendingLiveCaptureIds(flow: ProjectFlowResponse, attempted: ReadonlySet<string>): string[] {
  if (!flow.captureAvailable) return [];
  return flow.nodes.filter(node => node.sourceDigest !== null
    && ['missing', 'stale', 'failed'].includes(node.capture.status)
    && !attempted.has(flowCaptureIdentity(node))).map(node => node.id);
}
