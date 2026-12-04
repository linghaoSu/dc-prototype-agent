// Plan §3.A7 / §3.A8 — pipeline-runner integration test.
//
// Exercises the wiring that joins the pure pipeline scheduler
// (`pipeline.ts`) onto the run service via:
//   - emitted `pipeline_stage_started` / `pipeline_stage_completed`
//     events on each stage entry / exit
//   - `run_devloop_iterations` rows persisted per iteration (audit log)
//   - GenUI surface raising via `requestOrReuseSurface`, including the
//     F8 cross-conversation cache (e2e-5 anchor): a second conversation
//     in the same project that re-applies the same `persist='project'`
//     surface emits a `genui_surface_response { respondedBy: 'cache' }`
//     event without broadcasting a new request.

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import type {
  AppliedPluginSnapshot,
  GenUISurfaceSpec,
  PluginPipelineStageEvent,
} from '@open-design/contracts';
import { migratePlugins } from '../src/plugins/persistence.js';
import { createSnapshot } from '../src/plugins/snapshots.js';
import { runPipelineForRun } from '../src/plugins/pipeline-runner.js';
import { listIterationsForRun } from '../src/plugins/pipeline.js';
import type { RunEventForAnalyticsObservability } from '../src/run-analytics-observability.js';
import {
  clearAtomWorkers,
  registerAtomWorker,
  runStageWithRegistry,
} from '../src/plugins/atoms/registry.js';
import {
  registerBuiltInAtomWorkers,
  resetBuiltInAtomWorkersForTests,
} from '../src/plugins/atoms/built-ins.js';

let db: Database.Database;
let tmpDir: string;

beforeEach(async () => {
  tmpDir = await mkdtemp(path.join(os.tmpdir(), 'od-runner-'));
  db = new Database(path.join(tmpDir, 'test.sqlite'));
  db.exec(`
    CREATE TABLE projects (id TEXT PRIMARY KEY, name TEXT);
    CREATE TABLE conversations (id TEXT PRIMARY KEY, project_id TEXT, title TEXT);
  `);
  migratePlugins(db);
  db.prepare('INSERT INTO projects (id, name) VALUES (?, ?)').run('project-1', 'Project 1');
  db.prepare('INSERT INTO conversations (id, project_id, title) VALUES (?, ?, ?)')
    .run('conv-A', 'project-1', 'A');
  db.prepare('INSERT INTO conversations (id, project_id, title) VALUES (?, ?, ?)')
    .run('conv-B', 'project-1', 'B');
});

afterEach(async () => {
  db.close();
  await rm(tmpDir, { recursive: true, force: true });
});

function snapshotWith(extra: Partial<AppliedPluginSnapshot>): AppliedPluginSnapshot {
  return createSnapshot(db, {
    projectId: 'project-1',
    conversationId: 'conv-A',
    runId: null,
    pluginId: 'sample-plugin',
    pluginVersion: '1.0.0',
    pluginTitle: 'Sample',
    pluginDescription: '',
    manifestSourceDigest: 'digest-1',
    taskKind: 'new-generation' as const,
    inputs: {},
    resolvedContext: { items: [] },
    pipeline: extra.pipeline,
    genuiSurfaces: extra.genuiSurfaces,
    capabilitiesGranted: ['prompt:inject'],
    capabilitiesRequired: ['prompt:inject'],
    assetsStaged: [],
    connectorsRequired: [],
    connectorsResolved: [],
    mcpServers: [],
    query: '',
  });
}

describe('pipeline-runner: stage events + devloop persistence', () => {
  it('emits started + completed events for every stage and persists iterations', async () => {
    const snap = snapshotWith({
      pipeline: {
        stages: [
          { id: 'discovery', atoms: ['discovery-question-form'] },
          { id: 'plan', atoms: ['todo-write'] },
        ],
      },
    });

    const pipelineEvents: PluginPipelineStageEvent[] = [];
    const outcomes = await runPipelineForRun({
      db,
      runId: 'run-1',
      projectId: 'project-1',
      conversationId: 'conv-A',
      snapshot: snap,
      pipeline: snap.pipeline!,
      env: { maxIterations: 3 },
      runStage: () => ({ signals: {} }),
      emitPipeline: (e) => pipelineEvents.push(e),
    });
    expect(outcomes).toHaveLength(2);
    expect(pipelineEvents.map((e) => `${e.kind}:${e.stageId}`)).toEqual([
      'pipeline_stage_started:discovery',
      'pipeline_stage_completed:discovery',
      'pipeline_stage_started:plan',
      'pipeline_stage_completed:plan',
    ]);
    const iterations = listIterationsForRun(db, 'run-1');
    expect(iterations.map((i) => i.stageId)).toEqual(['discovery', 'plan']);
  });

  it('runs the devloop until a critique signal converges or hits the iteration cap', async () => {
    const snap = snapshotWith({
      pipeline: {
        stages: [
          {
            id: 'critique',
            atoms: ['critique-theater'],
            repeat: true,
            until: 'critique.score >= 4 || iterations >= 3',
          },
        ],
      },
    });

    let iter = 0;
    const outcomes = await runPipelineForRun({
      db,
      runId: 'run-2',
      projectId: 'project-1',
      conversationId: 'conv-A',
      snapshot: snap,
      pipeline: snap.pipeline!,
      env: { maxIterations: 5 },
      runStage: () => {
        iter += 1;
        // Make the third iteration converge by returning a critique
        // score >= 4. The first two iterations come back with a
        // score that fails the until predicate.
        return {
          signals: { 'critique.score': iter >= 3 ? 4 : 1 },
        };
      },
    });
    expect(outcomes[0]?.iterations).toBe(3);
    expect(outcomes[0]?.converged).toBe(true);
    expect(outcomes[0]?.termination).toBe('until-satisfied');
    expect(listIterationsForRun(db, 'run-2')).toHaveLength(3);
  });
});

describe('pipeline-runner: Stage D registry runner integration', () => {
  beforeEach(() => {
    clearAtomWorkers();
    resetBuiltInAtomWorkersForTests();
    registerBuiltInAtomWorkers();
  });

  // Drives the same pipeline the daemon uses (critique-theater
  // atom + critique.score until), but with the registry runner as
  // the stage worker. Each iteration emulates an agent that writes
  // its critique back into run_devloop_iterations, then yields. The
  // built-in critique-theater worker reads the latest row on the
  // next iteration and surfaces it as `critique.score`. Convergence
  // happens once the agent's latest score crosses the threshold.
  it('drives convergence through a registered atom worker that overrides permissive defaults', async () => {
    // Replace the built-in critique-theater with a test-only worker
    // so the integration test is independent of the audit-log read
    // path. Threshold sits above the permissive default (4) so the
    // worker's signal alone determines convergence.
    registerAtomWorker({
      id:  'critique-theater',
      run: ({ iteration }) => ({
        // Ramps from 2 → 5 across iterations so the loop iterates
        // a known number of times before converging.
        signals: { 'critique.score': iteration >= 2 ? 5 : 2 },
        note:    `synthetic score for iteration ${iteration}`,
      }),
    });
    const snap = snapshotWith({
      pipeline: {
        stages: [{
          id: 'critique',
          atoms: ['critique-theater'],
          repeat: true,
          until: 'critique.score >= 5 || iterations >= 8',
        }],
      },
    });

    const outcomes = await runPipelineForRun({
      db,
      runId: 'run-stage-d',
      projectId: 'project-1',
      conversationId: 'conv-A',
      snapshot: snap,
      pipeline: snap.pipeline!,
      env: { maxIterations: 8 },
      runStage: async ({ stage, iteration, snapshot: snap2 }) => runStageWithRegistry({
        db,
        runId: 'run-stage-d',
        projectId: 'project-1',
        conversationId: 'conv-A',
        stage,
        iteration,
        snapshot: snap2,
      }),
    });
    expect(outcomes).toHaveLength(1);
    expect(outcomes[0]?.converged).toBe(true);
    // Iter 0: worker returns 2 → 2 < 5 (fail).
    // Iter 1: worker returns 2 → 2 < 5 (fail).
    // Iter 2: worker returns 5 → 5 >= 5 (pass).
    expect(outcomes[0]?.iterations).toBe(3);
    expect(outcomes[0]?.termination).toBe('until-satisfied');
  });

  it('falls through to permissive defaults when no atom worker contradicts them', async () => {
    const snap = snapshotWith({
      pipeline: {
        stages: [{ id: 'compose', atoms: ['unknown-atom'] }],
      },
    });
    const outcomes = await runPipelineForRun({
      db,
      runId: 'run-permissive',
      projectId: 'project-1',
      conversationId: 'conv-A',
      snapshot: snap,
      pipeline: snap.pipeline!,
      env: { maxIterations: 3 },
      runStage: async ({ stage, iteration, snapshot: snap2 }) => {
        return runStageWithRegistry({
          db,
          runId: 'run-permissive',
          projectId: 'project-1',
          conversationId: 'conv-A',
          stage,
          iteration,
          snapshot:  snap2,
        });
      },
    });
    expect(outcomes[0]?.converged).toBe(true);
    expect(outcomes[0]?.iterations).toBe(1);
    expect(outcomes[0]?.termination).toBe('no-loop');
  });

  it('persists registry run-level usage totals and leaves no-usage runs null', async () => {
    const snap = snapshotWith({
      pipeline: {
        stages: [{ id: 'compose', atoms: ['unknown-atom'] }],
      },
    });
    const usageEvents: RunEventForAnalyticsObservability[] = [{
      id:        1,
      event:     'agent',
      data:      {
        type:  'usage',
        usage: { input_tokens: 17, output_tokens: 23, total_tokens: 45 },
      },
      timestamp: Date.now(),
    }];

    await runPipelineForRun({
      db,
      runId: 'run-with-usage',
      projectId: 'project-1',
      conversationId: 'conv-A',
      snapshot: snap,
      pipeline: snap.pipeline!,
      env: { maxIterations: 1 },
      runStage: async ({ stage, iteration, snapshot: snap2 }) => runStageWithRegistry({
        db,
        runId: 'run-with-usage',
        projectId: 'project-1',
        conversationId: 'conv-A',
        stage,
        iteration,
        snapshot:  snap2,
        runEvents: usageEvents,
      }),
    });

    await runPipelineForRun({
      db,
      runId: 'run-without-usage',
      projectId: 'project-1',
      conversationId: 'conv-A',
      snapshot: snap,
      pipeline: snap.pipeline!,
      env: { maxIterations: 1 },
      runStage: async ({ stage, iteration, snapshot: snap2 }) => runStageWithRegistry({
        db,
        runId: 'run-without-usage',
        projectId: 'project-1',
        conversationId: 'conv-A',
        stage,
        iteration,
        snapshot:  snap2,
        runEvents: [],
      }),
    });

    expect(listIterationsForRun(db, 'run-with-usage')[0]?.tokensUsed).toBe(45);
    expect(listIterationsForRun(db, 'run-without-usage')[0]?.tokensUsed).toBeNull();
  });
});

describe('pipeline-runner: retired generated surfaces', () => {
  it.each([undefined, { stageId: 'discovery' }])('rejects historical surface before any stage or event (%s)', async (trigger) => {
    const snap = snapshotWith({ pipeline: { stages: [{ id: 'discovery', atoms: ['discovery-question-form'] }] } });
    snap.genuiSurfaces = [{ id: 'old', kind: 'form', persist: 'project', ...(trigger ? { trigger } : {}) }];
    let calls = 0; const events: unknown[] = [];
    await expect(runPipelineForRun({ db, runId: 'run-old', projectId: 'project-1', snapshot: snap, pipeline: snap.pipeline!, env: { maxIterations: 1 }, runStage: () => { calls++; return { signals: {} }; }, emitPipeline: (event) => events.push(event) })).rejects.toMatchObject({ code: 'CAPABILITY_RETIRED' });
    expect(calls).toBe(0); expect(events).toEqual([]); expect(listIterationsForRun(db, 'run-old')).toEqual([]);
  });
});
