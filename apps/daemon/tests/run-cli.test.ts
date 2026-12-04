import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { dirname, join, resolve as pathResolve } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { runOdCli } from './helpers/subprocess.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const DAEMON_ROOT = pathResolve(__dirname, '..');

interface CapturedRequest {
  method: string;
  url: string;
  body: string;
  headers: http.IncomingHttpHeaders;
}

interface StubServer {
  baseUrl: string;
  requests: CapturedRequest[];
  close: () => Promise<void>;
}

let stub: StubServer | null = null;
let tempDir: string | null = null;

afterEach(async () => {
  if (stub) await stub.close();
  stub = null;
  if (tempDir) await rm(tempDir, { recursive: true, force: true });
  tempDir = null;
});

interface StubResponse {
  statusCode?: number;
  body?: unknown;
  events?: Array<{ event: string; data: unknown }>;
}

async function startRunStubServer(resumable: boolean, responses: Record<string, StubResponse> = {}): Promise<StubServer> {
  const requests: CapturedRequest[] = [];
  let taskFollowEnabled = false;
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
    });
    req.on('end', () => {
      const captured: CapturedRequest = {
        method: req.method ?? '',
        url: req.url ?? '',
        body: raw,
        headers: req.headers,
      };
      requests.push(captured);
      res.setHeader('content-type', 'application/json');
      const response = responses[`${captured.method} ${captured.url}`];
      if (response) {
        res.statusCode = response.statusCode ?? 200;
        if (response.events) {
          res.setHeader('content-type', 'text/event-stream');
          res.end(response.events.map(({ event, data }) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`).join(''));
        } else res.end(JSON.stringify(response.body));
        return;
      }

      if (captured.method === 'GET' && captured.url === '/api/runs/run-1') {
        res.statusCode = 200;
        res.end(JSON.stringify({
          id: 'run-1',
          projectId: 'project-1',
          conversationId: 'conversation-1',
          agentId: 'claude',
          status: 'failed',
          resumable,
        }));
        return;
      }

      if (
        captured.method === 'GET'
        && (captured.url === '/api/runs' || captured.url === '/api/runs?projectId=project-1')
      ) {
        res.statusCode = 200;
        res.end(JSON.stringify({ runs: [] }));
        return;
      }

      if (
        captured.method === 'GET'
        && captured.url === '/api/runs/run-1/result-package'
      ) {
        res.statusCode = 200;
        res.end(JSON.stringify({ run: { id: 'run-1', status: 'completed' } }));
        return;
      }

      if (
        captured.method === 'POST'
        && captured.url === '/api/runs/run-1/cancel'
      ) {
        res.statusCode = 200;
        res.end(JSON.stringify({
          ok: true,
          run: {
            id: taskFollowEnabled ? 'run-2' : 'run-1',
            ...(taskFollowEnabled
              ? {
                  strategyTask: {
                    taskExecutionId: 'task-1',
                    activeRunId: 'run-2',
                    outcome: 'canceled',
                    terminal: true,
                  },
                }
              : {}),
          },
        }));
        return;
      }

      if (captured.method === 'POST' && captured.url === '/api/runs') {
        const body = JSON.parse(captured.body || '{}') as { taskExecutionId?: string };
        taskFollowEnabled = body.taskExecutionId === 'task-1';
        res.statusCode = 200;
        res.end(JSON.stringify({
          runId: taskFollowEnabled ? 'run-1' : 'run-2',
          ...(taskFollowEnabled ? { taskExecutionId: 'task-1' } : {}),
        }));
        return;
      }

      if (captured.method === 'POST' && captured.url === '/api/import/folder') {
        res.statusCode = 200;
        res.end(JSON.stringify({
          project: { id: 'imported-project' },
          conversationId: 'imported-conversation',
        }));
        return;
      }

      if (
        captured.method === 'GET'
        && (captured.url === '/api/runs/run-1/events' || captured.url === '/api/runs/run-2/events')
      ) {
        res.writeHead(200, {
          'content-type': 'text/event-stream',
          'cache-control': 'no-cache',
        });
        if (taskFollowEnabled && captured.url === '/api/runs/run-1/events') {
          res.end('event: end\ndata: {"status":"succeeded","strategyTask":{"taskExecutionId":"task-1","activeRunId":"run-2","nextRunId":"run-2","outcome":"running","terminal":false}}\n\n');
        } else if (taskFollowEnabled && captured.url === '/api/runs/run-2/events') {
          res.end('event: end\ndata: {"status":"succeeded","strategyTask":{"taskExecutionId":"task-1","activeRunId":"run-2","outcome":"completed","terminal":true}}\n\n');
        } else {
          res.end('event: end\ndata: {"status":"completed"}\n\n');
        }
        return;
      }

      res.statusCode = 404;
      res.end(JSON.stringify({ error: { code: 'unexpected-request', message: captured.url } }));
    });
  });

  await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('stub server has no address');
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    requests,
    close: () =>
      new Promise<void>((resolveClose, rejectClose) => {
        server.close((err) => (err ? rejectClose(err) : resolveClose()));
      }),
  };
}

/** A timeout or a CLI that never started throws with the elapsed time, budget and stream tails. */
async function runCli(args: string[]): Promise<{ stdout: string; stderr: string; code: number | null }> {
  const { stdout, stderr, code } = await runOdCli(args, { localBudgetMs: 15_000 });
  return { stdout, stderr, code };
}

describe('od run CLI', () => {
  it('ignores historical generation claims while waiting for ordinary strategy input', async () => {
    const body = { id: 'run-1', projectId: 'project-1', conversationId: 'conversation-1', status: 'succeeded',
      designGenerationTask: { activeRunId: 'obsolete-repair', nextRunId: 'obsolete-repair', status: 'repairing' },
      strategyTask: { taskExecutionId: 'strategy-1', activeRunId: 'run-1', terminal: false, outcome: 'clarification_required' } };
    stub = await startRunStubServer(true, { 'GET /api/runs/run-1': { body }, 'GET /api/runs/run-1/events': { events: [{ event: 'end', data: body }] } });
    const result = await runCli(['run', 'watch', 'run-1', '--json', '--daemon-url', stub.baseUrl]);
    expect(result.code, result.stderr).toBe(0);
    expect(result.stderr).toBe('');
    expect(stub.requests.map(({ url }) => url)).toEqual(['/api/runs/run-1/events', '/api/runs/run-1']);
  });

  it.each(['valid', 'source gap', 'child position drift', 'duplicate position'] as const)(
    'replays historical strategy stages with authenticated positions: %s', async (variant) => {
      const responses: Record<string, StubResponse> = {};
      for (let index = 1; index <= 3; index++) {
        const id = `run-${index}`;
        const body = { id, projectId: 'project-1', conversationId: 'conversation-1', status: 'succeeded',
          strategyTask: { taskExecutionId: 'strategy-1', activeRunId: 'run-3', nextRunId: index === 3 ? null : 'run-3', terminal: true,
            runMappings: index === 3 ? [{ runId: id, taskRunIndex: 2 }]
              : [{ runId: id, taskRunIndex: index - 1 }, { runId: 'run-3', taskRunIndex: 2 }] } };
        const nextId = `run-${Math.min(index + 1, 3)}`;
        const end = { ...body,
          strategyTask: { ...body.strategyTask, activeRunId: nextId, nextRunId: index === 3 ? null : nextId,
            terminal: index === 3, runMappings: index === 3 ? body.strategyTask.runMappings
              : [{ runId: id, taskRunIndex: index - 1 }, { runId: nextId, taskRunIndex: index }] } };
        responses[`GET /api/runs/${id}`] = { body };
        responses[`GET /api/runs/${id}/events`] = { events: [{ event: 'end', data: end }] };
      }
      if (variant === 'source gap' || variant === 'duplicate position') {
        const end = responses['GET /api/runs/run-1/events']!.events![0]!.data as any;
        end.strategyTask.runMappings[1].taskRunIndex = variant === 'source gap' ? 2 : 0;
      } else if (variant === 'child position drift') {
        const body = responses['GET /api/runs/run-2']!.body as any;
        body.strategyTask.runMappings[0].taskRunIndex = 0;
      }
      stub = await startRunStubServer(true, responses);
      const result = await runCli(['run', 'watch', 'run-1', '--daemon-url', stub.baseUrl]);
      expect(result.code, result.stderr).toBe(variant === 'valid' ? 0 : 1);
      if (variant !== 'valid') expect(result.stderr).toContain(variant === 'duplicate position'
        ? 'invalid strategy Run mappings' : 'historical strategy successor');
      expect(stub.requests.filter(({ url }) => url.endsWith('/events')).map(({ url }) => url)).toEqual(
        variant === 'valid' ? ['/api/runs/run-1/events', '/api/runs/run-2/events', '/api/runs/run-3/events']
          : ['/api/runs/run-1/events'],
      );
    },
  );

  it('keeps one --skill backward compatible and sends multiple ids canonically', async () => {
    stub = await startRunStubServer(true);
    const single = await runCli([
      'run', 'start', '--project', 'project-1', '--skill', 'frontend-design',
      '--daemon-url', stub.baseUrl,
    ]);
    expect(single.code, single.stderr).toBe(0);
    expect(JSON.parse(stub.requests[0]!.body)).toMatchObject({
      skillId: 'frontend-design',
    });
    expect(JSON.parse(stub.requests[0]!.body).skillIds).toBeUndefined();

    const multiple = await runCli([
      'run', 'start', '--project', 'project-1',
      '--skill', 'frontend-design, imagegen,frontend-design',
      '--daemon-url', stub.baseUrl,
    ]);
    expect(multiple.code, multiple.stderr).toBe(0);
    expect(JSON.parse(stub.requests[1]!.body)).toMatchObject({
      skillId: 'frontend-design',
      skillIds: ['frontend-design', 'imagegen'],
    });
  });

  it('continues a resumable run through the normal run creation API', async () => {
    stub = await startRunStubServer(true);

    const result = await runCli([
      'run',
      'continue',
      'run-1',
      '--daemon-url',
      stub.baseUrl,
    ]);

    expect(result.code).toBe(0);
    expect(result.stderr).toBe('');
    expect(result.stdout).toBe('[run] continued run-1 as run-2\n');
    expect(stub.requests.map((request) => `${request.method} ${request.url}`)).toEqual([
      'GET /api/runs/run-1',
      'POST /api/runs',
    ]);
    expect(JSON.parse(stub.requests[1]!.body)).toMatchObject({
      projectId: 'project-1',
      conversationId: 'conversation-1',
      agentId: 'claude',
      analyticsHints: { entryFrom: 'resume_continue' },
    });
    expect(JSON.parse(stub.requests[1]!.body).message).toContain(
      'The previous turn was interrupted by a transient failure.',
    );
    for (const request of stub.requests) {
      expect(request.headers['x-od-workspace-id']).toBeUndefined();
      expect(request.headers['x-od-workspace-member-id']).toBeUndefined();
    }
  });

  it('refuses to continue a run without a safe recoverable native session', async () => {
    stub = await startRunStubServer(false);

    const result = await runCli([
      'run',
      'continue',
      'run-1',
      '--daemon-url',
      stub.baseUrl,
    ]);

    expect(result.code).toBe(1);
    expect(result.stdout).toBe('');
    expect(result.stderr).toContain('Run run-1 does not have a safe recoverable native session.');
    expect(stub.requests.map((request) => `${request.method} ${request.url}`)).toEqual([
      'GET /api/runs/run-1',
    ]);
  });

  it('forwards explicit Workspace scope through continue status and creation requests', async () => {
    stub = await startRunStubServer(true);

    const result = await runCli([
      'run',
      'continue',
      'run-1',
      '--workspace',
      'team-workspace',
      '--workspace-member',
      'creator-member',
      '--daemon-url',
      stub.baseUrl,
    ]);

    expect(result.code).toBe(0);
    expect(result.stderr).toBe('');
    expect(stub.requests).toHaveLength(2);
    for (const request of stub.requests) {
      expect(request.headers['x-od-workspace-id']).toBe('team-workspace');
      expect(request.headers['x-od-workspace-member-id']).toBe('creator-member');
    }
  });

  it.each([
    {
      label: 'list',
      args: ['run', 'list', '--json'],
      requests: ['GET /api/runs'],
    },
    {
      label: 'project list',
      args: ['run', 'list', '--project', 'project-1', '--json'],
      requests: ['GET /api/runs?projectId=project-1'],
    },
    {
      label: 'info',
      args: ['run', 'info', 'run-1'],
      requests: ['GET /api/runs/run-1'],
    },
    {
      label: 'result package',
      args: ['run', 'result-package', 'run-1', '--json'],
      requests: ['GET /api/runs/run-1/result-package'],
    },
    {
      label: 'cancel',
      args: ['run', 'cancel', 'run-1'],
      requests: ['POST /api/runs/run-1/cancel'],
    },
    {
      label: 'redesign',
      args: ['run', 'redesign', '--project', 'project-1', '--json'],
      requests: ['POST /api/runs'],
    },
    {
      label: 'redesign import and start',
      args: ['run', 'redesign', '--path', DAEMON_ROOT, '--json'],
      requests: ['POST /api/import/folder', 'POST /api/runs'],
    },
    {
      label: 'start and follow',
      args: ['run', 'start', '--project', 'project-1', '--follow'],
      requests: ['POST /api/runs', 'GET /api/runs/run-2/events'],
    },
    {
      label: 'watch',
      args: ['run', 'watch', 'run-1'],
      requests: ['GET /api/runs/run-1/events'],
    },
  ])('forwards explicit Workspace scope for $label requests', async ({ args, requests }) => {
    stub = await startRunStubServer(true);

    const result = await runCli([
      ...args,
      '--workspace',
      'team-workspace',
      '--workspace-member',
      'creator-member',
      '--daemon-url',
      stub.baseUrl,
    ]);

    expect(result.code, result.stderr).toBe(0);
    expect(stub.requests.map((request) => `${request.method} ${request.url}`)).toEqual(requests);
    for (const request of stub.requests) {
      expect(request.headers['x-od-workspace-id']).toBe('team-workspace');
      expect(request.headers['x-od-workspace-member-id']).toBe('creator-member');
    }
  });

  it('keeps no-scope run creation and streaming requests headerless', async () => {
    stub = await startRunStubServer(true);

    const result = await runCli([
      'run',
      'start',
      '--project',
      'project-1',
      '--follow',
      '--daemon-url',
      stub.baseUrl,
    ]);

    expect(result.code, result.stderr).toBe(0);
    expect(stub.requests.map((request) => `${request.method} ${request.url}`)).toEqual([
      'POST /api/runs',
      'GET /api/runs/run-2/events',
    ]);
    for (const request of stub.requests) {
      expect(request.headers['x-od-workspace-id']).toBeUndefined();
      expect(request.headers['x-od-workspace-member-id']).toBeUndefined();
    }
  });

  it('uses an explicit task continuation handle and follows every projected active Run', async () => {
    // The follower confirms each hop against authenticated Run status (e37fb13607).
    const task = { taskExecutionId: 'task-1', activeRunId: 'run-2' };
    stub = await startRunStubServer(true, {
      'GET /api/runs/run-1': { body: { id: 'run-1', status: 'succeeded', strategyTask: { ...task, nextRunId: 'run-2', outcome: 'running', terminal: false } } },
      'GET /api/runs/run-2': { body: { id: 'run-2', status: 'succeeded', strategyTask: { ...task, outcome: 'completed', terminal: true } } },
    });
    tempDir = await mkdtemp(join(tmpdir(), 'od-run-task-chain-'));
    const promptFile = join(tempDir, 'answer.txt');
    await writeFile(promptFile, 'Desktop first', 'utf8');

    const result = await runCli([
      'run',
      'start',
      '--project',
      'project-1',
      '--task-execution',
      'task-1',
      '--prompt-file',
      promptFile,
      '--follow',
      '--daemon-url',
      stub.baseUrl,
    ]);

    expect(result.code, result.stderr).toBe(0);
    expect(stub.requests.map((request) => `${request.method} ${request.url}`)).toEqual([
      'POST /api/runs',
      'GET /api/runs/run-1/events',
      'GET /api/runs/run-1',
      'GET /api/runs/run-2',
      'GET /api/runs/run-2/events',
      'GET /api/runs/run-2',
    ]);
    expect(JSON.parse(stub.requests[0]!.body)).toMatchObject({
      projectId: 'project-1',
      taskExecutionId: 'task-1',
      message: 'Desktop first',
    });
    const events = result.stdout
      .trim()
      .split('\n')
      .slice(1)
      .map((line) => JSON.parse(line));
    expect(events).toHaveLength(2);
    expect(events[0].data.strategyTask).toMatchObject({
      activeRunId: 'run-2',
      terminal: false,
    });
    expect(events[1].data.strategyTask).toMatchObject({
      outcome: 'completed',
      terminal: true,
    });

    const canceled = await runCli([
      'run',
      'cancel',
      'run-1',
      '--daemon-url',
      stub.baseUrl,
    ]);
    expect(canceled.code, canceled.stderr).toBe(0);
    expect(canceled.stdout).toContain('[run] cancelled run-2');
    expect(canceled.stdout).toContain('task\ttask-1\tactive=run-2\toutcome=canceled');
  });
});
