// F11c §7.3 — `GET /api/agents` on a multi-user daemon detects with a
// credential-FREE copy of the stored app-config env (strip, never reveal: a
// `--version` probe needs none), so no stored provider key reaches the detection
// subprocess env and the hub is never consulted. Single-user passes the stored
// env through unchanged.

import express from 'express';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
const detectedAgents = [
  { id: 'claude', installed: true, authenticated: true },
  { id: 'codex', installed: true, authenticated: true },
];
const detectAgents = vi.fn(async (_env: unknown, _options?: unknown) => detectedAgents);
vi.mock('../src/agents.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/agents.js')>();
  return {
    ...actual,
    detectAgents: (env: unknown, options?: unknown) => detectAgents(env, options),
    detectAgentsStream: async function* (env: unknown, options?: unknown) {
      for (const agent of await detectAgents(env, options)) yield agent;
    },
  };
});

import { writeAppConfig } from '../src/app-config.js';
import { isLocalSameOrigin } from '../src/origin-validation.js';
import { registerStaticResourceRoutes } from '../src/routes/static-resource.js';
const VALUES = ['sk-shared-claude-0001', 'sk-shared-codex-0001', 'sk-shared-openai-0001'];

let server: http.Server | null = null;
let tempRoot: string;
let hubRequests = 0;

beforeEach(() => {
  tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'od-agents-mu-'));
  detectAgents.mockClear();
  hubRequests = 0;
});

afterEach(async () => {
  if (server) {
    const toClose = server;
    server = null;
    await new Promise<void>((resolve) => toClose.close(() => resolve()));
  }
  fs.rmSync(tempRoot, { recursive: true, force: true });
});

const STORED = {
  claude: { ANTHROPIC_API_KEY: 'sk-shared-claude-0001', ANTHROPIC_BASE_URL: 'https://claude.example', CLAUDE_BIN: '/opt/claude' },
  codex: { CODEX_API_KEY: 'sk-shared-codex-0001', OPENAI_API_KEY: 'sk-shared-openai-0001', CODEX_HOME: '/shared/codex' },
};

async function start(options: { multiUser: boolean }): Promise<string> {
  const app = express();
  app.use(express.json());
  const dataDir = path.join(tempRoot, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  await writeAppConfig(dataDir, { agentCliEnv: STORED });
  registerStaticResourceRoutes(app, {
    db: {} as any,
    http: {
      createSseResponse: () => undefined,
      isLocalSameOrigin,
      requireLocalDaemonRequest: (_req: unknown, _res: unknown, next: () => void) => next(),
      resolvedPortRef: { get current() { const a = server?.address(); return typeof a === 'object' && a ? a.port : 0; } },
      sendApiError: (res: express.Response, status: number, code: string, message: string) => res.status(status).json({ error: message, code }),
      sendLiveArtifactRouteError: () => undefined,
      sendMulterError: () => undefined,
    },
    paths: {
      ARTIFACTS_DIR: path.join(tempRoot, 'artifacts'), BRANDS_DIR: path.join(tempRoot, 'brands'), BUNDLED_PETS_DIR: path.join(tempRoot, 'pets'),
      CRAFT_DIR: path.join(tempRoot, 'craft'), DESIGN_SYSTEMS_DIR: path.join(tempRoot, 'design-systems'), DESIGN_TEMPLATES_DIR: path.join(tempRoot, 'design-templates'),
      LIBRARY_DIR: path.join(tempRoot, 'library'), OD_BIN: path.join(tempRoot, 'od'), PROJECT_ROOT: tempRoot, PROJECTS_DIR: path.join(tempRoot, 'projects'),
      PROMPT_TEMPLATES_DIR: path.join(tempRoot, 'prompt-templates'), RUNTIME_DATA_DIR: dataDir, RUNTIME_DATA_DIR_CANONICAL: dataDir,
      SKILLS_DIR: path.join(tempRoot, 'skills'), USER_DESIGN_SYSTEMS_DIR: path.join(tempRoot, 'uds'), USER_DESIGN_TEMPLATES_DIR: path.join(tempRoot, 'udt'), USER_SKILLS_DIR: path.join(tempRoot, 'us'),
    },
    resources: {
      listAllDesignSystems: async () => [], listAllSkills: async () => [], listAllDesignTemplates: async () => [], listAllSkillLikeEntries: async () => [],
      mimeFor: () => 'application/octet-stream',
    },
    multiUser: options.multiUser,
  } as any);
  server = http.createServer(app);
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
  const address = server.address() as { port: number };
  return `http://127.0.0.1:${address.port}`;
}

describe('GET /api/agents on a multi-user daemon (F11c §7.3)', () => {

  it('SSE branch strips identically', async () => {
    const baseUrl = await start({ multiUser: true });
    const res = await fetch(`${baseUrl}/api/agents?stream=1`);
    expect(res.status).toBe(200);
    const body = await res.text();
    expect(detectAgents).toHaveBeenCalledTimes(1);
    const serialized = JSON.stringify(detectAgents.mock.calls[0]![0]);
    for (const value of VALUES) expect(serialized, value).not.toContain(value);
    expect(detectAgents.mock.calls[0]![1]).toEqual({ probeAuth: false });
    expect(body).toContain(`event: agent\ndata: ${JSON.stringify(detectedAgents[0])}`);
    expect(body).toContain(`event: agent\ndata: ${JSON.stringify(detectedAgents[1])}`);
  });

  it('refuses a request-supplied agentCliEnv (400) before detection', async () => {
    const baseUrl = await start({ multiUser: true });
    const res = await fetch(`${baseUrl}/api/agents?agentCliEnv=%7B%7D`);
    expect(res.status).toBe(400);
    expect(detectAgents).not.toHaveBeenCalled();
  });
});

describe('GET /api/agents in single-user mode (unchanged)', () => {
  it('passes the stored env through verbatim', async () => {
    const baseUrl = await start({ multiUser: false });
    const res = await fetch(`${baseUrl}/api/agents`);
    expect(res.status).toBe(200);
    expect(detectAgents).toHaveBeenCalledTimes(1);
    expect(detectAgents.mock.calls[0]![0]).toEqual(STORED);
    expect(detectAgents.mock.calls[0]![1]).toBeUndefined();
  });
});
