// The physical-Run analytics lifecycle, driven directly.
//
// The real-server chain test proves the lifecycle is installed for every Run
// of an automatic chain; this one proves what it reports once a Run settles.
// Cancellation is the case that motivated it: a Run the user stopped has to
// land as `cancelled`, not as a missing row, or the cancellation rate is
// computed against a smaller denominator than the truth.

import Database from 'better-sqlite3';
import { describe, expect, it, vi } from 'vitest';

import {
  createRunAnalyticsLifecycle,
  inheritedRunLineageHints,
} from '../../src/services/run-analytics-lifecycle.js';
import {
  createRunSideEffectLedger,
  foldEventIntoRunSideEffectLedger,
} from '../../src/runtimes/run-lifecycle-analytics.js';
import { createChatRunService } from '../../src/runtimes/runs.js';

type Captured = {
  eventName: string;
  properties: Record<string, unknown>;
  insertId: string;
  context: { deviceId: string };
};

function harness(finishCaptureResult: unknown = {
  status: 'queued',
  acknowledgement: 'local_buffer',
  errorType: null,
}, db: unknown = {}) {
  const captured: Captured[] = [];
  const recoveries: Array<{ runId: string; properties: Record<string, unknown>; insertId: string }> = [];
  const completed: string[] = [];
  const deliveryBegun: string[] = [];
  const deliveryFinalized: Array<{ runId: string; result: unknown }> = [];
  let settle: (status: { status: string; errorCode?: string | null; exitCode?: number | null }) => void = () => {};
  const terminal = new Promise<{ status: string }>((resolve) => {
    settle = (status) => resolve(status as { status: string });
  });

  const lifecycle = createRunAnalyticsLifecycle({
    db: db as never,
    design: {
      runs: {
        wait: () => terminal as never,
        setAnalyticsRecovery: (run, recovery) => {
          recoveries.push({
            runId: run.id,
            properties: recovery.properties,
            insertId: recovery.insertId,
          });
        },
        beginAnalyticsDelivery: (run) => { deliveryBegun.push(run.id); },
        finalizeAnalyticsDelivery: (run, result) => {
          deliveryFinalized.push({ runId: run.id, result });
        },
        markAnalyticsCompleted: (run) => { completed.push(run.id); },
        setDeliverableValidation: () => {},
      },
      analytics: {
        capture: (args) => {
          captured.push(args as Captured);
          return args.eventName === 'run_finished'
            ? finishCaptureResult
            : { status: 'queued', acknowledgement: 'local_buffer', errorType: null };
        },
      },
      getAppVersion: () => '0.0.0-test',
    },
    paths: { PROJECTS_DIR: '/nonexistent/projects', RUNTIME_DATA_DIR: '/nonexistent/data' },
    agents: { detectAgents: async () => [] },
    telemetry: {
      reportRunCompletionTelemetryFallback: () => {},
      resolveRunProjectKindForAnalytics: () => null,
      runArtifactBaselines: { take: () => undefined },
      runRetryEventsForAnalytics: () => [],
    },
  });

  return {
    captured,
    completed,
    deliveryBegun,
    deliveryFinalized,
    lifecycle,
    recoveries,
    settle,
  };
}

function fakeRun(overrides: Record<string, unknown> = {}) {
  const now = Date.now();
  return {
    id: 'run-under-test',
    projectId: null,
    conversationId: null,
    assistantMessageId: null,
    clientRequestId: 'client-request-1',
    agentId: 'codex',
    status: 'running',
    createdAt: now,
    updatedAt: now,
    events: [],
    clients: new Set(),
    ...overrides,
  } as never;
}

const CONTEXT = { deviceId: 'device-1', sessionId: 'session-1', clientType: 'web', locale: 'en' };

async function settled(h: ReturnType<typeof harness>, eventName: string) {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const found = h.captured.find((event) => event.eventName === eventName);
    if (found) return found;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(
    `no ${eventName} captured; saw ${JSON.stringify(h.captured.map((e) => e.eventName))}`,
  );
}

describe('run analytics lifecycle', () => {
  it('reports a created run and pairs its finish under the same insert id', async () => {
    const h = harness();
    h.lifecycle.install({
      run: fakeRun(),
      body: { agentId: 'codex' },
      requestAnalyticsContext: CONTEXT as never,
    });

    const created = await settled(h, 'run_created');
    expect(created.context.deviceId).toBe('device-1');
    h.settle({ status: 'succeeded' });

    const finished = await settled(h, 'run_finished');
    expect(finished.properties.result).toBe('success');
    // The replay in `reconcileDurableRunTerminals` appends `-finish` to the
    // stored id, so the stored id must stay the base one.
    expect(finished.insertId).toBe(`${created.insertId}-finish`);
    expect(h.recoveries.at(-1)?.insertId).toBe(created.insertId);
    expect(h.completed).toEqual(['run-under-test']);
  });

  it('keeps failed PostHog enqueue delivery recoverable instead of marking analytics complete', async () => {
    const deliveryFailure = {
      status: 'failed',
      acknowledgement: 'none',
      errorType: 'enqueue_failed',
    };
    const h = harness(deliveryFailure);
    h.lifecycle.install({
      run: fakeRun(),
      body: { agentId: 'codex' },
      requestAnalyticsContext: CONTEXT as never,
    });
    await settled(h, 'run_created');

    h.settle({ status: 'failed', errorCode: 'AGENT_EXIT_1' });
    await settled(h, 'run_finished');
    await vi.waitFor(() => expect(h.deliveryFinalized).toHaveLength(1));

    expect(h.deliveryBegun).toEqual(['run-under-test']);
    expect(h.deliveryFinalized).toEqual([{
      runId: 'run-under-test',
      result: deliveryFailure,
    }]);
    expect(h.completed).toEqual([]);
  });

  it.each([
    ['canceled', 'cancelled'],
    ['failed', 'failed'],
    ['succeeded', 'success'],
  ])('reports a %s run as result %s', async (status, result) => {
    const h = harness();
    h.lifecycle.install({
      run: fakeRun(),
      body: {},
      requestAnalyticsContext: CONTEXT as never,
    });
    await settled(h, 'run_created');
    h.settle({ status, errorCode: status === 'failed' ? 'AGENT_EXIT_1' : null });

    const finished = await settled(h, 'run_finished');
    expect(finished.properties.result).toBe(result);
    if (result === 'failed') {
      // Dashboards keyed on error_code must never see a blank cell.
      expect(finished.properties.error_code).toBeTruthy();
    }
  });

  it('stays silent for a run nobody asked for', async () => {
    // A scheduled Automation has no caller to attribute the Run to. Silence is
    // the correct outcome — inventing an identity would be worse than a gap.
    const h = harness();
    h.lifecycle.install({ run: fakeRun(), body: {}, requestAnalyticsContext: null });
    h.settle({ status: 'succeeded' });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(h.captured).toEqual([]);
    expect(h.recoveries).toEqual([]);
  });

  it('publishes per-request usage count, sums, and reconciliation invariant to run_finished', async () => {
    const h = harness();
    const run = fakeRun({
      agentId: 'claude',
      events: [
        {
          event: 'agent',
          data: {
            type: 'request_usage',
            requestId: 'msg_1',
            usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 2 },
          },
        },
        {
          event: 'agent',
          data: {
            type: 'request_usage',
            requestId: 'msg_2',
            usage: { input_tokens: 20, output_tokens: 15, cache_read_input_tokens: 3 },
          },
        },
        {
          event: 'agent',
          data: {
            type: 'usage',
            usage: { input_tokens: 30, output_tokens: 20, cache_read_input_tokens: 5 },
          },
        },
      ],
    });
    h.lifecycle.install({
      run,
      body: { agentId: 'claude' },
      requestAnalyticsContext: CONTEXT as never,
    });
    await settled(h, 'run_created');
    h.settle({ status: 'succeeded' });

    const finished = await settled(h, 'run_finished');
    expect(finished.properties.request_usage_count).toBe(2);
    expect(finished.properties.request_usage_input_tokens_sum).toBe(30);
    expect(finished.properties.request_usage_output_tokens_sum).toBe(20);
    expect(finished.properties.request_usage_reconciles_aggregate).toBe(true);
  });
});

describe('run_finished storage observability', () => {
  it('adds storage fields to the emitted run_finished only, never to the recovery snapshot', async () => {
    const db = new Database(':memory:');
    db.exec(`CREATE TABLE messages (id TEXT PRIMARY KEY, content TEXT NOT NULL DEFAULT '', events_json TEXT);`);
    db.prepare(`INSERT INTO messages (id, content, events_json) VALUES ('assistant-1', 'done', '[]')`).run();
    try {
      const h = harness(undefined, db);
      h.lifecycle.install({
        run: fakeRun({ assistantMessageId: 'assistant-1' }),
        body: { agentId: 'codex' },
        requestAnalyticsContext: CONTEXT as never,
      });
      await settled(h, 'run_created');
      h.settle({ status: 'succeeded' });
      const finished = await settled(h, 'run_finished');
      expect(finished.properties).toMatchObject({
        storage_schema_version: 1,
        storage_events_json_bytes: 2,
        storage_content_bytes: 4,
      });
      const recovery = h.recoveries.at(-1)!.properties;
      expect(Object.keys(recovery).filter((key) => key.startsWith('storage_'))).toEqual([]);
      // Every recovery property reaches PostHog unchanged.
      for (const [key, value] of Object.entries(recovery)) expect(finished.properties[key]).toEqual(value);
    } finally {
      db.close();
    }
  });

  it('emits exactly the pre-existing properties when storage cannot be measured', async () => {
    const h = harness();
    h.lifecycle.install({
      run: fakeRun({ assistantMessageId: 'assistant-1' }),
      body: { agentId: 'codex' },
      requestAnalyticsContext: CONTEXT as never,
    });
    await settled(h, 'run_created');
    h.settle({ status: 'succeeded' });
    const finished = await settled(h, 'run_finished');
    expect(Object.keys(finished.properties).filter((key) => key.startsWith('storage_'))).toEqual([]);
    expect(finished.properties).toEqual(h.recoveries.at(-1)!.properties);
  });
});

describe('inherited run lineage', () => {
  it('carries the source run resolved lineage onto the next physical run', () => {
    expect(
      inheritedRunLineageHints(
        { id: 'run-2', clientRequestId: 'odnext_run_b' },
        { analyticsHints: { taskExecutionId: 'task-1', initialRunId: 'run-1' } },
        2,
      ),
    ).toEqual({
      taskExecutionId: 'task-1',
      initialRunId: 'run-1',
      taskRunIndex: 2,
      sourceRunId: 'run-2',
    });
  });

  it('falls back the same way the lifecycle does when the source carried no hints', () => {
    // The first Run of a task resolves its own id from `clientRequestId`, so
    // inheriting must land on the same value — otherwise the second Run starts
    // a second task in the warehouse.
    expect(
      inheritedRunLineageHints({ id: 'run-1', clientRequestId: 'client-request-1' }, {}, 1),
    ).toEqual({
      taskExecutionId: 'client-request-1',
      initialRunId: 'run-1',
      taskRunIndex: 1,
      sourceRunId: 'run-1',
    });
  });

  it('falls back to the run id when there is no client request id either', () => {
    expect(inheritedRunLineageHints({ id: 'run-1' }, undefined, 1)).toMatchObject({
      taskExecutionId: 'run-1',
      initialRunId: 'run-1',
    });
  });
});
