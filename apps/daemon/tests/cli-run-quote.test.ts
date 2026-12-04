// `od run start --quote` — the CLI half of 引用到我的对话: it sends the same
// `conversationReferences` the web's quote chips send to `POST /api/runs`, and
// a refused reference surfaces the daemon's code. The read check and prompt
// injection are covered against the real daemon in
// tests/auth/conversation-ownership-multi-user.test.ts.
import http from 'node:http';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { runOdCli } from './helpers/subprocess.js';

let server: http.Server;
let baseUrl = '';
const requests: Array<{ url: string; body: string }> = [];
let reply: { status: number; body: unknown } = { status: 202, body: { runId: 'run-q' } };

beforeAll(async () => {
  server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      requests.push({ url: req.url ?? '', body: raw });
      res.statusCode = reply.status;
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify(reply.body));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});
afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));
beforeEach(() => { requests.length = 0; reply = { status: 202, body: { runId: 'run-q' } }; });

describe('od run start --quote', () => {
  it('sends conversationReferences (whole conversation and one message)', async () => {
    const result = await runOdCli(['run', 'start', '--project', 'p1', '--conversation', 'mine', '--message', 'use these', '--quote', 'theirs,theirs2:m7', '--daemon-url', baseUrl], { localBudgetMs: 20_000 });
    expect(result.code, result.stderr).toBe(0);
    const request = requests.find((entry) => entry.url === '/api/runs');
    expect(JSON.parse(request?.body ?? '{}')).toMatchObject({
      projectId: 'p1',
      conversationId: 'mine',
      conversationReferences: [{ conversationId: 'theirs' }, { conversationId: 'theirs2', messageId: 'm7' }],
    });
  }, 40_000);

  it('prints the daemon\'s refusal', async () => {
    reply = { status: 403, body: { error: { code: 'CONVERSATION_NOT_OWNER', message: 'This conversation belongs to Alice; it is read-only for you.' } } };
    const result = await runOdCli(['run', 'start', '--project', 'p1', '--conversation', 'theirs', '--message', 'x', '--daemon-url', baseUrl], { localBudgetMs: 20_000 });
    expect(result.code).not.toBe(0);
    expect(result.stderr).toContain('CONVERSATION_NOT_OWNER');
  }, 40_000);
});
