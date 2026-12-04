// F14f T-cli-rv — `od project review list|show`, `approve|unapprove|request-changes|merge`
// against a stub daemon: `--json` echoes the route body; human output passes the
// team-work vocabulary and never prints a 40-hex id or a ref; `merge` without
// `--yes` on a non-TTY prints the plan, exits 2 and posts nothing; `approve` as
// the author exits 6 with the sentence; `merge --yes` on a non-TTY needs
// `--expect-head` (the version reviewed) and sends it as `expectedLineHead`.

import http from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { reviewChangeLayout, type ProjectReview, type ProjectReviewList, type ProjectVersionId } from '@open-design/contracts';
import { runOdCli } from '../helpers/subprocess.js';

const TEAM_WORK_VOCABULARY_RE = /\b(?:sha|commit|branch|HEAD|revert|checkout|merge|rebase|push|pull|clone|MR|repo)\b/u;
const REF_RE = /\bod\/\d+-[a-z0-9._-]+\/[a-z0-9-]+/u;
const HEX40 = /[0-9a-f]{40}/u;

const BASE = 'b'.repeat(40) as ProjectVersionId;
const LINE = 'c'.repeat(40) as ProjectVersionId;
const TEAM = 'd'.repeat(40) as ProjectVersionId;
const NOW = Date.now();
const mei = { gitlabId: 12, username: 'mei', displayName: 'Mei', approvedAt: null, staleApproval: false };
const chen = { gitlabId: 13, username: 'chen', displayName: 'Chen', approvedAt: new Date(NOW).toISOString(), staleApproval: false };

const REVIEW: ProjectReview = {
  iid: 12, state: 'opened', title: 'Pricing & new hero', note: '',
  author: { kind: 'user', displayName: 'Mei', gitlabId: 12 },
  line: { title: "Mei's work", slug: 'main' },
  mergeBase: BASE, lineHead: LINE, teamHead: TEAM,
  changes: [
    { path: 'pricing.html', status: 'A', kind: 'page', compare: { from: null, to: LINE } },
    { path: 'index.html', status: 'M', kind: 'page', compare: { from: BASE, to: LINE } },
    { path: 'old-hero.svg', status: 'D', kind: 'asset', compare: { from: BASE, to: null } },
  ],
  approvals: { required: 1, policy: 'requires_approval', approvedBy: [], count: 0, self: false, author: false },
  requestedChanges: [],
  conflicts: { blocked: false, paths: [] },
  canApprove: true, canUnapprove: false, canMerge: false, mergeBlockedBy: 'approvals',
  webUrl: 'https://gitlab.example.test/g/p/-/merge_requests/12', pagesUrl: null, updatedAt: NOW - 7_200_000,
};
const APPROVED: ProjectReview = { ...REVIEW, approvals: { ...REVIEW.approvals, approvedBy: [chen], count: 1, self: true }, canApprove: false, canUnapprove: true, canMerge: true, mergeBlockedBy: null };
const MERGED: ProjectReview = { ...APPROVED, state: 'merged', canMerge: false, canUnapprove: false, mergeBlockedBy: 'merged', changes: [] };
// B18: the 2026-10-28 live review — 3 pages added with 11 shared files; the route carries `layout`.
const LIVE_PAGES = ['cart.html', 'index.html', 'pricing.html'];
const liveAdded = (path: string, kind: ProjectReview['changes'][number]['kind'], affectsPages?: string[]): ProjectReview['changes'][number] => ({ path, status: 'A', kind, compare: { from: null, to: LINE }, ...(affectsPages ? { affectsPages } : {}) });
const LIVE_CHANGES: ProjectReview['changes'] = [
  liveAdded('assets/fonts/inter.otf', 'asset', LIVE_PAGES), liveAdded('assets/fonts/inter.svg', 'asset'), liveAdded('assets/logo/logo.svg', 'asset', LIVE_PAGES),
  liveAdded('cart.html', 'page'), liveAdded('cloud-host.css', 'code', LIVE_PAGES), liveAdded('cloud-host.js', 'code', LIVE_PAGES), liveAdded('icons.css', 'code', LIVE_PAGES),
  liveAdded('index.html', 'page'), liveAdded('interactions.css', 'code', LIVE_PAGES), liveAdded('interactions.js', 'code', LIVE_PAGES), liveAdded('od-flow/flow.json', 'code'),
  liveAdded('preview/app-shell.css', 'code', LIVE_PAGES), liveAdded('pricing.html', 'page'), liveAdded('tokens.css', 'code', LIVE_PAGES),
];
const LIVE: ProjectReview = { ...REVIEW, iid: 14, changes: LIVE_CHANGES, layout: reviewChangeLayout(LIVE_CHANGES) };
const LIST: ProjectReviewList = { reviews: [{ iid: 12, state: 'opened', title: REVIEW.title, author: REVIEW.author, line: REVIEW.line, approvals: REVIEW.approvals, updatedAt: REVIEW.updatedAt, webUrl: REVIEW.webUrl }] };

interface Captured { method: string; url: string; body: string }

async function startStub(): Promise<{ baseUrl: string; requests: Captured[]; close: () => Promise<void> }> {
  const requests: Captured[] = [];
  let approved = false;
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const url = req.url ?? '';
      requests.push({ method: req.method ?? '', url, body: raw });
      res.setHeader('content-type', 'application/json');
      const send = (status: number, body: unknown) => { res.statusCode = status; res.end(JSON.stringify(body)); };
      if (url === '/api/projects/p1/reviews' && req.method === 'GET') return send(200, LIST);
      if (url === '/api/projects/p1/reviews/12' && req.method === 'GET') return send(200, approved ? APPROVED : REVIEW);
      if (url === '/api/projects/p1/reviews/12/approve' && req.method === 'POST') { approved = true; return send(200, APPROVED); }
      if (url === '/api/projects/p1/reviews/12/unapprove' && req.method === 'POST') { approved = false; return send(200, REVIEW); }
      if (url === '/api/projects/p1/reviews/12/request-changes' && req.method === 'POST') {
        const body = JSON.parse(raw);
        return send(200, { ...REVIEW, requestedChanges: [{ by: chen, note: body.note, at: new Date(NOW).toISOString() }] });
      }
      if (url === '/api/projects/p1/reviews/12/merge' && req.method === 'POST') {
        const body = JSON.parse(raw);
        if (body.expectedLineHead !== LINE) return send(409, { error: { code: 'GITLAB_MERGE_BLOCKED', message: "Mei's work moved since you opened this; refresh to review the latest", details: { reason: 'moved' } } });
        if (!approved) return send(409, { error: { code: 'PUBLISH_APPROVALS_REQUIRED', message: 'this team needs approval before the team version changes', details: { required: 1, current: 0 } } });
        return send(200, MERGED);
      }
      if (url === '/api/projects/p1/reviews/14' && req.method === 'GET') return send(200, LIVE);
      if (url === '/api/projects/p1/reviews/13/approve' && req.method === 'POST') return send(403, { error: { code: 'REVIEW_SELF_APPROVAL', message: 'someone else needs to approve your work' } });
      if (url === '/api/projects/p2/reviews') return send(409, { error: { code: 'GITLAB_NOT_AVAILABLE_IN_LOCAL_MODE', message: 'GitLab projects need a multi-user daemon' } });
      send(404, { error: { code: 'PROJECT_NOT_FOUND', message: 'project not found' } });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('stub failed to bind');
  return { baseUrl: `http://127.0.0.1:${address.port}`, requests, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
}

/** A timeout or a CLI that never started throws with the elapsed time, budget and stream tails. */
async function runCli(args: string[], stdin?: string): Promise<{ stdout: string; stderr: string; code: number | null }> {
  const { stdout, stderr, code } = await runOdCli(args, { localBudgetMs: 60_000, ...(stdin !== undefined ? { stdin } : {}) });
  return { stdout, stderr, code };
}

describe('od project review|approve|unapprove|request-changes|merge (T-cli-rv)', { timeout: 120_000 }, () => {
  let stub: Awaited<ReturnType<typeof startStub>> | null = null;
  afterEach(async () => { await stub?.close(); stub = null; });

  it('--json echoes the DTOs; merge without --yes prints the plan and exits 2 with no POST; approve as author exits 6; merge passes expectedLineHead from the GET', async () => {
    stub = await startStub();
    const list = await runCli(['project', 'review', 'list', 'p1', '--json', '--daemon-url', stub.baseUrl]);
    expect(list.code, list.stderr + JSON.stringify(stub.requests)).toBe(0);
    expect(JSON.parse(list.stdout)).toEqual(LIST);
    const show = await runCli(['project', 'review', 'show', 'p1', '12', '--json', '--daemon-url', stub.baseUrl]);
    expect(show.code, show.stderr).toBe(0);
    expect(JSON.parse(show.stdout)).toEqual(REVIEW);
    // merge without --yes: GET, plan, exit 2, zero POSTs.
    const postsBefore = stub.requests.filter((r) => r.method === 'POST').length;
    const plan = await runCli(['project', 'merge', 'p1', '12', '--daemon-url', stub.baseUrl]);
    expect(plan.code).toBe(2);
    expect(plan.stdout).toContain("Publish Mei's work (2 pages) as the team version?");
    expect(plan.stdout).toContain('--yes');
    expect(stub.requests.filter((r) => r.method === 'POST')).toHaveLength(postsBefore);
    // approve as author → exit 6 with the sentence.
    const self = await runCli(['project', 'approve', 'p1', '13', '--daemon-url', stub.baseUrl]);
    expect(self.code).toBe(6);
    expect(self.stderr).toContain('Someone else needs to approve your work');
    // merge --yes before approval → 409 → exit 6.
    const early = await runCli(['project', 'merge', 'p1', '12', '--yes', '--expect-head', LINE, '--daemon-url', stub.baseUrl]);
    expect(early.code).toBe(6);
    expect(early.stderr).toContain('needs approval');
    // approve → DTO, then merge --yes → merged, expectedLineHead = lineHead from the GET.
    const approve = await runCli(['project', 'approve', 'p1', '12', '--json', '--daemon-url', stub.baseUrl]);
    expect(approve.code, approve.stderr).toBe(0);
    expect(JSON.parse(approve.stdout)).toEqual(APPROVED);
    const merge = await runCli(['project', 'merge', 'p1', '12', '--yes', '--expect-head', LINE, '--json', '--daemon-url', stub.baseUrl]);
    expect(merge.code, merge.stderr).toBe(0);
    expect(JSON.parse(merge.stdout)).toEqual(MERGED);
    const mergePost = stub.requests.filter((r) => r.method === 'POST' && r.url.endsWith('/merge')).at(-1)!;
    expect(JSON.parse(mergePost.body)).toEqual({ expectedLineHead: LINE });
    // request-changes reads the note from --note-file - (stdin).
    const rc = await runCli(['project', 'request-changes', 'p1', '12', '--note-file', '-', '--json', '--daemon-url', stub.baseUrl], 'Tighten the hero copy.\n');
    expect(rc.code, rc.stderr).toBe(0);
    expect(JSON.parse(stub.requests.filter((r) => r.url.endsWith('/request-changes')).at(-1)!.body)).toEqual({ note: 'Tighten the hero copy.\n' });
    expect(JSON.parse(rc.stdout).requestedChanges[0].note).toBe('Tighten the hero copy.\n');
    const un = await runCli(['project', 'unapprove', 'p1', '12', '--json', '--daemon-url', stub.baseUrl]);
    expect(un.code).toBe(0);
    // single-user → exit 6.
    expect((await runCli(['project', 'review', 'list', 'p2', '--daemon-url', stub.baseUrl])).code).toBe(6);
  });

  it('human output passes the vocabulary check and carries no 40-hex id or ref', async () => {
    stub = await startStub();
    const outputs: string[] = [];
    const list = await runCli(['project', 'review', 'list', 'p1', '--daemon-url', stub.baseUrl]);
    expect(list.code, list.stderr).toBe(0);
    expect(list.stdout).toContain("!12 · Mei's work · Pricing & new hero · 0 of 1 approvals");
    outputs.push(list.stdout);
    const show = await runCli(['project', 'review', 'show', 'p1', '12', '--daemon-url', stub.baseUrl]);
    expect(show.code, show.stderr).toBe(0);
    expect(show.stdout).toContain("Mei's work → Team version");
    expect(show.stdout).toContain('+ pricing.html');
    expect(show.stdout).toContain('~ index.html');
    expect(show.stdout).toContain('- old-hero.svg');
    expect(show.stdout).toContain('you can: approve');
    outputs.push(show.stdout);
    const approve = await runCli(['project', 'approve', 'p1', '12', '--daemon-url', stub.baseUrl]);
    expect(approve.code).toBe(0);
    expect(approve.stdout).toContain('You approved');
    outputs.push(approve.stdout);
    const plan = await runCli(['project', 'merge', 'p1', '12', '--daemon-url', stub.baseUrl]);
    outputs.push(plan.stdout);
    const merged = await runCli(['project', 'merge', 'p1', '12', '--yes', '--expect-head', LINE, '--daemon-url', stub.baseUrl]);
    expect(merged.code, merged.stderr).toBe(0);
    expect(merged.stdout).toContain('Published to the team version');
    outputs.push(merged.stdout);
    for (const out of outputs) {
      expect(out.replace(/GitLab/gu, ''), out).not.toMatch(TEAM_WORK_VOCABULARY_RE);
      expect(out, out).not.toMatch(HEX40);
      expect(out, out).not.toMatch(REF_RE);
    }
  });

  it('B18: show lists pages first and the shared files as one group naming the pages they affect; --json carries the layout', async () => {
    stub = await startStub();
    const json = await runCli(['project', 'review', 'show', 'p1', '14', '--json', '--daemon-url', stub.baseUrl]);
    expect(json.code, json.stderr).toBe(0);
    const body = JSON.parse(json.stdout) as ProjectReview;
    expect(body.layout!.pages.map((p) => p.path)).toEqual(LIVE_PAGES);
    expect(body.layout!.files).toMatchObject({ count: 10, affectedPages: 3 });
    expect(body.layout!.snapshots.map((f) => f.path)).toEqual(['od-flow/flow.json']);
    const show = await runCli(['project', 'review', 'show', 'p1', '14', '--daemon-url', stub.baseUrl]);
    expect(show.code, show.stderr).toBe(0);
    const lines = show.stdout.split('\n');
    const at = (needle: string) => lines.findIndex((l) => l.includes(needle));
    expect(at('Pages (3)')).toBeGreaterThan(0);
    expect(lines.slice(at('Pages (3)') + 1, at('Pages (3)') + 4).map((l) => l.trim())).toEqual(['+ cart.html', '+ index.html', '+ pricing.html']);
    expect(at('Styles & scripts · 10 files · affects 3 pages')).toBeGreaterThan(at('+ pricing.html'));
    expect(show.stdout).toContain('+ tokens.css (affects cart.html, index.html, pricing.html)');
    expect(at('Resources')).toBeGreaterThan(at('+ tokens.css'));
    // The Flow snapshot is one folded row, never a file line (#9).
    expect(show.stdout).toContain('  Canvas snapshots ×1\n');
    expect(show.stdout).not.toContain('od-flow/');
    // Each page is printed once — no per-file repetition.
    expect(lines.filter((l) => l.trim() === '+ index.html')).toHaveLength(1);
    expect(show.stdout.replace(/GitLab/gu, '')).not.toMatch(TEAM_WORK_VOCABULARY_RE);
    expect(show.stdout).not.toMatch(HEX40);
  });

  it('P1: merge --yes on a non-TTY without --expect-head exits 2 and posts nothing; --expect-head is what gets merged; approve sends it too', async () => {
    stub = await startStub();
    const bare = await runCli(['project', 'merge', 'p1', '12', '--yes', '--daemon-url', stub.baseUrl]);
    expect(bare.code).toBe(2);
    expect(bare.stderr).toContain('--expect-head');
    expect(stub.requests.filter((r) => r.method === 'POST')).toHaveLength(0);
    const stale = 'e'.repeat(40);
    const moved = await runCli(['project', 'merge', 'p1', '12', '--yes', '--expect-head', stale, '--daemon-url', stub.baseUrl]);
    expect(moved.code).toBe(6);
    expect(JSON.parse(stub.requests.filter((r) => r.method === 'POST' && r.url.endsWith('/merge')).at(-1)!.body)).toEqual({ expectedLineHead: stale });
    const approve = await runCli(['project', 'approve', 'p1', '12', '--expect-head', LINE, '--json', '--daemon-url', stub.baseUrl]);
    expect(approve.code, approve.stderr).toBe(0);
    expect(JSON.parse(stub.requests.filter((r) => r.url.endsWith('/approve')).at(-1)!.body)).toEqual({ expectedLineHead: LINE });
    expect((await runCli(['project', 'merge', 'p1', '12', '--yes', '--expect-head', 'HEAD', '--daemon-url', stub.baseUrl])).code).toBe(2);
  });
});
