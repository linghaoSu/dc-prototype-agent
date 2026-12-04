// F10a — invariant: a credential stored in `app-config.json` under
// `agentCliEnv[agent][name]`, `name ∈ CREDENTIAL_ENV_NAMES`, never leaves the
// daemon over HTTP in plaintext, and a client that echoes the daemon's own
// response back cannot overwrite, clear, or persist anything other than the
// value the daemon already holds.
//
// Exercised at the HTTP boundary through the real server so the masking
// covers the exact bodies the web and `od` see, not just the helpers.

import type http from 'node:http';
import { promises as fsp } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import JSZip from 'jszip';

import { readAppConfig, writeAppConfig } from '../../src/app-config.js';
import { createDiagnosticsExportHandler } from '../../src/diagnostics-export.js';
import { startServer } from '../../src/server.js';

interface StartedServer {
  url: string;
  server: http.Server;
}

const dataDir = process.env.OD_DATA_DIR as string;

const CLAUDE_KEY = 'sk-live-claude-1234';
const CODEX_KEY = 'sk-live-codex-5678';

let baseUrl: string;
let server: http.Server;

async function putConfig(body: unknown): Promise<Response> {
  return fetch(`${baseUrl}/api/app-config`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

async function getConfig(): Promise<{ status: number; text: string; body: any }> {
  const res = await fetch(`${baseUrl}/api/app-config`);
  const text = await res.text();
  return { status: res.status, text, body: JSON.parse(text) };
}

beforeAll(async () => {
  const started = (await startServer({ port: 0, returnServer: true })) as StartedServer;
  baseUrl = started.url;
  server = started.server;
});

afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

beforeEach(async () => {
  const res = await putConfig({
    agentId: 'claude',
    agentCliEnv: seededAgentCliEnv,
    agentCliEnvIntent: { claude: { apiKeyOverride: true }, codex: { apiKeyOverride: true } },
  });
  expect(res.status).toBe(200);
});

const seededAgentCliEnv = {
  claude: { ANTHROPIC_BASE_URL: 'https://proxy.example/anthropic', ANTHROPIC_API_KEY: CLAUDE_KEY },
  codex: { OPENAI_API_KEY: CODEX_KEY },
};

function expectNoPlaintext(text: string): void {
  for (const secret of [CLAUDE_KEY, CODEX_KEY]) {
    expect(text).not.toContain(secret);
  }
}

describe('PUT /api/app-config', () => {
  it('echoes a masked config, never the plaintext it just stored', async () => {
    const res = await putConfig({ agentCliEnv: seededAgentCliEnv });
    expect(res.status).toBe(200);
    const text = await res.text();
    expectNoPlaintext(text);
    expect(JSON.parse(text).config.agentCliEnv.claude.ANTHROPIC_API_KEY).toBe('od:masked:1234');
  });

  it('is a no-op on disk when the body is the preceding GET body', async () => {
    const before = await readAppConfig(dataDir);
    const { body } = await getConfig();
    const res = await putConfig(body.config);
    expect(res.status).toBe(200);
    const after = await readAppConfig(dataDir);
    expect(after.agentCliEnv).toEqual(before.agentCliEnv);
    expect(after.agentCliEnvIntent).toEqual(before.agentCliEnvIntent);
    const raw = await fsp.readFile(path.join(dataDir, 'app-config.json'), 'utf8');
    expect(raw).not.toContain('credentialSource');
    expect(raw).not.toContain('od:masked');
  });
});

describe('leak regressions on neighbouring read surfaces', () => {
  it('GET /api/agents and its SSE variant carry no stored credential', async () => {
    const list = await fetch(`${baseUrl}/api/agents`);
    expect(list.status).toBe(200);
    expectNoPlaintext(await list.text());

    const stream = await fetch(`${baseUrl}/api/agents?stream=1`);
    expect(stream.status).toBe(200);
    expectNoPlaintext(await stream.text());
  });

  it('writeAppConfig bypassing the route still never persists a placeholder', async () => {
    await writeAppConfig(dataDir, {
      agentCliEnv: { codex: { OPENAI_API_KEY: 'od:masked:' } },
    });
    const raw = await fsp.readFile(path.join(dataDir, 'app-config.json'), 'utf8');
    expect(raw).not.toContain('od:masked');
  });
});
