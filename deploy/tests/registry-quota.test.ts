import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { HarborClient, HarborQuota } from '../ci/harbor.ts';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { guardQuota, QUOTA_INSUFFICIENT, quotaDecision, RELEASE_LINE_UNKNOWN } from '../ci/registry-quota.ts';
import { RETENTION_SCHEDULE_ID, retentionScheduleProblems } from '../ci/check-retention-schedule.ts';

const GiB = 1024 ** 3;

test('quota decision compares free space with the required push size', () => {
  assert.deepEqual(
    { ...quotaDecision({ used: 90 * GiB, hard: 100 * GiB }, 3 * GiB), detail: '' },
    { ok: true, freeBytes: 10 * GiB, detail: '' },
  );
  const short = quotaDecision({ used: 99 * GiB, hard: 100 * GiB }, 3 * GiB);
  assert.equal(short.ok, false);
  assert.equal(short.freeBytes, GiB);
  assert.equal(short.detail, '1.00 GiB free (99.00 GiB used of 100.00 GiB), 3.00 GiB required');
  assert.equal(quotaDecision({ used: 97 * GiB, hard: 100 * GiB }, 3 * GiB).ok, true, 'exactly enough is enough');
  assert.equal(quotaDecision({ used: 101 * GiB, hard: 100 * GiB }, 3 * GiB).freeBytes, 0);
  assert.equal(quotaDecision({ used: 500 * GiB, hard: -1 }, 3 * GiB).ok, true, 'unlimited project');
  assert.throws(() => quotaDecision({ used: -1, hard: 100 * GiB }, 3 * GiB));
  assert.throws(() => quotaDecision({ used: 0, hard: 100 * GiB }, 0));
});

function harbor(readings: Array<HarborQuota | Error>): HarborClient {
  return { quota: async () => { const next = readings.shift()!; if (next instanceof Error) throw next; return next; } } as HarborClient;
}

test('the guard prunes once when short and fails clearly when that is not enough', async () => {
  const lines: string[] = [];
  let prunes = 0;
  const prune = async () => { prunes++; return { deleted: 12, failed: 0 }; };
  const log = (line: string) => lines.push(line);

  assert.equal((await guardQuota({ harbor: harbor([{ used: 50 * GiB, hard: 100 * GiB }]), requiredBytes: 3 * GiB, prune, log })).ok, true);
  assert.equal(prunes, 0, 'enough room: no pruning');

  assert.equal((await guardQuota({ harbor: harbor([{ used: 99 * GiB, hard: 100 * GiB }, { used: 80 * GiB, hard: 100 * GiB }]), requiredBytes: 3 * GiB, prune, log })).ok, true);
  assert.equal(prunes, 1);
  assert.ok(lines.includes('retention deleted=12 failed=0'));

  await assert.rejects(
    guardQuota({ harbor: harbor([{ used: 99 * GiB, hard: 100 * GiB }, { used: 98.5 * GiB, hard: 100 * GiB }]), requiredBytes: 3 * GiB, prune, log }),
    new RegExp(`^Error: ${QUOTA_INSUFFICIENT}: 1\\.50 GiB free \\(98\\.50 GiB used of 100\\.00 GiB\\), 3\\.00 GiB required\\.`),
  );
  assert.equal(prunes, 2, 'pruned once per guard, never in a loop');

  await assert.rejects(
    guardQuota({ harbor: harbor([{ used: 99 * GiB, hard: 100 * GiB }, { used: 99 * GiB, hard: 100 * GiB }]), requiredBytes: 3 * GiB, prune: async () => { throw new Error('Active pipelines are unknown; refusing to delete.'); }, log }),
    /Harbor quota is insufficient: .*; retention could not run: Active pipelines are unknown/,
  );
});

test('an unreadable quota summary does not block the push', async () => {
  const lines: string[] = [];
  const result = await guardQuota({ harbor: harbor([new Error('Harbor read project quota failed: HTTP 403')]), requiredBytes: 3 * GiB, prune: async () => { throw new Error('must not prune'); }, log: line => lines.push(line) });
  assert.equal(result.ok, true);
  assert.match(lines[0]!, /quota unavailable \(Harbor read project quota failed: HTTP 403\); not blocking the push/);
});

test('the retention schedule check accepts only an active daily apply schedule on main', () => {
  const good = { id: RETENTION_SCHEDULE_ID, active: true, ref: 'refs/heads/main', cron: '17 3 * * *', variables: [{ key: 'REGISTRY_RETENTION', value: 'apply' }] };
  assert.deepEqual(retentionScheduleProblems(good), []);
  assert.deepEqual(retentionScheduleProblems({ ...good, active: false }), ['schedule is not active']);
  assert.deepEqual(retentionScheduleProblems({ ...good, ref: 'feature' }), ['schedule runs feature, not main']);
  assert.deepEqual(retentionScheduleProblems({ ...good, cron: '*/5 * * * *' }), ['cron "*/5 * * * *" is not once a day']);
  assert.deepEqual(retentionScheduleProblems({ ...good, variables: [{ key: 'REGISTRY_RETENTION', value: 'dry-run' }] }), ['REGISTRY_RETENTION is "dry-run", not "apply"']);
  assert.deepEqual(retentionScheduleProblems({ ...good, variables: [] }), ['REGISTRY_RETENTION is unset, not "apply"']);
});

test('the quota CLI fails with a release-line error, before any Harbor call, when the branch names no line', async () => {
  const script = fileURLToPath(new URL('../ci/registry-quota.ts', import.meta.url));
  for (const env of [{}, { CI_COMMIT_BRANCH: 'feature' }, { CI_COMMIT_BRANCH: 'next', DESIGN_LOOM_LINE: 'legacy' }]) {
    await assert.rejects(
      promisify(execFile)(process.execPath, [script, '--require-gib', '3'], { env: { PATH: process.env.PATH, HARBOR_URL: 'http://127.0.0.1:9', ...env }, timeout: 10_000 }),
      (error: { code: number; stderr: string }) => error.code === 1 && error.stderr.includes(`ERROR: ${RELEASE_LINE_UNKNOWN}:`),
      JSON.stringify(env),
    );
  }
});
