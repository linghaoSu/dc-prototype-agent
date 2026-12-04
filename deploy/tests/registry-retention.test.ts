import assert from 'node:assert/strict';
import { chmod, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { once } from 'node:events';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { harborClient, type HarborArtifact } from '../ci/harbor.ts';
import { activePipelineTags, allowedRepositoriesFor, lineFromEnv, lineRepositories, lineRetentionKeep, minAgeFor, pipelineStatusLookup, protectionCutoff, runRetention, selectRetention, workspaceImageVerdict, type PipelineStatusLookup } from '../ci/registry-retention.ts';
import { cleanupPipelineWorkspace, sweepFinishedWorkspaceImages } from '../ci/workspace-image-cleanup.ts';
import { warmBrowser } from '../ci/warm-browser.ts';

const digest = (n: number) => `sha256:${n.toString(16).padStart(64, '0')}`;
const day = (n: number) => new Date(Date.UTC(2026, 9, n)).toISOString();
function artifact(n: number, pushedDay: number, tags: string[], extra: Partial<HarborArtifact> = {}): HarborArtifact {
  return { digest: digest(n), type: 'IMAGE', push_time: day(pushedDay), size: 1024 ** 3, tags: tags.map(name => ({ name })), ...extra };
}
const now = new Date(Date.UTC(2026, 9, 29));

test('selection keeps the newest N and deletes the rest of the history', () => {
  const artifacts = Array.from({ length: 12 }, (_, i) => artifact(i + 1, i + 1, [`${'a'.repeat(39)}${i.toString(16)}`]));
  const decisions = selectRetention(artifacts, { keep: 8, pinnedDigests: new Set(), protectAfter: new Date(day(28)), activeTags: new Set() });
  assert.deepEqual(decisions.filter(d => d.keep).map(d => d.digest), [12, 11, 10, 9, 8, 7, 6, 5].map(digest));
  assert.deepEqual(decisions.filter(d => !d.keep).map(d => d.digest), [4, 3, 2, 1].map(digest));
  assert.throws(() => selectRetention(artifacts, { keep: 0, pinnedDigests: new Set(), protectAfter: now, activeTags: new Set() }));
});

test('selection never deletes pinned digests, cache or latest tags, active or recent pipeline artifacts', () => {
  const artifacts = [
    artifact(1, 1, ['buildcache']),
    artifact(2, 2, ['old-pinned']),
    artifact(3, 3, ['latest']),
    artifact(4, 4, ['pipeline-77']),
    artifact(5, 5, ['c'.repeat(40)]),
    artifact(6, 6, ['plain']),
    artifact(7, 20, ['recent']),
    artifact(8, 7, ['cache-index'], { type: 'UNKNOWN' }),
    { ...artifact(9, 8, ['bad-time']), push_time: 'not a time' },
    artifact(10, 9, []),
  ];
  const decisions = selectRetention(artifacts, {
    keep: 1,
    pinnedDigests: new Set([digest(2)]),
    protectAfter: new Date(day(15)),
    activeTags: activePipelineTags([{ id: 77, sha: 'c'.repeat(40), created_at: day(15) }]),
  });
  const byDigest = new Map(decisions.map(d => [d.digest, d]));
  for (const n of [1, 2, 3, 4, 5, 7, 8, 9]) assert.equal(byDigest.get(digest(n))!.keep, true, `artifact ${n}: ${byDigest.get(digest(n))!.reason}`);
  assert.match(byDigest.get(digest(1))!.reason, /buildcache/);
  assert.match(byDigest.get(digest(2))!.reason, /pinned/);
  assert.match(byDigest.get(digest(4))!.reason, /active pipeline/);
  assert.match(byDigest.get(digest(7))!.reason, /newer than/);
  // The newest ranked artifact is the recent one, so neither old plain artifact fits in keep=1.
  assert.equal(byDigest.get(digest(6))!.keep, false);
  assert.equal(byDigest.get(digest(10))!.keep, false);
});

test('a deployed release survives any number of newer pushes on its line, and each line ranks on its own', () => {
  // Twelve newer next pushes after the deployed one; keep=8 would otherwise age it out.
  const nextLine = [artifact(1, 1, ['d'.repeat(40), 'deployed-next']), artifact(2, 1, ['e'.repeat(40), 'deployed-next-previous']), ...Array.from({ length: 12 }, (_, i) => artifact(i + 3, i + 2, [`${'f'.repeat(39)}${i.toString(16)}`]))];
  const decisions = selectRetention(nextLine, { keep: 8, pinnedDigests: new Set(), protectAfter: new Date(day(28)), activeTags: new Set() });
  const byDigest = new Map(decisions.map(d => [d.digest, d]));
  assert.match(byDigest.get(digest(1))!.reason, /always-kept tag deployed-next$/);
  assert.match(byDigest.get(digest(2))!.reason, /always-kept tag deployed-next-previous/);
  assert.equal(decisions.filter(d => !d.keep).length, 4);
  // Each line prunes only its own release repositories (plus the shared, pipeline-keyed workspace images).
  assert.deepEqual(lineRepositories('legacy'), ['design-loom-agent', 'design-loom-daemon', 'design-loom-hub', 'design-loom-ci-workspace']);
  assert.deepEqual(lineRepositories('next'), ['design-loom-next-agent', 'design-loom-next-daemon', 'design-loom-next-hub', 'design-loom-ci-workspace']);
  // `deployment` or `undeployed` are not the operator's marker.
  const lookalikes = selectRetention([artifact(30, 1, ['undeployed']), artifact(31, 1, ['deploymentx'])], { keep: 1, pinnedDigests: new Set(), protectAfter: new Date(day(28)), activeTags: new Set() });
  assert.equal(lookalikes.filter(d => d.keep).length, 1);
});

test('a next pipeline never names, lists or deletes a legacy release repository, whatever its variables say', async () => {
  for (const role of ['agent', 'daemon', 'hub']) {
    assert.ok(!lineRepositories('next').includes(`design-loom-${role}`), role);
    assert.ok(!allowedRepositoriesFor('next').has(`design-loom-${role}`), role);
    assert.ok(!allowedRepositoriesFor('legacy').has(`design-loom-next-${role}`), role);
  }
  // The line follows the branch; a DESIGN_LOOM_LINE override that disagrees stops the job.
  assert.equal(lineFromEnv({ CI_COMMIT_BRANCH: 'next', DESIGN_LOOM_LINE: 'next' }), 'next');
  assert.equal(lineFromEnv({ CI_COMMIT_BRANCH: 'main' }), 'legacy');
  assert.throws(() => lineFromEnv({ CI_COMMIT_BRANCH: 'next', DESIGN_LOOM_LINE: 'legacy' }), /does not match branch next/);
  assert.throws(() => lineFromEnv({ CI_COMMIT_BRANCH: 'feature' }), /No release line/);
  assert.throws(() => lineFromEnv({}), /No release line/);
  assert.deepEqual(lineRetentionKeep, { legacy: 8, next: 4 });

  // Against a fake Harbor: the next run touches only next repositories and the shared workspace repository.
  const harbor = await fakeHarbor((request, response) => {
    if (request.method === 'GET' && request.url!.includes('/summary')) return json(response, 200, { quota: { used: { storage: 1 }, hard: { storage: 2 } } });
    if (request.method === 'GET') return json(response, 200, request.url!.includes('page=1') ? [artifact(1, 1, ['old']), artifact(2, 2, ['newer'])] : []);
    json(response, 200, {});
  });
  try {
    await runRetention({ harbor: harbor.client, line: 'next', repositories: lineRepositories('next'), keep: 1, minAgeHours: 24, apply: true, pinnedDigests: new Set(), active: [], now, log: () => {}, pipelineStatus: async () => ({ state: 'unknown', reason: 'test' }) });
    const touched = new Set(harbor.requests.map(r => /\/repositories\/([^/]+)\//.exec(r.url!)?.[1]).filter(Boolean));
    assert.deepEqual([...touched].sort(), ['design-loom-ci-workspace', 'design-loom-next-agent', 'design-loom-next-daemon', 'design-loom-next-hub']);
    // Asking a next run for a legacy repository (e.g. a --repo override) is refused before any request.
    const before = harbor.requests.length;
    for (const role of ['agent', 'daemon', 'hub']) {
      await assert.rejects(runRetention({ harbor: harbor.client, line: 'next', repositories: [`design-loom-${role}`], keep: 1, minAgeHours: 24, apply: true, pinnedDigests: new Set(), active: [], now, log: () => {} }), /not a CI-owned repository of the next release line/);
    }
    assert.equal(harbor.requests.length, before);
  } finally { await harbor.close(); }
});

test('the protection cutoff is the older of the minimum age and the oldest active pipeline', () => {
  assert.equal(protectionCutoff([], now, 24).toISOString(), day(28));
  assert.equal(protectionCutoff([{ id: 1, sha: 'a'.repeat(40), created_at: day(20) }, { id: 2, sha: 'b'.repeat(40), created_at: day(27) }], now, 24).toISOString(), day(20));
  assert.throws(() => protectionCutoff([{ id: 3, sha: 'a'.repeat(40), created_at: '' }], now, 24));
});

type Route = (request: IncomingMessage, response: ServerResponse) => void;
async function fakeHarbor(route: Route) {
  const requests: Array<{ method: string; url: string; authorization: string }> = [];
  const server = createServer((request, response) => {
    requests.push({ method: request.method!, url: request.url!, authorization: String(request.headers.authorization) });
    route(request, response);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const client = harborClient({ url: `http://127.0.0.1:${address.port}`, project: 'frontend-ci', user: 'robot$ci', password: 'fixture-secret' });
  return {
    client, requests,
    close: () => new Promise<void>((resolve, reject) => { server.closeAllConnections(); server.close(error => error ? reject(error) : resolve()); }),
  };
}
const json = (response: ServerResponse, status: number, body: unknown) => response.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
const workspacePath = '/api/v2.0/projects/frontend-ci/repositories/design-loom-ci-workspace/artifacts';

test('workspace cleanup deletes this pipeline artifact and tolerates one already gone', async () => {
  let state: 'present' | 'gone' | 'shared' | 'denied' = 'present';
  const harbor = await fakeHarbor((request, response) => {
    if (request.method === 'GET') {
      if (state === 'gone') return json(response, 404, { errors: [{ message: 'fixture-secret' }] });
      if (state === 'denied') return json(response, 403, { errors: [{ message: 'fixture-secret' }] });
      return json(response, 200, artifact(5, 1, state === 'shared' ? ['pipeline-42', 'pipeline-43'] : ['pipeline-42']));
    }
    json(response, request.method === 'DELETE' ? 200 : 405, {});
  });
  try {
    assert.match(await cleanupPipelineWorkspace(harbor.client, '42'), /deleted design-loom-ci-workspace:pipeline-42/);
    assert.deepEqual(harbor.requests.map(r => `${r.method} ${r.url}`), [
      `GET ${workspacePath}/pipeline-42?with_tag=true`,
      `DELETE ${workspacePath}/${digest(5)}`,
    ]);
    assert.ok(harbor.requests.every(r => r.authorization === `Basic ${Buffer.from('robot$ci:fixture-secret').toString('base64')}`));
    harbor.requests.length = 0;
    state = 'shared';
    assert.match(await cleanupPipelineWorkspace(harbor.client, '42'), /untagged/);
    assert.deepEqual(harbor.requests.map(r => `${r.method} ${r.url}`).at(-1), `DELETE ${workspacePath}/${digest(5)}/tags/pipeline-42`);
    state = 'gone';
    assert.match(await cleanupPipelineWorkspace(harbor.client, '42'), /already gone/);
    state = 'denied';
    await assert.rejects(cleanupPipelineWorkspace(harbor.client, '42'), error => {
      assert.match((error as Error).message, /HTTP 403/);
      assert.doesNotMatch((error as Error).message, /fixture-secret/);
      return true;
    });
    await assert.rejects(cleanupPipelineWorkspace(harbor.client, ''), /Invalid CI_PIPELINE_ID/);
  } finally { await harbor.close(); }
});

test('retention dry run deletes nothing, apply deletes only candidates, and unknown pipelines block apply', async () => {
  const listing = [artifact(1, 1, ['old']), artifact(2, 2, ['newer']), artifact(3, 3, ['buildcache'])];
  const harbor = await fakeHarbor((request, response) => {
    if (request.method === 'GET' && request.url!.includes('/summary')) return json(response, 200, { quota: { used: { storage: 99 * 1024 ** 3 }, hard: { storage: 100 * 1024 ** 3 } } });
    if (request.method === 'GET') return json(response, 200, request.url!.includes('page=1') ? listing : []);
    json(response, 200, {});
  });
  try {
    const lines: string[] = [];
    const base = { harbor: harbor.client, line: 'legacy' as const, repositories: ['design-loom-agent'], keep: 1, minAgeHours: 24, pinnedDigests: new Set<string>(), now, log: (line: string) => lines.push(line) };
    const dry = await runRetention({ ...base, apply: false, active: [] });
    assert.deepEqual(dry, { deleted: 0, failed: 0, candidates: 1 });
    assert.ok(!harbor.requests.some(r => r.method === 'DELETE'));
    assert.ok(lines.some(line => line.includes(`would delete ${digest(1)}`)));
    assert.ok(lines.some(line => /quota before: 99\.00 GiB used of 100\.00 GiB/.test(line)));
    const applied = await runRetention({ ...base, apply: true, active: [] });
    assert.deepEqual(applied, { deleted: 1, failed: 0, candidates: 1 });
    assert.deepEqual(harbor.requests.filter(r => r.method === 'DELETE').map(r => r.url), [`/api/v2.0/projects/frontend-ci/repositories/design-loom-agent/artifacts/${digest(1)}`]);
    await assert.rejects(runRetention({ ...base, apply: true, active: null }), /refusing to delete/);
    await assert.rejects(runRetention({ ...base, apply: false, active: [], repositories: ['design-loom-ci-node-validate'] }), /Refusing to prune/);
    for (const line of ['legacy', 'next'] as const) assert.ok(![...allowedRepositoriesFor(line)].some(name => /ci-node|ci-docker|ci-buildkit/.test(name)), line);
  } finally { await harbor.close(); }
});

test('browser warm-up reports readiness, stops the browser and never throws', { skip: process.platform === 'win32' }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'design-loom-warmup-test-'));
  try {
    const ready = join(dir, 'ready');
    await writeFile(ready, '#!/bin/sh\necho "DevTools listening on ws://127.0.0.1:1/devtools/browser/x" >&2\nexec sleep 30\n');
    const broken = join(dir, 'broken');
    await writeFile(broken, '#!/bin/sh\nexit 3\n');
    await chmod(ready, 0o755); await chmod(broken, 0o755);
    const before = await readdir(tmpdir());
    assert.match(await warmBrowser(ready), /ready in/);
    assert.match(await warmBrowser(broken), /did not reach CDP/);
    assert.match(await warmBrowser(join(dir, 'missing')), /did not reach CDP/);
    assert.match(await warmBrowser(undefined), /skipped/);
    const leftover = (await readdir(tmpdir())).filter(name => name.startsWith('design-loom-browser-warmup-') && !before.includes(name));
    assert.deepEqual(leftover, []);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('failed pipelines keep their workspace image through the 48 hour retry window', async () => {
  assert.equal(minAgeFor('design-loom-ci-workspace', 24), 48);
  assert.equal(minAgeFor('design-loom-ci-workspace', 72), 72);
  assert.equal(minAgeFor('design-loom-agent', 24), 24);
  const hour = 3_600_000;
  const listing = [
    { ...artifact(1, 1, ['pipeline-10']), push_time: new Date(now.getTime() - 36 * hour).toISOString() },
    { ...artifact(2, 1, ['pipeline-9']), push_time: new Date(now.getTime() - 60 * hour).toISOString() },
  ];
  const harbor = await fakeHarbor((request, response) => {
    if (request.method === 'GET' && request.url!.includes('/summary')) return json(response, 200, { quota: { used: { storage: 1 }, hard: { storage: 2 } } });
    if (request.method === 'GET') return json(response, 200, request.url!.includes('page=1') ? listing : []);
    json(response, 200, {});
  });
  try {
    const lines: string[] = [];
    // Each image follows its pipeline: 10 failed 36 h ago (inside the retry window), 9 failed 60 h ago.
    const statuses: Record<number, PipelineStatusLookup> = {
      10: { state: 'found', status: 'failed', finishedAt: new Date(now.getTime() - 36 * hour).toISOString() },
      9: { state: 'found', status: 'failed', finishedAt: new Date(now.getTime() - 60 * hour).toISOString() },
    };
    const result = await runRetention({ harbor: harbor.client, line: 'legacy', repositories: ['design-loom-ci-workspace'], keep: 1, minAgeHours: 24, apply: false, pinnedDigests: new Set(), active: [], now, log: line => lines.push(line), pipelineStatus: async id => statuses[id]! });
    assert.equal(result.candidates, 1);
    assert.ok(lines.some(line => line.includes(`would delete ${digest(2)}`)));
    assert.ok(lines.some(line => line.includes(`keep   ${digest(1)}`)));
  } finally { await harbor.close(); }
});

const hourMs = 3_600_000;
const ago = (hours: number) => new Date(now.getTime() - hours * hourMs).toISOString();

test('a workspace image follows its pipeline: running and recently failed stay, finished goes', () => {
  const found = (status: string, finishedHoursAgo: number | null = 1): PipelineStatusLookup => ({ state: 'found', status, finishedAt: finishedHoursAgo === null ? null : ago(finishedHoursAgo) });
  for (const status of ['created', 'waiting_for_resource', 'preparing', 'pending', 'running', 'scheduled', 'manual']) {
    assert.equal(workspaceImageVerdict(found(status, null), now).keep, true, status);
  }
  assert.equal(workspaceImageVerdict(found('failed', 47.9), now).keep, true);
  assert.equal(workspaceImageVerdict(found('failed', 48.1), now).keep, false);
  assert.equal(workspaceImageVerdict(found('failed', null), now).keep, true, 'an unknown finish time is not old enough');
  for (const status of ['canceled', 'skipped', 'success']) assert.equal(workspaceImageVerdict(found(status, 0.1), now).keep, false, status);
  assert.equal(workspaceImageVerdict({ state: 'missing' }, now).keep, false);
  assert.equal(workspaceImageVerdict({ state: 'unknown', reason: 'HTTP 403' }, now).keep, true);
  assert.equal(workspaceImageVerdict(found('some_new_status'), now).keep, true);
});

test('retention drops a canceled pipeline\'s fresh workspace image but never a running one', async () => {
  const listing = [
    { ...artifact(21, 1, ['pipeline-21']), push_time: ago(1) },
    { ...artifact(22, 1, ['pipeline-22']), push_time: ago(1) },
    { ...artifact(23, 1, ['buildcache']), push_time: ago(100) },
  ];
  const harbor = await fakeHarbor((request, response) => {
    if (request.method === 'GET' && request.url!.includes('/summary')) return json(response, 200, { quota: { used: { storage: 1 }, hard: { storage: 2 } } });
    if (request.method === 'GET') return json(response, 200, request.url!.includes('page=1') ? listing : []);
    json(response, 200, {});
  });
  try {
    const statuses: Record<number, PipelineStatusLookup> = { 21: { state: 'found', status: 'canceled', finishedAt: ago(0.5) }, 22: { state: 'found', status: 'running', finishedAt: null } };
    const result = await runRetention({ harbor: harbor.client, line: 'legacy', repositories: ['design-loom-ci-workspace'], keep: 8, minAgeHours: 24, apply: true, pinnedDigests: new Set(), active: [], now, log: () => {}, pipelineStatus: async id => statuses[id]! });
    assert.deepEqual(result, { deleted: 1, failed: 0, candidates: 1 });
    assert.deepEqual(harbor.requests.filter(r => r.method === 'DELETE').map(r => r.url), [`${workspacePath}/${digest(21)}`]);
  } finally { await harbor.close(); }
});

test('cleanup sweeps images of canceled and finished pipelines, keeping running, retryable, unknown and its own', async () => {
  const listing = [
    artifact(31, 1, ['pipeline-31']), artifact(32, 1, ['pipeline-32']), artifact(33, 1, ['pipeline-33']),
    artifact(34, 1, ['pipeline-34']), artifact(35, 1, ['pipeline-35']), artifact(36, 1, ['pipeline-36', 'pipeline-37']),
    artifact(38, 1, []),
  ];
  const harbor = await fakeHarbor((request, response) => {
    if (request.method === 'GET') return json(response, 200, request.url!.includes('page=1') ? listing : []);
    json(response, 200, {});
  });
  try {
    const statuses: Record<number, PipelineStatusLookup> = {
      31: { state: 'found', status: 'canceled', finishedAt: ago(0.2) },
      32: { state: 'found', status: 'running', finishedAt: null },
      33: { state: 'found', status: 'failed', finishedAt: ago(2) },
      34: { state: 'unknown', reason: 'HTTP 403' },
      36: { state: 'found', status: 'success', finishedAt: ago(1) },
      37: { state: 'found', status: 'pending', finishedAt: null },
    };
    const lines = await sweepFinishedWorkspaceImages(harbor.client, async id => statuses[id] ?? { state: 'missing' }, '35', now);
    assert.deepEqual(harbor.requests.filter(r => r.method === 'DELETE').map(r => r.url), [`${workspacePath}/${digest(31)}`]);
    assert.ok(lines.some(line => line.startsWith(`deleted ${digest(31)}`) && line.includes('canceled')));
    assert.ok(lines.some(line => line.startsWith(`keep ${digest(36)}`) && line.includes('pipeline 37')), 'an image still tagged for a pending pipeline stays');
    assert.ok(!lines.some(line => line.includes(digest(35))), 'the own pipeline is handled by cleanupPipelineWorkspace, not the sweep');
  } finally { await harbor.close(); }
});

test('the pipeline status lookup reads GitLab once per id and never turns a failure into a deletion', async () => {
  const calls: string[] = [];
  const fetchImpl = (async (url: string | URL, init?: RequestInit) => {
    calls.push(String(url));
    assert.equal((init?.headers as Record<string, string>)['JOB-TOKEN'], 'job-token');
    const id = String(url).split('/').at(-1);
    if (id === '1') return new Response(JSON.stringify({ status: 'canceled', finished_at: '2026-10-28T00:00:00Z' }), { status: 200 });
    if (id === '2') return new Response('{}', { status: 404 });
    if (id === '3') return new Response('fixture-secret', { status: 500 });
    throw new Error('offline');
  }) as typeof fetch;
  const lookup = pipelineStatusLookup({ CI_API_V4_URL: 'https://gitlab.test/api/v4', CI_PROJECT_ID: '3533', CI_JOB_TOKEN: 'job-token' }, fetchImpl);
  assert.deepEqual(await lookup(1), { state: 'found', status: 'canceled', finishedAt: '2026-10-28T00:00:00Z' });
  assert.deepEqual(await lookup(1), { state: 'found', status: 'canceled', finishedAt: '2026-10-28T00:00:00Z' });
  assert.deepEqual(await lookup(2), { state: 'missing' });
  assert.deepEqual(await lookup(3), { state: 'unknown', reason: 'HTTP 500' });
  assert.deepEqual(await lookup(4), { state: 'unknown', reason: 'network error' });
  assert.deepEqual(calls, ['https://gitlab.test/api/v4/projects/3533/pipelines/1', 'https://gitlab.test/api/v4/projects/3533/pipelines/2', 'https://gitlab.test/api/v4/projects/3533/pipelines/3', 'https://gitlab.test/api/v4/projects/3533/pipelines/4']);
  assert.deepEqual(await pipelineStatusLookup({}, fetchImpl)(1), { state: 'unknown', reason: 'missing CI_API_V4_URL or CI_PROJECT_ID' });
});
