// Wire payloads for the `pipeline_stage_*` events a plugin pipeline emits on
// the run's SSE / ND-JSON channel. Only assembles the payloads; the broadcast
// goes through the runs service's `emit(run, event, data)`.

import type { PluginPipelineStageEvent } from '@open-design/contracts';

export function buildPipelineStageStartedEvent(args: {
  runId:      string;
  snapshotId: string;
  stageId:    string;
  iteration:  number;
}): PluginPipelineStageEvent {
  return {
    kind:       'pipeline_stage_started',
    runId:      args.runId,
    snapshotId: args.snapshotId,
    stageId:    args.stageId,
    iteration:  args.iteration,
    startedAt:  Date.now(),
  };
}

export function buildPipelineStageCompletedEvent(args: {
  runId:        string;
  snapshotId:   string;
  stageId:      string;
  iteration:    number;
  converged?:   boolean | undefined;
  diffSummary?: string | undefined;
}): PluginPipelineStageEvent {
  const evt: PluginPipelineStageEvent = {
    kind:        'pipeline_stage_completed',
    runId:       args.runId,
    snapshotId:  args.snapshotId,
    stageId:     args.stageId,
    iteration:   args.iteration,
    completedAt: Date.now(),
  };
  if (args.converged !== undefined) evt.converged = args.converged;
  if (args.diffSummary !== undefined) evt.diffSummary = args.diffSummary;
  return evt;
}
