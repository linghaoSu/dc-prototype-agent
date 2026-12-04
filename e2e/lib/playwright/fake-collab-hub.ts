// Playwright/e2e lifecycle wrapper around `@/collab-hub-core`.
//
// The hub state machine, native command contract, and HTTP handlers live in
// `e2e/lib/collab-hub-core/`. This file only binds them to a
// listening node:http server and exposes the log-waiting helpers e2e specs use.

import {
  createCollabHubCore,
  listenCollabHub,
  type ClientIdentity,
  type CollabHubCore,
  type CollabHubOptions,
  type CommandLog,
  type HubEvent,
} from '../collab-hub-core/index.ts';

export type {
  ClientIdentity,
  CommandLog,
  HubEvent,
  RequestLog,
  WorkspaceDirectoryEvent,
} from '../collab-hub-core/index.ts';

export type FakeCollabHub = {
  url: string;
  workspaceId: string;
  /** The framework-neutral core, for specs that need direct store access. */
  core: CollabHubCore;
  commandLog: CollabHubCore['commandLog'];
  eventLog: CollabHubCore['eventLog'];
  /** F14h: design-system version publishes (tag facts). */
  designSystemVersionPublishes: CollabHubCore['designSystemVersionPublishes'];
  requestLog: CollabHubCore['requestLog'];
  /** F10d: the request-log entries appended since `index` (a prior `requestLog.length`). */
  requestsSince: (index: number) => CollabHubCore['requestLog'];
  waitForCommand: (
    predicate: (entry: CommandLog) => boolean,
    timeoutMs?: number,
  ) => Promise<CommandLog>;
  waitForEvent: (
    predicate: (entry: HubEvent) => boolean,
    timeoutMs?: number,
  ) => Promise<HubEvent>;
  setEventsAvailable: CollabHubCore['setEventsAvailable'];
  eventSubscriberCount: CollabHubCore['eventSubscriberCount'];
  emitEvent: CollabHubCore['emitEvent'];
  removeMember: CollabHubCore['removeMember'];
  setMemberRole: (memberId: string, role: ClientIdentity['role']) => void;
  addWorkspace: CollabHubCore['addWorkspace'];
  allowRedirectOrigin: CollabHubCore['allowRedirectOrigin'];
  loginAs: CollabHubCore['loginAs'];
  keysIssued: CollabHubCore['keysIssued'];
  revokeKey: CollabHubCore['revokeKey'];
  setGitlabUnavailable: CollabHubCore['setGitlabUnavailable'];
  setGitLabScope: CollabHubCore['setGitLabScope'];
  reconsentsFor: CollabHubCore['reconsentsFor'];
  // F11c: per-user secrets / settings.
  setSecret: CollabHubCore['setSecret'];
  setSecretsUnavailable: CollabHubCore['setSecretsUnavailable'];
  putSettings: CollabHubCore['putSettings'];
  revealsFor: CollabHubCore['revealsFor'];
  // F14b: GitLab token lease + workspace settings + groups.
  leasesFor: CollabHubCore['leasesFor'];
  hardRejectGitLab: CollabHubCore['hardRejectGitLab'];
  setGitLabUnavailable: CollabHubCore['setGitLabUnavailable'];
  setLeaseRateLimit: CollabHubCore['setLeaseRateLimit'];
  gitlabTokenFor: CollabHubCore['gitlabTokenFor'];
  /** F14f: targeted message-center rows of a member (review notifications). */
  messagesFor: CollabHubCore['messagesFor'];
  workspaceSettingsFor: CollabHubCore['workspaceSettingsFor'];
  /** F14e: expire presence leases without sleeping. */
  advancePresenceClock: CollabHubCore['advancePresenceClock'];
  /** P1: `credential_*` audit rows, credentials a member owns, binding rows. */
  credentialAudit: CollabHubCore['credentialAudit'];
  credentialsOf: CollabHubCore['credentialsOf'];
  credentialBindings: CollabHubCore['credentialBindings'];
  /** Mint an odc_/odr_ pair for a member without the browser flow (F11d fixtures). */
  issueKeyPair: (memberId: string) => { controlKey: string; runtimeKey: string };
  close: () => Promise<void>;
};

export async function startFakeCollabHub(options: CollabHubOptions): Promise<FakeCollabHub> {
  const core = await createCollabHubCore(options);
  const listening = await listenCollabHub(core);

  return {
    url: listening.url,
    workspaceId: options.workspaceId,
    core,
    commandLog: core.commandLog,
    eventLog: core.eventLog,
    designSystemVersionPublishes: core.designSystemVersionPublishes,
    requestLog: core.requestLog,
    requestsSince: (index) => core.requestLog.slice(index),
    waitForCommand: (predicate, timeoutMs = 15_000) =>
      waitForLog(core.commandLog, predicate, timeoutMs, 'Hub test command'),
    waitForEvent: (predicate, timeoutMs = 15_000) =>
      waitForLog(core.eventLog, predicate, timeoutMs, 'workspace event'),
    setEventsAvailable: core.setEventsAvailable,
    eventSubscriberCount: core.eventSubscriberCount,
    emitEvent: core.emitEvent,
    removeMember: core.removeMember,
    setMemberRole: core.setMemberRole,
    addWorkspace: core.addWorkspace,
    allowRedirectOrigin: core.allowRedirectOrigin,
    loginAs: core.loginAs,
    keysIssued: core.keysIssued,
    revokeKey: core.revokeKey,
    setGitlabUnavailable: core.setGitlabUnavailable,
    setGitLabScope: core.setGitLabScope,
    reconsentsFor: core.reconsentsFor,
    setSecret: core.setSecret,
    setSecretsUnavailable: core.setSecretsUnavailable,
    putSettings: core.putSettings,
    revealsFor: core.revealsFor,
    leasesFor: core.leasesFor,
    hardRejectGitLab: core.hardRejectGitLab,
    setGitLabUnavailable: core.setGitLabUnavailable,
    setLeaseRateLimit: core.setLeaseRateLimit,
    gitlabTokenFor: core.gitlabTokenFor,
    messagesFor: core.messagesFor,
    workspaceSettingsFor: core.workspaceSettingsFor,
    advancePresenceClock: core.advancePresenceClock,
    credentialAudit: core.credentialAudit,
    credentialsOf: core.credentialsOf,
    credentialBindings: core.credentialBindings,
    issueKeyPair: (memberId) => core.store.issueKeyPair(memberId),
    close: async () => {
      // Close streams first so the HTTP server can drain its keep-alive sockets.
      const closeCore = core.close();
      await listening.close();
      await closeCore;
    },
  };
}

async function waitForLog<T>(
  values: T[],
  predicate: (entry: T) => boolean,
  timeoutMs: number,
  label: string,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const found = values.find(predicate);
    if (found) return found;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`timed out waiting for ${label}; observed ${JSON.stringify(values)}`);
}
