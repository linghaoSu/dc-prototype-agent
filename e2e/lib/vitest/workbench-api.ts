import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import type {
  RequirementsConfirmResponse,
  RequirementsCreateRequest,
  RequirementsStatusResponse,
  RequirementSummary,
} from '@open-design/contracts';
import {
  createCollabHubCore,
  listenCollabHub,
  type CollabHubCore,
  type CollabHubOptions,
  type ListeningHubServer,
} from '../collab-hub-core/index.ts';
import { startFakeGitLab, type FakeGitLab } from '../collab-hub-core/fake-gitlab.ts';
import { createFakeAgentRuntimes, type FakeAgentId, type FakeAgentRuntime } from '../fake-agents.ts';
import { browserLogin } from './auth-client.ts';
import { startFakeFeishuServer, type FakeFeishuServer } from './fake-feishu-server.ts';
import { createSmokeSuite, type SmokeSuite, type ToolsDevSuiteContext } from './suite.ts';

export interface ApiResponse<T = unknown> {
  status: number;
  ok: boolean;
  headers: Headers;
  json: T | null;
  text: string;
}

export async function apiRequest<T = unknown>(
  baseUrl: string,
  path: string,
  options: {
    method?: string;
    body?: unknown;
    headers?: Record<string, string>;
  } = {},
): Promise<ApiResponse<T>> {
  const url = new URL(path, baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`);
  const hasBody = options.body !== undefined;
  const response = await fetch(url, {
    method: options.method ?? (hasBody ? 'POST' : 'GET'),
    headers: {
      accept: 'application/json',
      ...(hasBody ? { 'content-type': 'application/json' } : {}),
      ...(options.headers ?? {}),
    },
    ...(hasBody ? { body: JSON.stringify(options.body) } : {}),
  });
  const text = await response.text();
  let json: T | null = null;
  if (text.trim()) {
    try {
      json = JSON.parse(text) as T;
    } catch {
      json = null;
    }
  }
  return {
    status: response.status,
    ok: response.ok,
    headers: response.headers,
    json,
    text,
  };
}

export interface SseFrame {
  event: string;
  data: string;
  json: Record<string, unknown> | null;
}

export interface SseClient {
  frames: SseFrame[];
  waitForFrame: (predicate: (frame: SseFrame) => boolean, timeoutMs?: number) => Promise<SseFrame>;
  close: () => void;
}

export async function openSseStream(
  baseUrl: string,
  path: string,
  headers: Record<string, string> = {},
): Promise<SseClient> {
  const controller = new AbortController();
  const url = new URL(path, baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`);
  const response = await fetch(url, {
    headers: { accept: 'text/event-stream', ...headers },
    signal: controller.signal,
  });
  if (!response.ok || !response.body) {
    throw new Error(`SSE stream failed (${response.status}) for ${path}`);
  }

  const frames: SseFrame[] = [];
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';

  const pump = (async () => {
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let sepIdx = buffer.indexOf('\n\n');
        while (sepIdx >= 0) {
          const chunk = buffer.slice(0, sepIdx);
          buffer = buffer.slice(sepIdx + 2);
          if (chunk.trim()) {
            let eventName = 'message';
            const dataLines: string[] = [];
            for (const line of chunk.split('\n')) {
              if (line.startsWith('event:')) eventName = line.slice(6).trim();
              else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
            }
            const data = dataLines.join('\n');
            let json: Record<string, unknown> | null = null;
            try {
              const parsed = JSON.parse(data);
              if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                json = parsed as Record<string, unknown>;
              }
            } catch {
              json = null;
            }
            frames.push({ event: eventName, data, json });
          }
          sepIdx = buffer.indexOf('\n\n');
        }
      }
    } catch {
      // Aborted on close
    }
  })();
  void pump;

  return {
    frames,
    async waitForFrame(predicate, timeoutMs = 15_000) {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const hit = frames.find(predicate);
        if (hit) return hit;
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      throw new Error(`Timed out waiting for SSE frame; seen=${JSON.stringify(frames.map((f) => f.event))}`);
    },
    close() {
      controller.abort();
    },
  };
}

export interface WorkbenchHarnessOptions {
  name: string;
  multiUser?: boolean;
  withFeishu?: boolean;
  feishuBotNotify?: CollabHubOptions['feishuBotNotify'];
  withGitLab?: boolean;
  withAgents?: FakeAgentId[];
  dataDir?: string;
}

export interface WorkbenchHarnessContext {
  suite: SmokeSuite;
  runtime: ToolsDevSuiteContext;
  baseUrl: string;
  hub: { core: CollabHubCore; server: ListeningHubServer; url: string } | null;
  feishu: FakeFeishuServer | null;
  gitlab: FakeGitLab | null;
  agents: Record<FakeAgentId, FakeAgentRuntime> | null;
  authHeaders: Record<string, string>;
}

export async function withToolsDevWorkbench(
  options: WorkbenchHarnessOptions,
  run: (ctx: WorkbenchHarnessContext) => Promise<void>,
): Promise<void> {
  const suite = await createSmokeSuite(
    options.name,
    options.dataDir ? { dataDir: options.dataDir } : {},
  );

  let hubCore: CollabHubCore | null = null;
  let hubServer: ListeningHubServer | null = null;
  let feishu: FakeFeishuServer | null = null;
  let gitlab: FakeGitLab | null = null;
  let agents: Record<FakeAgentId, FakeAgentRuntime> | null = null;
  const ownerMemberId = 'mem-wb-a';

  try {
    if (options.withFeishu) {
      feishu = await startFakeFeishuServer();
    }

    if (options.withAgents && options.withAgents.length > 0) {
      agents = await createFakeAgentRuntimes({
        root: join(suite.scratchDir, 'fake-agents'),
        runtimeIds: options.withAgents,
      });
    }

    if (options.multiUser) {
      const memberA = {
        controlKey: 'odc_' + 'a'.repeat(40),
        memberId: ownerMemberId,
        name: 'Alice Workbench',
        role: 'owner' as const,
        userId: 'user-wb-a',
        email: 'alice@example.test',
        ...(options.withGitLab ? { gitlab: { id: 101, username: 'alice', scope: 'api read_user write_repository' } } : {}),
      };
      const memberB = {
        controlKey: 'odc_' + 'b'.repeat(40),
        memberId: 'mem-wb-b',
        name: 'Bob Workbench',
        role: 'member' as const,
        userId: 'user-wb-b',
        email: 'bob@example.test',
      };

      if (options.withGitLab) {
        gitlab = await startFakeGitLab({
          root: join(suite.scratchDir, 'fake-gitlab'),
          validTokens: (token) => token.startsWith(`glpat-fake-${memberA.memberId}-`)
            ? { memberId: memberA.memberId, userId: 101, username: 'alice' }
            : null,
        });
      }
      hubCore = await createCollabHubCore({
        root: join(suite.scratchDir, 'fake-hub'),
        workspaceId: 'ws-wb-e2e',
        workspaceName: 'Workbench E2E Workspace',
        clients: [memberA, memberB],
        includePersonalWorkspace: true,
        auth: { allowedRedirectOrigins: [], ...(gitlab ? { gitlabUrl: gitlab.url } : {}) },
        ...(options.feishuBotNotify ? { feishuBotNotify: options.feishuBotNotify } : {}),
      });
      hubServer = await listenCollabHub(hubCore);
    } else if (options.withGitLab) {
      gitlab = await startFakeGitLab({
        root: join(suite.scratchDir, 'fake-gitlab'),
        validTokens: (token) =>
          token.startsWith('glpat-') ? { memberId: 'local-user', userId: 1, username: 'local' } : null,
      });
    }

    await suite.with.toolsDev(
      async (runtimeCtx) => {
        const signedIn = hubServer ? await browserLogin(runtimeCtx.webUrl, ownerMemberId, hubServer) : null;
        const authHeaders: Record<string, string> = signedIn
          ? { cookie: signedIn.jar.header(), origin: new URL(runtimeCtx.webUrl).origin } : {};
        const ctx: WorkbenchHarnessContext = {
          suite,
          runtime: runtimeCtx,
          baseUrl: runtimeCtx.webUrl,
          hub: hubCore && hubServer ? { core: hubCore, server: hubServer, url: hubServer.url } : null,
          feishu,
          gitlab,
          agents,
          authHeaders,
        };
        await run(ctx);
      },
      {
        env: (ports) => {
          const webOrigin = `http://127.0.0.1:${ports.webPort}`;
          hubCore?.allowRedirectOrigin(webOrigin);
          const agentEnv: Record<string, string | undefined> = {};
          if (agents) {
            for (const rt of Object.values(agents)) {
              Object.assign(agentEnv, rt.env);
            }
          }
          return {
            ...(options.multiUser && hubServer
              ? {
                  OD_MULTI_USER: '1',
                  OD_HUB_URL: hubServer.url,
                  OD_PUBLIC_ORIGIN: webOrigin,
                  OD_ALLOWED_ORIGINS: webOrigin,
                  OD_SESSION_ENC_KEY: '22'.repeat(32),
                  OD_MULTI_USER_ALLOW_SHARED_PROCESS: '1',
                  OD_PRINCIPAL_CACHE_MS: '1000',
                }
              : {}),
            ...(feishu
              ? {
                  FEISHU_ACCOUNTS_URL: feishu.url,
                  FEISHU_OPEN_URL: feishu.url,
                  FEISHU_WEBHOOK_BASE_URL: feishu.url,
                }
              : {}),
            ...(gitlab
              ? {
                  GITLAB_BASE_URL: gitlab.url,
                  OD_GITLAB_URL: gitlab.url,
                }
              : {}),
            ...agentEnv,
          };
        },
      },
    );
  } finally {
    await gitlab?.close().catch(() => undefined);
    await feishu?.close().catch(() => undefined);
    if (hubCore && hubServer) {
      const closeCore = hubCore.close();
      await hubServer.close().catch(() => undefined);
      await closeCore.catch(() => undefined);
    }
  }
}

export async function createDaemonProject(baseUrl: string, name: string, headers: Record<string, string> = {}): Promise<{ id: string; name: string }> {
  const res = await apiRequest<{ project?: { id: string; name: string }; id?: string; name?: string }>(
    baseUrl,
    '/api/projects',
    { method: 'POST', body: { id: randomUUID(), name }, headers },
  );
  if (!res.ok) {
    throw new Error(`POST /api/projects failed (${res.status}): ${res.text}`);
  }
  const project = res.json?.project ?? (res.json as { id: string; name: string } | null);
  if (!project?.id) {
    throw new Error(`POST /api/projects returned no id: ${res.text}`);
  }
  return project;
}

export async function createDaemonRequirement(
  baseUrl: string, projectId: string, body: RequirementsCreateRequest, headers: Record<string, string> = {},
): Promise<RequirementSummary> {
  const response = await apiRequest<RequirementSummary>(baseUrl, `/api/projects/${projectId}/requirements`, {
    method: 'POST', headers, body,
  });
  if (response.status !== 201 || !response.json) {
    throw new Error(`Creating a requirement failed (${response.status}): ${response.text}`);
  }
  return response.json;
}

export async function confirmDaemonRequirement(
  baseUrl: string, projectId: string, reqId: string, headers: Record<string, string> = {},
): Promise<RequirementsConfirmResponse> {
  const requirement = `/api/projects/${projectId}/requirements/${reqId}`;
  const draft = await apiRequest<RequirementsStatusResponse>(baseUrl, requirement, { headers });
  if (!draft.ok || !draft.json?.contentSha256) {
    throw new Error(`Reading the draft failed (${draft.status}): ${draft.text}`);
  }
  const result = await apiRequest<RequirementsConfirmResponse>(baseUrl, `${requirement}/confirm`, {
    headers,
    body: { mode: 'direct', expectedContentSha256: draft.json.contentSha256 },
  });
  if (!result.ok || result.json?.outcome !== 'confirmed') {
    throw new Error(`Confirming the draft failed (${result.status}): ${result.text}`);
  }
  return result.json;
}
