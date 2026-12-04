import { execFile } from 'node:child_process';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

// Read-only operator check that the daily registry retention schedule exists
// and would apply. Run from a machine with glab authenticated against
// gitlab.example.test: `node deploy/ci/check-retention-schedule.ts`.

export const RETENTION_SCHEDULE_ID = 616;
export const GITLAB_PROJECT_ID = 3533;

type Schedule = { id?: number; active?: boolean; ref?: string; cron?: string; variables?: Array<{ key?: string; value?: string }> };

/** Pure: every reason the schedule would not prune the registry daily. */
export function retentionScheduleProblems(schedule: Schedule): string[] {
  const problems: string[] = [];
  if (schedule.id !== RETENTION_SCHEDULE_ID) problems.push(`expected schedule ${RETENTION_SCHEDULE_ID}, got ${schedule.id ?? 'none'}`);
  if (schedule.active !== true) problems.push('schedule is not active');
  if (schedule.ref !== 'main' && schedule.ref !== 'refs/heads/main') problems.push(`schedule runs ${schedule.ref ?? 'no ref'}, not main`);
  const fields = (schedule.cron ?? '').trim().split(/\s+/);
  if (fields.length !== 5 || !/^[0-9]+$/.test(fields[0]!) || !/^[0-9]+$/.test(fields[1]!) || fields.slice(2).some(field => field !== '*')) {
    problems.push(`cron ${JSON.stringify(schedule.cron ?? '')} is not once a day`);
  }
  const variable = schedule.variables?.find(entry => entry.key === 'REGISTRY_RETENTION');
  if (variable?.value !== 'apply') problems.push(`REGISTRY_RETENTION is ${variable ? JSON.stringify(variable.value) : 'unset'}, not "apply"`);
  return problems;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { stdout } = await promisify(execFile)('glab', ['api', '--hostname', 'gitlab.example.test', `projects/${GITLAB_PROJECT_ID}/pipeline_schedules/${RETENTION_SCHEDULE_ID}`]);
  const schedule = JSON.parse(stdout) as Schedule & { next_run_at?: string };
  const problems = retentionScheduleProblems(schedule);
  for (const problem of problems) console.error(`retention schedule: ${problem}`);
  if (problems.length) process.exitCode = 1;
  else console.log(`retention schedule ${schedule.id} ok: ${schedule.cron}, next run ${schedule.next_run_at}`);
}
