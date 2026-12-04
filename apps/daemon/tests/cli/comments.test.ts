// B10 CLI parity: `od comment list|add|resolve|delete` drives the SAME team
// comment routes the web comment panel uses, with workspace headers from
// --workspace/--workspace-member, `--json`, and `--body-file <path|->`.
import { describe, expect, it } from 'vitest';

import { runCommentCli, runProjectCommentsCli } from '../../src/cli/comments.js';

type Call = { url: string; method: string; headers: Record<string, string>; body: unknown };

function harness(responses: Array<{ status?: number; body: unknown }>, files: Record<string, string> = {}) {
  const calls: Call[] = [];
  const out: string[] = [];
  const err: string[] = [];
  const queue = [...responses];
  const fetchImpl = (async (url: string, init: RequestInit = {}) => {
    calls.push({
      url: String(url),
      method: init.method ?? 'GET',
      headers: { ...(init.headers as Record<string, string> | undefined) },
      body: typeof init.body === 'string' ? JSON.parse(init.body) : undefined,
    });
    const next = queue.shift() ?? { status: 500, body: { error: 'unexpected call' } };
    return new Response(JSON.stringify(next.body), { status: next.status ?? 200, headers: { 'content-type': 'application/json' } });
  }) as unknown as typeof fetch;
  const run = (args: string[], cli: typeof runCommentCli = runCommentCli) => cli(args, {
    baseUrl: async () => 'http://daemon.test',
    readBody: async (file) => {
      if (!(file in files)) throw new Error(`missing ${file}`);
      return files[file]!;
    },
    fetch: fetchImpl,
    stdout: (s) => out.push(s),
    stderr: (s) => err.push(s),
  });
  return { calls, out, err, run };
}

const WS = ['--workspace', 'ws-1', '--workspace-member', 'm-1'];
const WS_HEADERS = { 'x-od-workspace-id': 'ws-1', 'x-od-workspace-member-id': 'm-1' };
const comment = (over: Record<string, unknown> = {}) => ({
  id: 'cmt-1', projectId: 'p1', conversationId: 'c1', filePath: 'index.html', elementId: 'file', selector: 'html',
  label: 'index.html', text: '', position: { x: 0, y: 0, width: 0, height: 0 }, htmlHint: '', note: 'Looks off',
  status: 'open', ref: 'od/42-alice/main', createdAt: 1, updatedAt: 1, ...over,
});

describe('od comment', () => {
  it('lists every line by default through the first routable conversation, with workspace headers', async () => {
    const h = harness([
      { body: { conversations: [{ id: 'comment-anchor-p1' }, { id: 'c1' }] } },
      { body: { comments: [comment(), comment({ id: 'cmt-2', ref: 'od/43-bob/main', note: 'Theirs' })] } },
    ]);
    expect(await h.run(['list', 'p1', ...WS, '--json'])).toBe(0);
    expect(h.calls.map((c) => [c.method, c.url])).toEqual([
      ['GET', 'http://daemon.test/api/projects/p1/conversations'],
      ['GET', 'http://daemon.test/api/projects/p1/conversations/c1/comments'],
    ]);
    expect(h.calls[1]!.headers).toMatchObject(WS_HEADERS);
    expect(JSON.parse(h.out.join(''))).toMatchObject({ comments: [{ id: 'cmt-1' }, { id: 'cmt-2' }] });
  });

  it('passes --line as the explicit ?ref= filter and --file filters client-side in human output', async () => {
    const h = harness([
      { body: { comments: [comment(), comment({ id: 'cmt-2', filePath: 'about.html', note: 'Other file' })] } },
    ]);
    expect(await h.run(['list', 'p1', '--conversation', 'c1', '--line', 'od/42-alice/main', '--file', 'index.html'])).toBe(0);
    expect(h.calls[0]!.url).toBe('http://daemon.test/api/projects/p1/conversations/c1/comments?ref=od%2F42-alice%2Fmain');
    const text = h.out.join('');
    expect(text).toContain('cmt-1');
    expect(text).toContain('Looks off');
    expect(text).not.toContain('Other file');
  });

  it('adds a file-level comment whose body comes from --body-file (stdin with -)', async () => {
    const h = harness([{ body: { comment: comment({ note: 'From stdin' }) } }], { '-': '  From stdin\n' });
    expect(await h.run(['add', 'p1', '--conversation', 'c1', '--file', 'index.html', '--body-file', '-', '--kind', 'change', ...WS, '--json'])).toBe(0);
    expect(h.calls[0]).toMatchObject({
      method: 'POST',
      url: 'http://daemon.test/api/projects/p1/conversations/c1/comments',
      headers: { ...WS_HEADERS, 'content-type': 'application/json' },
      body: {
        note: 'From stdin',
        kind: 'change',
        target: { filePath: 'index.html', elementId: 'file', selector: 'html', label: 'index.html' },
      },
    });
    expect(JSON.parse(h.out.join(''))).toMatchObject({ comment: { note: 'From stdin' } });
  });

  it('resolves, reopens, and deletes through the status and delete routes', async () => {
    const h = harness([
      { body: { comment: comment({ status: 'resolved' }) } },
      { body: { comment: comment({ status: 'open' }) } },
      { body: { ok: true } },
    ]);
    expect(await h.run(['resolve', 'p1', 'cmt-1', '--conversation', 'c1'])).toBe(0);
    expect(await h.run(['resolve', 'p1', 'cmt-1', '--conversation', 'c1', '--reopen'])).toBe(0);
    expect(await h.run(['delete', 'p1', 'cmt-1', '--conversation', 'c1'])).toBe(0);
    expect(h.calls.map((c) => [c.method, c.url, c.body])).toEqual([
      ['PATCH', 'http://daemon.test/api/projects/p1/conversations/c1/comments/cmt-1', { status: 'resolved' }],
      ['PATCH', 'http://daemon.test/api/projects/p1/conversations/c1/comments/cmt-1', { status: 'open' }],
      ['DELETE', 'http://daemon.test/api/projects/p1/conversations/c1/comments/cmt-1', undefined],
    ]);
  });

  it('surfaces a 403 as a failure with the daemon error, never as an empty list', async () => {
    const h = harness([{ status: 403, body: { error: { code: 'WORKSPACE_FORBIDDEN', message: 'not a member' } } }]);
    expect(await h.run(['list', 'p1', '--conversation', 'c1', '--json'])).toBe(6);
    expect(JSON.parse(h.out.join(''))).toEqual({ error: { code: 'WORKSPACE_FORBIDDEN', message: 'not a member' } });
  });

  it('rejects incomplete invocations with exit 2 and makes no request', async () => {
    const h = harness([]);
    expect(await h.run(['add', 'p1', '--conversation', 'c1', '--file', 'index.html'])).toBe(2);
    expect(await h.run(['list'])).toBe(2);
    expect(await h.run(['list', 'p1', '--workspace', 'ws-1'])).toBe(2);
    expect(await h.run(['frobnicate', 'p1'])).toBe(2);
    expect(h.calls).toEqual([]);
  });

  it('od project comments <id> lists every comment with the line it is about and its page', async () => {
    const h = harness([
      { body: { comments: [
        comment({ id: 'cmt-1', note: 'Own work' }),
        comment({ id: 'cmt-2', ref: 'od/43-bob/main', viewedRef: 'main', viewedVersion: 'abc123', filePath: 'create.html', note: 'On the team version' }),
      ] } },
    ]);
    expect(await h.run(['p1', '--conversation', 'c1', '--line', 'main'], runProjectCommentsCli)).toBe(0);
    expect(h.calls[0]!.url).toBe('http://daemon.test/api/projects/p1/conversations/c1/comments?ref=main');
    const lines = h.out.join('').trim().split('\n');
    expect(lines[0]).toBe('cmt-1\topen\tindex.html\tod/42-alice/main\tOwn work');
    expect(lines[1]).toBe('cmt-2\topen\tcreate.html\tmain (from od/43-bob/main)\tOn the team version');
  });

  it('od project comments without an id prints usage', async () => {
    const h = harness([]);
    expect(await h.run([], runProjectCommentsCli)).toBe(2);
    expect(h.err.join('')).toContain('project comments <projectId>');
  });

  it('annotation lifecycle: --status / --mine / --run / --version list through /annotations, no conversation needed', async () => {
    const h = harness([
      { body: { annotations: [comment({ status: 'needs_review', lifecycle: { sendCount: 1, runIds: ['run-1'], latestSend: null, resolution: { versionId: 'b'.repeat(40) } } })] } },
      { body: { annotations: [] } },
    ]);
    expect(await h.run(['list', 'p1', ...WS, '--status', 'needs_review', '--mine', '--file', 'index.html'])).toBe(0);
    expect(h.calls[0]!.url).toBe('http://daemon.test/api/projects/p1/annotations?status=needs_review&file=index.html&mine=1');
    expect(h.calls[0]!.headers).toMatchObject(WS_HEADERS);
    expect(h.out.join('')).toContain(`fixed in ${'b'.repeat(12)}`);
    // Legacy exact statuses map onto the filters.
    expect(await h.run(['list', 'p1', '--status', 'applying', '--run', 'run-1', '--version', 'v9', '--json'])).toBe(0);
    expect(h.calls[1]!.url).toBe('http://daemon.test/api/projects/p1/annotations?status=sent&runId=run-1&versionId=v9');
    expect(await h.run(['list', 'p1', '--status', 'whatever'])).toBe(2);
  });

  it('show prints every send, the fix with its compare pair, and the history', async () => {
    const detail = {
      annotation: comment({ status: 'needs_review' }),
      sends: [{ runId: 'run-1', conversationId: 'c1', userMessageId: 'um', assistantMessageId: 'am', startedBy: { userId: 'u1', name: 'Olga' }, lineRef: 'od/42-alice/main', sentAt: 0, outcome: 'needs_review', outcomeAt: 1, outcomeReason: null, versionId: 'b'.repeat(40), baseVersionId: 'a'.repeat(40), relatedFiles: ['index.html'], pageChanged: true }],
      resolution: { runId: 'run-1', conversationId: 'c1', assistantMessageId: 'am', versionId: 'b'.repeat(40), baseVersionId: 'a'.repeat(40), lineRef: 'od/42-alice/main', relatedFiles: ['index.html'], pageChanged: true, resolvedAt: 1 },
      history: [{ kind: 'sent', fromStatus: 'open', toStatus: 'applying', actor: { memberId: null, userId: 'u1', name: 'Olga' }, runId: 'run-1', versionId: null, note: null, at: 0 }],
    };
    const h = harness([{ body: detail }, { body: detail }]);
    expect(await h.run(['show', 'p1', 'cmt-1'])).toBe(0);
    expect(h.calls[0]!.url).toBe('http://daemon.test/api/projects/p1/annotations/cmt-1');
    const text = h.out.join('');
    expect(text).toContain('by Olga · conversation c1 · run run-1 · needs_review');
    expect(text).toContain(`project compare p1 ${'a'.repeat(40)} ${'b'.repeat(40)}`);
    expect(text).toContain('sent → applying by Olga');
    expect(await h.run(['show', 'p1'])).toBe(2);
  });

  it('verify and reopen POST to the review routes; a refusal exits 6', async () => {
    const h = harness([
      { body: { annotation: comment({ status: 'verified' }) } },
      { body: { annotation: comment({ status: 'reopened' }) } },
      { status: 403, body: { error: 'not permitted' } },
    ]);
    expect(await h.run(['verify', 'p1', 'cmt-1'])).toBe(0);
    expect(await h.run(['reopen', 'p1', 'cmt-1', '--note', 'still clipped', '--json'])).toBe(0);
    expect(h.calls.map((c) => [c.method, c.url, c.body])).toEqual([
      ['POST', 'http://daemon.test/api/projects/p1/annotations/cmt-1/verify', {}],
      ['POST', 'http://daemon.test/api/projects/p1/annotations/cmt-1/reopen', { note: 'still clipped' }],
    ]);
    expect(await h.run(['verify', 'p1', 'cmt-1'])).toBe(6);
  });
});
