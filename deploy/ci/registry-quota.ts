import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { formatGiB, harborFromEnv, type HarborClient, type HarborQuota } from './harbor.ts';
import { activePipelines, lineFromEnv, lineRepositories, lineRetentionKeep, pipelineStatusLookup, runRetention, type ActivePipeline } from './registry-retention.ts';
import { collectImagePins } from './image-pins.ts';

// Pre-push guard for the shared frontend-ci Harbor quota. build:images pushes
// up to ~2.4 GiB (agent ~1.5 GiB, daemon ~0.8 GiB, hub ~0.1 GiB); a push that
// would cross the project limit fails late with "denied: adding … will exceed
// the configured upper limit". This runs first, prunes with the retention
// rules when needed, and fails early and clearly when that is not enough.

export const QUOTA_INSUFFICIENT = 'Harbor quota is insufficient';
export const RELEASE_LINE_UNKNOWN = 'Release line unknown';
const GiB = 1024 ** 3;

export type QuotaDecision = { ok: boolean; freeBytes: number | null; detail: string };

/** Pure: is there room for `requiredBytes` more? An unlimited (hard < 0) project always has room. */
export function quotaDecision(quota: HarborQuota, requiredBytes: number): QuotaDecision {
  if (!Number.isFinite(requiredBytes) || requiredBytes <= 0) throw new Error('required bytes must be positive');
  if (quota.hard < 0) return { ok: true, freeBytes: null, detail: `unlimited quota, ${formatGiB(quota.used)} used` };
  if (quota.used < 0) throw new Error('Harbor did not report quota usage');
  const freeBytes = Math.max(0, quota.hard - quota.used);
  return {
    ok: freeBytes >= requiredBytes,
    freeBytes,
    detail: `${formatGiB(freeBytes)} free (${formatGiB(quota.used)} used of ${formatGiB(quota.hard)}), ${formatGiB(requiredBytes)} required`,
  };
}

type GuardOptions = {
  harbor: HarborClient;
  requiredBytes: number;
  /** Runs retention with --apply semantics; called at most once. */
  prune: () => Promise<{ deleted: number; failed: number }>;
  log: (line: string) => void;
};

/** Check, prune once if short, re-check; throws QUOTA_INSUFFICIENT when still short. */
export async function guardQuota(options: GuardOptions): Promise<QuotaDecision> {
  let quota: HarborQuota;
  try {
    quota = await options.harbor.quota();
  } catch (error) {
    // The registry still enforces the limit at push time; an unreadable summary
    // must not become a new way for the pipeline to fail.
    options.log(`quota unavailable (${(error as Error).message}); not blocking the push`);
    return { ok: true, freeBytes: null, detail: 'quota unavailable' };
  }
  const before = quotaDecision(quota, options.requiredBytes);
  options.log(`quota check: ${before.detail}`);
  if (before.ok) return before;
  options.log('quota short; running this release line\'s registry retention (--apply) before pushing');
  let pruneFailure = '';
  try {
    const result = await options.prune();
    options.log(`retention deleted=${result.deleted} failed=${result.failed}`);
  } catch (error) {
    pruneFailure = `; retention could not run: ${(error as Error).message}`;
    options.log(`retention could not run: ${(error as Error).message}`);
  }
  const after = quotaDecision(await options.harbor.quota(), options.requiredBytes);
  options.log(`quota after retention: ${after.detail}`);
  if (!after.ok) throw new Error(`${QUOTA_INSUFFICIENT}: ${after.detail}${pruneFailure}. Free space in registry.example.test/ci (see deploy/ci/README.md, Retention) and retry.`);
  return after;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { values } = parseArgs({ options: { 'require-gib': { type: 'string', default: '3' }, root: { type: 'string', default: '.' } } });
  const requiredGiB = Number(values['require-gib']);
  if (!Number.isFinite(requiredGiB) || requiredGiB <= 0) throw new Error('--require-gib must be positive');
  // Derived from the branch before anything else: an unknown line prunes
  // nothing and fails the job (registry-quota-container.sh blocks on this
  // message rather than treating it as an unavailable check).
  let line: ReturnType<typeof lineFromEnv>;
  try {
    line = lineFromEnv(process.env);
  } catch (error) {
    console.error(`ERROR: ${RELEASE_LINE_UNKNOWN}: ${(error as Error).message}`);
    process.exit(1);
  }
  const harbor = harborFromEnv();
  const log = (line: string) => console.log(line);
  try {
    await guardQuota({
      harbor, requiredBytes: requiredGiB * GiB, log,
      prune: async () => {
        let active: ActivePipeline[] | null = null;
        try { active = await activePipelines(process.env); } catch (error) { log(`active pipelines: ${(error as Error).message}`); }
        return runRetention({
          harbor, line, repositories: lineRepositories(line), keep: lineRetentionKeep[line], minAgeHours: 24, apply: true,
          pinnedDigests: new Set(collectImagePins(resolve(values.root)).map(pin => pin.digest)),
          active, now: new Date(), log, pipelineStatus: pipelineStatusLookup(process.env),
        });
      },
    });
  } catch (error) {
    console.error(`ERROR: ${(error as Error).message}`);
    process.exitCode = 1;
  }
}
