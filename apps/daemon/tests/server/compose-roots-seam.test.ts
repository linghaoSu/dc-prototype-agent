// #24b step 4 — the service clusters of `startServer` live in
// `src/server/compose-*.ts` (batch 1: runs, GitLab, project documents; batch
// 2: design systems, …); `startServer` only calls them and keeps every value
// under its original name. This pins the seam. The clusters' behavior is
// covered by chat-route, tests/runtimes, tests/gitlab, tests/project-spec and
// the design-system / static-resource / brand route suites.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../src');
const serverSource = fs.readFileSync(path.join(SRC, 'server.ts'), 'utf8');
const roots = {
  runs: fs.readFileSync(path.join(SRC, 'server', 'compose-runs.ts'), 'utf8'),
  gitlab: fs.readFileSync(path.join(SRC, 'server', 'compose-gitlab.ts'), 'utf8'),
  projectDocs: fs.readFileSync(path.join(SRC, 'server', 'compose-project-docs.ts'), 'utf8'),
  designSystems: fs.readFileSync(path.join(SRC, 'server', 'compose-design-systems.ts'), 'utf8'),
  workspaceAuthority: fs.readFileSync(path.join(SRC, 'server', 'compose-workspace-authority.ts'), 'utf8'),
  collab: fs.readFileSync(path.join(SRC, 'server', 'compose-collab.ts'), 'utf8'),
  teamResources: fs.readFileSync(path.join(SRC, 'server', 'compose-team-resources.ts'), 'utf8'),
  isolation: fs.readFileSync(path.join(SRC, 'server', 'compose-isolation.ts'), 'utf8'),
  routines: fs.readFileSync(path.join(SRC, 'server', 'compose-routines.ts'), 'utf8'),
};

describe('composition roots seam (#24b step 4)', () => {
  it('startServer composes the three clusters through their modules', () => {
    expect(serverSource).toContain('const runsServices = composeRuns({');
    expect(serverSource).toContain('const gitlabServices = await composeGitLab({');
    expect(serverSource).toContain('const projectDocsServices = await composeProjectDocs({');
    expect(serverSource).toContain('const designSystemCatalogServices = composeDesignSystemCatalog({');
    expect(serverSource).toContain('const designSystemsServices = composeDesignSystems({');
    expect(serverSource).toContain('const workspaceAuthorityServices = await composeWorkspaceAuthority({');
    expect(serverSource).toContain('const collabServices = composeCollab({');
    expect(serverSource).toContain('const teamResourcesServices = composeTeamResources({');
    expect(serverSource).toContain('const isolationServices = await composeIsolation({');
    expect(serverSource).toContain('const routinesServices = composeRoutines({');
    for (const name of ['createChatRunService(', 'createRunAnalyticsLifecycle(', 'createInternalRunCreationService(', 'createHubCredentialSource(', 'createMediaCredentialResolver(',
      'createTokenLeaseService(', 'createAgentGitLabRead(', 'createCloneService(', 'createOwnLineService(', 'createResolveService(',
      'createSpecSnapshotService(', 'createProjectFlowService(', 'createProjectSpecService(', 'createDevHandoffService(',
      'createDesignSystemServerServices(', 'registerDesignSystemRoutes(', 'registerStaticResourceRoutes(', 'registerDesignSystemGitLabRoutes(',
      'registerBrandRoutes(', 'createDesignSystemConformanceLoader(', 'createDesignTemplatePageLoader(',
      'createWorkspaceAuthorityRegistry(', 'createWorkspaceTypeRegistry(', 'createCollabRuntime(', 'registerCollabSyncRoutes(',
      'registerCollabPresenceRoutes(', 'registerCollabContextRoutes(', 'createProactiveContentPull(', 'createWorkspaceHubSubscriptionManager(',
      'registerTeamResourceRoutes(', 'registerTeamResourceShareRoutes(', 'createTeamResourceShareService(',
      'await isolationFactory(', 'setRuntimeProbeTransport(', 'createRoutineOwnerKeyRejectedHandler(', 'createRoutineExecutionSelectionResolver(',
      'registerRoutineRoutes(']) {
      expect(serverSource, `${name} is built in a compose root, not in server.ts`).not.toContain(name);
    }
    for (const source of Object.values(roots)) expect(source.split('\n')[0]).not.toMatch(/@ts-nocheck/);
  });

  it('the values the root owns as mutable state are assigned from the runs result, in place', () => {
    const call = serverSource.indexOf('const runsServices = composeRuns({');
    const tail = serverSource.slice(call, call + 4000);
    for (const name of ['proxyUsageSink', 'runActorLookup', 'loginFileWriteBacks']) {
      expect(tail).toContain(`${name} = runsServices.${name};`);
    }
  });

  it('a root `let` a cluster assigns stays declared in the root and reaches the cluster as a get/set pair', () => {
    // `workspaceHubSubscriptions` / `workspaceAnalyticsService` are declared
    // in `startServer`'s header (hoisted out of the clusters that used to
    // declare them) because another cluster, or the root itself, reads or
    // writes them after the declaring cluster has returned — a returned copy
    // would go stale. `evictWorkspaceAuthority` / `workspaceSelectorMiddleware`
    // are assigned inside the workspace-authority cluster through the setter.
    for (const name of ['workspaceHubSubscriptions', 'workspaceAnalyticsService', 'evictWorkspaceAuthority', 'workspaceSelectorMiddleware']) {
      expect(serverSource).toMatch(new RegExp(`^  let ${name}\\b`, 'm'));
    }
    for (const name of ['evictWorkspaceAuthority', 'workspaceSelectorMiddleware']) {
      expect(serverSource).toContain(`get ${name}() { return ${name}; }`);
      expect(serverSource).toContain(`set ${name}(value) { ${name} = value; }`);
      expect(roots.workspaceAuthority).toContain(`host.${name} = `);
    }
    expect(serverSource).toContain('set workspaceHubSubscriptions(value) { workspaceHubSubscriptions = value; }');
    // F13c: the isolation cluster assigns the root's `executionIsolation` through its setter.
    expect(serverSource).toContain('set executionIsolation(value) { executionIsolation = value; }');
    expect(roots.isolation).toContain('host.executionIsolation = await host.isolationFactory({');
    // The routine run handler is not part of the routines root (it calls `startChatRun`; step 5).
    expect(serverSource).toContain('routineService.setRunHandler(async ({ routine, trigger, startedAt, runId, actor }) => {');
    expect(roots.routines).not.toContain('routineService.setRunHandler(async');
    expect(roots.collab).toContain('host.workspaceHubSubscriptions = createWorkspaceHubSubscriptionManager({');
    for (const source of Object.values(roots)) {
      expect(source).not.toMatch(/^\s*let (workspaceHubSubscriptions|workspaceAnalyticsService)\b/m);
    }
  });

  it('a compose root never names its host parameter after a callback parameter of its own range', () => {
    // The GitLab range has callbacks whose parameter is literally `ctx`
    // (`onRead: (ctx, record)`, `mergePolicyFor(project, ctx)`); a root
    // prefixed `ctx.` there resolves to the callback's parameter at runtime.
    for (const [name, source] of Object.entries(roots)) {
      const hosts = [...source.matchAll(/export (?:async )?function compose\w+\((\w+):/g)].map((m) => m[1]!);
      expect(hosts.length, `${name} declares its host parameter`).toBeGreaterThan(0);
      const code = source.split('\n').filter((line) => !/^\s*(\/\/|\*|\/\*)/.test(line)).join('\n');
      for (const host of new Set(hosts)) {
        expect(host).toBe('host');
        expect(code, `${name}: no callback parameter shadows \`${host}\``).not.toMatch(new RegExp(`\\(\\s*${host}\\s*[,)]|,\\s*${host}\\s*[,:)]`));
      }
    }
    expect(roots.gitlab).toContain('onRead: (ctx, record) => {');
    expect(roots.gitlab).toContain('host.design.runs.get(ctx.runId)');
  });
});
