// `od project review status <id> [--json]` — the CLI twin of the work bar's
// review pill: reads `GET /api/projects/:id/work` (the same route the pill
// reads) and reports the requester's own review state with the review page
// path. Human output keeps the team-work vocabulary and prints no id or ref.

import http from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import type { ProjectWorkResponse, TeamRef, WorkLine } from '@open-design/contracts';
import { runOdCli } from '../helpers/subprocess.js';

const VOCAB = /\b(?:sha|commit|branch|HEAD|revert|checkout|merge|rebase|push|pull|clone|MR|repo)\b/u;

const line = (over: Partial<WorkLine>): WorkLine => ({ ref: 'od/42-ada/main' as TeamRef, kind: 'mine', owner: null, title: 'Your work', slug: 'main', head: null, aheadOfTeam: 1, behindTeam: 0, isCurrent: true, publish: null, mergedInto: null, pagesUrl: null, presence: [], ...over });
const work = (own: Partial<WorkLine>): ProjectWorkResponse => ({ team: line({ ref: 'main' as TeamRef, kind: 'team', isCurrent: false }), mine: [line(own)], teammates: [], fetchedAt: 1, throttled: false, presenceStale: false, sync: null as never });
const DTOS: Record<string, ProjectWorkResponse> = {
  p1: work({ publish: { iid: 9, state: 'in-review', approvals: 0, required: 1, canMerge: false, webUrl: 'https://gitlab.example.test/g/p/-/merge_requests/9', updatedAt: 1 } }),
  p2: work({ publish: { iid: 9, state: 'changes-requested', approvals: 0, required: 1, canMerge: false, webUrl: 'u', updatedAt: 1 } }),
  p3: work({ publish: null }),
};

async function startStub() {
  const server = http.createServer((req, res) => {
    res.setHeader('content-type', 'application/json');
    const m = /^\/api\/projects\/([^/]+)\/work$/u.exec(req.url ?? '');
    const dto = m ? DTOS[m[1]!] : undefined;
    if (dto) { res.end(JSON.stringify(dto)); return; }
    res.statusCode = 404;
    res.end(JSON.stringify({ error: { code: 'PROJECT_NOT_FOUND', message: 'project not found' } }));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const address = server.address() as { port: number };
  return { baseUrl: `http://127.0.0.1:${address.port}`, close: () => new Promise<void>((r) => server.close(() => r())) };
}

/** A timeout or a CLI that never started throws with the elapsed time, budget and stream tails. */
async function runCli(args: string[]) {
  const { stdout, stderr, code } = await runOdCli(args, { localBudgetMs: 60_000 });
  return { stdout, stderr, code };
}

describe('od project review status', { timeout: 120_000 }, () => {
  let stub: Awaited<ReturnType<typeof startStub>> | null = null;
  afterEach(async () => { await stub?.close(); stub = null; });

  it('--json reports the own review state and the review page path; human output speaks the product vocabulary', async () => {
    stub = await startStub();
    const json = await runCli(['project', 'review', 'status', 'p1', '--json', '--daemon-url', stub.baseUrl]);
    expect(json.code, json.stderr).toBe(0);
    expect(JSON.parse(json.stdout)).toEqual({ projectId: 'p1', status: 'in-review', iid: 9, approvals: 0, required: 1, reviewPath: '/projects/p1/review/9', webUrl: 'https://gitlab.example.test/g/p/-/merge_requests/9' });
    const rc = await runCli(['project', 'review', 'status', 'p2', '--json', '--daemon-url', stub.baseUrl]);
    expect(JSON.parse(rc.stdout)).toMatchObject({ status: 'changes-requested', iid: 9 });
    const none = await runCli(['project', 'review', 'status', 'p3', '--json', '--daemon-url', stub.baseUrl]);
    expect(JSON.parse(none.stdout)).toEqual({ projectId: 'p3', status: 'none', iid: null, approvals: null, required: null, reviewPath: null, webUrl: null });
    const human = await runCli(['project', 'review', 'status', 'p1', '--daemon-url', stub.baseUrl]);
    expect(human.code, human.stderr).toBe(0);
    expect(human.stdout).toContain('Your work is in review · 0 of 1 approvals');
    expect(human.stdout).toContain('/projects/p1/review/9');
    expect(human.stdout.replace(/GitLab/gu, '')).not.toMatch(VOCAB);
    expect(human.stdout).not.toMatch(/od\/\d+-/u);
    expect((await runCli(['project', 'review', 'status', 'nope', '--json', '--daemon-url', stub.baseUrl])).code).not.toBe(0);
  });
});
