import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { harborFromEnv, type HarborClient } from './harbor.ts';
import { pipelineStatusLookup, WORKSPACE_REPOSITORY, workspaceImageVerdict, workspacePipelineId, type PipelineStatusLookup } from './registry-retention.ts';

export const workspaceRepository = WORKSPACE_REPOSITORY;

/**
 * Remove this pipeline's workspace tag. The artifact itself goes only when no
 * other tag (for example a rerun that produced the same digest) still names it.
 */
export async function cleanupPipelineWorkspace(harbor: HarborClient, pipelineId: string): Promise<string> {
  if (!/^[1-9][0-9]*$/.test(pipelineId)) throw new Error('Invalid CI_PIPELINE_ID');
  const tag = `pipeline-${pipelineId}`;
  const artifact = await harbor.artifact(workspaceRepository, tag);
  if (!artifact) return `${workspaceRepository}:${tag} already gone`;
  const others = (artifact.tags ?? []).map(entry => entry.name).filter(name => name !== tag);
  if (others.length) {
    await harbor.deleteTag(workspaceRepository, artifact.digest, tag);
    return `untagged ${workspaceRepository}:${tag}; ${artifact.digest} is still tagged ${others.join(', ')}`;
  }
  const deleted = await harbor.deleteArtifact(workspaceRepository, artifact.digest);
  return deleted
    ? `deleted ${workspaceRepository}:${tag} (${artifact.digest})`
    : `${workspaceRepository}:${tag} already gone`;
}

/**
 * Also remove the workspace images other pipelines left behind and will never
 * use again — a pipeline canceled by a newer push gets no cleanup job of its
 * own. Decided per image by `workspaceImageVerdict`, so a running pipeline's
 * image, a failed one inside its retry window, and anything whose status
 * cannot be read are kept. An artifact still tagged for a kept pipeline stays.
 */
export async function sweepFinishedWorkspaceImages(harbor: HarborClient, status: (id: number) => Promise<PipelineStatusLookup>, ownPipelineId: string, now: Date = new Date()): Promise<string[]> {
  const lines: string[] = [];
  for (const artifact of await harbor.artifacts(workspaceRepository)) {
    const tags = (artifact.tags ?? []).map(entry => entry.name);
    const ids = tags.map(tag => workspacePipelineId([tag])).filter((id): id is number => id !== null && String(id) !== ownPipelineId);
    if (ids.length === 0 || ids.length !== tags.length) continue;
    const verdicts = await Promise.all(ids.map(async id => ({ id, verdict: workspaceImageVerdict(await status(id), now) })));
    const kept = verdicts.find(entry => entry.verdict.keep);
    if (kept) { lines.push(`keep ${artifact.digest} [${tags.join(',')}]: pipeline ${kept.id}: ${kept.verdict.reason}`); continue; }
    const deleted = await harbor.deleteArtifact(workspaceRepository, artifact.digest);
    lines.push(`${deleted ? 'deleted' : 'already gone'} ${artifact.digest} [${tags.join(',')}]: ${verdicts.map(entry => `pipeline ${entry.id}: ${entry.verdict.reason}`).join('; ')}`);
  }
  return lines;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const harbor = harborFromEnv();
  const own = process.env.CI_PIPELINE_ID ?? '';
  console.log(await cleanupPipelineWorkspace(harbor, own));
  try {
    for (const line of await sweepFinishedWorkspaceImages(harbor, pipelineStatusLookup(process.env), own)) console.log(`sweep: ${line}`);
  } catch (error) {
    // The own image is gone; a sweep failure leaves the rest to registry:retention.
    console.log(`sweep skipped: ${(error as Error).message}`);
  }
}
