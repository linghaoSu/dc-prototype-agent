import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { evidenceStore } from '../src/services/evidence-delivery.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildFeedbackPayload, readFeedbackTelemetrySinkConfig, type FeedbackReportContext } from '../src/langfuse-trace.js';
import { reportRunFeedbackFromDaemon } from '../src/langfuse-bridge.js';

const config = vi.hoisted(() => ({
  installationId: 'synthetic-installation',
  telemetry: { metrics: true, content: true },
}));
vi.mock('../src/app-config.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../src/app-config.js')>(),
  readAppConfig: vi.fn(async () => config),
}));
const taskId = 'strategy-task:synthetic-feedback-task';
const context = (): FeedbackReportContext & { traceId: string } => ({
  runId: 'synthetic-production-run', traceId: taskId,
  installationId: 'synthetic-installation', prefs: { metrics: true, content: true },
  rating: 'negative', reasonCodes: ['too_slow'], hasCustomReason: true,
  customReason: 'synthetic-test',
});

describe('Task-owned feedback', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('targets the Task while keeping rating and reason IDs owned by the physical Run', () => {
    const bodies = buildFeedbackPayload(context()).map((event) => (event as { body: Record<string, unknown> }).body);
    expect(bodies.map(body => body.traceId)).toEqual([taskId, taskId]);
    expect(bodies.map(body => body.id)).toEqual(['synthetic-production-run-rating', 'synthetic-production-run-reason-too_slow']);
    expect(bodies[0]?.metadata).toMatchObject({ runId: 'synthetic-production-run' });
    const repeated = buildFeedbackPayload(context()).map((event) => (event as { body: { id: string } }).body.id);
    expect(repeated).toEqual(bodies.map(body => body.id));
  });

  it('keeps legacy Run feedback IDs and respects content consent', async () => {
    const { traceId: _traceId, ...legacy } = context();
    const first = buildFeedbackPayload(legacy)[0] as { body: { traceId: string; id: string } };
    expect(first.body).toMatchObject({ traceId: legacy.runId, id: `${legacy.runId}-rating` });
    config.telemetry.content = false;
    const fetchImpl = vi.fn<typeof fetch>();
    expect(await reportRunFeedbackFromDaemon({ dataDir: '/synthetic-unused', ...context(), fetchImpl }))
      .toEqual({ status: 'skipped_consent' });
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});
