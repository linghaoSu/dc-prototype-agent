import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { collectImagePins } from './image-pins.ts';
import { formatGiB, harborFromEnv, type HarborArtifact, type HarborClient } from './harbor.ts';
import { lineRepositoryPrefix, releaseLineFor, releaseLines, type ReleaseLine } from './release-manifest.ts';

// Retention for CI-owned repositories in the shared frontend-ci Harbor project.
// Pinned carriers (design-loom-ci-node*, -ci-docker, -ci-buildkit) are never
// candidates: a missing carrier digest breaks every pipeline until it is
// rebuilt and re-pinned through build:validate-image.

export const WORKSPACE_REPOSITORY = 'design-loom-ci-workspace';
const roles = ['agent', 'daemon', 'hub'] as const;

/**
 * What one release line's pipelines may prune (deploy/ci/README.md, "Release
 * lines"): its own release repositories and the shared, pipeline-keyed
 * workspace repository — never the other line's releases. The line comes from
 * the branch (releaseLineFor), so a `next` pipeline cannot be pointed at the
 * legacy repositories by a variable.
 */
export function lineRepositories(line: ReleaseLine): string[] {
  return [...roles.map(role => `${lineRepositoryPrefix(line)}${role}`), WORKSPACE_REPOSITORY];
}
/** Newest-N per release repository. next keeps fewer, leaving the shared 100 GiB quota mostly to the deployed legacy line. */
export const lineRetentionKeep: Readonly<Record<ReleaseLine, number>> = { legacy: 8, next: 4 };
/** The line of the pipeline running this checkout (CI_COMMIT_BRANCH, cross-checked with DESIGN_LOOM_LINE). */
export function lineFromEnv(env: NodeJS.ProcessEnv): ReleaseLine {
  return releaseLineFor(env.CI_COMMIT_BRANCH ?? '', env.DESIGN_LOOM_LINE);
}
export function allowedRepositoriesFor(line: ReleaseLine): Set<string> {
  return new Set([...lineRepositories(line), 'design-loom-ci-deps']);
}
/** Every repository either line may own; used only to describe, never to prune. */
export const allRepositories = new Set(releaseLines.flatMap(line => [...allowedRepositoriesFor(line)]));
/**
 * `deployed-<environment>` (and `deployed-<environment>-previous`) are set by
 * the operator on the digests an environment runs (deploy/k8s/README-next.md),
 * so a deployed release survives any amount of newer pushes on its line.
 */
export const alwaysKeptTag = /^(?:buildcache|latest|stable|deployed)(?:[-_.].*)?$/;
/**
 * Failed pipelines keep their workspace image so GitLab Retry can pull it;
 * retention is what ages those out, after the supported retry window.
 */
export const repositoryMinAgeHours: Readonly<Record<string, number>> = { 'design-loom-ci-workspace': 48 };
export function minAgeFor(repository: string, minAgeHours: number): number {
  return Math.max(minAgeHours, repositoryMinAgeHours[repository] ?? 0);
}
const activeStatuses = ['created', 'waiting_for_resource', 'preparing', 'pending', 'running', 'scheduled'];

export type ActivePipeline = { id: number; sha: string; created_at: string };
export type RetentionOptions = {
  keep: number;
  pinnedDigests: ReadonlySet<string>;
  /** Anything pushed at or after this instant may belong to a running pipeline. */
  protectAfter: Date;
  /** pipeline-<id> and commit-SHA tags of active pipelines. */
  activeTags: ReadonlySet<string>;
};
export type RetentionDecision = {
  digest: string;
  tags: string[];
  pushTime: string;
  size: number;
  keep: boolean;
  reason: string;
};

/** Pure selection: newest `keep` per repository plus everything protected. */
export function selectRetention(artifacts: readonly HarborArtifact[], options: RetentionOptions): RetentionDecision[] {
  if (!Number.isInteger(options.keep) || options.keep < 1) throw new Error('keep must be a positive integer');
  const time = (artifact: HarborArtifact) => Date.parse(artifact.push_time);
  const sorted = [...artifacts].sort((a, b) => (time(b) || 0) - (time(a) || 0) || a.digest.localeCompare(b.digest));
  let ranked = 0;
  return sorted.map(artifact => {
    const tags = (artifact.tags ?? []).map(tag => tag.name);
    const pushed = time(artifact);
    const decision = (keep: boolean, reason: string): RetentionDecision =>
      ({ digest: artifact.digest, tags, pushTime: artifact.push_time, size: artifact.size ?? 0, keep, reason });
    const always = tags.find(tag => alwaysKeptTag.test(tag));
    if (always) return decision(true, `always-kept tag ${always}`);
    const rank = ranked++;
    if (options.pinnedDigests.has(artifact.digest)) return decision(true, 'pinned in the repository');
    const active = tags.find(tag => options.activeTags.has(tag));
    if (active) return decision(true, `tag ${active} belongs to an active pipeline`);
    if (!Number.isFinite(pushed)) return decision(true, 'unknown push time');
    if (pushed >= options.protectAfter.getTime()) return decision(true, 'newer than the oldest active pipeline or minimum age');
    if (!/^sha256:[a-f0-9]{64}$/.test(artifact.digest)) return decision(true, 'unrecognized digest');
    if (artifact.type && artifact.type !== 'IMAGE') return decision(true, `non-image artifact (${artifact.type})`);
    if (rank < options.keep) return decision(true, `newest ${options.keep}`);
    return decision(false, `older than the newest ${options.keep}`);
  });
}

/** Protect everything newer than the oldest active pipeline and the minimum age. */
export function protectionCutoff(active: readonly ActivePipeline[], now: Date, minAgeHours: number): Date {
  let cutoff = now.getTime() - minAgeHours * 3_600_000;
  for (const pipeline of active) {
    const created = Date.parse(pipeline.created_at);
    if (!Number.isFinite(created)) throw new Error(`Active pipeline ${pipeline.id} has no creation time`);
    cutoff = Math.min(cutoff, created);
  }
  return new Date(cutoff);
}

export function activePipelineTags(active: readonly ActivePipeline[]): Set<string> {
  return new Set(active.flatMap(pipeline => [`pipeline-${pipeline.id}`, pipeline.sha]));
}

/** What GitLab says about the pipeline a `pipeline-<id>` workspace image belongs to. */
export type PipelineStatusLookup =
  | { state: 'found'; status: string; finishedAt: string | null }
  | { state: 'missing' }
  | { state: 'unknown'; reason: string };

/**
 * Hours a failed pipeline keeps its workspace image so GitLab Retry (one job or
 * the whole pipeline) can still pull it.
 */
export const FAILED_PIPELINE_RETRY_HOURS = 48;

/**
 * Pure: whether a `pipeline-<id>` workspace image is still useful. The image
 * exists only so its own pipeline's jobs (and their retries) can run, so its
 * fate follows that pipeline, not push age or a newest-N count: active →
 * keep; failed → keep within the retry window; canceled, skipped, success or
 * a deleted pipeline → delete (a canceled pipeline superseded during the
 * `observe` stage left ~1.5 GiB behind for 48 h before this); anything
 * unknown → keep.
 */
export function workspaceImageVerdict(lookup: PipelineStatusLookup, now: Date): { keep: boolean; reason: string } {
  if (lookup.state === 'unknown') return { keep: true, reason: `pipeline status unknown (${lookup.reason})` };
  if (lookup.state === 'missing') return { keep: false, reason: 'its pipeline no longer exists' };
  const { status, finishedAt } = lookup;
  if (activeStatuses.includes(status) || status === 'manual') return { keep: true, reason: `its pipeline is ${status}` };
  if (status === 'failed') {
    const finished = finishedAt ? Date.parse(finishedAt) : Number.NaN;
    if (!Number.isFinite(finished)) return { keep: true, reason: 'its pipeline failed at an unknown time' };
    const hours = (now.getTime() - finished) / 3_600_000;
    return hours < FAILED_PIPELINE_RETRY_HOURS
      ? { keep: true, reason: `its pipeline failed ${hours.toFixed(1)} h ago (retry window ${FAILED_PIPELINE_RETRY_HOURS} h)` }
      : { keep: false, reason: `its pipeline failed ${hours.toFixed(1)} h ago, past the ${FAILED_PIPELINE_RETRY_HOURS} h retry window` };
  }
  if (['canceled', 'skipped', 'success'].includes(status)) return { keep: false, reason: `its pipeline is ${status}; nothing will run on this image again` };
  return { keep: true, reason: `its pipeline is ${status}` };
}

/** The pipeline id a workspace image is tagged for, or null. */
export function workspacePipelineId(tags: readonly string[]): number | null {
  for (const tag of tags) {
    const match = /^pipeline-([1-9][0-9]*)$/.exec(tag);
    if (match) return Number(match[1]);
  }
  return null;
}

function gitlabHeaders(env: NodeJS.ProcessEnv): Record<string, string> {
  return env.REGISTRY_RETENTION_GITLAB_TOKEN
    ? { 'PRIVATE-TOKEN': env.REGISTRY_RETENTION_GITLAB_TOKEN }
    : { 'JOB-TOKEN': env.CI_JOB_TOKEN ?? '' };
}

/** GET one pipeline of this project; a lookup that fails is `unknown`, never a deletion. */
export function pipelineStatusLookup(env: NodeJS.ProcessEnv, fetchImpl: typeof fetch = fetch): (id: number) => Promise<PipelineStatusLookup> {
  const cache = new Map<number, Promise<PipelineStatusLookup>>();
  return (id) => {
    if (!cache.has(id)) cache.set(id, (async (): Promise<PipelineStatusLookup> => {
      const api = env.CI_API_V4_URL; const project = env.CI_PROJECT_ID;
      if (!api || !project) return { state: 'unknown', reason: 'missing CI_API_V4_URL or CI_PROJECT_ID' };
      let response: Response;
      try {
        response = await fetchImpl(`${api}/projects/${encodeURIComponent(project)}/pipelines/${id}`, { headers: gitlabHeaders(env), redirect: 'error', signal: AbortSignal.timeout(60_000) });
      } catch {
        return { state: 'unknown', reason: 'network error' };
      }
      if (response.status === 404) { await response.body?.cancel(); return { state: 'missing' }; }
      if (!response.ok) { await response.body?.cancel(); return { state: 'unknown', reason: `HTTP ${response.status}` }; }
      const body = await response.json() as { status?: unknown; finished_at?: unknown };
      if (typeof body.status !== 'string') return { state: 'unknown', reason: 'no status in the response' };
      return { state: 'found', status: body.status, finishedAt: typeof body.finished_at === 'string' ? body.finished_at : null };
    })());
    return cache.get(id)!;
  };
}

export async function activePipelines(env: NodeJS.ProcessEnv, fetchImpl: typeof fetch = fetch): Promise<ActivePipeline[]> {
  const api = env.CI_API_V4_URL; const project = env.CI_PROJECT_ID;
  if (!api || !project) throw new Error('Missing CI_API_V4_URL or CI_PROJECT_ID');
  const headers = gitlabHeaders(env);
  const pipelines: ActivePipeline[] = [];
  for (const status of activeStatuses) {
    for (let page = 1; ; page++) {
      let response: Response;
      try {
        response = await fetchImpl(`${api}/projects/${encodeURIComponent(project)}/pipelines?status=${status}&per_page=100&page=${page}`, {
          headers, redirect: 'error', signal: AbortSignal.timeout(60_000),
        });
      } catch {
        throw new Error(`Listing ${status} pipelines failed: network error`);
      }
      if (!response.ok) {
        await response.body?.cancel();
        throw new Error(`Listing ${status} pipelines failed: HTTP ${response.status}`);
      }
      const batch = await response.json() as ActivePipeline[];
      pipelines.push(...batch);
      if (batch.length < 100) break;
    }
  }
  return pipelines;
}

type RunOptions = {
  harbor: HarborClient;
  /** The release line whose repositories this run may touch. */
  line: ReleaseLine;
  repositories: string[];
  keep: number;
  minAgeHours: number;
  apply: boolean;
  pinnedDigests: ReadonlySet<string>;
  active: ActivePipeline[] | null;
  now: Date;
  log: (line: string) => void;
  /** Status of a workspace image's pipeline (see `workspaceImageVerdict`); absent → every lookup is unknown. */
  pipelineStatus?: (id: number) => Promise<PipelineStatusLookup>;
};

export async function runRetention(options: RunOptions): Promise<{ deleted: number; failed: number; candidates: number }> {
  const allowed = allowedRepositoriesFor(options.line);
  for (const repository of options.repositories) {
    if (!allowed.has(repository)) throw new Error(`Refusing to prune ${repository}: not a CI-owned repository of the ${options.line} release line`);
  }
  if (!options.active) {
    if (options.apply) throw new Error('Active pipelines are unknown; refusing to delete. Set REGISTRY_RETENTION_GITLAB_TOKEN (read_api).');
    options.log('warning: active pipelines are unknown; the dry run protects only the minimum age');
  }
  const active = options.active ?? [];
  const activeTags = activePipelineTags(active);
  const mode = options.apply ? 'apply' : 'dry-run';
  options.log(`line=${options.line} mode=${mode} keep=${options.keep} min-age-hours=${options.minAgeHours} active-pipelines=${active.length} pinned-digests=${options.pinnedDigests.size}`);
  await logQuota(options, 'before');
  let deleted = 0; let failed = 0; let candidates = 0;
  for (const repository of options.repositories) {
    const protectAfter = protectionCutoff(active, options.now, minAgeFor(repository, options.minAgeHours));
    options.log(`${repository}: protect-after=${protectAfter.toISOString()}`);
    let decisions = selectRetention(await options.harbor.artifacts(repository), {
      keep: options.keep, pinnedDigests: options.pinnedDigests, protectAfter, activeTags,
    });
    if (repository === WORKSPACE_REPOSITORY) decisions = await applyWorkspaceVerdicts(decisions, options);
    const doomed = decisions.filter(decision => !decision.keep);
    candidates += doomed.length;
    options.log(`${repository}: ${decisions.length} artifacts, keep ${decisions.length - doomed.length}, delete ${doomed.length} (~${formatGiB(doomed.reduce((sum, d) => sum + d.size, 0))} before layer sharing)`);
    for (const decision of decisions.filter(d => d.keep)) {
      options.log(`  keep   ${decision.digest} [${decision.tags.join(',')}] ${decision.pushTime}: ${decision.reason}`);
    }
    for (const decision of doomed) {
      const line = `${decision.digest} [${decision.tags.join(',')}] ${decision.pushTime} ${formatGiB(decision.size)}`;
      if (!options.apply) { options.log(`  would delete ${line}`); continue; }
      try {
        await options.harbor.deleteArtifact(repository, decision.digest);
        deleted++;
        options.log(`  deleted ${line}`);
      } catch (error) {
        failed++;
        options.log(`  FAILED ${line}: ${(error as Error).message}`);
      }
    }
  }
  await logQuota(options, 'after');
  if (options.apply) options.log('Harbor reclaims blob storage only after its garbage collection runs.');
  return { deleted, failed, candidates };
}

/** Workspace images tagged for a pipeline follow that pipeline (pins and always-kept tags still win). */
async function applyWorkspaceVerdicts(decisions: RetentionDecision[], options: Pick<RunOptions, 'pipelineStatus' | 'pinnedDigests' | 'now'>): Promise<RetentionDecision[]> {
  const lookup = options.pipelineStatus ?? (async (): Promise<PipelineStatusLookup> => ({ state: 'unknown', reason: 'no GitLab lookup configured' }));
  return Promise.all(decisions.map(async (decision) => {
    const id = workspacePipelineId(decision.tags);
    if (id === null || options.pinnedDigests.has(decision.digest) || decision.tags.some(tag => alwaysKeptTag.test(tag))) return decision;
    const verdict = workspaceImageVerdict(await lookup(id), options.now);
    return { ...decision, keep: verdict.keep, reason: `pipeline ${id}: ${verdict.reason}` };
  }));
}

async function logQuota(options: RunOptions, when: string) {
  try {
    const quota = await options.harbor.quota();
    options.log(`quota ${when}: ${formatGiB(quota.used)} used of ${formatGiB(quota.hard)}`);
  } catch (error) {
    options.log(`quota ${when}: unavailable (${(error as Error).message})`);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { values } = parseArgs({
    options: {
      apply: { type: 'boolean', default: false },
      keep: { type: 'string' },
      'min-age-hours': { type: 'string', default: '24' },
      repo: { type: 'string', multiple: true },
      root: { type: 'string', default: '.' },
    },
  });
  const line = lineFromEnv(process.env);
  const keep = values.keep === undefined || values.keep === '' ? lineRetentionKeep[line] : Number(values.keep);
  const minAgeHours = Number(values['min-age-hours']);
  if (!Number.isInteger(keep) || keep < 1) throw new Error('--keep must be a positive integer');
  if (!Number.isFinite(minAgeHours) || minAgeHours < 1) throw new Error('--min-age-hours must be at least 1');
  const pins = collectImagePins(resolve(values.root));
  let active: ActivePipeline[] | null = null;
  try {
    active = await activePipelines(process.env);
  } catch (error) {
    console.log(`active pipelines: ${(error as Error).message}`);
  }
  const result = await runRetention({
    harbor: harborFromEnv(),
    line, repositories: values.repo?.length ? values.repo : lineRepositories(line),
    keep, minAgeHours, apply: values.apply,
    pinnedDigests: new Set(pins.map(pin => pin.digest)),
    active, now: new Date(), log: line => console.log(line),
    pipelineStatus: pipelineStatusLookup(process.env),
  });
  console.log(`candidates=${result.candidates} deleted=${result.deleted} failed=${result.failed}`);
  if (result.failed) process.exitCode = 1;
}
