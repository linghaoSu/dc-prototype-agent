// Shared helpers for the F13e project-history e2e specs: a fake-agent run
// against a tools-dev daemon, the history DTO readers, and the `od` CLI.

import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { promisify } from 'node:util';

import type {
  ProjectHistoryCompareResponse,
  ProjectHistoryResponse,
  ProjectVersionDetail,
  ProjectVersionSummary,
} from '@open-design/contracts';

import { createFakeAgentRuntimes } from '../fake-agents.ts';
import { e2eWorkspaceRoot } from '../tools-dev/runtime.ts';
import { requestJson, requestText } from './http.ts';
import { saveMessage } from './messages.ts';
import { startRun, waitForRunTerminal, type ChatRunStatusBody } from './runs.ts';
import type { SmokeSuite } from './suite.ts';

const execFileAsync = promisify(execFile);

export type HistoryProject = { projectId: string; conversationId: string };

export async function configureFakeCodex(suite: SmokeSuite, webUrl: string): Promise<void> {
  const fakeAgents = await createFakeAgentRuntimes({ root: join(suite.scratchDir, 'fake-agents'), runtimeIds: ['codex'] });
  await requestJson(webUrl, '/api/app-config', {
    method: 'PUT',
    body: {
      agentCliEnv: { codex: fakeAgents.codex.env },
      agentId: 'codex',
      agentModels: { codex: { model: 'default', reasoning: 'default' } },
      designSystemId: null,
      onboardingCompleted: true,
      skillId: null,
      telemetry: { artifactManifest: true, content: false, metrics: false },
    },
  });
}

export async function createHistoryProject(webUrl: string, name = 'History e2e project'): Promise<HistoryProject> {
  const created = await requestJson<{ conversationId: string; project: { id: string } }>(webUrl, '/api/projects', {
    body: { designSystemId: null, id: randomUUID(), metadata: { kind: 'prototype' }, name, pendingPrompt: null, skillId: null },
  });
  return { projectId: created.project.id, conversationId: created.conversationId };
}

export async function runPrompt(webUrl: string, project: HistoryProject, message: string): Promise<{ runId: string; run: ChatRunStatusBody; assistantMessageId: string }> {
  const startedAt = Date.now();
  const userMessageId = `user-${startedAt}-${randomUUID().slice(0, 6)}`;
  const assistantMessageId = `assistant-${startedAt}-${randomUUID().slice(0, 6)}`;
  await saveMessage(webUrl, project.projectId, project.conversationId, { content: message, createdAt: startedAt, id: userMessageId, role: 'user' });
  await saveMessage(webUrl, project.projectId, project.conversationId, {
    agentId: 'codex', agentName: 'Codex', content: '', createdAt: startedAt, events: [], id: assistantMessageId, role: 'assistant', runStatus: 'running', startedAt,
  });
  const { runId } = await startRun(webUrl, {
    agentId: 'codex', assistantMessageId, clientRequestId: `req-${startedAt}-${randomUUID().slice(0, 6)}`, conversationId: project.conversationId,
    designSystemId: null, message, model: 'default', projectId: project.projectId, reasoning: 'default', skillId: null,
  });
  const run = await waitForRunTerminal(webUrl, runId, { timeoutMs: 60_000 });
  return { runId, run, assistantMessageId };
}

export async function readHistory(webUrl: string, projectId: string, query = ''): Promise<ProjectHistoryResponse> {
  return requestJson<ProjectHistoryResponse>(webUrl, `/api/projects/${encodeURIComponent(projectId)}/history${query}`);
}

export async function readDetail(webUrl: string, projectId: string, versionId: string): Promise<ProjectVersionDetail> {
  return requestJson<ProjectVersionDetail>(webUrl, `/api/projects/${encodeURIComponent(projectId)}/history/${versionId}`);
}

export async function readCompare(webUrl: string, projectId: string, from: string, to: string): Promise<ProjectHistoryCompareResponse> {
  return requestJson<ProjectHistoryCompareResponse>(webUrl, `/api/projects/${encodeURIComponent(projectId)}/history/compare?from=${from}&to=${to}`);
}

export async function readVersionRaw(webUrl: string, projectId: string, versionId: string, path: string): Promise<string> {
  return requestText(webUrl, `/api/projects/${encodeURIComponent(projectId)}/history/${versionId}/raw/${path}`);
}

export async function readRaw(webUrl: string, projectId: string, path: string): Promise<string> {
  return requestText(webUrl, `/api/projects/${encodeURIComponent(projectId)}/raw/${path}`);
}

export function runVersions(history: ProjectHistoryResponse): ProjectVersionSummary[] {
  return history.versions.filter((v) => v.kind === 'run');
}

export async function waitForHistory(
  webUrl: string,
  projectId: string,
  predicate: (history: ProjectHistoryResponse) => boolean,
  timeoutMs = 10_000,
): Promise<ProjectHistoryResponse> {
  const startedAt = Date.now();
  for (;;) {
    const history = await readHistory(webUrl, projectId);
    if (predicate(history)) return history;
    if (Date.now() - startedAt > timeoutMs) return history;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

export async function runOd(suite: SmokeSuite, webUrl: string, args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  const cliEntry = join(e2eWorkspaceRoot(), 'apps', 'daemon', 'dist', 'cli.js');
  const env: Record<string, string | undefined> = { ...process.env, OD_DAEMON_URL: webUrl };
  delete env.OD_CONTROL_KEY;
  delete env.OD_CONTROL_KEY_FILE;
  delete env.OD_AUTH_PROFILE;
  try {
    const result = await execFileAsync(process.execPath, [cliEntry, ...args], { cwd: e2eWorkspaceRoot(), env: env as NodeJS.ProcessEnv, maxBuffer: 8 * 1024 * 1024 });
    return { code: 0, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
  } catch (error: unknown) {
    const failed = error as { code?: number; stdout?: string; stderr?: string };
    return { code: typeof failed.code === 'number' ? failed.code : 1, stdout: failed.stdout ?? '', stderr: failed.stderr ?? '' };
  }
}
