import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * One line per pipeline: how often each job ran and why the earlier attempts
 * failed. A `script_failure` attempt is refined to `transient:<reason>` from
 * the `CI_TRANSIENT=<reason>` line deploy/ci/transient.ts / transient-run.sh
 * printed in that attempt's log; without a readable log it stays
 * `script_failure` (that is also what an untagged real failure that someone
 * retried by hand looks like). The `CI_TRANSIENT_DETAIL=` line that follows
 * (the timed-out case) is kept as `details` so repeat offenders can be found.
 *
 * A retry-only pass is not a green result (docs/testing/test-efficiency.zh-CN.md):
 * when an earlier attempt was retried for a Vitest budget timeout, the report
 * exits non-zero so the allow_failure job shows as a warning in the pipeline.
 */
export type PipelineJob = { id: number; name: string; status: string; failure_reason?: string | null; created_at: string };
export type JobRetries = { name: string; attempts: number; retries: number; reasons: string[]; details: string[]; finalStatus: string };
export type RetryReport = { pipelineId: string; totalRetries: number; jobs: JobRetries[]; error?: string };
export type TransientAttempt = { reason: string; detail?: string };

/** Reasons whose retry-only pass must be looked at rather than celebrated. */
export const RETRY_WARNING_REASONS = new Set(['transient:test-timeout']);

const finished = new Set(['success', 'failed', 'canceled']);

export function summarizeRetries(
  pipelineId: string,
  jobs: readonly PipelineJob[],
  transientReasons: ReadonlyMap<number, string | TransientAttempt>,
  self?: string,
): RetryReport {
  const byName = new Map<string, PipelineJob[]>();
  for (const job of jobs) {
    if (job.name === self || !finished.has(job.status)) continue;
    byName.set(job.name, [...byName.get(job.name) ?? [], job]);
  }
  const summary: JobRetries[] = [...byName].map(([name, attempts]) => {
    const ordered = attempts.toSorted((a, b) => a.created_at.localeCompare(b.created_at) || a.id - b.id);
    const earlier = ordered.slice(0, -1);
    const attempt = (job: PipelineJob): TransientAttempt | undefined => {
      const transient = transientReasons.get(job.id);
      return typeof transient === 'string' ? { reason: transient } : transient;
    };
    return {
      name,
      attempts: ordered.length,
      retries: earlier.length,
      reasons: earlier.map(job => {
        const transient = attempt(job);
        if (transient) return `transient:${transient.reason}`;
        return job.status === 'canceled' ? 'canceled' : job.failure_reason || job.status;
      }),
      details: earlier.flatMap(job => { const detail = attempt(job)?.detail; return detail ? [detail] : []; }),
      finalStatus: ordered.at(-1)!.status,
    };
  }).toSorted((a, b) => a.name.localeCompare(b.name));
  return { pipelineId, totalRetries: summary.reduce((sum, job) => sum + job.retries, 0), jobs: summary };
}

export function retrySummaryLine(report: RetryReport): string {
  if (report.error) return `ci-retries: unavailable (${report.error})`;
  const retried = report.jobs.filter(job => job.retries > 0);
  if (!retried.length) return `ci-retries: pipeline ${report.pipelineId} total=0 (no job was retried)`;
  return `ci-retries: pipeline ${report.pipelineId} total=${report.totalRetries} `
    + retried.map(job => `${job.name}=${job.retries}(${job.reasons.join(',')})`).join('; ');
}

export function transientReasonInLog(log: string): string | undefined {
  return /(?:^|\n)[^\n]*CI_TRANSIENT=([a-z][a-z0-9-]*)/.exec(log)?.[1];
}

export function transientAttemptInLog(log: string): TransientAttempt | undefined {
  const reason = transientReasonInLog(log);
  if (!reason) return undefined;
  const detail = /(?:^|\n)[^\n]*CI_TRANSIENT_DETAIL=([^\n\r]+)/.exec(log)?.[1]?.trim();
  return detail ? { reason, detail } : { reason };
}

/** Jobs that passed only after a retry whose reason needs a look. */
export function retryWarnings(report: RetryReport): string[] {
  return report.jobs
    .filter(job => job.reasons.some(reason => RETRY_WARNING_REASONS.has(reason)))
    .map(job => `${job.name} passed only after a retry (${job.reasons.filter(reason => RETRY_WARNING_REASONS.has(reason)).join(',')})`
      + (job.details.length ? `: ${job.details.join(' | ')}` : ''));
}

type Fetch = typeof fetch;

export async function collectRetryReport(env: NodeJS.ProcessEnv, fetchImpl: Fetch = fetch): Promise<RetryReport> {
  const api = env.CI_API_V4_URL, project = env.CI_PROJECT_ID, pipeline = env.CI_PIPELINE_ID ?? '';
  if (!api || !project || !/^[1-9][0-9]*$/.test(pipeline)) throw new Error('Missing CI_API_V4_URL, CI_PROJECT_ID or CI_PIPELINE_ID');
  const token = env.CI_RETRY_REPORT_GITLAB_TOKEN || env.REGISTRY_RETENTION_GITLAB_TOKEN;
  const headers: Record<string, string> = token ? { 'PRIVATE-TOKEN': token } : { 'JOB-TOKEN': env.CI_JOB_TOKEN ?? '' };
  const base = `${api}/projects/${encodeURIComponent(project)}`;
  const get = async (path: string) => {
    let response: Response;
    try {
      response = await fetchImpl(base + path, { headers, redirect: 'error', signal: AbortSignal.timeout(60_000) });
    } catch {
      throw new Error(`GET ${path.split('?')[0]} failed: network error`);
    }
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`GET ${path.split('?')[0]} failed: HTTP ${response.status}`);
    }
    return response;
  };
  const jobs: PipelineJob[] = [];
  for (let page = 1; ; page++) {
    const batch = await (await get(`/pipelines/${pipeline}/jobs?include_retried=true&per_page=100&page=${page}`)).json() as PipelineJob[];
    jobs.push(...batch);
    if (batch.length < 100) break;
  }
  const report = summarizeRetries(pipeline, jobs, new Map(), env.CI_JOB_NAME);
  const latest = new Map(report.jobs.map(job => [job.name, job.attempts]));
  const transient = new Map<number, TransientAttempt>();
  for (const job of jobs) {
    if (job.status !== 'failed' || job.failure_reason !== 'script_failure' || (latest.get(job.name) ?? 0) < 2) continue;
    try {
      const attempt = transientAttemptInLog(await (await get(`/jobs/${job.id}/trace`)).text());
      if (attempt) transient.set(job.id, attempt);
    } catch {
      // An unreadable log keeps the plain failure reason.
    }
  }
  return summarizeRetries(pipeline, jobs, transient, env.CI_JOB_NAME);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const output = process.argv[2] ?? 'ci-retries.json';
  let report: RetryReport;
  try {
    report = await collectRetryReport(process.env);
  } catch (error) {
    report = { pipelineId: process.env.CI_PIPELINE_ID ?? '', totalRetries: 0, jobs: [], error: (error as Error).message };
  }
  writeFileSync(output, `${JSON.stringify(report, null, 2)}\n`);
  console.log(retrySummaryLine(report));
  const warnings = retryWarnings(report);
  for (const warning of warnings) console.error(`ci-retries: WARNING ${warning}`);
  // allow_failure turns this into the pipeline's orange warning, not a red job.
  if (warnings.length) process.exitCode = 1;
}
