// Contract test for the `od lint` CLI surface. Keeps the UI / API / CLI
// triple wired together (AGENTS.md "Capability exposure"): the CLI must
// drive the same POST /api/artifacts/lint endpoint the web layer uses,
// with --json support for headless agents.
//
// Same stub-server process harness as cli-templates.test.ts: we prove SUBCOMMAND_MAP routes `lint`, parseFlags
// accepts the documented flags, the right HTTP call is emitted, and the
// exit code follows the --fail-on threshold — without booting the daemon.

import http from 'node:http';
import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { dirname, join, resolve as pathResolve } from 'node:path';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type { ArtifactLintFinding, DesignConformanceReport } from '@open-design/contracts';
import { effectiveBudgetMs, exitCodeOrThrow } from './helpers/subprocess.js';

const execFileP = promisify(execFile);
const __dirname = dirname(fileURLToPath(import.meta.url));
const DAEMON_ROOT = pathResolve(__dirname, '..');
const REPO_ROOT = pathResolve(__dirname, '../../..');
const CLI_SRC = pathResolve(__dirname, '../src/cli.ts');
const TSX_CLI = pathResolve(REPO_ROOT, 'node_modules/tsx/dist/cli.mjs');

const P0_FINDING: ArtifactLintFinding = {
  severity: 'P0',
  id: 'ai-default-indigo',
  message: 'Found a default LLM accent color (#6366f1).',
  fix: 'Replace with var(--accent).',
  snippet: '#6366f1',
};
const P1_FINDING: ArtifactLintFinding = {
  severity: 'P1',
  id: 'slide-rhythm',
  message: 'Three same-theme slides in a row.',
  fix: 'Swap the middle slide theme.',
};
const P2_FINDING: ArtifactLintFinding = {
  severity: 'P2',
  id: 'advisory-example',
  message: 'Advisory finding.',
  fix: 'Optional.',
};

interface CapturedRequest {
  method: string;
  url: string;
  body: string;
}

interface StubServer {
  baseUrl: string;
  requests: CapturedRequest[];
  setResponder: (
    fn: (req: CapturedRequest) => { status: number; body: unknown } | null,
  ) => void;
  close: () => Promise<void>;
}

async function startStubServer(): Promise<StubServer> {
  const requests: CapturedRequest[] = [];
  let responder:
    | ((req: CapturedRequest) => { status: number; body: unknown } | null)
    | null = null;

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
      const response = responder?.(captured) ?? { status: 200, body: { findings: [], agentMessage: '' } };
      res.statusCode = response.status;
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify(response.body));
    });
  });

  await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('stub server has no address');
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  return {
    baseUrl,
    requests,
    setResponder: (fn) => {
      responder = fn;
    },
    close: () =>
      new Promise<void>((resolveClose, rejectClose) => {
        server.close((err) => (err ? rejectClose(err) : resolveClose()));
      }),
  };
}

async function runCli(
  args: string[],
  options: { env?: NodeJS.ProcessEnv; stdin?: string } = {},
): Promise<{ stdout: string; stderr: string; code: number | null }> {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    ...options.env,
  };
  delete env.NODE_OPTIONS;
  return await new Promise((resolveRun, rejectRun) => {
    const child = execFile(
      process.execPath,
      [TSX_CLI, CLI_SRC, ...args],
      {
        cwd: DAEMON_ROOT,
        env,
        timeout: effectiveBudgetMs(15_000),
        maxBuffer: 4 * 1024 * 1024,
      },
      (err, stdout, stderr) => {
        const failed = err as { code?: number | null } | null;
        try {
          resolveRun({
            stdout: stdout ?? '',
            stderr: stderr ?? '',
            code: failed ? exitCodeOrThrow(Object.assign(failed, { stdout, stderr }), 'od CLI') : 0,
          });
        } catch (failure) {
          rejectRun(failure);
        }
      },
    );
    if (options.stdin != null) {
      child.stdin?.write(options.stdin);
    }
    child.stdin?.end();
  });
}

// Reserve a port the OS says is free, then close it, so connections fail
// with ECONNREFUSED (same rationale as cli-templates.test.ts #2428 fix:
// a `port + 1` heuristic can silently hit an unrelated server).
async function reserveAndReleasePort(): Promise<number> {
  return new Promise((resolveListen, rejectListen) => {
    const probe = http.createServer();
    probe.unref();
    probe.once('error', rejectListen);
    probe.listen(0, '127.0.0.1', () => {
      const addr = probe.address();
      if (!addr || typeof addr === 'string') {
        probe.close();
        rejectListen(new Error('probe server has no address'));
        return;
      }
      const { port } = addr;
      probe.close((err) => (err ? rejectListen(err) : resolveListen(port)));
    });
  });
}

const CONFORMANCE_REPORT: DesignConformanceReport = {
  version: 1,
  designSystem: { id: 'dce6-cloud-console', title: 'DCE6 Cloud Console' },
  file: 'page.html',
  checkedAt: '2026-11-01T00:00:00.000Z',
  sourceSha256: 'a'.repeat(64),
  summary: {
    ok: false,
    issueCount: 2,
    bySeverity: { error: 1, warning: 1, info: 0 },
    byKind: { 'token.color': 1, 'token.spacing': 1 },
    coverage: {
      declarations: { checked: 10, tokenized: 7, ratio: 0.7 },
      components: { recognized: 3, unknown: 0, byLib: { core: 3 }, byComponent: { 'core/button': 3 } },
    },
  },
  issues: [
    {
      id: 'abc123def456', kind: 'token.color', detail: 'literal', severity: 'error', actual: '#3A7BD5',
      message: 'Colour #3A7BD5 is not in the design system; closest token is --accent (#226bdb).',
      suggestion: { token: '--accent', value: '#226bdb', distance: 18 },
      location: { kind: 'rule', selector: '.link', property: 'color', source: { line: 12, column: 3 }, elements: [{ tag: 'a', selector: '[data-od-id="cluster-a"]', odId: 'cluster-a' }], elementCount: 2 },
    },
    {
      id: 'fed321cba654', kind: 'token.spacing', detail: 'literal', severity: 'warning', actual: '14px',
      message: 'Spacing 14px matches no spacing token; closest is --space-3 (12px).',
      suggestion: { token: '--space-3', value: '12px', distance: 2 },
      location: { kind: 'inline', property: 'padding', elements: [{ tag: 'div', selector: 'body > div' }], elementCount: 1 },
    },
  ],
};

describe('od lint CLI entrypoint', () => {
  let stub: StubServer;
  let fixtureDir: string;
  let cleanFile: string;

  beforeAll(async () => {
    stub = await startStubServer();
    fixtureDir = mkdtempSync(join(tmpdir(), 'od-cli-lint-'));
    cleanFile = join(fixtureDir, 'clean.html');
    writeFileSync(cleanFile, '<main><p>Hello</p></main>');
  });

  afterAll(async () => {
    await stub.close();
    rmSync(fixtureDir, { recursive: true, force: true });
  });

  it('POSTs the file body to /api/artifacts/lint and exits 0 on clean', async () => {
    stub.setResponder(() => ({ status: 200, body: { findings: [], agentMessage: '' } }));
    const before = stub.requests.length;
    const run = await runCli(['lint', cleanFile, '--daemon-url', stub.baseUrl]);
    expect(run.code).toBe(0);
    expect(run.stdout).toContain('clean — 0 findings');
    const req = stub.requests[before];
    expect(req?.method).toBe('POST');
    expect(req?.url).toBe('/api/artifacts/lint');
    expect(JSON.parse(req?.body ?? '{}')).toEqual({ html: '<main><p>Hello</p></main>' });
  });

  it('reads stdin when the file is `-` and sends it verbatim', async () => {
    stub.setResponder(() => ({ status: 200, body: { findings: [], agentMessage: '' } }));
    const before = stub.requests.length;
    const run = await runCli(['lint', '-', '--daemon-url', stub.baseUrl], {
      stdin: '<p>from stdin</p>',
    });
    expect(run.code).toBe(0);
    expect(JSON.parse(stub.requests[before]?.body ?? '{}')).toEqual({ html: '<p>from stdin</p>' });
  });

  it('exits 1 on a P0 finding at the default threshold and prints it', async () => {
    stub.setResponder(() => ({
      status: 200,
      body: { findings: [P0_FINDING], agentMessage: '<artifact-lint>x</artifact-lint>' },
    }));
    const run = await runCli(['lint', cleanFile, '--daemon-url', stub.baseUrl]);
    expect(run.code).toBe(1);
    expect(run.stdout).toContain('[P0] ai-default-indigo');
    expect(run.stdout).toContain('fix: Replace with var(--accent).');
  });

  it('exits 0 on a P1-only response at the default p0 threshold', async () => {
    stub.setResponder(() => ({ status: 200, body: { findings: [P1_FINDING], agentMessage: '' } }));
    const run = await runCli(['lint', cleanFile, '--daemon-url', stub.baseUrl]);
    expect(run.code).toBe(0);
    expect(run.stdout).toContain('[P1] slide-rhythm');
  });

  it('honors --fail-on p1 and p2 thresholds', async () => {
    stub.setResponder(() => ({ status: 200, body: { findings: [P1_FINDING], agentMessage: '' } }));
    expect((await runCli(['lint', cleanFile, '--fail-on', 'p1', '--daemon-url', stub.baseUrl])).code).toBe(1);

    stub.setResponder(() => ({ status: 200, body: { findings: [P2_FINDING], agentMessage: '' } }));
    expect((await runCli(['lint', cleanFile, '--fail-on', 'p1', '--daemon-url', stub.baseUrl])).code).toBe(0);
    expect((await runCli(['lint', cleanFile, '--fail-on', 'p2', '--daemon-url', stub.baseUrl])).code).toBe(1);
  });

  it('honors --fail-on none even with P0 findings', async () => {
    stub.setResponder(() => ({ status: 200, body: { findings: [P0_FINDING], agentMessage: '' } }));
    const run = await runCli(['lint', cleanFile, '--fail-on', 'none', '--daemon-url', stub.baseUrl]);
    expect(run.code).toBe(0);
  });

  it('prints a machine envelope with --json (counts, findings, agentMessage)', async () => {
    stub.setResponder(() => ({
      status: 200,
      body: { findings: [P0_FINDING, P1_FINDING], agentMessage: '<artifact-lint>m</artifact-lint>' },
    }));
    const run = await runCli(['lint', cleanFile, '--json', '--daemon-url', stub.baseUrl]);
    expect(run.code).toBe(1);
    const envelope = JSON.parse(run.stdout);
    expect(envelope.ok).toBe(false);
    expect(envelope.failOn).toBe('p0');
    expect(envelope.counts).toEqual({ p0: 1, p1: 1, p2: 0 });
    expect(envelope.findings).toHaveLength(2);
    expect(envelope.agentMessage).toContain('<artifact-lint>');
  });

  it('appends the agent block to human output only with --agent-message', async () => {
    stub.setResponder(() => ({
      status: 200,
      body: { findings: [P0_FINDING], agentMessage: '<artifact-lint>block</artifact-lint>' },
    }));
    const withFlag = await runCli(['lint', cleanFile, '--agent-message', '--daemon-url', stub.baseUrl]);
    expect(withFlag.stdout).toContain('<artifact-lint>block</artifact-lint>');
    const withoutFlag = await runCli(['lint', cleanFile, '--daemon-url', stub.baseUrl]);
    expect(withoutFlag.stdout).not.toContain('<artifact-lint>');
  });

  it('exits 2 on usage errors: unknown flag, bad --fail-on, missing file, empty input', async () => {
    expect((await runCli(['lint', cleanFile, '--bogus', '--daemon-url', stub.baseUrl])).code).toBe(2);
    expect((await runCli(['lint', cleanFile, '--fail-on', 'p9', '--daemon-url', stub.baseUrl])).code).toBe(2);
    expect((await runCli(['lint'])).code).toBe(2);
    const missing = await runCli(['lint', join(fixtureDir, 'nope.html'), '--daemon-url', stub.baseUrl]);
    expect(missing.code).toBe(2);
    expect(missing.stderr).toContain('cannot read');
    const empty = join(fixtureDir, 'empty.html');
    writeFileSync(empty, '');
    const emptyRun = await runCli(['lint', empty, '--daemon-url', stub.baseUrl]);
    expect(emptyRun.code).toBe(2);
    expect(emptyRun.stderr).toContain('empty input');
  });

  it('surfaces an HTTP failure as a structured nonzero exit', async () => {
    stub.setResponder(() => ({ status: 500, body: { error: 'boom' } }));
    const run = await runCli(['lint', cleanFile, '--daemon-url', stub.baseUrl]);
    expect(run.code).toBe(64);
    expect(`${run.stdout}${run.stderr}`).toContain('boom');
  });

  it('exits 3 when the daemon is unreachable', async () => {
    const port = await reserveAndReleasePort();
    const run = await runCli(['lint', cleanFile, '--daemon-url', `http://127.0.0.1:${port}`]);
    expect(run.code).toBe(3);
  });

  it('is discoverable from the root help output', async () => {
    const run = await runCli(['--help']);
    expect(run.stdout).toContain('designloom lint <file.html|->');
    expect(run.stdout).toContain('--fail-on');
  });

  // H1 — design conformance rides on the same endpoint.
  describe('--design-system', () => {
    const CONFORMANCE = CONFORMANCE_REPORT;

    it('sends the id, prints the report after the findings, and fails on an error-severity deviation', async () => {
      stub.setResponder(() => ({ status: 200, body: { findings: [], agentMessage: '', conformance: CONFORMANCE } }));
      const before = stub.requests.length;
      const run = await runCli(['lint', cleanFile, '--design-system', 'dce6-cloud-console', '--daemon-url', stub.baseUrl]);
      expect(run.code).toBe(1);
      const body = JSON.parse(stub.requests[before]?.body ?? '{}');
      expect(body).toEqual({ html: '<main><p>Hello</p></main>', designSystemId: 'dce6-cloud-console', path: cleanFile });
      expect(run.stdout).toContain('clean — 0 findings');
      expect(run.stdout).toContain('design conformance against DCE6 Cloud Console (dce6-cloud-console): 2 deviations (1 error · 1 warning)');
      expect(run.stdout).toContain('tokens: 7/10 declarations use design tokens · components: 3 recognised, 0 unknown (core 3)');
      expect(run.stdout).toContain('[error] token.color — Colour #3A7BD5');
      expect(run.stdout).toContain('at data-od-id="cluster-a" L12:3 (+1 more)');
      expect(run.stdout).toContain('at body > div');
    });

    it('does not fail on warnings only, and --json carries the report verbatim', async () => {
      const warningsOnly: DesignConformanceReport = {
        ...CONFORMANCE,
        summary: { ...CONFORMANCE.summary, ok: true, issueCount: 1, bySeverity: { error: 0, warning: 1, info: 0 } },
        issues: [CONFORMANCE.issues[1]!],
      };
      stub.setResponder(() => ({ status: 200, body: { findings: [], agentMessage: '', conformance: warningsOnly } }));
      const run = await runCli(['lint', cleanFile, '--design-system', 'dce6-cloud-console', '--json', '--daemon-url', stub.baseUrl]);
      expect(run.code).toBe(0);
      const envelope = JSON.parse(run.stdout);
      expect(envelope.ok).toBe(true);
      expect(envelope.conformance).toEqual(warningsOnly);
    });

    it('reads a local package folder and sends its files inline', async () => {
      const pkg = join(fixtureDir, 'my-brand');
      const { mkdirSync } = await import('node:fs');
      mkdirSync(pkg, { recursive: true });
      writeFileSync(join(pkg, 'tokens.css'), ':root { --accent: #226bdb; }');
      writeFileSync(join(pkg, 'components.manifest.json'), '{"schemaVersion":1,"groups":[]}');
      stub.setResponder(() => ({ status: 200, body: { findings: [], agentMessage: '', conformance: { ...CONFORMANCE, summary: { ...CONFORMANCE.summary, ok: true, issueCount: 0, bySeverity: { error: 0, warning: 0, info: 0 }, byKind: {} }, issues: [] } } }));
      const before = stub.requests.length;
      const run = await runCli(['lint', cleanFile, '--design-system', pkg, '--daemon-url', stub.baseUrl]);
      expect(run.code).toBe(0);
      const body = JSON.parse(stub.requests[before]?.body ?? '{}');
      expect(body.designSystemId).toBe('my-brand');
      expect(body.designSystemSources).toEqual({ tokensCss: ':root { --accent: #226bdb; }', componentsManifestJson: '{"schemaVersion":1,"groups":[]}' });
      expect(run.stdout).toContain('no deviations');
    });

    it('respects --fail-on none even for error-severity deviations', async () => {
      stub.setResponder(() => ({ status: 200, body: { findings: [], agentMessage: '', conformance: CONFORMANCE } }));
      const run = await runCli(['lint', cleanFile, '--design-system', 'dce6-cloud-console', '--fail-on', 'none', '--daemon-url', stub.baseUrl]);
      expect(run.code).toBe(0);
      expect(run.stdout).toContain('2 deviations');
    });

    it('explains a page the daemon skipped as too large', async () => {
      const skipped: DesignConformanceReport = {
        ...CONFORMANCE,
        summary: { ...CONFORMANCE.summary, ok: true, issueCount: 0, bySeverity: { error: 0, warning: 0, info: 0 }, byKind: {} },
        issues: [],
        skipped: { reason: 'too-large', bytes: 4_000_000, elements: 30_000, maxBytes: 1_500_000, maxElements: 15_000, maxDepth: 256 },
      };
      stub.setResponder(() => ({ status: 200, body: { findings: [], agentMessage: '', conformance: skipped } }));
      const run = await runCli(['lint', cleanFile, '--design-system', 'x', '--daemon-url', stub.baseUrl]);
      expect(run.code).toBe(0);
      expect(run.stdout).toContain('not checked — the page is too large (4000000 bytes, 30000 elements');
    });

    it('warns on stderr when the daemon resolved no design system', async () => {
      stub.setResponder(() => ({ status: 200, body: { findings: [], agentMessage: '' } }));
      const run = await runCli(['lint', cleanFile, '--design-system', 'ghost', '--daemon-url', stub.baseUrl]);
      expect(run.code).toBe(0);
      expect(run.stderr).toContain('design system not found: ghost');
    });

    it('exits 2 for a folder without tokens.css', async () => {
      const bare = join(fixtureDir, 'not-a-package');
      const { mkdirSync } = await import('node:fs');
      mkdirSync(bare, { recursive: true });
      const run = await runCli(['lint', cleanFile, '--design-system', bare, '--daemon-url', stub.baseUrl]);
      expect(run.code).toBe(2);
      expect(run.stderr).toContain('without tokens.css');
    });
  });

  // H1 — the project-page half of the dual track: same route the viewer reads.
  describe('od project conformance', () => {
    it('GETs the per-page route, prints the report, and exits 1 on error-severity deviations', async () => {
      stub.setResponder((req) => req.url === '/api/projects/p1/files/pages/home.html/conformance'
        ? { status: 200, body: { designSystemId: 'dce6-cloud-console', report: CONFORMANCE_REPORT } }
        : { status: 404, body: { error: { code: 'FILE_NOT_FOUND', message: 'file not found' } } });
      const before = stub.requests.length;
      const run = await runCli(['project', 'conformance', 'p1', 'pages/home.html', '--daemon-url', stub.baseUrl]);
      expect(stub.requests[before]?.method).toBe('GET');
      expect(stub.requests[before]?.url).toBe('/api/projects/p1/files/pages/home.html/conformance');
      expect(run.code).toBe(1);
      expect(run.stdout).toContain('design conformance against DCE6 Cloud Console (dce6-cloud-console): 2 deviations');
      expect(run.stdout).toContain('at data-od-id="cluster-a" L12:3 (+1 more)');
    });

    it('prints the route response verbatim with --json and explains a project without a design system', async () => {
      stub.setResponder(() => ({ status: 200, body: { designSystemId: null, report: null, reason: 'no-design-system' } }));
      const json = await runCli(['project', 'conformance', 'p1', 'home.html', '--json', '--daemon-url', stub.baseUrl]);
      expect(json.code).toBe(0);
      expect(JSON.parse(json.stdout)).toEqual({ designSystemId: null, report: null, reason: 'no-design-system' });
      const human = await runCli(['project', 'conformance', 'p1', 'home.html', '--daemon-url', stub.baseUrl]);
      expect(human.stdout).toContain('this project has no design system');
    });

    it('exits 2 without a page path and 1 on an HTTP failure', async () => {
      expect((await runCli(['project', 'conformance', 'p1', '--daemon-url', stub.baseUrl])).code).toBe(2);
      stub.setResponder(() => ({ status: 404, body: { error: { code: 'FILE_NOT_FOUND', message: 'file not found' } } }));
      const run = await runCli(['project', 'conformance', 'p1', 'missing.html', '--daemon-url', stub.baseUrl]);
      expect(run.code).toBe(1);
      expect(run.stderr).toContain('file not found (FILE_NOT_FOUND)');
    });
  });
});
