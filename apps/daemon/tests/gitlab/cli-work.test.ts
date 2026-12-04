// F14e T-cli-a/b — `od project work|view|copy-page|history --line` against a
// stub daemon: `--json` equals the route body; `view` prints one raw URL for the
// team head; `copy-page` without `--yes` under `needsAcknowledgement` → exit 2
// and no second POST; with `--yes` → exit 0; human output passes the team-work
// vocabulary and carries no 40-hex token or ref.

import http from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import type { ProjectHistoryResponse, ProjectVersionId, ProjectVersionSummary, ProjectWorkResponse, TeamRef, WorkLine } from '@open-design/contracts';
import { runOdCli } from '../helpers/subprocess.js';

// scripts/guard.ts TEAM_WORK_VOCABULARY_RE (+ the raw-ref shape); "GitLab" is the one allowed product noun.
const TEAM_WORK_VOCABULARY_RE = /\b(?:sha|commit|branch|HEAD|revert|checkout|merge|rebase|push|pull|clone|MR|repo)\b/u;
const REF_RE = /\bod\/\d+-[a-z0-9._-]+\/[a-z0-9-]+/u;
const HEX40 = /[0-9a-f]{40}/u;

const T_HEAD = 'b'.repeat(40) as ProjectVersionId;
const A_HEAD = 'a'.repeat(40) as ProjectVersionId;
const M_HEAD = 'c'.repeat(40) as ProjectVersionId;
const summary = (versionId: ProjectVersionId, title: string, who: string, createdAt: number): ProjectVersionSummary => ({
  versionId, kind: 'run', title, createdAt, actor: { kind: 'user', displayName: who }, isCurrent: false,
  files: { added: 0, modified: 1, deleted: 0, renamed: 0, pages: ['index.html'], pagesTruncated: false }, contended: false, skipped: [],
});
const DAY = 86_400_000;
const NOW = Date.now();
const team: WorkLine = { ref: 'main' as TeamRef, kind: 'team', owner: null, title: 'main', slug: null, head: summary(T_HEAD, 'Publish hero', 'Mei', NOW - DAY), aheadOfTeam: 0, behindTeam: 0, isCurrent: false, publish: null, mergedInto: null, pagesUrl: null, presence: [] };
const mine: WorkLine = { ref: 'od/42-ada/main' as TeamRef, kind: 'mine', owner: { kind: 'user', displayName: 'Ada' }, title: 'Your work', slug: 'main', head: summary(A_HEAD, 'Hero', 'Ada', NOW - 60_000), aheadOfTeam: 3, behindTeam: 0, isCurrent: true, publish: null, mergedInto: null, pagesUrl: null, presence: [] };
const mei: WorkLine = { ref: 'od/12-mei/main' as TeamRef, kind: 'teammate', owner: { kind: 'user', displayName: 'Mei' }, title: 'main', slug: 'main', head: summary(M_HEAD, 'Pricing', 'Mei', NOW - 3 * DAY), aheadOfTeam: 2, behindTeam: 1, isCurrent: false, publish: { iid: 4, state: 'in-review', approvals: 0, required: 1, canMerge: false, webUrl: 'https://gitlab.example.test/g/p/-/merge_requests/4', updatedAt: NOW }, mergedInto: null, pagesUrl: null, presence: [{ memberId: 'm', displayName: 'Mei', avatarUrl: null, mode: 'editing', heartbeatAt: new Date(NOW).toISOString() }] };
const chen: WorkLine = { ...mei, ref: 'od/13-chen/main' as TeamRef, owner: { kind: 'user', displayName: 'Chen' }, head: summary('d'.repeat(40) as ProjectVersionId, 'Footer', 'Chen', NOW - 5 * DAY), publish: null, presence: [], mergedInto: { versionId: T_HEAD, at: NOW }, aheadOfTeam: 0, behindTeam: 0 };
const WORK: ProjectWorkResponse = { team, mine: [mine], teammates: [mei, chen], fetchedAt: NOW, throttled: false, presenceStale: false, sync: { state: 'pushed', lastPushVersionId: A_HEAD, ownHead: A_HEAD, pushFailures: 0, lastErrorCode: null } };
const HISTORY: ProjectHistoryResponse = { available: true, readOnly: true, remote: { provider: 'gitlab', defaultBranch: 'main', branch: 'od/42-ada/main' }, versions: [mei.head!], nextCursor: null, current: M_HEAD };

interface Captured { method: string; url: string; body: string }

async function startStub(): Promise<{ baseUrl: string; requests: Captured[]; close: () => Promise<void> }> {
  const requests: Captured[] = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const url = req.url ?? '';
      requests.push({ method: req.method ?? '', url, body: raw });
      res.setHeader('content-type', 'application/json');
      const send = (status: number, body: unknown) => { res.statusCode = status; res.end(JSON.stringify(body)); };
      if (url === '/api/projects/p1/work' && req.method === 'GET') return send(200, WORK);
      if (url.startsWith('/api/projects/p1/history?ref=')) return send(200, HISTORY);
      if (url.startsWith('/api/projects/p1/files/pricing.html/history?ref=')) return send(200, { path: 'pricing.html', versions: [{ ...mei.head!, change: 'modified', pathAtVersion: 'pricing.html' }], nextCursor: null });
      if (url === '/api/projects/p1/work/copy-page' && req.method === 'POST') {
        const body = JSON.parse(raw);
        if (body.fromRef !== mei.ref) return send(400, { error: { code: 'GITLAB_REF_INVALID', message: 'bad' } });
        if (body.acknowledgePresence !== true) return send(200, { needsAcknowledgement: true, presence: mei.presence });
        return send(200, { version: { ...summary('e'.repeat(40) as ProjectVersionId, 'copy from Mei\'s work', 'Ada', NOW), kind: 'revert', restoredFrom: { versionId: M_HEAD } }, copied: ['pricing.html'], skipped: [{ path: 'hero.svg', reason: 'identical' }] });
      }
      // F14e §4.3 update from team: p1 combines, p3 is already up to date, p4 has clashes.
      if (url === '/api/projects/p1/work/update' && req.method === 'POST') return send(200, { kind: 'combined', version: summary('e'.repeat(40) as ProjectVersionId, 'combine with team version', 'Ada', NOW), behindBefore: 2, aheadOfTeam: 4, materialized: ['index.html'], pushed: false });
      if (url === '/api/projects/p3/work/update' && req.method === 'POST') return send(200, { kind: 'up_to_date', aheadOfTeam: 0 });
      if (url === '/api/projects/p4/work/update' && req.method === 'POST') return send(409, { error: { code: 'WORK_UPDATE_HAS_CLASHES', message: 'some pages changed on both sides; resolve the clashes first', details: { clashes: ['index.html'] } } });
      if (url === '/api/projects/p2/work') return send(409, { error: { code: 'GITLAB_NOT_AVAILABLE_IN_LOCAL_MODE', message: 'GitLab projects need a multi-user daemon' } });
      send(404, { error: { code: 'PROJECT_NOT_FOUND', message: 'project not found' } });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('stub failed to bind');
  return { baseUrl: `http://127.0.0.1:${address.port}`, requests, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
}

/** A timeout or a CLI that never started throws with the elapsed time, budget and stream tails. */
async function runCli(args: string[]): Promise<{ stdout: string; stderr: string; code: number | null }> {
  const { stdout, stderr, code } = await runOdCli(args, { localBudgetMs: 60_000 });
  return { stdout, stderr, code };
}

describe('od project work|view|copy-page|history --line (T-cli)', { timeout: 120_000 }, () => {
  let stub: Awaited<ReturnType<typeof startStub>> | null = null;
  afterEach(async () => { await stub?.close(); stub = null; });

  it('T-cli-a: work --json equals the route body; view team prints one raw URL for the team head; copy-page needs --yes under needsAcknowledgement (exit 2), then succeeds', async () => {
    stub = await startStub();
    const json = await runCli(['project', 'work', 'p1', '--json', '--daemon-url', stub.baseUrl]);
    expect(json.code, json.stderr).toBe(0);
    expect(JSON.parse(json.stdout)).toEqual(WORK);
    const view = await runCli(['project', 'view', 'p1', 'team', '--daemon-url', stub.baseUrl]);
    expect(view.code, view.stderr).toBe(0);
    const urls = view.stdout.split('\n').filter((l) => l.startsWith('http'));
    expect(urls).toHaveLength(1);
    expect(urls[0]).toBe(`${stub.baseUrl}/api/projects/p1/history/${T_HEAD}/raw/index.html`);
    const viewJson = await runCli(['project', 'view', 'p1', '@mei', '--path', 'pricing.html', '--json', '--daemon-url', stub.baseUrl]);
    expect(viewJson.code).toBe(0);
    expect(JSON.parse(viewJson.stdout)).toMatchObject({ line: { ref: mei.ref }, rawUrl: `${stub.baseUrl}/api/projects/p1/history/${M_HEAD}/raw/pricing.html`, head: { versionId: M_HEAD } });
    // copy-page: first without --yes → exit 2, exactly one POST, then --yes → 0.
    const postsBefore = stub.requests.filter((r) => r.method === 'POST').length;
    const ask = await runCli(['project', 'copy-page', 'p1', '--from', '@mei', 'pricing.html', '--daemon-url', stub.baseUrl]);
    expect(ask.code).toBe(2);
    expect(ask.stdout).toContain('Mei is still working on');
    expect(ask.stdout).toContain('--yes');
    const posts = stub.requests.filter((r) => r.method === 'POST');
    expect(posts).toHaveLength(postsBefore + 1);
    expect(JSON.parse(posts.at(-1)!.body)).toEqual({ fromRef: mei.ref, paths: ['pricing.html'], expectedOwnHead: A_HEAD });
    const yes = await runCli(['project', 'copy-page', 'p1', '--from', '@mei', 'pricing.html', 'index.html', '--yes', '--daemon-url', stub.baseUrl]);
    expect(yes.code, yes.stderr).toBe(0);
    expect(JSON.parse(stub.requests.filter((r) => r.method === 'POST').at(-1)!.body)).toEqual({ fromRef: mei.ref, paths: ['pricing.html', 'index.html'], expectedOwnHead: A_HEAD, acknowledgePresence: true });
    expect(yes.stdout).toContain("1 page copied from Mei's work to your work.");
    expect(yes.stdout).toContain('skipped hero.svg (already the same)');
    // --json under needsAcknowledgement also exits 2 with the DTO.
    const askJson = await runCli(['project', 'copy-page', 'p1', '--from', '@mei', 'pricing.html', '--json', '--daemon-url', stub.baseUrl]);
    expect(askJson.code).toBe(2);
    expect(JSON.parse(askJson.stdout)).toMatchObject({ confirmed: false, needsAcknowledgement: true });
    // history --line resolves the ref through /work and sends ?ref=.
    const hist = await runCli(['project', 'history', 'p1', '--line', '@mei', '--daemon-url', stub.baseUrl]);
    expect(hist.code, hist.stderr).toBe(0);
    expect(stub.requests.some((r) => r.url === `/api/projects/p1/history?ref=${encodeURIComponent(mei.ref)}`)).toBe(true);
    expect(hist.stdout).toContain("Mei's work");
    // history --path --line: the page's history on that line (the route honours ?ref=).
    const page = await runCli(['project', 'history', 'p1', '--path', 'pricing.html', '--line', '@mei', '--daemon-url', stub.baseUrl]);
    expect(page.code, page.stderr).toBe(0);
    expect(stub.requests.some((r) => r.url === `/api/projects/p1/files/pricing.html/history?ref=${encodeURIComponent(mei.ref)}`)).toBe(true);
    expect(page.stdout).toContain("pricing.html · Mei's work (read-only)");
    expect(page.stdout).toContain(M_HEAD);
    // Unknown teammate → exit 6; single-user → exit 6.
    const nobody = await runCli(['project', 'view', 'p1', '@nobody', '--daemon-url', stub.baseUrl]);
    expect(nobody.code).toBe(6);
    const local = await runCli(['project', 'work', 'p2', '--daemon-url', stub.baseUrl]);
    expect(local.code).toBe(6);
  });

  it('T-cli-b: human output of work, view, copy-page and history --line passes the vocabulary check and carries no ref; only history rows carry version ids', async () => {
    stub = await startStub();
    const outputs: string[] = [];
    const work = await runCli(['project', 'work', 'p1', '--daemon-url', stub.baseUrl]);
    expect(work.code).toBe(0);
    outputs.push(work.stdout);
    expect(work.stdout).toContain('Team version · updated');
    expect(work.stdout).toContain('by Mei');
    expect(work.stdout).toContain('Your work · current · 3 versions not yet published');
    expect(work.stdout).toContain("Mei's work · updated");
    expect(work.stdout).toContain('in review · 0 of 1 approvals');
    expect(work.stdout).toContain('Mei is editing now');
    expect(work.stdout).toContain("Chen's work · published");
    const view = await runCli(['project', 'view', 'p1', 'team', '--daemon-url', stub.baseUrl]);
    outputs.push(view.stdout.split('\n').filter((l) => !l.startsWith('http')).join('\n'));
    const ask = await runCli(['project', 'copy-page', 'p1', '--from', '@mei', 'pricing.html', '--daemon-url', stub.baseUrl]);
    outputs.push(ask.stdout);
    const yes = await runCli(['project', 'copy-page', 'p1', '--from', '@mei', 'pricing.html', '--yes', '--daemon-url', stub.baseUrl]);
    outputs.push(yes.stdout);
    const hist = await runCli(['project', 'history', 'p1', '--line', '@mei', '--daemon-url', stub.baseUrl]);
    // History rows end with the version id (the handle show/compare/restore take); nothing else is a 40-hex token.
    expect(hist.stdout).toContain(M_HEAD);
    outputs.push(hist.stdout.replaceAll(M_HEAD, '<version>'));
    for (const out of outputs) {
      expect(out.replace(/GitLab/gu, ''), out).not.toMatch(TEAM_WORK_VOCABULARY_RE);
      expect(out, out).not.toMatch(HEX40);
      expect(out, out).not.toMatch(REF_RE);
    }
  });

  it('T-cli-c: update-from-team posts /work/update; --json equals the route body; clashes exit 6 and point at the resolver; human output passes the vocabulary check', async () => {
    stub = await startStub();
    const json = await runCli(['project', 'update-from-team', 'p1', '--json', '--daemon-url', stub.baseUrl]);
    expect(json.code, json.stderr).toBe(0);
    expect(JSON.parse(json.stdout)).toMatchObject({ kind: 'combined', behindBefore: 2, pushed: false });
    const post = stub.requests.filter((r) => r.method === 'POST' && r.url === '/api/projects/p1/work/update');
    expect(post).toHaveLength(1);
    expect(JSON.parse(post[0]!.body)).toEqual({});
    const human = await runCli(['project', 'update-from-team', 'p1', '--daemon-url', stub.baseUrl]);
    expect(human.code, human.stderr).toBe(0);
    expect(human.stdout).toContain('Your work now includes 2 team versions');
    expect(human.stdout).toContain('will be saved to the team space with your next change');
    const same = await runCli(['project', 'update-from-team', 'p3', '--daemon-url', stub.baseUrl]);
    expect(same.code).toBe(0);
    expect(same.stdout).toContain('Your work already has everything from the team version.');
    const clash = await runCli(['project', 'update-from-team', 'p4', '--daemon-url', stub.baseUrl]);
    expect(clash.code).toBe(6);
    expect(clash.stderr).toContain('index.html');
    expect(clash.stderr).toContain('od project resolve p4 status');
    for (const out of [human.stdout, same.stdout, clash.stderr]) {
      expect(out.replace(/GitLab/gu, ''), out).not.toMatch(TEAM_WORK_VOCABULARY_RE);
      expect(out, out).not.toMatch(HEX40);
      expect(out, out).not.toMatch(REF_RE);
    }
  });
});
