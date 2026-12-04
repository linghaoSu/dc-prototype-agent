import type http from 'node:http';
import express from 'express';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { registerProjectRoutes } from '../../src/routes/project/index.js';
import { createUserPrincipal, type Principal } from '../../src/auth/principal.js';
import { workspaceContextFromDirectoryItem } from '../../src/collab/native-hub-workspace-context.js';

const WORKSPACE_ID = 'workspace-project-scope';
const MEMBER_ID = 'member-project-scope';
const PROJECT_ID = 'project-scope-target';

const servers: http.Server[] = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => {
    server.close(() => resolve());
  })));
});

function noop() {}

function functionProxy(overrides: Record<string, unknown> = {}) {
  return new Proxy(overrides, {
    get(target, property) {
      return property in target ? target[property as string] : noop;
    },
  });
}

function buildDeps(input: {
  validateDesignSystem?: ReturnType<typeof vi.fn>;
  validateSkill?: ReturnType<typeof vi.fn>;
  getPlugin?: ReturnType<typeof vi.fn>;
  getLocalPluginBySource?: ReturnType<typeof vi.fn>;
  loadRegistry?: ReturnType<typeof vi.fn>;
  insertProject?: ReturnType<typeof vi.fn>;
  insertConversation?: ReturnType<typeof vi.fn>;
  fetchProjectCreationWorkspaceDirectory?: ReturnType<typeof vi.fn>;
  authorizeProjectRequest?: ReturnType<typeof vi.fn>;
} = {}) {
  const binding = {
    projectId: PROJECT_ID,
    workspaceId: WORKSPACE_ID,
    visibility: 'personal',
    resourceState: 'active',
    createdByWorkspaceMemberId: MEMBER_ID,
    updatedByWorkspaceMemberId: MEMBER_ID,
  };
  const insertProject = input.insertProject ?? vi.fn();
  const insertConversation = input.insertConversation ?? vi.fn();
  return {
    db: {
      transaction: (fn: (...args: any[]) => unknown) => (...args: any[]) => fn(...args),
    },
    design: {},
    http: {
      createSseResponse: noop,
      sendApiError: (
        res: express.Response,
        status: number,
        code: string,
        message: string,
      ) => res.status(status).json({ error: { code, message } }),
    },
    paths: {
      DESIGN_SYSTEMS_DIR: '',
      PROJECTS_DIR: '',
      SKILLS_DIR: '',
      BRANDS_DIR: '',
      USER_DESIGN_SYSTEMS_DIR: '',
    },
    projectStore: functionProxy({
      insertProject,
      validateLinkedDirs: () => ({ dirs: [] }),
      getProject: () => ({
        id: PROJECT_ID,
        name: 'Scope target',
        skillId: null,
        designSystemId: null,
        metadata: null,
        createdAt: 1,
        updatedAt: 1,
      }),
      getWorkspaceProject: () => binding,
      getWorkspaceProjectByProjectId: () => binding,
      updateProject: vi.fn(),
      listWorkspaceProjects: () => [],
      listProjects: () => [],
    }),
    projectFiles: functionProxy({
      listFiles: () => [],
      listTabs: () => [],
      resolveProjectDir: () => '',
    }),
    conversations: functionProxy({ insertConversation }),
    templates: functionProxy({ listTemplates: () => [] }),
    status: functionProxy({
      listLatestProjectRunStatuses: () => new Map(),
      listProjectsAwaitingInput: () => new Set(),
      listProjects: () => [],
      listUnboundProjects: () => [],
    }),
    events: functionProxy({ activeProjectEventSinks: new Map() }),
    ids: { randomId: () => 'conversation-id' },
    telemetry: { reportFinalizedMessage: noop },
    appConfig: { readAppConfig: async () => ({}), writeAppConfig: noop },
    agents: {},
    validation: {
      validateProjectDesignSystemId: input.validateDesignSystem
        ?? vi.fn(async (id) => ({ ok: true, id })),
      validateProjectSkillId: input.validateSkill
        ?? vi.fn(async (id) => ({ ok: true, id })),
    },
    collabSync: functionProxy(),
    authorizeProjectRequest: input.authorizeProjectRequest ?? vi.fn(async () => true),
    verifyWorkspaceRequestAuthority: async () => ({
      ok: true,
      context: workspaceContextFromDirectoryItem({
        workspaceId: WORKSPACE_ID,
        workspaceName: 'Project scope workspace',
        workspaceType: 'personal',
        workspaceMemberId: MEMBER_ID,
        role: 'owner',
        gitlabAccessLevel: 50 as const,
        memberStatus: 'active',
        lifecycleState: 'active',
      }),
    }),
    fetchProjectCreationWorkspaceDirectory:
      input.fetchProjectCreationWorkspaceDirectory ?? vi.fn(async () => ({
        ok: true,
        items: [{
          workspaceId: WORKSPACE_ID,
          workspaceName: 'Project scope workspace',
          workspaceType: 'personal',
          workspaceMemberId: MEMBER_ID,
          role: 'owner',
          gitlabAccessLevel: 50 as const,
          memberStatus: 'active',
          lifecycleState: 'active',
        }],
      })),
    pluginScope: {
      loadRegistry: input.loadRegistry ?? vi.fn(async () => ({
        skills: [],
        designSystems: [],
        craft: [],
        atoms: [],
        scenarios: [],
      })),
      getPlugin: input.getPlugin ?? vi.fn(async () => ({})),
      ...(input.getLocalPluginBySource
        ? { getLocalPluginBySource: input.getLocalPluginBySource }
        : {}),
    },
  } as unknown as Parameters<typeof registerProjectRoutes>[1];
}

async function start(
  deps: Parameters<typeof registerProjectRoutes>[1],
  principal?: Principal,
) {
  const app = express();
  app.use(express.json());
  if (principal) {
    // Stands in for the principal resolver: in multi-user mode the request's
    // `x-od-workspace-*` pair was written by the selector middleware from
    // this principal's own directory.
    app.use((req, _res, next) => {
      (req as unknown as { principal: Principal }).principal = principal;
      next();
    });
  }
  registerProjectRoutes(app, deps);
  const server = app.listen(0);
  servers.push(server);
  await new Promise<void>((resolve) => server.once('listening', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('server did not bind');
  return `http://127.0.0.1:${address.port}`;
}

function headers() {
  return {
    'content-type': 'application/json',
    'x-od-workspace-id': WORKSPACE_ID,
    'x-od-workspace-member-id': MEMBER_ID,
  };
}

describe('project resource selection uses the persisted exact member', () => {
  it('routes project mutations through the central project authority gate', async () => {
    const updateProject = vi.fn();
    const authorizeProjectRequest = vi.fn(async (
      _req: express.Request,
      res: express.Response,
      _projectId: string,
      options: { mode: string; capability?: string },
    ) => {
      if (options.mode === 'write') {
        res.status(409).json({
          error: {
            code: 'PROJECT_MATERIALIZATION_PENDING',
            message: 'project content is still materializing',
          },
        });
        return false;
      }
      return true;
    });
    const deps = buildDeps({ authorizeProjectRequest });
    deps.projectStore.updateProject = updateProject;
    const baseUrl = await start(deps);

    const response = await fetch(`${baseUrl}/api/projects/${PROJECT_ID}`, {
      method: 'PATCH',
      headers: headers(),
      body: JSON.stringify({ name: 'Must not land' }),
    });

    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({
      error: { code: 'PROJECT_MATERIALIZATION_PENDING' },
    });
    expect(authorizeProjectRequest).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      PROJECT_ID,
      { mode: 'write', capability: 'rename' },
    );
    expect(updateProject).not.toHaveBeenCalled();
  });

  it('creates a local-only project without fetching Workspace authority', async () => {
    const fetchProjectCreationWorkspaceDirectory = vi.fn(async () => ({
      ok: false,
      items: [],
    }));
    const insertProject = vi.fn((_: unknown, input: Record<string, unknown>) => input);
    const baseUrl = await start(buildDeps({
      fetchProjectCreationWorkspaceDirectory,
      insertProject,
    }));

    const response = await fetch(`${baseUrl}/api/projects`, {
      method: 'POST',
      headers: headers(),
      body: JSON.stringify({
        id: 'local-only-create',
        name: 'Local-only create',
      }),
    });

    expect(response.status).toBe(200);
    expect(fetchProjectCreationWorkspaceDirectory).not.toHaveBeenCalled();
    expect(insertProject).toHaveBeenCalledOnce();
  });

  it('uses selected local catalog provenance while project attribution is unavailable', async () => {
    const validateDesignSystem = vi.fn(async (id) => ({ ok: true, id }));
    const validateSkill = vi.fn(async (id) => ({ ok: true, id }));
    const insertProject = vi.fn((_: unknown, input: Record<string, unknown>) => input);
    const baseUrl = await start(buildDeps({
      validateDesignSystem,
      validateSkill,
      insertProject,
    }));

    const response = await fetch(`${baseUrl}/api/projects`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        id: 'cold-local-catalog-create',
        name: 'Cold local catalog create',
        designSystemId: 'user:workspace-brand',
        designSystemCatalogScope: {
          workspaceId: WORKSPACE_ID,
          workspaceMemberId: MEMBER_ID,
        },
        skillId: 'workspace-skill',
        skillCatalogScope: {
          workspaceId: WORKSPACE_ID,
          workspaceMemberId: MEMBER_ID,
        },
      }),
    });

    expect(response.status).toBe(200);
    expect(validateDesignSystem).toHaveBeenCalledWith('user:workspace-brand', {
      workspaceId: WORKSPACE_ID,
      workspaceMemberId: MEMBER_ID,
    });
    expect(validateSkill).toHaveBeenCalledWith('workspace-skill', {
      workspaceId: WORKSPACE_ID,
      workspaceMemberId: MEMBER_ID,
    });
    expect(insertProject).toHaveBeenCalledOnce();
    expect(insertProject).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      metadata: {
        localCatalogScopes: {
          skill: {
            workspaceId: WORKSPACE_ID,
            workspaceMemberId: MEMBER_ID,
          },
          designSystem: {
            workspaceId: WORKSPACE_ID,
            workspaceMemberId: MEMBER_ID,
          },
        },
      },
    }));
  });

  it('passes exact member scope to both create validators', async () => {
    const validateDesignSystem = vi.fn(async (id) => ({ ok: true, id }));
    const validateSkill = vi.fn(async () => ({
      ok: false,
      code: 'SKILL_NOT_FOUND',
      message: 'skill not found',
    }));
    const baseUrl = await start(buildDeps({ validateDesignSystem, validateSkill }));

    const response = await fetch(`${baseUrl}/api/projects`, {
      method: 'POST',
      headers: headers(),
      body: JSON.stringify({
        id: 'new-project-scope',
        name: 'New scoped project',
        designSystemId: 'user:private-brand',
        skillId: 'private-skill',
      }),
    });

    expect(response.status).toBe(400);
    expect(validateDesignSystem).toHaveBeenCalledWith('user:private-brand', {
      workspaceId: WORKSPACE_ID,
      workspaceMemberId: MEMBER_ID,
    });
    expect(validateSkill).toHaveBeenCalledWith('private-skill', {
      workspaceId: WORKSPACE_ID,
      workspaceMemberId: MEMBER_ID,
    });
  });

  it('passes the persisted project creator to both patch validators', async () => {
    const validateDesignSystem = vi.fn(async (id) => ({ ok: true, id }));
    const validateSkill = vi.fn(async () => ({
      ok: false,
      code: 'SKILL_NOT_FOUND',
      message: 'skill not found',
    }));
    const baseUrl = await start(buildDeps({ validateDesignSystem, validateSkill }));

    const response = await fetch(`${baseUrl}/api/projects/${PROJECT_ID}`, {
      method: 'PATCH',
      headers: headers(),
      body: JSON.stringify({
        designSystemId: 'user:private-brand',
        skillId: 'private-skill',
      }),
    });

    expect(response.status).toBe(400);
    expect(validateDesignSystem).toHaveBeenCalledWith('user:private-brand', {
      workspaceId: WORKSPACE_ID,
      workspaceMemberId: MEMBER_ID,
    });
    expect(validateSkill).toHaveBeenCalledWith('private-skill', {
      workspaceId: WORKSPACE_ID,
      workspaceMemberId: MEMBER_ID,
    });
  });

  it('rejects a foreign direct plugin before project, conversation, or registry writes', async () => {
    const insertProject = vi.fn();
    const insertConversation = vi.fn();
    const loadRegistry = vi.fn();
    const getPlugin = vi.fn(async () => null);
    const baseUrl = await start(buildDeps({
      insertProject,
      insertConversation,
      loadRegistry,
      getPlugin,
    }));

    const response = await fetch(`${baseUrl}/api/projects`, {
      method: 'POST',
      headers: headers(),
      body: JSON.stringify({
        id: 'foreign-plugin-project',
        name: 'Foreign plugin project',
        pluginId: 'other-member-private-plugin',
      }),
    });

    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toMatchObject({
      error: { code: 'PLUGIN_NOT_FOUND' },
    });
    expect(getPlugin).toHaveBeenCalledWith('other-member-private-plugin', {
      workspaceId: WORKSPACE_ID,
      workspaceMemberId: MEMBER_ID,
    });
    expect(insertProject).not.toHaveBeenCalled();
    expect(insertConversation).not.toHaveBeenCalled();
    expect(loadRegistry).not.toHaveBeenCalled();
  });

  it('does not reject an exact local Team plugin from a different historical Workspace', async () => {
    const insertProject = vi.fn((_: unknown, input: Record<string, unknown>) => input);
    const source = 'team:plugin:historical-workspace:shared-id';
    const loadRegistry = vi.fn(async () => ({
      skills: [],
      designSystems: [],
      craft: [],
      atoms: [],
      scenarios: [],
    }));
    const getLocalPluginBySource = vi.fn(async () => ({
      id: 'shared-id',
      source,
    }));
    const baseUrl = await start(buildDeps({
      insertProject,
      getLocalPluginBySource,
      loadRegistry,
    }));

    const response = await fetch(`${baseUrl}/api/projects`, {
      method: 'POST',
      headers: headers(),
      body: JSON.stringify({
        id: 'cross-workspace-local-plugin',
        name: 'Cross-Workspace local plugin',
        pluginId: 'shared-id',
        pluginSource: source,
      }),
    });

    // This narrow route fixture does not implement snapshot persistence, so the
    // handler later returns BAD_REQUEST. The boundary under test is that exact
    // source resolution and the local project write both occur instead of an
    // early Workspace-mismatch 404.
    expect(response.status).toBe(400);
    expect(getLocalPluginBySource).toHaveBeenCalledWith('shared-id', source);
    expect(loadRegistry).toHaveBeenCalledWith({
      workspaceId: 'historical-workspace',
      workspaceMemberId: null,
    });
    expect(insertProject).toHaveBeenCalledOnce();
  });

  it('rejects a plugin source missing from the reconciled local catalog', async () => {
    const insertProject = vi.fn();
    const source = `team:plugin:${WORKSPACE_ID}:shared-id`;
    const getLocalPluginBySource = vi.fn(async () => null);
    const baseUrl = await start(buildDeps({ insertProject, getLocalPluginBySource }));

    const response = await fetch(`${baseUrl}/api/projects`, {
      method: 'POST',
      headers: headers(),
      body: JSON.stringify({
        id: 'locally-retired-plugin',
        name: 'Locally retired plugin',
        pluginId: 'shared-id',
        pluginSource: source,
      }),
    });

    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toMatchObject({
      error: { code: 'PLUGIN_NOT_FOUND' },
    });
    expect(getLocalPluginBySource).toHaveBeenCalledWith('shared-id', source);
    expect(insertProject).not.toHaveBeenCalled();
  });

  it('does not create a project when an exact source retires during registry loading', async () => {
    const insertProject = vi.fn();
    const insertConversation = vi.fn();
    const source = `team:plugin:${WORKSPACE_ID}:shared-id`;
    let bindingLive = true;
    const getLocalPluginBySource = vi.fn(async () =>
      bindingLive ? { id: 'shared-id', source } : null,
    );
    const loadRegistry = vi.fn(async () => {
      bindingLive = false;
      return { skills: [], designSystems: [], craft: [], atoms: [], scenarios: [] };
    });
    const baseUrl = await start(buildDeps({
      insertProject,
      insertConversation,
      getLocalPluginBySource,
      loadRegistry,
    }));

    const response = await fetch(`${baseUrl}/api/projects`, {
      method: 'POST',
      headers: headers(),
      body: JSON.stringify({
        id: 'retired-during-registry-load',
        name: 'Retired during registry load',
        pluginId: 'shared-id',
        pluginSource: source,
      }),
    });

    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toMatchObject({
      error: { code: 'PLUGIN_NOT_FOUND' },
    });
    expect(getLocalPluginBySource).toHaveBeenCalledTimes(2);
    expect(insertProject).not.toHaveBeenCalled();
    expect(insertConversation).not.toHaveBeenCalled();
  });
});

function userPrincipal(hubUserId: string): Principal {
  return createUserPrincipal({
    kind: 'user',
    hubUserId,
    user: { id: hubUserId, email: `${hubUserId}@example.test` },
    source: { via: 'bearer' },
    hubUrl: 'https://hub.example.test',
    controlKey: `control-${hubUserId}`,
    runtimeKey: null,
  });
}

function multiUserDeps(input: Parameters<typeof buildDeps>[0] = {}) {
  const deps = buildDeps(input);
  (deps as { multiUser?: boolean }).multiUser = true;
  return deps;
}

describe('multi-user catalogue scope comes from the verified request pair', () => {
  it.each(['designSystemCatalogScope', 'skillCatalogScope'] as const)(
    'refuses a %s naming a Workspace pair the requester was not verified for',
    async (field) => {
      const validateDesignSystem = vi.fn(async (id) => ({ ok: true, id }));
      const validateSkill = vi.fn(async (id) => ({ ok: true, id }));
      const insertProject = vi.fn((_: unknown, input: Record<string, unknown>) => input);
      const baseUrl = await start(
        multiUserDeps({ validateDesignSystem, validateSkill, insertProject }),
        userPrincipal('user-a'),
      );

      const response = await fetch(`${baseUrl}/api/projects`, {
        method: 'POST',
        headers: headers(),
        body: JSON.stringify({
          id: `forged-${field}`,
          name: 'Forged catalogue scope',
          designSystemId: 'user:foreign-brand',
          skillId: 'foreign-skill',
          // A pair from a Workspace user A is not a member of; member ids are
          // derivable, so the body can name one without ever holding it.
          [field]: {
            workspaceId: 'foreign-workspace',
            workspaceMemberId: 'm_derived-foreign-member',
          },
        }),
      });

      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({
        error: { code: 'WORKSPACE_ACCESS_DENIED' },
      });
      expect(validateDesignSystem).not.toHaveBeenCalled();
      expect(validateSkill).not.toHaveBeenCalled();
      expect(insertProject).not.toHaveBeenCalled();
    },
  );

  it('refuses a body scope when the request carries no verified pair', async () => {
    const insertProject = vi.fn((_: unknown, input: Record<string, unknown>) => input);
    const baseUrl = await start(multiUserDeps({ insertProject }));

    const response = await fetch(`${baseUrl}/api/projects`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        id: 'unverified-scope',
        name: 'Unverified catalogue scope',
        designSystemCatalogScope: {
          workspaceId: WORKSPACE_ID,
          workspaceMemberId: MEMBER_ID,
        },
      }),
    });

    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({
      error: { code: 'WORKSPACE_ACCESS_DENIED' },
    });
    expect(insertProject).not.toHaveBeenCalled();
  });

  it('accepts a body scope equal to the verified request pair', async () => {
    const validateDesignSystem = vi.fn(async (id) => ({ ok: true, id }));
    const insertProject = vi.fn((_: unknown, input: Record<string, unknown>) => input);
    const baseUrl = await start(
      multiUserDeps({ validateDesignSystem, insertProject }),
      userPrincipal('user-a'),
    );

    const response = await fetch(`${baseUrl}/api/projects`, {
      method: 'POST',
      headers: headers(),
      body: JSON.stringify({
        id: 'verified-scope',
        name: 'Verified catalogue scope',
        designSystemId: 'user:own-brand',
        designSystemCatalogScope: {
          workspaceId: WORKSPACE_ID,
          workspaceMemberId: MEMBER_ID,
        },
      }),
    });

    expect(response.status).toBe(200);
    expect(validateDesignSystem).toHaveBeenCalledWith('user:own-brand', {
      workspaceId: WORKSPACE_ID,
      workspaceMemberId: MEMBER_ID,
    });
    expect(insertProject).toHaveBeenCalledOnce();
  });

  it('validates a PATCHed design system and skill against the requester, not the creator', async () => {
    const REQUESTER_MEMBER_ID = 'member-b-project-scope';
    // Only the creator's own member can see the creator's personal resources.
    const validateDesignSystem = vi.fn(async (id, scope) => scope.workspaceMemberId === MEMBER_ID
      ? { ok: true, id }
      : { ok: false, code: 'DESIGN_SYSTEM_NOT_FOUND', message: 'design system not found' });
    const validateSkill = vi.fn(async (id, scope) => scope.workspaceMemberId === MEMBER_ID
      ? { ok: true, id }
      : { ok: false, code: 'SKILL_NOT_FOUND', message: 'skill not found' });
    const updateProject = vi.fn();
    const deps = multiUserDeps({ validateDesignSystem, validateSkill });
    deps.projectStore.updateProject = updateProject;
    const baseUrl = await start(deps, userPrincipal('user-b'));

    const designSystemResponse = await fetch(`${baseUrl}/api/projects/${PROJECT_ID}`, {
      method: 'PATCH',
      headers: { ...headers(), 'x-od-workspace-member-id': REQUESTER_MEMBER_ID },
      body: JSON.stringify({ designSystemId: 'user:creator-private-brand' }),
    });
    expect(designSystemResponse.status).toBe(400);
    expect(await designSystemResponse.json()).toMatchObject({
      error: { code: 'DESIGN_SYSTEM_NOT_FOUND' },
    });
    expect(validateDesignSystem).toHaveBeenCalledWith('user:creator-private-brand', {
      workspaceId: WORKSPACE_ID,
      workspaceMemberId: REQUESTER_MEMBER_ID,
    });

    const skillResponse = await fetch(`${baseUrl}/api/projects/${PROJECT_ID}`, {
      method: 'PATCH',
      headers: { ...headers(), 'x-od-workspace-member-id': REQUESTER_MEMBER_ID },
      body: JSON.stringify({ skillId: 'creator-private-skill' }),
    });
    expect(skillResponse.status).toBe(400);
    expect(validateSkill).toHaveBeenCalledWith('creator-private-skill', {
      workspaceId: WORKSPACE_ID,
      workspaceMemberId: REQUESTER_MEMBER_ID,
    });
    expect(updateProject).not.toHaveBeenCalled();
  });

  it('refuses a PATCHed design system from a principal with no verified pair', async () => {
    const validateDesignSystem = vi.fn(async (id) => ({ ok: true, id }));
    const updateProject = vi.fn();
    const deps = multiUserDeps({ validateDesignSystem });
    deps.projectStore.updateProject = updateProject;
    const baseUrl = await start(deps);

    const response = await fetch(`${baseUrl}/api/projects/${PROJECT_ID}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ designSystemId: 'user:creator-private-brand' }),
    });

    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({
      error: { code: 'WORKSPACE_ACCESS_DENIED' },
    });
    expect(validateDesignSystem).not.toHaveBeenCalled();
    expect(updateProject).not.toHaveBeenCalled();
  });
});
