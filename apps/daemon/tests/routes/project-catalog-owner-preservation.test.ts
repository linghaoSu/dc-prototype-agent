/** Finite ownership regression: real project routes + SQLite; unit directory inputs. */
import express from 'express';
import type http from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { WorkspaceDirectoryItem } from '@open-design/contracts';
import { registerProjectRoutes } from '../../src/routes/project/index.js';
import { verifyWorkspaceRequestContext } from '../../src/collab/request-workspace-context.js';
import {
  closeDatabase, deleteWorkspaceProject, ensureWorkspaceProject, getProject,
  getWorkspaceProject, getWorkspaceProjectByProjectId, insertProject, listWorkspaceProjectBindings,
  listWorkspaceProjects, openDatabase, rebindWorkspaceProject, updateProject, updateWorkspaceProject,
} from '../../src/db.js';

const workspaceId = 'owner-preservation-team';
const projectId = 'owner-preservation-project';
const owner = 'member-alice';
const actors = {
  alice: { memberId: owner, role: 'owner' },
  bob: { memberId: 'member-bob', role: 'member' },
  admin: { memberId: 'member-admin', role: 'admin' },
} as const;
type Actor = keyof typeof actors;
const resourceId = 'project-owned-resource';
const headers = (actor: Actor) => ({
  'content-type': 'application/json', 'x-fixture-actor': actor,
  'x-od-workspace-id': workspaceId, 'x-od-workspace-member-id': actors[actor].memberId,
  'x-od-workspace-type': 'team', 'x-od-workspace-role': 'owner',
  'x-od-workspace-can-share-projects': 'true', 'x-od-workspace-can-write-synced-files': 'true',
});

describe('workspace project listing preserves proven project ownership', () => {
  let tempDir: string, projectsRoot: string, baseUrl: string;
  let db: ReturnType<typeof openDatabase>, server: http.Server | undefined;
  const requestTeamUnshare = vi.fn(async () => undefined);
  const verified = new Map<Actor, { memberMatchesActor: boolean; role: string; memberStatus: string; lifecycleState: string; canShareProjects: boolean }>();

  beforeEach(async () => {
    const testRoot = process.env.OD_DATA_DIR;
    if (!testRoot) throw new Error('controlled daemon test root is required');
    tempDir = await mkdtemp(path.join(testRoot, 'owner-preservation-fixture-'));
    projectsRoot = path.join(tempDir, 'projects');
    db = openDatabase(projectsRoot, { dataDir: tempDir });
    verified.clear(); requestTeamUnshare.mockClear();
  });
  afterEach(async () => {
    if (server) { const current = server; server = undefined; await new Promise<void>(resolve => current.close(() => resolve())); }
    closeDatabase(); await rm(tempDir, { recursive: true, force: true });
  });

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
        BRANDS_DIR: tempDir,
        USER_DESIGN_SYSTEMS_DIR: tempDir,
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
        // The project has local content, so a legacy unshare may retract the hub copy.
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

  function seed(creator: string | null) {
    insertProject(db, { id: projectId, name: 'Owned team project', skillId: null, designSystemId: null, pendingPrompt: null, metadata: null, customInstructions: null, createdAt: 1, updatedAt: 1 });
    ensureWorkspaceProject(db, { projectId, workspaceId, visibility: 'team', resourceState: 'active', createdByWorkspaceMemberId: creator, updatedByWorkspaceMemberId: creator, resourceHubResourceId: resourceId, cloudTombstonedAt: null, syncState: 'synced' });
  }
  async function boot() {
    const app = express(); app.use(express.json());
    registerProjectRoutes(app, buildDeps({
      collabSync: { requestTeamShare: vi.fn(), requestTeamUnshare, invalidateTeamProjectCatalog: vi.fn() },
      // Each fixture actor supplies a directory, then the production verifier
      // resolves the explicit Workspace/member claim against that directory.
      verifyWorkspaceRequestAuthority: async (req: express.Request) => {
        const actor = req.get('x-fixture-actor') as Actor;
        const input = actors[actor];
        const item: WorkspaceDirectoryItem = { workspaceId, workspaceName: 'Ownership team', workspaceType: 'team', workspaceMemberId: input.memberId, role: input.role, gitlabAccessLevel: input.role === 'owner' ? 50 as const : input.role === 'admin' ? 40 as const : 30 as const, memberStatus: 'active', lifecycleState: 'active' };
        const result = await verifyWorkspaceRequestContext({ req, fetchWorkspaceDirectory: async () => ({ ok: true, items: [item] }), configuredEnv: {} });
        if (result.ok) verified.set(actor, { memberMatchesActor: result.context.workspaceMemberId === input.memberId, role: result.context.role, memberStatus: result.context.memberStatus, lifecycleState: result.context.lifecycleState, canShareProjects: result.context.permissions.canShareProjects });
        return result;
      },
    }));
    await new Promise<void>((resolve, reject) => {
      server = app.listen(0, '127.0.0.1', error => error ? reject(error) : resolve());
    });
    baseUrl = 'http://127.0.0.1:' + (server!.address() as { port: number }).port;
  }
  async function discover(actor: Actor) {
    const response = await fetch(baseUrl + '/api/workspaces/' + workspaceId + '/projects?view=team', { headers: headers(actor) });
    expect(response.status).toBe(200);
    const body = await response.json() as { projects: Array<{ id: string; currentUserAccess: { canRename: boolean; canDelete: boolean; canMoveToPersonal: boolean } }> };
    const project = body.projects.find(row => row.id === projectId)!;
    expect(project).toBeDefined();
    expect(project.currentUserAccess).toMatchObject({ canRename: false, canDelete: false, canMoveToPersonal: false });
    return project;
  }
  async function unshare(actor: Actor) {
    const response = await fetch(baseUrl + '/api/workspaces/' + workspaceId + '/projects/' + projectId + '/move', { method: 'POST', headers: headers(actor), body: JSON.stringify({ visibility: 'personal' }) });
    const body = await response.json() as { error?: { code: string } };
    return { status: response.status, code: body.error?.code ?? null };
  }

  it('retains the exact creator after Bob discovers the project so Alice can unshare', async () => {
    seed(owner); await boot();
    await discover('bob');
    const creatorPreserved = getWorkspaceProjectByProjectId(db, projectId)?.createdByWorkspaceMemberId === owner;
    const bob = await unshare('bob'), alice = await unshare('alice');
    console.info('CATALOG_OWNER_ROUTE_WITNESS', JSON.stringify({ transport: 'finite_route_sqlite', creatorPreserved, verifiedBob: verified.get('bob'), verifiedAlice: verified.get('alice'), bob, alice, unshareSinkCalls: requestTeamUnshare.mock.calls.length }));
    expect(bob).toEqual({ status: 403, code: 'PROJECT_DELETE_FORBIDDEN' });
    expect(verified.get('bob')).toEqual({ memberMatchesActor: true, role: 'member', memberStatus: 'active', lifecycleState: 'active', canShareProjects: true });
    expect(verified.get('alice')).toEqual({ memberMatchesActor: true, role: 'owner', memberStatus: 'active', lifecycleState: 'active', canShareProjects: true });
    expect(creatorPreserved, 'teammate discovery must preserve the proven creator').toBe(true);
    expect(alice).toEqual({ status: 200, code: null });
    expect(requestTeamUnshare).toHaveBeenCalledOnce();
    expect(getWorkspaceProjectByProjectId(db, projectId)).toMatchObject({ visibility: 'personal', createdByWorkspaceMemberId: owner });
  });
});
