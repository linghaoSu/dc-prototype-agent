// `GET /api/runs/active` — the home overview's 正在生成 list. One read for
// every project with work in flight, and never wider than what the per-project
// `GET /api/runs?projectId=` read would show the same caller.

import http from 'node:http';
import express from 'express';
import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  closeDatabase,
  ensureWorkspaceProject,
  getWorkspaceProject,
  getWorkspaceProjectByProjectId,
  insertConversation,
  insertProject,
  listRecentConversationsAwaitingInput,
  openDatabase,
  upsertMessage,
} from '../../src/db.js';
import { createAuthorizeProjectRequest } from '../../src/collab/project-request-authority.js';
import { registerRunRoutes } from '../../src/routes/runs.js';

const WORKSPACE_ID = 'ws-active';
const OTHER_WORKSPACE_ID = 'ws-elsewhere';
const ME = 'member-me';
const TEAMMATE = 'member-teammate';

const TEAM_PROJECT = 'p-team';
const MY_PERSONAL = 'p-mine';
const THEIR_PERSONAL = 'p-theirs';
const OTHER_WORKSPACE_PROJECT = 'p-elsewhere';
const UNBOUND_PROJECT = 'p-unbound';
const FINISHED_PROJECT = 'p-finished';
// Unanswered questions (awaiting input), all team projects in WORKSPACE_ID.
const ASKED_ME_FRESH = 'p-asked-me-fresh';
const ASKED_ME_STALE = 'p-asked-me-stale';
const ASKED_TEAMMATE = 'p-asked-teammate';

const QUESTION = '<question-form id="q">{"questions":[{"id":"surface","label":"Which surface?"}]}</question-form>';
const ME_ACTOR = { hubUserId: 'u-me', hubUrl: 'http://hub', username: 'me', origin: 'principal' };
const TEAMMATE_ACTOR = { hubUserId: 'u-teammate', hubUrl: 'http://hub', username: 'teammate', displayName: 'Team Mate', origin: 'principal' };

let server: http.Server | null = null;
let tempDir: string | null = null;

afterEach(async () => {
  if (server) {
    const toClose = server;
    server = null;
    await new Promise<void>((resolve) => toClose.close(() => resolve()));
  }
  closeDatabase();
  if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
  tempDir = null;
});

function sendApiError(res: any, status: number, code: string, message: string) {
  return res.status(status).json({ error: { code, message } });
}

const TERMINAL = new Set(['succeeded', 'failed', 'canceled']);

function runsStub(seed: Array<Record<string, unknown>>) {
  const runs: Array<Record<string, any>> = seed.map((run) => ({
    conversationId: null,
    assistantMessageId: null,
    agentId: 'codex',
    createdAt: Date.now(),
    updatedAt: Date.now(),
    events: [],
    clients: new Set(),
    ...run,
  }));
  return {
    get: (id: string) => runs.find((run) => run.id === id) ?? null,
    list: (filters: { projectId?: unknown; status?: unknown } = {}) =>
      runs.filter((run: any) => {
        if (typeof filters.projectId === 'string' && run.projectId !== filters.projectId) return false;
        if (filters.status === 'active') return !TERMINAL.has(run.status);
        return true;
      }),
    statusBody: (run: any) => ({ ...run }),
    isTerminal: (status: string) => TERMINAL.has(status),
  };
}

type Authorize = (req: any, res: any, projectId: string, options: any) => Promise<boolean>;

async function startServer(opts: { multiUser?: boolean; authorize?: Authorize } = {}) {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'od-runs-active-'));
  const db = openDatabase(tempDir);
  const now = Date.now();
  for (const id of [TEAM_PROJECT, MY_PERSONAL, THEIR_PERSONAL, OTHER_WORKSPACE_PROJECT, UNBOUND_PROJECT, FINISHED_PROJECT, ASKED_ME_FRESH, ASKED_ME_STALE, ASKED_TEAMMATE]) {
    insertProject(db, { id, name: `Name of ${id}`, createdAt: now, updatedAt: now });
  }
  ensureWorkspaceProject(db, { projectId: TEAM_PROJECT, workspaceId: WORKSPACE_ID, visibility: 'team', createdByWorkspaceMemberId: TEAMMATE });
  ensureWorkspaceProject(db, { projectId: MY_PERSONAL, workspaceId: WORKSPACE_ID, visibility: 'personal', createdByWorkspaceMemberId: ME });
  ensureWorkspaceProject(db, { projectId: THEIR_PERSONAL, workspaceId: WORKSPACE_ID, visibility: 'personal', createdByWorkspaceMemberId: TEAMMATE });
  ensureWorkspaceProject(db, { projectId: OTHER_WORKSPACE_PROJECT, workspaceId: OTHER_WORKSPACE_ID, visibility: 'team', createdByWorkspaceMemberId: ME });
  ensureWorkspaceProject(db, { projectId: FINISHED_PROJECT, workspaceId: WORKSPACE_ID, visibility: 'team', createdByWorkspaceMemberId: ME });
  const asked: Array<[string, string, number]> = [
    [ASKED_ME_FRESH, 'run-asked-me-fresh', now - 120_000],
    [ASKED_ME_STALE, 'run-asked-me-stale', now - 3 * 86_400_000],
    [ASKED_TEAMMATE, 'run-asked-teammate', now - 120_000],
  ];
  for (const [projectId, runId, askedAt] of asked) {
    ensureWorkspaceProject(db, { projectId, workspaceId: WORKSPACE_ID, visibility: 'team', createdByWorkspaceMemberId: ME });
    insertConversation(db, { id: `conv-${projectId}`, projectId, title: null, createdAt: askedAt, updatedAt: askedAt });
    upsertMessage(db, `conv-${projectId}`, { id: `q-${projectId}`, role: 'assistant', content: QUESTION, runId, createdAt: askedAt });
  }

  const runs = runsStub([
    {
      id: 'run-team', projectId: TEAM_PROJECT, conversationId: 'conv-team', status: 'running', createdAt: now - 60_000,
      actor: { hubUserId: 'u-teammate', hubUrl: 'http://hub', username: 'teammate', displayName: 'Team Mate', origin: 'principal' },
    },
    { id: 'run-team-old', projectId: TEAM_PROJECT, status: 'succeeded', createdAt: now - 600_000 },
    { id: 'run-mine', projectId: MY_PERSONAL, status: 'queued', createdAt: now - 1_000 },
    { id: 'run-theirs', projectId: THEIR_PERSONAL, status: 'running' },
    { id: 'run-elsewhere', projectId: OTHER_WORKSPACE_PROJECT, status: 'running' },
    { id: 'run-unbound', projectId: UNBOUND_PROJECT, status: 'running', actor: null },
    { id: 'run-finished', projectId: FINISHED_PROJECT, status: 'succeeded' },
    { id: 'run-asked-me-fresh', projectId: ASKED_ME_FRESH, status: 'succeeded', actor: ME_ACTOR },
    { id: 'run-asked-me-stale', projectId: ASKED_ME_STALE, status: 'succeeded', actor: ME_ACTOR },
    { id: 'run-asked-teammate', projectId: ASKED_TEAMMATE, status: 'succeeded', actor: TEAMMATE_ACTOR },
  ]);

  const app = express();
  app.use(express.json());
  // Stands in for the multi-user middleware: `x-test-user` signs the request in.
  app.use((req: any, _res, next) => {
    const user = req.get('x-test-user');
    if (user) req.principal = { kind: 'user', hubUserId: user, user: { id: user }, source: { via: 'session' } };
    next();
  });
  registerRunRoutes(app, {
    db,
    design: { runs, analytics: { capture: () => {} }, getAppVersion: () => 'test' },
    http: { createSseResponse: () => ({ send() {}, end() {}, cleanup() {} }), sendApiError },
    paths: { PROJECTS_DIR: tempDir, RUNTIME_DATA_DIR: tempDir },
    agents: { detectAgents: async () => [], getAgentDef: () => null },
    chat: { startChatRun: async () => undefined },
    byokCredentials: { has: async () => false },
    lifecycle: { isDaemonShuttingDown: () => false },
    plugins: {
      detectSkillPluginCandidateOnRunSuccess: () => {},
      firePipelineForRun: () => {},
      loadPluginRegistryView: async () => ({} as any),
      renderPluginBriefTemplate: (template: string) => template,
    },
    telemetry: {
      reportRunCompletionTelemetryFallback: () => {},
      resolveRunProjectKindForAnalytics: () => null,
      runArtifactBaselines: { take: () => undefined },
      runRetryEventsForAnalytics: () => [],
    },
    messages: {
      pinAssistantMessageOnRunCreate: () => ({ ok: true }),
      reconcileAssistantMessageOnRunEnd: () => {},
    },
    authorizeProjectRequest: opts.authorize ?? createAuthorizeProjectRequest({
      db,
      getWorkspaceProject: (dbArg: unknown, workspaceId: string, projectId: string) =>
        getWorkspaceProject(dbArg as ReturnType<typeof openDatabase>, workspaceId, projectId),
      getWorkspaceProjectByProjectId: (dbArg: unknown, projectId: string) =>
        getWorkspaceProjectByProjectId(dbArg as ReturnType<typeof openDatabase>, projectId),
      sendApiError,
    }),
    projectStore: { getWorkspaceProject, getWorkspaceProjectByProjectId },
    ...(opts.multiUser ? { multiUser: true } : {}),
  } as any);
  const created = http.createServer(app);
  server = created;
  await new Promise<void>((resolve) => created.listen(0, resolve));
  const address = created.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  return `http://127.0.0.1:${port}`;
}

function scoped(memberId: string, hubUserId?: string): Record<string, string> {
  return {
    'x-od-workspace-id': WORKSPACE_ID,
    'x-od-workspace-member-id': memberId,
    ...(hubUserId ? { 'x-test-user': hubUserId } : {}),
  };
}

describe('GET /api/runs/active', () => {
  it('lists the workspace projects the member can read, newest run first', async () => {
    const base = await startServer();
    const response = await fetch(`${base}/api/runs/active`, { headers: scoped(ME, 'u-me') });
    expect(response.status).toBe(200);
    const body: any = await response.json();
    expect(body.projects.map((p: any) => p.projectId)).toEqual([MY_PERSONAL, TEAM_PROJECT, ASKED_ME_FRESH]);
    const team = body.projects.find((p: any) => p.projectId === TEAM_PROJECT);
    expect(team).toMatchObject({
      projectName: `Name of ${TEAM_PROJECT}`,
      runId: 'run-team',
      conversationId: 'conv-team',
      status: 'running',
      startedBy: { hubUserId: 'u-teammate', username: 'teammate', displayName: 'Team Mate' },
      startedByMe: false,
    });
    expect(body.projects.find((p: any) => p.projectId === MY_PERSONAL)).toMatchObject({
      status: 'queued',
      startedBy: null,
    });
  });

  it('never shows a teammate’s personal project, another workspace, or finished work', async () => {
    const base = await startServer();
    const body: any = await (await fetch(`${base}/api/runs/active`, { headers: scoped(TEAMMATE) })).json();
    const ids = body.projects.map((p: any) => p.projectId);
    expect(ids).toContain(TEAM_PROJECT);
    expect(ids).toContain(THEIR_PERSONAL);
    expect(ids).not.toContain(MY_PERSONAL);
    expect(ids).not.toContain(OTHER_WORKSPACE_PROJECT);
    expect(ids).not.toContain(FINISHED_PROJECT);
    expect(ids).not.toContain(UNBOUND_PROJECT);
  });

  it('answers a headerless single-user read with unbound local projects only', async () => {
    const base = await startServer();
    const body: any = await (await fetch(`${base}/api/runs/active`)).json();
    expect(body.projects.map((p: any) => p.projectId)).toEqual([UNBOUND_PROJECT]);
  });

  it('lists nothing for a headerless read on a multi-user daemon', async () => {
    const base = await startServer({ multiUser: true });
    const body: any = await (await fetch(`${base}/api/runs/active`)).json();
    expect(body.projects).toEqual([]);
  });

  it('refuses a half-specified workspace context', async () => {
    const base = await startServer();
    const response = await fetch(`${base}/api/runs/active`, { headers: { 'x-od-workspace-id': WORKSPACE_ID } });
    expect(response.status).toBe(400);
  });

  it('lists my own fresh unanswered question as awaiting input, with its conversation', async () => {
    const base = await startServer();
    const body: any = await (await fetch(`${base}/api/runs/active`, { headers: scoped(ME, 'u-me') })).json();
    const mine = body.projects.find((p: any) => p.projectId === ASKED_ME_FRESH);
    expect(mine).toMatchObject({
      status: 'awaiting_input',
      runId: 'run-asked-me-fresh',
      conversationId: `conv-${ASKED_ME_FRESH}`,
      startedBy: { hubUserId: 'u-me' },
      startedByMe: true,
    });
  });

  it('leaves out a question older than 24 h and a teammate’s unanswered question', async () => {
    const base = await startServer();
    const mine: any = await (await fetch(`${base}/api/runs/active`, { headers: scoped(ME, 'u-me') })).json();
    const ids = mine.projects.map((p: any) => p.projectId);
    expect(ids).not.toContain(ASKED_ME_STALE);
    expect(ids).not.toContain(ASKED_TEAMMATE);

    // The teammate sees their own question, never mine.
    const theirs: any = await (await fetch(`${base}/api/runs/active`, { headers: scoped(TEAMMATE, 'u-teammate') })).json();
    const theirIds = theirs.projects.map((p: any) => p.projectId);
    expect(theirIds).toContain(ASKED_TEAMMATE);
    expect(theirIds).not.toContain(ASKED_ME_FRESH);
  });

  it('marks the caller’s own running work', async () => {
    const base = await startServer();
    const body: any = await (await fetch(`${base}/api/runs/active`, { headers: scoped(TEAMMATE, 'u-teammate') })).json();
    expect(body.projects.find((p: any) => p.projectId === TEAM_PROJECT)).toMatchObject({ startedByMe: true });
  });

  it('asks again after a transient authority failure but reuses a definite denial', async () => {
    let calls = 0;
    const answers: number[] = [503, 200, 403, 200];
    const authorize: Authorize = async (_req, res, projectId) => {
      if (projectId !== TEAM_PROJECT) return false;
      const status = answers[Math.min(calls, answers.length - 1)]!;
      calls += 1;
      if (status === 200) return true;
      res.status(status).json({ error: { code: 'X' } });
      return false;
    };
    const base = await startServer({ authorize });
    const read = async () => ((await (await fetch(`${base}/api/runs/active`, { headers: scoped(TEAMMATE, 'u-teammate') })).json()) as any)
      .projects.map((p: any) => p.projectId);

    expect(await read()).not.toContain(TEAM_PROJECT); // 503: hidden, not remembered
    expect(await read()).toContain(TEAM_PROJECT); // asked again: allowed, remembered
    expect(calls).toBe(2);
    expect(await read()).toContain(TEAM_PROJECT); // cached grant, no third call
    expect(calls).toBe(2);
  });
});

describe('listRecentConversationsAwaitingInput', () => {
  it('ignores a question answered by a later user turn', async () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'od-runs-active-db-'));
    const db = openDatabase(tempDir);
    const now = Date.now();
    insertProject(db, { id: 'p-answered', name: 'p', createdAt: now, updatedAt: now });
    insertConversation(db, { id: 'c-answered', projectId: 'p-answered', title: null, createdAt: now, updatedAt: now });
    upsertMessage(db, 'c-answered', { id: 'q', role: 'assistant', content: QUESTION, createdAt: now - 60_000 });
    upsertMessage(db, 'c-answered', { id: 'a', role: 'user', content: 'Desktop', createdAt: now - 30_000 });
    expect(listRecentConversationsAwaitingInput(db, now - 86_400_000)).toEqual([]);
  });
});
