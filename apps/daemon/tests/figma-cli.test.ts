import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { runOdCli } from './helpers/subprocess.js';

interface CapturedRequest {
  method: string;
  url: string;
  body: string;
}

interface StubServer {
  baseUrl: string;
  requests: CapturedRequest[];
  close: () => Promise<void>;
}

let stub: StubServer | null = null;
let tempRoot = '';

afterEach(async () => {
  if (stub) await stub.close();
  stub = null;
  if (tempRoot) rmSync(tempRoot, { recursive: true, force: true });
  tempRoot = '';
});

async function startFigmaStubServer(): Promise<StubServer> {
  const requests: CapturedRequest[] = [];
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
      };
      requests.push(captured);

      res.setHeader('content-type', 'application/json');
      if (captured.method === 'POST' && captured.url === '/api/projects/project-1/figma/import') {
        res.end(JSON.stringify({
          label: 'Mock kit.fig',
          snapshotDir: 'figma',
          files: ['figma/tree.json'],
          inventory: {
            decoded: true,
            nodeCount: 1,
            pageCount: 1,
            frameCount: 1,
            componentCount: 0,
            colors: ['#3366ff'],
            fonts: [],
            assetCount: 0,
            hasThumbnail: false,
            warnings: [],
          },
          contextPath: 'figma/DESIGN-context.md',
          suggestedPrompt: 'Build from figma/DESIGN-context.md',
        }));
        return;
      }
      if (captured.method === 'POST' && captured.url === '/api/runs') {
        res.end(JSON.stringify({ runId: 'run-1', status: 'queued' }));
        return;
      }

      res.statusCode = 404;
      res.end(JSON.stringify({ error: 'not found' }));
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

describe('od figma import CLI', () => {
  it('emits JSON-only stdout when --build and --json are combined', async () => {
    stub = await startFigmaStubServer();
    tempRoot = mkdtempSync(join(tmpdir(), 'od-figma-cli-'));
    const figPath = join(tempRoot, 'Mock kit.fig');
    writeFileSync(figPath, Buffer.from('fake fig bytes'));

    const result = await runCli([
      'figma',
      'import',
      '--project',
      'project-1',
      '--file',
      figPath,
      '--build',
      '--json',
      '--daemon-url',
      stub.baseUrl,
    ]);

    expect(result.code).toBe(0);
    expect(result.stderr).toBe('');
    expect(result.stdout).not.toContain('[figma]');
    const payload = JSON.parse(result.stdout) as { label: string; build?: { runId?: string } };
    expect(payload.label).toBe('Mock kit.fig');
    expect(payload.build?.runId).toBe('run-1');
    expect(stub.requests.map((req) => `${req.method} ${req.url}`)).toEqual([
      'POST /api/projects/project-1/figma/import',
      'POST /api/runs',
    ]);
  });
});
