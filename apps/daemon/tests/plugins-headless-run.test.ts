// Plan §3.F4 / spec §8 e2e-3 anchor.
//
// Verifies the headless `od plugin install → project create → run start`
// loop end-to-end at the HTTP layer (the same paths the CLI subcommands
// from §3.F1 / §3.F2 hit). Without an actual agent backend we can't
// assert "first ND-JSON event has kind='pipeline_stage_started'" — that
// requires the run-time pipeline runner being wired into the live agent
// loop. What we can lock today:
//
//   1. POST /api/plugins/install (local fixture) succeeds.
//   2. POST /api/projects { pluginId, pluginInputs } → 200 +
//      appliedPluginSnapshotId pinned to the new project.
//   3. POST /api/runs { projectId, pluginId, pluginInputs } → 202 +
//      runId.
//   4. GET /api/runs/:id surfaces appliedPluginSnapshotId on the run
//      status body so a code agent that polled status (rather than
//      streaming events) can still reach the snapshot id.
//   5. POST /api/applied-plugins/:id is fetchable and returns the same
//      snapshot a replay would re-launch against.
//
// Once the pipeline runner is wired into startChatRun (deferred to the
// Phase 1 follow-up that lands a fully-driven agent loop), this test
// gets extended to assert the first SSE event is `pipeline_stage_started`.

import type http from 'node:http';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import path from 'node:path';
import url from 'node:url';
import { promisify } from 'node:util';
import { startServer } from '../src/server.js';
import { effectiveBudgetMs, exitCodeOrThrow } from './helpers/subprocess.js';

const __dirname = path.dirname(url.fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '../../..');
const FIXTURE_DIR = path.join(__dirname, 'fixtures', 'plugin-fixtures', 'sample-plugin');
const CLI_SRC = path.join(__dirname, '../src/cli.ts');
const TSX_CLI = path.join(REPO_ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs');
const execFileP = promisify(execFile);

let server: http.Server;
let baseUrl: string;
let shutdown: (() => Promise<void> | void) | undefined;

beforeAll(async () => {
  const started = (await startServer({ port: 0, returnServer: true })) as {
    url: string;
    server: http.Server;
    shutdown?: () => Promise<void> | void;
  };
  baseUrl = started.url;
  server = started.server;
  shutdown = started.shutdown;
});

afterAll(async () => {
  await Promise.resolve(shutdown?.());
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

async function withFakeAgent<T>(
  binName: string,
  script: string,
  run: () => Promise<T>,
): Promise<T> {
  const dir = await mkdtemp(path.join(tmpdir(), 'od-headless-agent-bin-'));
  const oldPath = process.env.PATH;
  try {
    if (process.platform === 'win32') {
      const runner = path.join(dir, `${binName}-runner.cjs`);
      await writeFile(runner, script);
      await writeFile(
        path.join(dir, `${binName}.cmd`),
        `@echo off\r\nnode "${runner}" %*\r\n`,
      );
    } else {
      const bin = path.join(dir, binName);
      await writeFile(bin, `#!/usr/bin/env node\n${script}`);
      await chmod(bin, 0o755);
    }
    process.env.PATH = `${dir}${path.delimiter}${oldPath ?? ''}`;
    return await run();
  } finally {
    if (oldPath === undefined) {
      delete process.env.PATH;
    } else {
      process.env.PATH = oldPath;
    }
    await rm(dir, { recursive: true, force: true });
  }
}

async function withHeadlessOpencode<T>(run: () => Promise<T>): Promise<T> {
  return await withFakeAgent(
    'opencode',
    `
process.stdin.resume();
process.stdin.on('end', () => {
  console.log(JSON.stringify({ type: 'text', part: { text: 'headless-ok' } }));
});
`,
    run,
  );
}

async function runCli(
  args: string[],
  options: { timeout?: number } = {},
): Promise<{ stdout: string; stderr: string }> {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    OD_DAEMON_URL: baseUrl,
  };
  delete env.NODE_OPTIONS;
  return await execFileP(process.execPath, [TSX_CLI, CLI_SRC, ...args], {
    cwd: path.join(__dirname, '..'),
    env,
    timeout: effectiveBudgetMs(options.timeout ?? 20_000),
    maxBuffer: 10 * 1024 * 1024,
  }) as { stdout: string; stderr: string };
}

async function runCliResult(
  args: string[],
  options: { timeout?: number } = {},
): Promise<{ stdout: string; stderr: string; code: number | null }> {
  try {
    const { stdout, stderr } = await runCli(args, options);
    return { stdout, stderr, code: 0 };
  } catch (err) {
    const failed = err as { stdout?: string; stderr?: string; code?: number | null };
    return {
      stdout: failed.stdout ?? '',
      stderr: failed.stderr ?? '',
      code: exitCodeOrThrow(failed, 'od CLI'),
    };
  }
}

async function readSseUntilSuccess(resp: Response) {
  if (!resp.body) throw new Error('install: no body');
  const reader = resp.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const blocks = buffer.split('\n\n');
    buffer = blocks.pop() ?? '';
    for (const block of blocks) {
      const eventLine = block.split('\n').find((l) => l.startsWith('event: '));
      const dataLine  = block.split('\n').find((l) => l.startsWith('data: '));
      const event = eventLine ? eventLine.slice('event: '.length) : '';
      const data  = dataLine  ? JSON.parse(dataLine.slice('data: '.length)) : null;
      if (event === 'success') return data;
      if (event === 'error') throw new Error(data?.message ?? 'install failed');
    }
  }
  throw new Error('install stream ended without success');
}

describe('Plan §8 e2e-3 (entry slice) — headless install → project → run', () => {
  it('duplicates a bundled HTML example into a project without starting a run', async () => {
    const listResp = await fetch(`${baseUrl}/api/plugins`);
    expect(listResp.status).toBe(200);
    const listBody = (await listResp.json()) as {
      plugins?: Array<{
        id: string;
        title?: string;
        manifest?: { name?: string; od?: { preview?: { entry?: string } } };
      }>;
    };
    const plugin = (listBody.plugins ?? []).find((record) =>
      record.id === 'example-mobile-app' ||
      record.manifest?.name === 'example-mobile-app' ||
      record.title === 'Mobile App',
    );
    expect(plugin).toBeTruthy();

    const duplicateResp = await fetch(
      `${baseUrl}/api/plugins/${encodeURIComponent(plugin!.id)}/duplicate-project`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'Duplicated mobile app' }),
      },
    );
    expect(duplicateResp.status).toBe(201);
    const duplicateBody = (await duplicateResp.json()) as {
      ok: true;
      projectId: string;
      conversationId: string;
      relPath: string;
      sourcePluginId: string;
      sourceEntry: string;
      copiedFiles: number;
      project: {
        id: string;
        name: string;
        pendingPrompt?: string | null;
        metadata?: {
          kind?: string;
          duplicatedFromPluginId?: string;
          duplicatedFromPluginEntry?: string;
          entryFile?: string;
        };
      };
    };
    expect(duplicateBody.ok).toBe(true);
    expect(duplicateBody.projectId).toBeTruthy();
    expect(duplicateBody.conversationId).toBeTruthy();
    expect(duplicateBody.relPath).toBe('index.html');
    expect(duplicateBody.sourcePluginId).toBe(plugin!.id);
    expect(duplicateBody.sourceEntry).toMatch(/example\.html$/);
    expect(duplicateBody.copiedFiles).toBeGreaterThan(0);
    expect(duplicateBody.project.name).toBe('Duplicated mobile app');
    expect(duplicateBody.project.pendingPrompt ?? null).toBeNull();
    expect(duplicateBody.project.metadata).toMatchObject({
      kind: 'prototype',
      duplicatedFromPluginId: plugin!.id,
      duplicatedFromPluginEntry: duplicateBody.sourceEntry,
      entryFile: 'index.html',
    });

    const filesResp = await fetch(
      `${baseUrl}/api/projects/${encodeURIComponent(duplicateBody.projectId)}/files`,
    );
    expect(filesResp.status).toBe(200);
    const filesBody = (await filesResp.json()) as { files: Array<{ name: string }> };
    const fileNames = filesBody.files.map((file) => file.name).sort();
    expect(fileNames).toContain('index.html');
    expect(fileNames).toContain('assets/template.html');

    const runsResp = await fetch(
      `${baseUrl}/api/runs?projectId=${encodeURIComponent(duplicateBody.projectId)}`,
    );
    expect(runsResp.status).toBe(200);
    const runsBody = (await runsResp.json()) as { runs?: unknown[] };
    expect(runsBody.runs ?? []).toHaveLength(0);

    await fetch(`${baseUrl}/api/projects/${encodeURIComponent(duplicateBody.projectId)}`, {
      method: 'DELETE',
    }).catch(() => {});
  });

  it('rejects bundled examples that reference local files outside the duplicated directory', async () => {
    const listResp = await fetch(`${baseUrl}/api/plugins`);
    expect(listResp.status).toBe(200);
    const listBody = (await listResp.json()) as {
      plugins?: Array<{
        id: string;
        manifest?: { name?: string };
      }>;
    };
    const plugin = (listBody.plugins ?? []).find((record) =>
      record.id === 'example-open-design-landing-deck' ||
      record.manifest?.name === 'example-open-design-landing-deck',
    );
    expect(plugin).toBeTruthy();

    const duplicateResp = await fetch(
      `${baseUrl}/api/plugins/${encodeURIComponent(plugin!.id)}/duplicate-project`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'Broken duplicate should fail' }),
      },
    );

    expect(duplicateResp.status).toBe(422);
    const body = (await duplicateResp.json()) as {
      error?: { code?: string; message?: string };
    };
    expect(body.error).toMatchObject({
      code: 'UNSUPPORTED_DUPLICATE_DEPENDENCIES',
    });
    expect(body.error?.message).toContain('../open-design-landing/assets/hero.png');
  });

  it('surfaces duplicate daemon errors through CLI structured stderr', async () => {
    const result = await runCliResult([
      'plugin',
      'duplicate',
      'example-open-design-landing-deck',
      '--json',
    ]);

    expect(result.code).toBe(1);
    expect(result.stdout).toBe('');
    const body = JSON.parse(result.stderr.trim()) as {
      error?: { code?: string; message?: string };
    };
    expect(body.error?.code).toBe('UNSUPPORTED_DUPLICATE_DEPENDENCIES');
    expect(body.error?.message).toContain('../open-design-landing/assets/hero.png');
  });

  it('creates a share project for publishing a user plugin; official-catalog contribution is retired', async () => {
    const installResp = await fetch(`${baseUrl}/api/plugins/install`, {
      method:  'POST',
      headers: { 'content-type': 'application/json', accept: 'text/event-stream' },
      body:    JSON.stringify({ source: FIXTURE_DIR }),
    });
    expect(installResp.status).toBe(200);
    const installSuccess = await readSseUntilSuccess(installResp);
    expect(installSuccess?.plugin?.id).toBe('sample-plugin');

    const shareResp = await fetch(`${baseUrl}/api/plugins/sample-plugin/share-project`, {
      method:  'POST',
      headers: { 'content-type': 'application/json' },
      body:    JSON.stringify({ action: 'publish-github', locale: 'en' }),
    });
    expect(shareResp.status).toBe(200);
    const shareBody = (await shareResp.json()) as {
      ok: boolean;
      project: { id: string; pendingPrompt?: string };
      conversationId: string;
      appliedPluginSnapshotId?: string;
      actionPluginId: string;
      sourcePluginId: string;
      stagedPath: string;
      prompt: string;
    };
    expect(shareBody.ok).toBe(true);
    expect(shareBody.actionPluginId).toBe('od-plugin-publish-github');
    expect(shareBody.sourcePluginId).toBe('sample-plugin');
    expect(shareBody.appliedPluginSnapshotId).toBeTruthy();
    expect(shareBody.stagedPath).toBe('plugin-source/sample-plugin');
    expect(shareBody.prompt).toContain('Publish the local Design Loom plugin');
    expect(shareBody.prompt).toContain('/api/projects/$OD_PROJECT_ID/plugins/publish-github');
    expect(shareBody.prompt).toContain('plugin-source/sample-plugin');
    expect(shareBody.project.pendingPrompt).toBe(shareBody.prompt);

    const filesResp = await fetch(
      `${baseUrl}/api/projects/${encodeURIComponent(shareBody.project.id)}/files`,
    );
    expect(filesResp.status).toBe(200);
    const filesBody = (await filesResp.json()) as { files: Array<{ name: string }> };
    const fileNames = filesBody.files.map((file) => file.name).sort();
    expect(fileNames).toContain('plugin-source/sample-plugin/open-design.json');
    expect(fileNames).toContain('plugin-source/sample-plugin/SKILL.md');

    const snapshotResp = await fetch(
      `${baseUrl}/api/applied-plugins/${encodeURIComponent(shareBody.appliedPluginSnapshotId!)}`,
    );
    expect(snapshotResp.status).toBe(200);
    const snapshot = (await snapshotResp.json()) as {
      pluginId: string;
      inputs?: Record<string, string | number | boolean>;
    };
    expect(snapshot.pluginId).toBe('od-plugin-publish-github');
    expect(snapshot.inputs).toMatchObject({
      source_plugin_id: 'sample-plugin',
      plugin_context_path: 'plugin-source/sample-plugin',
    });

    const contributeResp = await fetch(`${baseUrl}/api/plugins/sample-plugin/share-project`, {
      method:  'POST',
      headers: { 'content-type': 'application/json' },
      body:    JSON.stringify({ action: 'contribute-open-design', locale: 'en' }),
    });
    // Contributing to the official catalog is retired (e37fb13607): no share
    // project is created and the answer is the official-service refusal.
    expect(contributeResp.status).toBe(409);
    expect(await contributeResp.json()).toMatchObject({
      error: { code: 'OFFICIAL_SERVICE_DISABLED', details: { service: 'official_plugin_submission' } },
    });

    const locator = process.platform === 'win32' ? 'where' : 'which';
    const realGit = ((await execFileP(locator, ['git'])).stdout as string)
      .split(/\r?\n/)
      .find(Boolean)
      ?.trim();
    expect(realGit).toBeTruthy();
    const previousRealGit = process.env.OD_REAL_GIT;
    const previousGitAuthorName = process.env.GIT_AUTHOR_NAME;
    const previousGitAuthorEmail = process.env.GIT_AUTHOR_EMAIL;
    const previousGitCommitterName = process.env.GIT_COMMITTER_NAME;
    const previousGitCommitterEmail = process.env.GIT_COMMITTER_EMAIL;
    process.env.OD_REAL_GIT = realGit;
    process.env.GIT_AUTHOR_NAME = 'OpenDesign Test';
    process.env.GIT_AUTHOR_EMAIL = 'open-design-test@example.com';
    process.env.GIT_COMMITTER_NAME = 'OpenDesign Test';
    process.env.GIT_COMMITTER_EMAIL = 'open-design-test@example.com';
    try {
      await withFakeAgent(
        'gh',
        `
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const args = process.argv.slice(2);
function ok(text) {
  if (text) process.stdout.write(text + '\\n');
  process.exit(0);
}
if (args[0] === '--version') ok('gh version 2.0.0');
if (args[0] === 'auth' && args[1] === 'status') ok('Logged in to github.com account test-user');
if (args[0] === 'api' && args[1] === 'user') ok('test-user');
if (args[0] === 'repo' && args[1] === 'create') ok('https://github.com/test-user/' + args[2]);
if (args[0] === 'repo' && args[1] === 'view') {
  const repo = args[2] || '';
  if (!args.includes('--json') && (repo === 'test-user/sample-plugin' || repo.endsWith('/sample-plugin'))) {
    console.error('GraphQL: Could not resolve to a Repository with the name "' + repo + '".');
    process.exit(1);
  }
  if (args.includes('--json')) {
    const fullName = repo || 'test-user/sample-plugin';
    ok(JSON.stringify({ nameWithOwner: fullName, url: 'https://github.com/' + fullName }));
  }
  ok('https://github.com/test-user/' + path.basename(process.cwd()));
}
if (args[0] === 'repo' && args[1] === 'fork') ok('forked nexu-io/open-design');
if (args[0] === 'repo' && args[1] === 'clone') {
  const dest = args[3] || path.basename(args[2]);
  fs.mkdirSync(dest, { recursive: true });
  const init = spawnSync(process.env.OD_REAL_GIT, ['init'], { cwd: dest, stdio: 'inherit' });
  process.exit(init.status ?? 0);
}
if (args[0] === 'pr' && args[1] === 'create') ok('https://github.com/nexu-io/open-design/pull/123');
console.error('unexpected gh command: ' + args.join(' '));
process.exit(1);
`,
        async () => {
          await withFakeAgent(
            'git',
            `
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const args = process.argv.slice(2);
if (args[0] === 'push') {
  console.log('pushed');
  process.exit(0);
}
if (args[0] === 'sparse-checkout') {
  process.exit(0);
}
if (args[0] === 'checkout' && args[1] === '-b' && args[2]) {
  const branch = spawnSync(
    process.env.OD_REAL_GIT,
    ['symbolic-ref', 'HEAD', 'refs/heads/' + args[2]],
    { cwd: process.cwd(), encoding: 'utf8' },
  );
  if (branch.stderr) process.stderr.write(branch.stderr);
  process.exit(branch.status ?? 0);
}
if (args[0] === 'clone') {
  const dest = args[args.length - 1];
  fs.mkdirSync(dest, { recursive: true });
  const init = spawnSync(process.env.OD_REAL_GIT, ['init'], { cwd: dest, encoding: 'utf8' });
  if (init.status !== 0) {
    if (init.stderr) process.stderr.write(init.stderr);
    process.exit(init.status ?? 1);
  }
  const branch = spawnSync(
    process.env.OD_REAL_GIT,
    ['symbolic-ref', 'HEAD', 'refs/heads/main'],
    { cwd: dest, encoding: 'utf8' },
  );
  if (branch.status !== 0) {
    if (branch.stderr) process.stderr.write(branch.stderr);
    process.exit(branch.status ?? 1);
  }
  const remote = args.find((arg) => String(arg).startsWith('https://')) || 'https://github.com/test-user/open-design.git';
  const remoteAdd = spawnSync(process.env.OD_REAL_GIT, ['remote', 'add', 'origin', remote], { cwd: dest, encoding: 'utf8' });
  if (remoteAdd.status !== 0) {
    if (remoteAdd.stderr) process.stderr.write(remoteAdd.stderr);
    process.exit(remoteAdd.status ?? 1);
  }
  process.exit(0);
}
const result = spawnSync(process.env.OD_REAL_GIT, args, {
  cwd: process.cwd(),
  env: process.env,
  encoding: 'utf8',
});
if (result.stdout) process.stdout.write(result.stdout);
if (result.stderr) process.stderr.write(result.stderr);
process.exit(result.status ?? 0);
`,
            async () => {
              const publishEndpointResp = await fetch(
                `${baseUrl}/api/projects/${encodeURIComponent(shareBody.project.id)}/plugins/publish-github`,
                {
                  method: 'POST',
                  headers: { 'content-type': 'application/json' },
                  body: JSON.stringify({ path: shareBody.stagedPath }),
                },
              );
              expect(publishEndpointResp.status).toBe(200);
              const publishEndpointBody = (await publishEndpointResp.json()) as {
                ok: boolean;
                url?: string;
              };
              expect(publishEndpointBody.ok).toBe(true);
              expect(publishEndpointBody.url).toBe('https://github.com/test-user/sample-plugin');

              const contributeEndpointResp = await fetch(
                `${baseUrl}/api/projects/${encodeURIComponent(shareBody.project.id)}/plugins/contribute-open-design`,
                {
                  method: 'POST',
                  headers: { 'content-type': 'application/json' },
                  body: JSON.stringify({ path: shareBody.stagedPath }),
                },
              );
              expect(contributeEndpointResp.status).toBe(409);
              expect(await contributeEndpointResp.json()).toMatchObject({ error: { code: 'OFFICIAL_SERVICE_DISABLED' } });
            },
          );
        },
      );
    } finally {
      if (previousRealGit === undefined) {
        delete process.env.OD_REAL_GIT;
      } else {
        process.env.OD_REAL_GIT = previousRealGit;
      }
      if (previousGitAuthorName === undefined) {
        delete process.env.GIT_AUTHOR_NAME;
      } else {
        process.env.GIT_AUTHOR_NAME = previousGitAuthorName;
      }
      if (previousGitAuthorEmail === undefined) {
        delete process.env.GIT_AUTHOR_EMAIL;
      } else {
        process.env.GIT_AUTHOR_EMAIL = previousGitAuthorEmail;
      }
      if (previousGitCommitterName === undefined) {
        delete process.env.GIT_COMMITTER_NAME;
      } else {
        process.env.GIT_COMMITTER_NAME = previousGitCommitterName;
      }
      if (previousGitCommitterEmail === undefined) {
        delete process.env.GIT_COMMITTER_EMAIL;
      } else {
        process.env.GIT_COMMITTER_EMAIL = previousGitCommitterEmail;
      }
    }
  }, 120_000);
});
