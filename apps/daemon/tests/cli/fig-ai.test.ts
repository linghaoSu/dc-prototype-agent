import { expect, it } from 'vitest';
import { runWorkbenchCli } from '../../src/cli/workbench.js';

const headers = { 'x-od-workspace-id': 'w', 'x-od-workspace-member-id': 'm' };
const fig = '/api/projects/p/requirements/req/fig';
const digest = 'b'.repeat(64);
const harness = async (plan: unknown, succeeded: boolean, complete = true) => {
  const calls: string[] = [];
  const out: string[] = [];
  const code = await runWorkbenchCli(
    [
      'fig',
      'ai',
      '--project',
      'p',
      '--requirement',
      'req',
      '--workspace',
      'w',
      '--workspace-member',
      'm',
      '--json',
      '--prompt-file',
      '-',
    ],
    {
      baseUrl: async () => 'https://daemon.example.test',
      readRequestFile: async (file) => {
        expect(file).toBe('-');
        return 'Generate a FIG from the linked document.';
      },
      stdout: (v) => out.push(v),
      fetch: async (url, init) => {
        const parsed = new URL(String(url));
        const path = parsed.pathname + parsed.search;
        calls.push(init!.method + ' ' + path);
        expect(init?.headers).toMatchObject(headers);
        if (path === fig && init?.method === 'GET') return Response.json({ linked: true, document: null });
        if (path === fig + '/source?source=feishu')
          return Response.json({ digest, markdown: 'sensitive content', title: 'A' });
        if (path === '/api/runs') {
          const payload = JSON.parse(String(init?.body));
          expect(payload).toMatchObject({ projectId: 'p', figPlanner: true, sessionMode: 'chat' });
          expect(payload.currentPrompt).not.toContain('sensitive content');
          return Response.json({ runId: 'r' });
        }
        if (path === '/api/runs/r/events') {
          const delta = JSON.stringify({ type: 'text_delta', delta: JSON.stringify(plan) });
          return new Response(
            'event: diagnostic\ndata: {"type":"text_delta","delta":"bad"}\n\nevent: agent\ndata: ' +
              delta +
              '\n\n' +
              (complete ? 'event: end\ndata: {"status":"succeeded"}\n\n' : ''),
          );
        }
        if (path === '/api/runs/r') return Response.json({ status: succeeded ? 'succeeded' : 'failed' });
        expect(path).toBe(fig);
        expect(JSON.parse(String(init?.body))).toEqual({
          action: 'assistant',
          scope: { source: 'feishu', expectedDigest: digest },
          expected: 0,
          plan: JSON.stringify(plan),
        });
        return Response.json({ document: { revision: 1 } });
      },
    },
  );
  return { code, calls, result: JSON.parse(out.join('')) };
};

it('uses the workspace, current source digest and CAS after successful planning', async () => {
  const run = await harness({ action: 'generate' }, true);
  expect(run.calls.at(-1)).toEqual('POST ' + fig);
  expect(run.code).toBe(0);
  expect(run.result.document.revision).toBe(1);
});

it('does not commit failed, interrupted, invalid or ambiguous turns', async () => {
  for (const run of [
    await harness({ action: 'generate' }, false),
    await harness({ action: 'generate' }, true, false),
    await harness({ action: 'generate', html: 'untrusted' }, true),
  ]) {
    expect(run.code).toBe(1);
    expect(run.calls).not.toContain('POST ' + fig);
  }
  const run = await harness({ action: 'clarify', question: 'Which page?' }, true);
  expect(run.code).toBe(0);
  expect(run.calls).not.toContain('POST ' + fig);
  expect(run.result).toEqual({ action: 'clarify', question: 'Which page?', revision: 0 });
});
