// Source-boundary guards for the hub workspace wiring that spans
// `src/server/compose-*.ts` and `server.ts`: exact-workspace hub subscriptions,
// credential resets and the Team resource (design system / plugin / skill)
// reconciliation. The hub-shared PROJECT lane these files also used to wire
// (catalog reconciliation, proactive content pull, team mirrors) was retired in
// Q-A (2026-11-16); the last block pins that it stays gone.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

describe('server.ts wiring (source boundary)', () => {
  // #24b step 4: the workspace clusters live in `src/server/compose-*.ts`
  // (workspace authority → collab → team resources), called from `startServer`
  // in that order. The wiring under test spans those files, so the probe reads
  // them in root order followed by what remains in server.ts; the anchors below
  // are unique across the concatenation.
  const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../src');
  const source = [
    'server/compose-workspace-authority.ts',
    'server/compose-collab.ts',
    'server/compose-team-resources.ts',
    'server.ts',
  ].map((file) => fs.readFileSync(path.join(SRC, file), 'utf8')).join('\n')
    // A cluster reads root values as `host.<name>`; the anchors keep the
    // `startServer` spelling, so the probe drops the prefix (and the one
    // explicit generic the move added).
    .replace(/\bhost\./g, '')
    .replace('createWorkspaceTeamResourceEventCoordinator<TeamResourceRequestScope>(', 'createWorkspaceTeamResourceEventCoordinator(');

  function extractOnEventSwitchBody(): string {
    const anchor = 'onEvent: (event, connection) => {';
    const start = source.indexOf(anchor);
    expect(start, 'expected to find the hub events onEvent handler in server.ts').toBeGreaterThan(-1);
    const switchStart = source.indexOf('switch (event.type) {', start);
    expect(switchStart, 'expected a switch(event.type) right after onEvent').toBeGreaterThan(-1);
    let depth = 0;
    let i = switchStart + 'switch (event.type) {'.length - 1;
    for (; i < source.length; i += 1) {
      if (source[i] === '{') depth += 1;
      else if (source[i] === '}') {
        depth -= 1;
        if (depth === 0) break;
      }
    }
    expect(depth, 'expected the switch braces to balance').toBe(0);
    return source.slice(switchStart, i + 1);
  }

  it('resets directory and exact authority across credential changes before resetting hub subscriptions', () => {
    const resetHelperStart = source.indexOf(
      'const resetWorkspaceIdentityCaches = (): void => {',
    );
    const start = source.indexOf(
      'const refreshWorkspaceHubAccountIdentity = (): void => {',
    );
    const end = source.indexOf(
      'const fetchWorkspaceDirectoryForAccountSurface = () => {',
      start,
    );
    expect(resetHelperStart).toBeGreaterThan(-1);
    expect(start).toBeGreaterThan(resetHelperStart);
    expect(end).toBeGreaterThan(start);
    const resetHelperBody = source.slice(resetHelperStart, start);
    expect(resetHelperBody).toContain(
      'workspaceDirectoryAuthority.resetIdentity();',
    );
    expect(resetHelperBody).toContain(
      'workspaceExactAuthorityCache.resetIdentity();',
    );
    expect(resetHelperBody).toContain(
      'workspaceExactContextCache.resetIdentity();',
    );
    const body = source.slice(start, end);
    const resetStart = body.indexOf('resetWorkspaceIdentityCaches();');
    const environmentResetStart = body.indexOf(
      'workspaceHubSubscriptions?.resetForEnvironmentChange();',
    );
    // The AMR-profile split (endpoint refresh vs. environment reset) went away
    // in e6f5e3ce64: every identity change now resets the subscriptions.
    expect(resetStart).toBeGreaterThan(-1);
    expect(environmentResetStart).toBeGreaterThan(resetStart);
  });

  it('does not drop subscribed Workspace A hub data when Workspace B is ambient', () => {
    const start = source.indexOf(
      'const startWorkspaceHubSubscriber = (subscribedWorkspaceId: string) =>',
    );
    const end = source.indexOf(
      'workspaceHubSubscriptions = createWorkspaceHubSubscriptionManager({',
      start,
    );
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const body = source.slice(start, end);

    expect(body).not.toContain(
      'subscribedWorkspaceId === activeWorkspace.get()?.trim()',
    );
    expect(body).not.toContain('if (!isAmbientWorkspace');
    expect(body).toContain(
      'event.workspaceId ?? subscribedWorkspaceId',
    );
    expect(body).toContain(
      'workspaceId: eventWorkspaceId',
    );
  });

  it('polls leased, subscribed, and persisted Team resource Workspaces instead of only ambient', () => {
    const persistentIdsStart = source.indexOf(
      'const persistentTeamResourceBackgroundWorkspaceIds = (): string[] => {',
    );
    const idsStart = source.indexOf(
      'const teamResourceBackgroundWorkspaceIds = (',
      persistentIdsStart,
    );
    const timerStart = source.indexOf(
      'const teamResourcesPollTimer = setInterval(() => {',
      idsStart,
    );
    expect(persistentIdsStart).toBeGreaterThan(-1);
    expect(idsStart).toBeGreaterThan(-1);
    expect(timerStart).toBeGreaterThan(idsStart);
    const persistentIdsBody = source.slice(persistentIdsStart, idsStart);
    const idsBody = source.slice(idsStart, timerStart);
    expect(idsBody).toContain('rememberedTeamResourceScopes.activeWorkspaceLeases()');
    expect(persistentIdsBody).toContain(
      'workspaceHubSubscriptions?.activeWorkspaceIds()',
    );
    expect(persistentIdsBody).toContain('listTeamWorkspaceProjectShares(db)');
    expect(persistentIdsBody).toContain(
      'listTeamWorkspaceResourceWorkspaceIds(db)',
    );

    const start = source.indexOf('const teamResourcesPollTimer = setInterval(() => {');
    const end = source.indexOf('teamResourcesPollTimer.unref?.();', start);
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const body = source.slice(start, end);

    expect(body).not.toContain('activeWorkspace.get()');
    expect(body).toContain('teamResourceBackgroundWorkspaceIds(');
    expect(body).toContain(
      'const rememberedLease = persistentWorkspaceIdSet.has(workspaceId)',
    );
    expect(body).toContain('rememberedLease,');

    const refreshStart = source.indexOf(
      'const reconcileTeamResourcesFromRemote = async (',
    );
    const refreshBody = source.slice(refreshStart, persistentIdsStart);
    expect(refreshBody).toContain(
      '!rememberedTeamResourceScopes.isLeaseCurrent(rememberedLease)',
    );
    expect(refreshBody).toContain('isRefreshCurrent: () =>');
    expect(refreshBody).toContain(
      'rememberedTeamResourceScopes.isLeaseCurrent(rememberedLease)',
    );
  });

  it('keeps background authority fail-closed without renewing an expired remembered scope', () => {
    const resolverStart = source.indexOf(
      'const resolveTeamResourceScopeForWorkspaceId = async (',
    );
    const authorizationStart = source.indexOf(
      'const teamResourceScopeStillAuthorized = async (',
      resolverStart,
    );
    expect(resolverStart).toBeGreaterThan(-1);
    expect(authorizationStart).toBeGreaterThan(resolverStart);
    const resolverBody = source.slice(resolverStart, authorizationStart);

    expect(resolverBody).toContain('if (!directory.ok) return null;');
    expect(resolverBody).toContain('teamResourceRequestScopeForWorkspaceId(');
    expect(resolverBody).toContain('bindResourceAuthority(scope.principal,');
    expect(resolverBody).not.toContain('rememberTeamResourceScope(scope)');
  });

  it('materializes and reconciles Team resources before exact-scope invalidation', () => {
    const coordinatorStart = source.indexOf(
      'const teamResourceEventCoordinator = createWorkspaceTeamResourceEventCoordinator({',
    );
    const refreshStart = source.indexOf(
      'const reconcileTeamResourcesFromRemote = async (',
      coordinatorStart,
    );
    expect(coordinatorStart).toBeGreaterThan(-1);
    expect(refreshStart).toBeGreaterThan(coordinatorStart);
    const coordinatorBody = source.slice(coordinatorStart, refreshStart);
    expect(coordinatorBody).toContain(
      'const listing = await teamResourceListByKind[resourceKind].authoritative(scope);',
    );
    expect(coordinatorBody).toContain(
      '!teamResourceMaterializationIsReady(resourceKind, resource, scope)',
    );
    expect(coordinatorBody).toContain(
      'was not materialized',
    );
    expect(coordinatorBody).toContain(
      'reconcileTeamResourceKind(resourceKind, scope, resources)',
    );
    expect(coordinatorBody).toContain('emit: emitWorkspaceEvent');
    const reconcileKindStart = source.indexOf(
      'const reconcileTeamResourceKind = async (',
    );
    const readinessStart = source.indexOf(
      'const teamResourceMaterializationIsReady = (',
      reconcileKindStart,
    );
    expect(source.slice(reconcileKindStart, readinessStart)).toContain(
      'if (reconciliationError) throw reconciliationError;',
    );
    const coordinatorStartAfterReadiness = source.indexOf(
      'const teamResourceEventCoordinator = createWorkspaceTeamResourceEventCoordinator({',
      readinessStart,
    );
    const readinessBody = source.slice(readinessStart, coordinatorStartAfterReadiness);
    expect(readinessBody).toContain("if (resourceType === 'design_system')");
    expect(readinessBody).toContain('ownedDesignSystemSourceIsReady({');
    expect(readinessBody).not.toContain(
      'if (resource.ownerMemberId === scope.principal.memberId) return true;',
    );

    const designSystemSyncStart = source.indexOf(
      'async function syncSharedTeamDesignSystem(',
    );
    const skillSyncStart = source.indexOf(
      'async function syncSharedTeamSkill(',
      designSystemSyncStart,
    );
    const designSystemSyncBody = source.slice(designSystemSyncStart, skillSyncStart);
    expect(designSystemSyncBody).toContain('const ownerLocalSourceReady = ownedDesignSystemSourceIsReady({');
    expect(designSystemSyncBody).toContain('if (ownerLocalSourceReady) return;');
    expect(designSystemSyncBody).not.toContain('if (isOwnedByCurrentMember) return;');
    const designSystemAdoptionStart = source.indexOf(
      'const adoptLegacyWorkspaceTeamDesignSystemBindings = async (',
    );
    const skillAdoptionStart = source.indexOf(
      'const adoptLegacyWorkspaceTeamSkillBindings = async (',
      designSystemAdoptionStart,
    );
    const designSystemAdoptionBody = source.slice(
      designSystemAdoptionStart,
      skillAdoptionStart,
    );
    expect(designSystemAdoptionBody).toContain(
      'workspaceId,\n          `user:${entry.name}`,\n          entry.name,',
    );

    const pollStart = source.indexOf(
      'const persistentTeamResourceBackgroundWorkspaceIds = (): string[] => {',
      refreshStart,
    );
    const refreshBody = source.slice(refreshStart, pollStart);
    expect(refreshBody).toContain('if (kinds.length === 0) return;');
    expect(refreshBody.indexOf('invalidateTeamResourceListingCaches({'))
      .toBeLessThan(refreshBody.indexOf('teamResourceEventCoordinator.refresh({'));
    expect(refreshBody).toContain('workspaceId: requestedWorkspaceId');

    const hubSwitch = extractOnEventSwitchBody();
    const resourceCase = hubSwitch
      .split(/(?=case '[a-z-]+':)/g)
      .find((chunk) => chunk.startsWith("case 'team-resources-changed':"));
    expect(resourceCase).toContain("'push'");
    expect(resourceCase).toContain('event.resourceId');
    expect(source).toContain(
      "reconcileTeamResourcesFromRemote(undefined, subscribedWorkspaceId, 'catch-up')",
    );
    expect(source).toContain("workspaceId,\n        'poll',");
  });

  it('has no ambient active-workspace invalidation poller or hub subscription', () => {
    expect(source).not.toContain(
      'const workspaceInvalidationPoller = createWorkspaceInvalidationPoller({',
    );
    expect(source).not.toContain(
      'workspaceHubSubscriptions.setAmbientWorkspace(',
    );
    expect(source).not.toContain('activeWorkspace.subscribe(');
    expect(source).toContain(
      'const workspaceInvalidationPollerFor = (workspaceIdInput: string) => {',
    );
  });


  it('reconnect and source-gap recovery poll and reconcile Team resources for the exact subscribed Workspace', () => {
    const start = source.indexOf(
      'const startWorkspaceHubSubscriber = (subscribedWorkspaceId: string) =>',
    );
    const end = source.indexOf(
      'workspaceHubSubscriptions = createWorkspaceHubSubscriptionManager({',
      start,
    );
    const body = source.slice(start, end);
    const reconnectStart = body.indexOf('onReconnect: (connection) => {');
    const sourceGapStart = body.indexOf('onSourceGap:', reconnectStart);
    const errorStart = body.indexOf('onError:', sourceGapStart);
    expect(reconnectStart).toBeGreaterThan(-1);
    expect(sourceGapStart).toBeGreaterThan(reconnectStart);
    expect(errorStart).toBeGreaterThan(sourceGapStart);

    const reconnectBody = body.slice(reconnectStart, sourceGapStart);
    const sourceGapBody = body.slice(sourceGapStart, errorStart);
    expect(reconnectBody).not.toContain('activeWorkspace.get()');
    expect(sourceGapBody).not.toContain('activeWorkspace.get()');
    expect(reconnectBody).toContain(
      'pollWorkspaceInvalidationForWorkspace(subscribedWorkspaceId)',
    );
    expect(reconnectBody).toContain(
      "reconcileTeamResourcesFromRemote(undefined, subscribedWorkspaceId, 'catch-up')",
    );
    expect(sourceGapBody).toContain(
      'workspaceId ?? subscribedWorkspaceId',
    );
    expect(sourceGapBody).toContain("'catch-up'");
  });

  it('keeps the hub-shared project lane retired', () => {
    for (const gone of [
      'reconcileWorkspaceProjectsFromRemote',
      'reconcileWorkspaceProjectMetadataFromRemote',
      'proactiveContentPull',
      'teamProjectsDisplayCache',
      'teamProjectsForDisplay',
      'refreshWorkspaceDigestFaces',
      'materializePulledTeamMirror',
      'recoverAuthorizedTeamProjectPromotions',
      'projectIsUnmaterializedSharedPlaceholder',
      'listTeamProjects:',
      'onTeamProjectsObserved',
    ]) {
      expect(source, gone).not.toContain(gone);
    }
    const switchBody = extractOnEventSwitchBody();
    const cases = switchBody.split(/(?=case '[a-z-]+':)/g).filter((chunk) => chunk.startsWith("case '"));
    const teamProjectsCase = cases.find((chunk) => chunk.startsWith("case 'team-projects-changed':"));
    // Still a thin web signal (the web refreshes its local project list).
    expect(teamProjectsCase).toContain('emitTeamProjectsChanged(');
  });
});
