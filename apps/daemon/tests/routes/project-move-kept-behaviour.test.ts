// Coverage kept from the retired routes/project-move-to-personal.test.ts (Q-A,
// 2026-11-16): the catalog recovery it pinned is gone, but these move-route
// behaviours still hold — a design-system extraction never binds its backing
// project, move-to-personal stays creator-only and refuses a never-shared
// project, and move-to-team now needs a GitLab-backed project.
import express from 'express';
import type http from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { registerProjectRoutes } from '../../src/routes/project/index.js';
import { startBrandExtraction } from '../../src/brands/index.js';
import {
  closeDatabase,
  deleteWorkspaceProject,
  ensureWorkspaceProject,
  getProject,
  getWorkspaceProject,
  getWorkspaceProjectByProjectId,
  insertProject,
  listConversations,
  listWorkspaceProjectBindings,
  listWorkspaceProjects,
  openDatabase,
  rebindWorkspaceProject,
  updateProject,
  updateWorkspaceProject,
} from '../../src/db.js';

// Real repo skills root so the bundled brand-kit template resolves, exactly
// like brand-extraction-engine.test.ts.
const SKILLS_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../skills');

const NO_LOGO_FALLBACK = async () => ({ changed: false });
const NO_IMAGERY_FALLBACK = async () => ({ changed: false });
const NO_SEED_FALLBACK = async () => ({ changed: false });

// The reporter's real ids from recvqfNnRETNtM, kept verbatim.
const TEAM_WORKSPACE_ID = 'i05lx8ufnrrhloo8qxrpetwt';
const OWNER_MEMBER_ID = 'eu7o99459dcojtv2osoprr5k';

const DESIGN_MD_INPUT = `---
name: Heritage
colors:
  primary: "#1A1C1E"
  secondary: "#6C7278"
---

# Heritage

## Overview
A minimal reference brand used to drive brand extraction fully offline.
`;

function ownerTeamHeaders(extra: Record<string, string> = {}) {
  // Mirrors the real curl from recvqfNnRETNtM byte-for-byte where it matters:
  // owner role, active member, every permission bit granted.
  return {
    'content-type': 'application/json',
    'x-od-workspace-id': TEAM_WORKSPACE_ID,
    'x-od-workspace-member-id': OWNER_MEMBER_ID,
    'x-od-workspace-role': 'owner',
    'x-od-workspace-type': 'team',
    'x-od-workspace-member-status': 'active',
    'x-od-workspace-lifecycle-state': 'active',
    'x-od-workspace-can-share-projects': 'true',
    'x-od-workspace-can-write-synced-files': 'true',
    ...extra,
  };
}

function teamHeaders(input: {
  memberId: string;
  role: 'owner' | 'admin' | 'member';
}) {
  return ownerTeamHeaders({
    'x-od-workspace-member-id': input.memberId,
    'x-od-workspace-role': input.role,
  });
}

async function listen(app: express.Express): Promise<{ server: http.Server; url: string }> {
  return new Promise((resolve) => {
    const server = app.listen(0, () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      resolve({ server, url: `http://127.0.0.1:${port}` });
    });
  });
}

async function close(server: http.Server): Promise<void> {
  return new Promise((resolve) => server.close(() => resolve()));
}

describe('project move routes kept after the hub-shared project lane (Q-A)', () => {
  let tempDir: string;
  let projectsRoot: string;
  let brandsRoot: string;
  let userDesignSystemsRoot: string;
  let db: ReturnType<typeof openDatabase>;

  beforeEach(async () => {
    tempDir = await mkdtemp(path.join(tmpdir(), 'od-move-to-personal-'));
    projectsRoot = path.join(tempDir, 'projects');
    brandsRoot = path.join(tempDir, 'brands');
    userDesignSystemsRoot = path.join(tempDir, 'user-design-systems');
    db = openDatabase(projectsRoot, { dataDir: tempDir });
  });

  afterEach(async () => {
    closeDatabase();
    await rm(tempDir, { recursive: true, force: true });
  });

  // Real deps object for `registerProjectRoutes`, wired to the SAME real
  // sqlite db the brand extraction call above writes into — every
  // `projectStore` function is the genuine `db.ts` implementation, not a
  // fixed-snapshot stub, so the route exercises real read-modify-write
  // behavior end to end.
  function buildDeps(overrides: {
    collabSync?: Record<string, unknown>;
    verifyWorkspaceRequestAuthority?: unknown;
  } = {}) {
    const noop = vi.fn();
    return {
      db,
      design: {},
      http: {
        createSseResponse: noop,
        sendApiError: (res: any, status: number, code: string, message: string, init: Record<string, unknown> = {}) =>
          res.status(status).json({ error: { code, message, ...init } }),
      },
      paths: {
        DESIGN_SYSTEMS_DIR: '',
        PROJECTS_DIR: projectsRoot,
        SKILLS_DIR: '',
        BRANDS_DIR: brandsRoot,
        USER_DESIGN_SYSTEMS_DIR: userDesignSystemsRoot,
      },
      projectStore: {
        insertProject: (row: any) => insertProject(db, row),
        validateLinkedDirs: () => ({ dirs: [] }),
        getProject: (_db: unknown, id: string) => getProject(db, id),
        updateProject: (_db: unknown, id: string, patch: any) => updateProject(db, id, patch),
        dbDeleteProject: noop,
        removeProjectDir: noop,
        stageProjectDirsForDelete: vi.fn(async () => ({
          rollback: vi.fn(async () => {}),
          commit: vi.fn(async () => {}),
        })),
        deleteWorkspaceProject: (_db: unknown, workspaceId: string, projectId: string) =>
          deleteWorkspaceProject(db, workspaceId, projectId),
        countWorkspaceProjectRefs: vi.fn(() => 1),
        ensureWorkspaceProject: (_db: unknown, input: any) => ensureWorkspaceProject(db, input),
        getWorkspaceProject: (_db: unknown, workspaceId: string, projectId: string) =>
          getWorkspaceProject(db, workspaceId, projectId),
        getWorkspaceProjectByProjectId: (_db: unknown, projectId: string) =>
          getWorkspaceProjectByProjectId(db, projectId),
        listWorkspaceProjectBindings: () => listWorkspaceProjectBindings(db),
        listWorkspaceProjects: (_db: unknown, workspaceId: string) => listWorkspaceProjects(db, workspaceId),
        updateWorkspaceProject: (_db: unknown, workspaceId: string, projectId: string, patch: any) =>
          updateWorkspaceProject(db, workspaceId, projectId, patch),
        rebindWorkspaceProject: (_db: unknown, projectId: string, patch: any) =>
          rebindWorkspaceProject(db, projectId, patch),
      },
      projectFiles: {
        writeProjectFile: noop,
        readProjectFile: noop,
        ensureProject: noop,
        // Local content exists, so the Q-A legacy-share guard lets a move through.
        listFiles: () => [{ name: 'index.html' }],
        listTabs: () => [],
        setTabs: noop,
        resolveProjectDir: () => '',
      },
      conversations: { insertConversation: noop },
      templates: {
        getTemplate: noop,
        listTemplates: () => [],
        deleteTemplate: noop,
        insertTemplate: noop,
        findTemplateByNameAndProject: noop,
        updateTemplate: noop,
      },
      status: {
        listLatestProjectRunStatuses: () => new Map(),
        listProjectsAwaitingInput: () => new Set(),
        normalizeProjectDisplayStatus: (status: string) => status,
        composeProjectDisplayStatus: (status: unknown) => status,
        listProjects: () => [],
      },
      events: { subscribeFileEvents: noop, activeProjectEventSinks: new Map() },
      ids: { randomId: () => `id-${Math.random().toString(36).slice(2)}` },
      telemetry: { reportFinalizedMessage: noop },
      appConfig: { readAppConfig: vi.fn(async () => ({})), writeAppConfig: noop },
      agents: {},
      validation: {
        validateProjectDesignSystemId: async () => ({ ok: true, id: null }),
        validateProjectSkillId: async () => ({ ok: true, id: null }),
      },
      collabSync: overrides.collabSync ?? {
        requestTeamShare: noop,
        requestTeamUnshare: noop,
        refreshTeamProjectMetadata: noop,
        invalidateTeamProjectCatalog: noop,
      },
      verifyWorkspaceRequestAuthority: overrides.verifyWorkspaceRequestAuthority,
    } as unknown as Parameters<typeof registerProjectRoutes>[1];
  }

  it('never locally binds the backing project a real design-system extraction creates', async () => {
    // Real production call, no hand-written database rows: this is exactly
    // `POST /api/brands` → `startBrandExtraction` (apps/daemon/src/brand-routes.ts).
    // Deliberately omits `userDesignSystemsRoot` so the pipeline takes its
    // synchronous, non-programmatic path (no backgrounded network-touching
    // work left dangling past this call) — the exact line under test
    // (brands/index.ts's unconditional `insertProject` with no workspace
    // binding) runs on BOTH paths, so this stays a faithful real-code repro
    // of the root cause without the flakiness of a real font/network fetch.
    const result = await startBrandExtraction({
      designMd: DESIGN_MD_INPUT,
      brandsRoot,
      projectsRoot,
      skillsRoot: SKILLS_ROOT,
      db,
      logoFallback: NO_LOGO_FALLBACK,
      imageryFallback: NO_IMAGERY_FALLBACK,
      seedFallback: NO_SEED_FALLBACK,
    });

    expect(getProject(db, result.projectId)).toBeTruthy();
    // The actual bug precondition, produced by real code: the backing
    // project has no `workspace_projects` row at all.
    expect(getWorkspaceProjectByProjectId(db, result.projectId)).toBeUndefined();
  });


  it('keeps an ordinary bound Team project creator-only for move-to-personal', async () => {
    const projectId = `bound-team-project-${Date.now()}`;
    insertProject(db, {
      id: projectId,
      name: 'Ordinary shared project',
      skillId: null,
      designSystemId: null,
      pendingPrompt: null,
      metadata: null,
      customInstructions: null,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });
    ensureWorkspaceProject(db, {
      projectId,
      workspaceId: TEAM_WORKSPACE_ID,
      visibility: 'team',
      resourceState: 'active',
      createdByWorkspaceMemberId: 'project-creator',
      updatedByWorkspaceMemberId: 'project-creator',
      resourceHubResourceId: `project-${projectId}`,
      cloudTombstonedAt: null,
      syncState: 'synced',
    });
    const requestTeamUnshare = vi.fn(async () => undefined);
    const app = express();
    app.use(express.json());
    registerProjectRoutes(app, buildDeps({
      collabSync: {
        requestTeamShare: vi.fn(),
        requestTeamUnshare,
        invalidateTeamProjectCatalog: vi.fn(),
      },
    }));
    const routeServer = await listen(app);
    try {
      for (const role of ['owner', 'admin'] as const) {
        const denied = await fetch(
          `${routeServer.url}/api/workspaces/${TEAM_WORKSPACE_ID}/projects/${projectId}/move`,
          {
            method: 'POST',
            headers: teamHeaders({ memberId: `${role}-non-creator`, role }),
            body: JSON.stringify({ visibility: 'personal' }),
          },
        );
        expect(denied.status).toBe(403);
      }

      const creator = await fetch(
        `${routeServer.url}/api/workspaces/${TEAM_WORKSPACE_ID}/projects/${projectId}/move`,
        {
          method: 'POST',
          headers: teamHeaders({ memberId: 'project-creator', role: 'member' }),
          body: JSON.stringify({ visibility: 'personal' }),
        },
      );
      expect(creator.status).toBe(200);
      expect(requestTeamUnshare).toHaveBeenCalledTimes(1);
    } finally {
      await close(routeServer.server);
    }
  });


  it('still 403s move-to-personal for a project the hub has never heard of (no over-grant)', async () => {
    // Guards against the fix over-relaxing the check: a project that really
    // is only ever personal (never shared anywhere) must keep 403ing a
    // redundant "move to personal" — this is existing, correct behavior
    // (see "projects legacy rows for batch operations..." in
    // workspace-projects.test.ts) and must not regress.
    const projectId = `never-shared-${Date.now()}`;
    insertProject(db, {
      id: projectId,
      name: 'Never shared',
      skillId: null,
      designSystemId: null,
      pendingPrompt: null,
      metadata: null,
      customInstructions: null,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });

    const app = express();
    app.use(express.json());
    registerProjectRoutes(app, buildDeps());
    const routeServer = await listen(app);
    try {
      const resp = await fetch(
        `${routeServer.url}/api/workspaces/${TEAM_WORKSPACE_ID}/projects/${projectId}/move`,
        {
          method: 'POST',
          headers: ownerTeamHeaders(),
          body: JSON.stringify({ visibility: 'personal' }),
        },
      );
      expect(resp.status).toBe(403);
      const body = await resp.json() as any;
      expect(body.error.code).toBe('PROJECT_DELETE_FORBIDDEN');

      // And the row this defaulted to stays a normal, genuinely personal
      // local draft — not silently promoted to team.
      const row = getWorkspaceProjectByProjectId(db, projectId);
      expect(row).toMatchObject({ visibility: 'personal' });
    } finally {
      await close(routeServer.server);
    }
  });


  it('moves an unbound GitLab-backed project to the team and refuses a local one with 410', async () => {
    const projectId = `fresh-orphan-${Date.now()}`;
    insertProject(db, {
      id: projectId,
      name: 'Fresh orphan',
      skillId: null,
      designSystemId: null,
      pendingPrompt: null,
      metadata: { gitlab: { provider: 'gitlab', projectId: 7, pathWithNamespace: 'team/fresh-orphan' } } as any,
      customInstructions: null,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });

    const app = express();
    app.use(express.json());
    registerProjectRoutes(app, buildDeps());
    const routeServer = await listen(app);
    try {
      expect(listConversations(db, projectId)).toEqual([]);
      const resp = await fetch(
        `${routeServer.url}/api/workspaces/${TEAM_WORKSPACE_ID}/projects/${projectId}/move`,
        {
          method: 'POST',
          headers: ownerTeamHeaders(),
          body: JSON.stringify({ visibility: 'team' }),
        },
      );
      const body = await resp.json() as any;
      expect(resp.status, `expected 200, got ${resp.status}: ${JSON.stringify(body)}`).toBe(200);
      expect(body.project).toMatchObject({ id: projectId, visibility: 'team' });
      expect(listConversations(db, projectId)).toEqual([
        expect.objectContaining({
          projectId,
          title: null,
          sessionMode: 'design',
        }),
      ]);

      const localId = `local-orphan-${Date.now()}`;
      insertProject(db, {
        id: localId,
        name: 'Local orphan',
        skillId: null,
        designSystemId: null,
        pendingPrompt: null,
        metadata: null,
        customInstructions: null,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      });
      const refused = await fetch(
        `${routeServer.url}/api/workspaces/${TEAM_WORKSPACE_ID}/projects/${localId}/move`,
        {
          method: 'POST',
          headers: ownerTeamHeaders(),
          body: JSON.stringify({ visibility: 'team' }),
        },
      );
      expect(refused.status).toBe(410);
      expect((await refused.json() as any).error.code).toBe('CAPABILITY_RETIRED');
    } finally {
      await close(routeServer.server);
    }
  });
});
