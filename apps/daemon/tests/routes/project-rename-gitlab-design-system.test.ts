// A design system that lives in GitLab is also a hidden `ds-<id>` project.
// Renaming that project through PATCH /api/projects/:id { name } used to write
// only the catalogue title (propagateWorkspaceProjectRename), so the new name
// never reached GitLab and the next catalogue refresh from the team version
// reverted it. The rename must take the design-system rename path instead —
// the requester's own line in their clone, as PATCH /api/design-systems/:id
// { title } does.

import express from 'express';
import type { Response } from 'express';
import type { AddressInfo } from 'node:net';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  closeDatabase,
  countWorkspaceProjectRefs,
  deleteConversation,
  deleteProject as dbDeleteProject,
  deleteWorkspaceProject,
  ensureWorkspaceProject,
  getConversation,
  getProject,
  getWorkspaceProject,
  getWorkspaceProjectByProjectId,
  listWorkspaceProjects,
  rebindWorkspaceProject,
  updateWorkspaceProject,
  insertConversation,
  insertProject,
  listConversations,
  listMessages,
  openDatabase,
  updateConversation,
  updateProject,
  upsertMessage,
} from '../../src/db.js';
import { createChatRunService } from '../../src/runtimes/runs.js';
import {
  registerProjectRoutes,
  type RegisterProjectRoutesDeps,
} from '../../src/routes/project/index.js';

type Db = ReturnType<typeof openDatabase>;

function makeRunService() {
  return createChatRunService({
    createSseResponse: () => ({ send: vi.fn(() => true), end: vi.fn(), cleanup: vi.fn() }),
    createSseErrorPayload: (code: string, message: string) => ({ error: { code, message } }),
    shutdownGraceMs: 10,
    ttlMs: 60_000,
  });
}

async function mountProjectApp(
  db: Db,
  runs: ReturnType<typeof createChatRunService>,
  tempDir: string,
  extra: Partial<RegisterProjectRoutesDeps> = {},
) {
  const app = express();
  app.use(express.json());
  const noop = vi.fn();
  registerProjectRoutes(app, {
    db,
    design: { runs },
    collabSync: { refreshTeamProjectMetadata: vi.fn() },
    ...extra,
    http: {
      sendApiError: (res: Response, status: number, code: string, message: string) =>
        res.status(status).json({ error: { code, message } }),
      createSseResponse: () => ({ send: vi.fn(() => true), end: vi.fn(), cleanup: vi.fn() }),
    },
    paths: {
      BRANDS_DIR: tempDir,
      DESIGN_SYSTEMS_DIR: tempDir,
      PROJECTS_DIR: tempDir,
      RUNTIME_DATA_DIR: tempDir,
      RUNTIME_DATA_DIR_CANONICAL: tempDir,
      SKILLS_DIR: tempDir,
      USER_DESIGN_SYSTEMS_DIR: tempDir,
    },
    projectStore: {
      insertProject,
      getProject,
      updateProject,
      dbDeleteProject,
      removeProjectDir: vi.fn(async () => {}),
      stageProjectDirsForDelete: vi.fn(async () => {}),
      validateLinkedDirs: vi.fn(() => ({ dirs: [], error: null })),
      // Real db-backed workspace-project lookups: the delete route's
      // workspace mutation gate dereferences these, and a bare project with
      // no workspace row must flow through the same legacy-allow path the
      // production server takes.
      ensureWorkspaceProject,
      getWorkspaceProject,
      getWorkspaceProjectByProjectId,
      listWorkspaceProjects,
      updateWorkspaceProject,
      rebindWorkspaceProject,
      deleteWorkspaceProject,
      countWorkspaceProjectRefs,
    },
    projectFiles: {
      ensureProject: noop,
      listFiles: noop,
      listTabs: vi.fn(() => ({ tabs: [] })),
      setTabs: noop,
      readProjectFile: noop,
      writeProjectFile: noop,
      resolveProjectDir: (_projectsRoot: string, projectId: string) => path.join(tempDir, projectId),
    },
    conversations: {
      insertConversation,
      getConversation,
      listConversations,
      updateConversation,
      deleteConversation,
      listMessages,
      upsertMessage,
    },
    templates: {
      getTemplate: noop,
      listTemplates: vi.fn(() => []),
      deleteTemplate: noop,
      insertTemplate: noop,
      findTemplateByNameAndProject: noop,
      updateTemplate: noop,
    },
    status: {
      listLatestProjectRunStatuses: vi.fn(() => []),
      listProjectsAwaitingInput: vi.fn(() => new Set()),
      normalizeProjectDisplayStatus: noop,
      composeProjectDisplayStatus: noop,
      listProjects: vi.fn(() => []),
    },
    events: {
      subscribeFileEvents: noop,
      activeProjectEventSinks: new Map(),
    },
    ids: { randomId: () => 'rid-' + Math.random().toString(36).slice(2) },
    telemetry: {},
    appConfig: {
      readAppConfig: async () => ({}),
      writeAppConfig: noop,
    },
    agents: { getAgentDef: () => null },
    validation: {
      validateProjectDesignSystemId: noop,
      validateProjectSkillId: noop,
    },
  } as unknown as RegisterProjectRoutesDeps);

  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', () => resolve()));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    base,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

describe('PATCH /api/projects/:id on a GitLab design system\'s hidden project', () => {
  let tempDir: string;
  let db: Db;
  let close: (() => Promise<void>) | null = null;

  beforeEach(() => {
    tempDir = mkdtempSync(path.join(os.tmpdir(), 'od-ds-project-rename-'));
    db = openDatabase(tempDir, { dataDir: tempDir });
    const now = Date.now();
    insertProject(db, {
      id: 'ds-acme',
      name: 'Acme',
      designSystemId: 'user:acme',
      metadata: { kind: 'design-system', importedFrom: 'design-system', entryFile: 'DESIGN.md', sourceFileName: 'user:acme', name: 'Acme' },
      createdAt: now,
      updatedAt: now,
    } as never);
  });

  afterEach(async () => {
    await close?.();
    close = null;
    closeDatabase();
    rmSync(tempDir, { recursive: true, force: true });
  });

  async function patchName(rename: NonNullable<RegisterProjectRoutesDeps['renameGitLabDesignSystemForRequest']>, name: string) {
    const app = await mountProjectApp(db, makeRunService(), tempDir, { renameGitLabDesignSystemForRequest: rename });
    close = app.close;
    return fetch(`${app.base}/api/projects/ds-acme`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name }),
    });
  }

  it('renames the design system in GitLab instead of only the catalogue', async () => {
    const rename = vi.fn(async () => 'renamed' as const);
    const resp = await patchName(rename, 'Renamed Acme');
    expect(resp.status, await resp.clone().text()).toBe(200);
    expect(rename).toHaveBeenCalledTimes(1);
    expect(rename.mock.calls[0]!.slice(2)).toEqual(['user:acme', 'Renamed Acme']);
    expect(getProject(db, 'ds-acme')?.name).toBe('Renamed Acme');
    // The catalogue-only write-through never ran: no catalogue entry was touched.
    expect(existsSync(path.join(tempDir, 'acme'))).toBe(false);
  });

  it('leaves the project unchanged when the GitLab rename refuses', async () => {
    const rename = vi.fn(async (_req: unknown, res: Response) => {
      res.status(503).json({ error: { code: 'DS_GITLAB_SYNC_FAILED', message: 'retry', retryable: true } });
      return 'responded' as const;
    });
    const resp = await patchName(rename as never, 'Renamed Acme');
    expect(resp.status).toBe(503);
    expect(((await resp.json()) as { error: { code: string } }).error.code).toBe('DS_GITLAB_SYNC_FAILED');
    expect(getProject(db, 'ds-acme')?.name).toBe('Acme');
  });

  it('keeps the catalogue write-through for a design system that is not in GitLab', async () => {
    const rename = vi.fn(async () => 'not-gitlab' as const);
    const resp = await patchName(rename, 'Renamed Acme');
    // No catalogue entry exists in this fixture, so the existing write-through
    // reports failure and refuses — proving that path, not GitLab, was taken.
    expect(resp.status).toBe(409);
    expect(rename).toHaveBeenCalledTimes(1);
    expect(getProject(db, 'ds-acme')?.name).toBe('Acme');
  });
});
