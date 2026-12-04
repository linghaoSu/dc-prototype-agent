// Pipeline scheduling and iteration evidence. Generated surface execution is retired.

import type Database from 'better-sqlite3';
import type {
  AppliedPluginSnapshot,
  PluginPipeline,
} from '@open-design/contracts';
import { runPipeline, type PipelineEnv, type PipelineEventSink, type StageOutcomeRecord, type StageRunner } from './pipeline.js';
import { retireCapability } from '../services/capability-retirement.js';
import { assertPluginCanExecute } from './retirement.js';

type SqliteDb = Database.Database;

export interface PipelineRunnerInput {
  db:        SqliteDb;
  runId:     string;
  projectId: string;
  conversationId?: string | null | undefined;
  snapshot:  AppliedPluginSnapshot;
  pipeline:  PluginPipeline;
  env:       PipelineEnv;
  // The actual stage worker. Returns signals (`critique.score`,
  // `iterations`, …) that drive `until` evaluation. Apps inject the
  // real LLM-driven worker; tests pass a deterministic stub.
  runStage:  StageRunner;
  // Pluggable event sink. The runs service injects the SSE forwarder;
  // tests pass an array.push closure.
  emitPipeline?: PipelineEventSink | undefined;
}

// Walk the pipeline. Returns the per-stage outcomes
// (iteration count + convergence) so the run service can decide whether
// the run finished cleanly. The caller already started the run; we just
// drive its event stream.
export async function runPipelineForRun(
  input: PipelineRunnerInput,
): Promise<StageOutcomeRecord[]> {
  assertPluginCanExecute(input.snapshot.pluginId);
  // Historical generated surfaces cannot be resumed by pipelines or automation.
  if (input.snapshot.genuiSurfaces?.length) retireCapability('genui');

  return runPipeline({
    db:       input.db,
    runId:    input.runId,
    snapshot: input.snapshot,
    pipeline: input.pipeline,
    env:      input.env,
    runStage: input.runStage,
    ...(input.emitPipeline ? { emit: input.emitPipeline } : {}),
  });
}
