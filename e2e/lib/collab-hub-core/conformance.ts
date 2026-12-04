// Hub contract conformance.
//
// `runHubConformance` asserts the daemon-facing contract against ANY hub: the
// in-process fake (via `startFakeCollabHub`) or another Native Hub command
// adapter. It has no test-runner dependency; failures throw `ConformanceError`
// with the failing check name so a test harness can surface them uniformly.
//
// Shapes asserted here are the ones the daemon parsers require. Line references
// are into apps/daemon/src at the time of writing:
//   directory rows           collab/native-hub-workspace-context.ts (parse of /api/v1/workspaces)
//   SSE ready frame          collab/hub-events-subscriber.ts
//   sync digest              collab/sync-digest.ts parseSyncDigest
//   presence/comments        collab/native-hub-collab-client.ts
//   receipt                  collab/authorized-team-project-pull.ts

import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { AUTHORIZED_PULL_RECEIPT_TTL_MS } from './commands.ts';
import { checkCredentialRouteConformance } from './credential-conformance.ts';
import type { HubMemberRole } from './types.ts';

export type ConformanceAccount = {
  controlKey: string;
  memberId: string;
  role: HubMemberRole;
};

export type NativeHubCommandInvocation = {
  args: readonly string[];
  controlKey: string;
  workspaceId: string;
  stdin?: string;
};

export type NativeHubCommandResult = {
  exitCode: number;
  stdout: string;
  stderr: string;
};

export type NativeHubCommandInvoker = (invocation: NativeHubCommandInvocation) => Promise<NativeHubCommandResult>;

export type ConformanceTarget = {
  hubUrl: string;
  workspaceId: string;
  /** An owner of `workspaceId`. */
  owner: ConformanceAccount;
  /** A second, non-owner member of `workspaceId`. */
  member: ConformanceAccount;
  runCommand: NativeHubCommandInvoker;
  /** Scratch directory the suite may create fixtures in. */
  scratchDir: string;
  /**
   * Presence lease length the hub is configured with. When provided and short
   * enough to wait for (<= 10s) the suite asserts eviction after expiry; the
   * production default of 30s is only asserted structurally.
   */
  presenceTtlMs?: number;
  /** Per-network-call budget. */
  timeoutMs?: number;
  /** Unique suffix for ids so repeated runs against a real hub do not collide. */
  runId?: string;
  /** Called after each check passes, so a harness can report progress on failure. */
  onPassed?: (check: string) => void;
  /**
   * F11ab/F11c: the owner's odr_ runtime key (the browser-login pair). When
   * provided, the per-user settings/secrets endpoints are asserted: reveal
   * accepts only odr_, mutations only odc_, GET either; 503 on outage is not
   * simulated against a real hub.
   */
  ownerRuntimeKey?: string;
};

export type ConformanceReport = {
  passed: string[];
};

export class ConformanceError extends Error {
  constructor(readonly check: string, detail: string) {
    super(`[${check}] ${detail}`);
    this.name = 'ConformanceError';
  }
}

const MANIFEST_DIGEST_PATTERN = /^sha256:[0-9a-f]{64}$/;
const REQUIRED_CAPABILITIES = [
  'authoritative-project-presence-v1',
  'workspace-directory-events-v1',
] as const;

export async function runHubConformance(target: ConformanceTarget): Promise<ConformanceReport> {
  const passed: string[] = [];
  const runId = target.runId ?? `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  const timeoutMs = target.timeoutMs ?? 10_000;
  const ids = {
    projectId: `conf-project-${runId}`,
    projectResourceId: `conf-project-resource-${runId}`,
    pluginResourceId: `conf-plugin-${runId}`,
    missingResourceId: `conf-missing-${runId}`,
    presenceClient: `conf-client-${runId}`,
    commentPrefix: `conf-comment-${runId}`,
  };

  const ownerCommand = commandAs(target, target.owner);
  const memberCommand = commandAs(target, target.member);

  async function step(name: string, run: () => Promise<void>): Promise<void> {
    try {
      await run();
    } catch (error) {
      if (error instanceof ConformanceError) throw error;
      throw new ConformanceError(name, error instanceof Error ? error.message : String(error));
    }
    passed.push(name);
    target.onPassed?.(name);
  }

  const check = (name: string) => (condition: unknown, detail: string): void => {
    if (!condition) throw new ConformanceError(name, detail);
  };

  // --- HTTP: directory ------------------------------------------------------
  await step('http.workspaces.directory', async () => {
    const ok = check('http.workspaces.directory');
    const unauthorized = await httpJson(target, '/api/v1/workspaces', { controlKey: 'not-a-key' }, timeoutMs);
    ok(unauthorized.status === 401, `expected 401 without a valid key, got ${unauthorized.status}`);
    const response = await httpJson(target, '/api/v1/workspaces', { controlKey: target.owner.controlKey }, timeoutMs);
    ok(response.status === 200, `expected 200, got ${response.status}`);
    const items = (response.body as { items?: unknown }).items;
    ok(Array.isArray(items) && items.length > 0, 'items must be a non-empty array');
    const row = (items as Array<Record<string, unknown>>).find((item) => item.workspaceId === target.workspaceId);
    ok(row, `directory lacks a row for ${target.workspaceId}`);
    ok(row!.workspaceType === 'team', `workspaceType must be 'team', got ${String(row!.workspaceType)}`);
    ok(typeof row!.workspaceName === 'string' && row!.workspaceName, 'workspaceName must be a non-empty string');
    ok(typeof row!.workspaceMemberId === 'string' && row!.workspaceMemberId, 'workspaceMemberId required');
    ok(row!.role === 'owner', `owner row role must be 'owner', got ${String(row!.role)}`);
    ok(row!.memberStatus === 'active', 'memberStatus must be active');
    ok(row!.lifecycleState === 'active', 'lifecycleState must be active');
  });

  // --- HTTP: SSE ready frame -------------------------------------------------
  await step('http.events.ready', async () => {
    const ok = check('http.events.ready');
    const frame = await readFirstSseFrame(target, target.owner.controlKey, timeoutMs);
    ok(frame.event === 'ready', `first frame must be 'ready', got '${frame.event}'`);
    const data = frame.data as Record<string, unknown>;
    ok(data.workspaceId === target.workspaceId, `ready.workspaceId must echo the request header (${String(data.workspaceId)})`);
    ok(Array.isArray(data.capabilities), 'ready.capabilities must be an array');
    for (const capability of REQUIRED_CAPABILITIES) {
      ok((data.capabilities as unknown[]).includes(capability), `ready.capabilities missing ${capability}`);
    }
    if ((data.capabilities as unknown[]).includes('workspace-event-listener-status-v1')) {
      ok(typeof data.listenerEpoch === 'string', 'listener-status capability requires listenerEpoch');
      ok(['starting', 'healthy', 'reconnecting', 'stopped'].includes(String(data.listenerHealth)), 'listenerHealth must be a known state');
      ok(typeof data.sourceGap === 'boolean', 'sourceGap must be boolean');
    }
  });

  // --- HTTP: sync digest ------------------------------------------------------
  let digestBefore: Record<string, unknown> | null = null;
  await step('http.sync-digest.shape', async () => {
    const ok = check('http.sync-digest.shape');
    const response = await httpJson(target, '/api/v1/collab/sync-digest', {
      controlKey: target.owner.controlKey,
      workspaceId: target.workspaceId,
    }, timeoutMs);
    ok(response.status === 200, `expected 200, got ${response.status}`);
    const body = response.body as Record<string, unknown>;
    for (const key of ['catalogToken', 'membersToken', 'contextToken']) {
      ok(typeof body[key] === 'string', `${key} must be a string`);
    }
    const again = await httpJson(target, '/api/v1/collab/sync-digest', {
      controlKey: target.owner.controlKey,
      workspaceId: target.workspaceId,
    }, timeoutMs);
    ok(JSON.stringify(again.body) === JSON.stringify(body), 'digest must be stable when nothing changed');
    digestBefore = body;
  });

  // --- Native Hub commands: runtime --------------------------------------------------------------
  await step('command.version', async () => {
    const result = await ownerCommand(['--version']);
    check('command.version')(result.exitCode === 0 && result.stdout.trim(), 'must print a version and exit 0');
  });

  await step('command.media.models', async () => {
    const ok = check('command.media.models');
    const body = await ownerCommand.json(['media', 'models', '--json']);
    ok(body && typeof body === 'object' && !Array.isArray(body), 'must return an object, not an array');
    ok(Array.isArray((body as Record<string, unknown>).models), 'models must be an array');
  });

  await step('command.run.terminal', async () => {
    const ok = check('command.run.terminal');
    const terminalAt = new Date().toISOString();
    const body = await ownerCommand.json([
      'run', 'terminal', '--run-id', `conf-run-${runId}`, '--outcome', 'completed',
      '--terminal-at', terminalAt, '--json',
    ]) as Record<string, unknown>;
    ok(body.runId === `conf-run-${runId}`, 'receipt.runId must echo the request');
    ok(body.outcome === 'completed', 'receipt.outcome must echo the request');
    ok(typeof body.terminalAt === 'string' && Date.parse(body.terminalAt) === Date.parse(terminalAt), 'receipt.terminalAt must equal the request instant');
    ok(typeof body.recorded === 'boolean', 'receipt.recorded must be boolean');
  });

  // --- Native Hub commands: collaboration members ------------------------------------------------------
  await step('command.collab.member', async () => {
    const ok = check('command.collab.member');
    const registered = await ownerCommand.json([
      'collab', 'member', 'register', '--display-name', 'Conformance Owner', '--role', 'owner',
    ]) as { member?: Record<string, unknown> };
    ok(registered.member?.memberId === target.owner.memberId, 'register must echo the caller memberId');
    const list = await memberCommand.json(['collab', 'member', 'list']) as { members?: Array<Record<string, unknown>> };
    ok(Array.isArray(list.members), 'members must be an array');
    const ownerRow = list.members!.find((m) => m.memberId === target.owner.memberId);
    ok(ownerRow, 'member list must include the owner');
    ok(['owner', 'admin', 'member'].includes(String(ownerRow!.role)), 'role must be a known value');
    ok(typeof ownerRow!.displayName === 'string', 'displayName must be a string');
  });

  // --- Native Hub commands: comments ------------------------------------------------------------
  await step('command.collab.comment.seq', async () => {
    const ok = check('command.collab.comment.seq');
    const projectId = `${ids.projectId}-comments`;
    const baseline = await ownerCommand.json([
      'collab', 'comment', 'pull', projectId, '--since-seq', '0',
    ]) as { comments: unknown[]; latestSeq: number };
    ok(Array.isArray(baseline.comments) && typeof baseline.latestSeq === 'number', 'pull must return {comments, latestSeq}');
    const start = baseline.latestSeq;
    const first = await ownerCommand.json([
      'collab', 'comment', 'push', projectId, '--comment-json',
      JSON.stringify({ id: `${ids.commentPrefix}-1`, body: 'one', updatedAt: new Date().toISOString() }),
    ]) as { seq: number };
    const second = await memberCommand.json([
      'collab', 'comment', 'push', projectId, '--comment-json',
      JSON.stringify({ id: `${ids.commentPrefix}-2`, body: 'two', updatedAt: new Date().toISOString() }),
    ]) as { seq: number };
    ok(first.seq === start + 1 && second.seq === start + 2, `seq must increase monotonically (${first.seq}, ${second.seq} after ${start})`);
    const pulled = await memberCommand.json([
      'collab', 'comment', 'pull', projectId, '--since-seq', String(start),
    ]) as { comments: Array<Record<string, unknown>>; latestSeq: number };
    ok(pulled.latestSeq === second.seq, 'latestSeq must equal the last assigned seq');
    ok(pulled.comments.length === 2, `pull since ${start} must return both comments`);
    ok(pulled.comments.every((c, i) => i === 0 || (c.seq as number) > (pulled.comments[i - 1]!.seq as number)), 'comments must be seq-ascending');
    ok(pulled.comments.every((c) => c.projectId === projectId), 'comments must carry projectId');
    // Upsert by id re-sequences the same comment; the old seq must not survive.
    const third = await ownerCommand.json([
      'collab', 'comment', 'push', projectId, '--comment-json',
      JSON.stringify({ id: `${ids.commentPrefix}-1`, body: 'one-edited', updatedAt: new Date().toISOString() }),
    ]) as { seq: number };
    ok(third.seq === second.seq + 1, 'upsert must assign a fresh seq');
    const delta = await memberCommand.json([
      'collab', 'comment', 'pull', projectId, '--since-seq', String(second.seq),
    ]) as { comments: Array<Record<string, unknown>>; latestSeq: number };
    ok(delta.comments.length === 1 && delta.comments[0]!.id === `${ids.commentPrefix}-1` && delta.comments[0]!.body === 'one-edited', 'delta pull must return only the re-sequenced comment');
    const all = await memberCommand.json([
      'collab', 'comment', 'pull', projectId, '--since-seq', String(start),
    ]) as { comments: Array<Record<string, unknown>> };
    ok(all.comments.filter((c) => c.id === `${ids.commentPrefix}-1`).length === 1, 'an upserted id must appear exactly once');
    const empty = await memberCommand.json([
      'collab', 'comment', 'pull', projectId, '--since-seq', String(delta.latestSeq),
    ]) as { comments: unknown[] };
    ok(empty.comments.length === 0, 'pull at latestSeq must be empty');
  });

  // --- Native Hub commands: presence -------------------------------------------------------------
  await step('command.collab.presence', async () => {
    const ok = check('command.collab.presence');
    const projectId = `${ids.projectId}-presence`;
    const activity = { kind: 'editing', filePath: 'index.html', nested: { n: 1 } };
    const heartbeat = await ownerCommand.json([
      'collab', 'presence', 'heartbeat', projectId,
      '--client-id', ids.presenceClient,
      '--display-name', 'Conformance Owner',
      '--file-path', 'index.html',
      '--activity-json', JSON.stringify(activity),
    ]) as { viewers: Array<Record<string, unknown>> };
    ok(Array.isArray(heartbeat.viewers), 'viewers must be an array');
    const mine = heartbeat.viewers.find((v) => v.memberId === target.owner.memberId);
    ok(mine, 'heartbeat must return the caller in viewers');
    ok(mine!.filePath === 'index.html', 'filePath must round-trip');
    ok(JSON.stringify(mine!.activity) === JSON.stringify(activity), '--activity-json must round-trip verbatim into viewers[].activity');
    ok(typeof mine!.heartbeatAt === 'string' && Number.isFinite(Date.parse(mine!.heartbeatAt as string)), 'heartbeatAt must be an ISO timestamp');
    ok(Math.abs(Date.now() - Date.parse(mine!.heartbeatAt as string)) < 60_000, 'heartbeatAt must be recent');
    const seen = await memberCommand.json(['collab', 'presence', 'list', projectId]) as { viewers: Array<Record<string, unknown>> };
    ok(seen.viewers.some((v) => v.memberId === target.owner.memberId), 'another member must observe the heartbeat');
    if (target.presenceTtlMs !== undefined && target.presenceTtlMs <= 10_000) {
      await sleep(target.presenceTtlMs + 200);
      const expired = await memberCommand.json(['collab', 'presence', 'list', projectId]) as { viewers: Array<Record<string, unknown>> };
      ok(!expired.viewers.some((v) => v.memberId === target.owner.memberId), `presence must expire after ${target.presenceTtlMs}ms without heartbeat`);
      await ownerCommand.json([
        'collab', 'presence', 'heartbeat', projectId, '--client-id', ids.presenceClient,
      ]);
    }
    const left = await ownerCommand.json([
      'collab', 'presence', 'leave', projectId, '--client-id', ids.presenceClient,
    ]) as { viewers: Array<Record<string, unknown>> };
    ok(!left.viewers.some((v) => v.memberId === target.owner.memberId), 'leave must remove the lease');
  });

  // --- Native Hub commands: resource round-trip ---------------------------------------------------
  const pluginSource = join(target.scratchDir, `plugin-src-${runId}`);
  const pluginTarget = join(target.scratchDir, `plugin-dst-${runId}`);
  await step('command.resource.round-trip', async () => {
    const ok = check('command.resource.round-trip');
    await mkdir(pluginSource, { recursive: true });
    await writeFile(join(pluginSource, 'manifest.json'), JSON.stringify({ id: ids.pluginResourceId }), 'utf8');
    await writeFile(join(pluginSource, 'README.md'), `# conformance ${runId}\n`, 'utf8');
    const missingHead = await ownerCommand.json(['resource', 'head', ids.missingResourceId, '--ref', 'published', '--json']) as Record<string, unknown>;
    ok(missingHead.version === null, 'head on an unpublished resource must return version null');
    const pushed = await ownerCommand.json([
      'resource', 'push', 'plugin', ids.pluginResourceId, pluginSource, '--ref', 'published', '--json',
    ]) as Record<string, unknown>;
    ok(typeof pushed.version === 'number' && pushed.version >= 1, 'push must return a numeric version');
    ok(typeof (pushed.versionId ?? pushed.id) === 'string', 'push must return versionId (or id)');
    const head = await memberCommand.json(['resource', 'head', ids.pluginResourceId, '--ref', 'published', '--json']) as Record<string, unknown>;
    ok(head.version === pushed.version, 'head must report the pushed version');
    ok(head.versionId === (pushed.versionId ?? pushed.id), 'head.versionId must match push');
    await mkdir(pluginTarget, { recursive: true });
    const pulled = await memberCommand.json([
      'resource', 'pull', 'plugin', ids.pluginResourceId, pluginTarget, '--ref', 'published', '--json',
    ]) as Record<string, unknown>;
    ok(pulled.version === pushed.version, 'pull must report the pushed version');
    const readme = await readFile(join(pluginTarget, 'README.md'), 'utf8');
    ok(readme.includes(runId), 'pulled content must match pushed content');
    const missingPull = await memberCommand([
      'resource', 'pull', 'plugin', ids.missingResourceId, join(target.scratchDir, `missing-${runId}`), '--ref', 'published', '--json',
    ]);
    ok(missingPull.exitCode !== 0, 'pull of a missing resource must fail');
    ok(/resource_not_found/.test(missingPull.stderr), `stderr must contain resource_not_found (got: ${missingPull.stderr.trim()})`);
    const shared = await memberCommand.json(['resource', 'shared', '--json']) as { resources: Array<Record<string, unknown>> };
    const sharedRow = shared.resources.find((r) => r.id === ids.pluginResourceId);
    ok(sharedRow, 'shared must list the pushed non-project resource');
    ok(sharedRow!.kind === 'plugin' && sharedRow!.deletedAt === null, 'shared row must carry kind and deletedAt null');
    ok((sharedRow!.publishedVersion as Record<string, unknown>)?.version === pushed.version, 'shared.publishedVersion.version must match');
    const removed = await ownerCommand.json(['resource', 'remove', ids.pluginResourceId, '--json']) as Record<string, unknown>;
    ok(removed.ok === true, 'remove must return {ok:true}');
  });

  // --- Native Hub commands: team projects -----------------------------------------------------------
  const projectSource = join(target.scratchDir, `project-src-${runId}`);
  await step('command.team-projects.catalog', async () => {
    const ok = check('command.team-projects.catalog');
    const help = await ownerCommand(['team-projects', '--help']);
    ok(help.exitCode === 0 && help.stdout.trim(), '--help must exit 0 with stdout text');
    ok(help.stderr.trim() === '', '--help must not write to stderr (daemon treats stderr as a command failure)');
    const missing = await ownerCommand(['team-projects', 'get', `${ids.projectId}-missing`, '--json']);
    ok(missing.exitCode !== 0 && /team_project_not_found/.test(missing.stderr), 'get on unknown project must fail with team_project_not_found');

    await mkdir(join(projectSource, 'assets'), { recursive: true });
    await writeFile(join(projectSource, 'index.html'), `<h1>${runId}</h1>`, 'utf8');
    await writeFile(join(projectSource, 'assets', 'style.css'), 'h1{color:red}', 'utf8');
    const pushed = await ownerCommand.json([
      'resource', 'push', 'project', ids.projectResourceId, projectSource, '--ref', 'published', '--json',
      '--metadata-json', JSON.stringify({ projectId: ids.projectId }),
    ]) as { version: number };
    const upserted = await ownerCommand.json([
      'team-projects', 'upsert', ids.projectId, '--resource-id', ids.projectResourceId,
      '--display-name', 'Conformance project', '--sync-state', 'synced',
      '--last-synced-version-id', `v${pushed.version}`, '--json',
    ]) as Record<string, unknown>;
    ok(upserted.projectId === ids.projectId && upserted.resourceId === ids.projectResourceId, 'upsert must echo ids');
    ok(upserted.ownerMemberId === target.owner.memberId, 'first upsert fixes the owner');
    const access = upserted.access as Record<string, unknown>;
    ok(access && typeof access.canView === 'boolean' && typeof access.canEdit === 'boolean' && typeof access.canComment === 'boolean' && typeof access.frozen === 'boolean', 'access must carry four booleans');
    const got = await memberCommand.json(['team-projects', 'get', ids.projectId, '--json']) as Record<string, unknown>;
    ok(got.projectId === ids.projectId, 'get must return the record');
    ok((got.access as Record<string, unknown>).canEdit === false, 'non-owner viewer must not have canEdit');
    const list = await memberCommand.json(['team-projects', 'list', '--json']) as { workspaceId: string; projects: Array<Record<string, unknown>> };
    ok(list.workspaceId === target.workspaceId, 'list.workspaceId must echo the scope');
    ok(list.projects.some((p) => p.projectId === ids.projectId), 'list must contain the upserted project');
  });

  await step('command.team-projects.pull-receipt', async () => {
    const ok = check('command.team-projects.pull-receipt');
    const authorize = await memberCommand.json([
      'team-projects', 'pull', ids.projectId, '--authorize-only', '--ref', 'published',
      '--expected-version', '1', '--json',
    ]) as Record<string, unknown>;
    assertReceipt(ok, authorize, target, ids, 1);
    ok(authorize.manifestEntryCount === 2, `authorize-only must report manifestEntryCount=2 (got ${String(authorize.manifestEntryCount)})`);

    const stageDir = join(target.scratchDir, `stage-${runId}`);
    const liveDir = join(target.scratchDir, `live-${runId}`);
    await mkdir(stageDir, { recursive: true });
    await mkdir(liveDir, { recursive: true });
    const receipt = await memberCommand.json([
      'team-projects', 'pull', ids.projectId, stageDir, '--live-dir', liveDir, '--ref', 'published',
      '--expected-version', '1', '--json',
    ]) as Record<string, unknown>;
    assertReceipt(ok, receipt, target, ids, 1);
    ok(receipt.manifestDigest === authorize.manifestDigest, 'materializing pull must report the same digest as authorize-only');
    const html = await readFile(join(stageDir, 'index.html'), 'utf8');
    ok(html.includes(runId), 'stage dir must contain the published snapshot');
    const rejected = await memberCommand([
      'team-projects', 'pull', ids.projectId, '--authorize-only', '--ref', 'published',
      '--expected-version', '999', '--json',
    ]);
    ok(rejected.exitCode !== 0, 'pull for a non-existent version must fail');
  });

  // --- HTTP: digest moved after catalog mutations ------------------------------------
  // --- HTTP: /me.gitlab (F14a) — shape + one sufficiency rule ---------------------
  await step('http.me.gitlab.shape', async () => {
    const ok = check('http.me.gitlab.shape');
    const response = await httpJson(target, '/api/v1/me', { controlKey: target.owner.controlKey }, timeoutMs);
    ok(response.status === 200, `expected 200, got ${response.status}`);
    const body = response.body as { gitlab?: Record<string, unknown> };
    // A hub without GitLab configured omits the key entirely; that is conformant.
    if (body.gitlab === undefined) return;
    const g = body.gitlab;
    ok(typeof g.url === 'string' && /^https?:\/\//.test(g.url), 'gitlab.url must be an http(s) URL');
    ok(g.pagesUrl === null || typeof g.pagesUrl === 'string', 'gitlab.pagesUrl must be string|null');
    ok(g.id === null || typeof g.id === 'number', 'gitlab.id must be number|null');
    ok(g.username === null || typeof g.username === 'string', 'gitlab.username must be string|null');
    ok(Array.isArray(g.scope) && g.scope.every((s) => typeof s === 'string'), 'gitlab.scope must be string[]');
    const scope = new Set(Array.isArray(g.scope) ? (g.scope as string[]) : []);
    ok(g.scopeSufficient === (scope.has('api') && scope.has('write_repository')), 'gitlab.scopeSufficient must equal (api ∧ write_repository)');
    ok(!JSON.stringify(g).includes('token'), 'gitlab must not carry anything token-shaped');
  });

  // --- HTTP: per-user settings / secrets (F11ab §2, consumed by F11c) --------
  if (target.ownerRuntimeKey) {
    const runtimeKey = target.ownerRuntimeKey;
    await step('http.me.settings-secrets.status-codes', async () => {
      const ok = check('http.me.settings-secrets.status-codes');
      const secretName = 'ANTHROPIC_API_KEY';
      const value = `conf-secret-${runId}-value`;
      // GET /me/settings: odc_ and odr_ both allowed; unknown → 401.
      const anon = await httpJson(target, '/api/v1/me/settings', { controlKey: 'not-a-key' }, timeoutMs);
      ok(anon.status === 401, `settings without a key must be 401 (got ${anon.status})`);
      const viaControl = await httpJson(target, '/api/v1/me/settings', { controlKey: target.owner.controlKey }, timeoutMs);
      ok(viaControl.status === 200, `settings via odc_ must be 200 (got ${viaControl.status})`);
      const viaRuntime = await httpJson(target, '/api/v1/me/settings', { controlKey: runtimeKey }, timeoutMs);
      ok(viaRuntime.status === 200, `settings via odr_ must be 200 (got ${viaRuntime.status})`);
      const snapshot = viaRuntime.body as { settings?: unknown; secrets?: unknown; catalog?: { idPattern?: unknown } };
      ok(snapshot.settings && typeof snapshot.settings === 'object', 'settings.settings must be an object');
      ok(Array.isArray(snapshot.secrets), 'settings.secrets must be an array');
      ok(snapshot.catalog?.idPattern === '^[a-z0-9-]{1,32}$', 'catalog.idPattern must equal the SECRET_ID_PATTERN source');
      // PUT /me/secrets/:name: odr_ → 403 control_key_required; bad name → 400; odc_ → 200 {name, tail}.
      const putViaRuntime = await httpJson(target, `/api/v1/me/secrets/${secretName}`, { controlKey: runtimeKey }, timeoutMs, { method: 'PUT', body: { value } });
      ok(putViaRuntime.status === 403, `PUT secret via odr_ must be 403 (got ${putViaRuntime.status})`);
      const badName = await httpJson(target, '/api/v1/me/secrets/not-a-secret', { controlKey: target.owner.controlKey }, timeoutMs, { method: 'PUT', body: { value } });
      ok(badName.status === 400, `PUT with an invalid name must be 400 (got ${badName.status})`);
      const put = await httpJson(target, `/api/v1/me/secrets/${secretName}`, { controlKey: target.owner.controlKey }, timeoutMs, { method: 'PUT', body: { value } });
      ok(put.status === 200, `PUT secret via odc_ must be 200 (got ${put.status})`);
      const putBody = put.body as { name?: unknown; tail?: unknown };
      ok(putBody.name === secretName && putBody.tail === value.slice(-4), 'PUT must answer {name, tail}');
      ok(!JSON.stringify(put.body).includes(value), 'PUT response must not echo the value');
      // Reveal: odc_ → 403 runtime_key_required; odr_ → 200 {values, unavailable, reasons}; bad body → 400.
      const revealBody = { names: [secretName, 'CODEX_API_KEY'], purpose: { kind: 'run', daemonInstanceId: `conf-${runId}`, runId: `run-${runId}`, agentId: 'claude' } };
      const revealViaControl = await httpJson(target, '/api/v1/me/secrets/reveal', { controlKey: target.owner.controlKey }, timeoutMs, { method: 'POST', body: revealBody });
      ok(revealViaControl.status === 403, `reveal via odc_ must be 403 (got ${revealViaControl.status})`);
      ok((revealViaControl.body as { error?: unknown }).error === 'runtime_key_required', 'reveal via odc_ must name runtime_key_required');
      const revealNoPurpose = await httpJson(target, '/api/v1/me/secrets/reveal', { controlKey: runtimeKey }, timeoutMs, { method: 'POST', body: { names: [secretName] } });
      ok(revealNoPurpose.status === 400, `reveal without purpose must be 400 (got ${revealNoPurpose.status})`);
      const reveal = await httpJson(target, '/api/v1/me/secrets/reveal', { controlKey: runtimeKey }, timeoutMs, { method: 'POST', body: revealBody });
      ok(reveal.status === 200, `reveal via odr_ must be 200 (got ${reveal.status})`);
      const revealed = reveal.body as { values?: Record<string, string>; unavailable?: string[]; reasons?: Record<string, string> };
      ok(revealed.values?.[secretName] === value, 'reveal must return the stored value under values[name]');
      ok(Array.isArray(revealed.unavailable) && revealed.unavailable.includes('CODEX_API_KEY'), 'unset names must be listed in unavailable[]');
      ok(revealed.reasons?.CODEX_API_KEY === 'not_set', 'unset names must carry reasons[name]=not_set');
      // DELETE: odr_ → 403; odc_ → 204 (idempotent); the name then disappears from secrets[].
      const deleteViaRuntime = await httpJson(target, `/api/v1/me/secrets/${secretName}`, { controlKey: runtimeKey }, timeoutMs, { method: 'DELETE' });
      ok(deleteViaRuntime.status === 403, `DELETE via odr_ must be 403 (got ${deleteViaRuntime.status})`);
      const del = await httpJson(target, `/api/v1/me/secrets/${secretName}`, { controlKey: target.owner.controlKey }, timeoutMs, { method: 'DELETE' });
      ok(del.status === 204, `DELETE via odc_ must be 204 (got ${del.status})`);
      const again = await httpJson(target, `/api/v1/me/secrets/${secretName}`, { controlKey: target.owner.controlKey }, timeoutMs, { method: 'DELETE' });
      ok(again.status === 204, `DELETE of an absent secret must still be 204 (got ${again.status})`);
      const after = await httpJson(target, '/api/v1/me/settings', { controlKey: target.owner.controlKey }, timeoutMs);
      const names = ((after.body as { secrets?: Array<{ name: string }> }).secrets ?? []).map((entry) => entry.name);
      ok(!names.includes(secretName), 'a deleted secret must leave secrets[]');
    });
  }

  // --- HTTP: F14b — workspace settings CAS, groups floor, lease grammar --------------------
  await step('http.workspaces.settings.cas', async () => {
    const ok = check('http.workspaces.settings.cas');
    const path = `/api/v1/workspaces/${encodeURIComponent(target.workspaceId)}/settings`;
    const anon = await httpJson(target, path, { controlKey: 'not-a-key' }, timeoutMs);
    ok(anon.status === 401, `settings without a key must be 401 (got ${anon.status})`);
    const bad = await httpJson(target, '/api/v1/workspaces/not%20a%20workspace!/settings', { controlKey: target.owner.controlKey }, timeoutMs);
    ok(bad.status === 404, `a malformed workspace id must be 404 (got ${bad.status})`);
    // Workspace-id grammar is WORKSPACE_ID_PATTERN (/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/) on every hub:
    // a dot or a leading '-' is 404; 65 and 128 chars are well-formed (403 for a non-member, never 404).
    for (const [id, why] of [['a.b', 'a dot'], ['-lead', 'a leading dash'], [`g${'1'.repeat(128)}`, '129 chars']] as const) {
      const r = await httpJson(target, `/api/v1/workspaces/${encodeURIComponent(id)}/settings`, { controlKey: target.owner.controlKey }, timeoutMs);
      ok(r.status === 404, `${why} must be 404 workspace_not_found (got ${r.status})`);
    }
    for (const id of [`g${'1'.repeat(64)}`, `g${'1'.repeat(127)}`]) {
      const r = await httpJson(target, `/api/v1/workspaces/${id}/settings`, { controlKey: target.owner.controlKey }, timeoutMs);
      ok(r.status === 403 && (r.body as { error?: unknown }).error === 'workspace_forbidden', `a well-formed ${id.length}-char unknown workspace must be 403 workspace_forbidden, not 404 (got ${r.status})`);
    }
    if (target.ownerRuntimeKey) {
      // Key-kind gate runs before the member gate: an odr_ PUT on a workspace the caller is NOT a member of is control_key_required.
      const runtimePut = await httpJson(target, '/api/v1/workspaces/g999999999/settings', { controlKey: target.ownerRuntimeKey }, timeoutMs, { method: 'PUT', body: { mergePolicy: 'direct_merge', revision: 0 } });
      ok(runtimePut.status === 403 && (runtimePut.body as { error?: unknown }).error === 'control_key_required', `an odr_ PUT by a non-member must be 403 control_key_required before membership is checked (got ${runtimePut.status} ${JSON.stringify(runtimePut.body)})`);
      const runtimeMemberPut = await httpJson(target, path, { controlKey: target.ownerRuntimeKey }, timeoutMs, { method: 'PUT', body: { mergePolicy: 'direct_merge', revision: 0 } });
      ok(runtimeMemberPut.status === 403 && (runtimeMemberPut.body as { error?: unknown }).error === 'control_key_required', 'an odr_ PUT by the owner is 403 control_key_required');
    }
    const read = await httpJson(target, path, { controlKey: target.owner.controlKey }, timeoutMs);
    ok(read.status === 200, `GET settings as owner must be 200 (got ${read.status})`);
    const body = read.body as Record<string, unknown>;
    ok(body.mergePolicy === 'direct_merge' || body.mergePolicy === 'requires_approval', 'mergePolicy must be the closed enum');
    ok(typeof body.requiredApprovals === 'number' && typeof body.revision === 'number', 'requiredApprovals/revision must be numbers');
    ok(body.source === 'personal' || body.source === 'default' || body.source === 'stored', 'source must be personal|default|stored');
    ok(body.canEdit === true, 'an owner must see canEdit:true on a team workspace');
    const asMember = await httpJson(target, path, { controlKey: target.member.controlKey }, timeoutMs);
    ok(asMember.status === 200 && (asMember.body as { canEdit?: unknown }).canEdit === false, 'a member reads the policy with canEdit:false');
    const revision = body.revision as number;
    // Stale revision → 409 with the live revision; member PUT → 403; then a real write bumps by one.
    const stale = await httpJson(target, path, { controlKey: target.owner.controlKey }, timeoutMs, { method: 'PUT', body: { mergePolicy: 'requires_approval', requiredApprovals: 2, revision: revision + 100 } });
    ok(stale.status === 409, `a stale revision must be 409 (got ${stale.status})`);
    ok((stale.body as { error?: unknown; revision?: unknown }).error === 'resource_version_conflict' && (stale.body as { revision?: unknown }).revision === revision, '409 must carry resource_version_conflict + the live revision');
    const memberPut = await httpJson(target, path, { controlKey: target.member.controlKey }, timeoutMs, { method: 'PUT', body: { mergePolicy: 'direct_merge', revision } });
    ok(memberPut.status === 403 && (memberPut.body as { error?: unknown }).error === 'workspace_forbidden', `a member PUT must be 403 workspace_forbidden (got ${memberPut.status})`);
    const invalid = await httpJson(target, path, { controlKey: target.owner.controlKey }, timeoutMs, { method: 'PUT', body: { mergePolicy: 'requires_approval', requiredApprovals: 0, revision } });
    ok(invalid.status === 400 && (invalid.body as { error?: unknown }).error === 'invalid_required_approvals', 'requiredApprovals 0 under requires_approval must be 400 invalid_required_approvals');
    const put = await httpJson(target, path, { controlKey: target.owner.controlKey }, timeoutMs, { method: 'PUT', body: { mergePolicy: 'requires_approval', requiredApprovals: 2, revision } });
    ok(put.status === 200, `owner PUT with the live revision must be 200 (got ${put.status})`);
    const putBody = put.body as { revision?: unknown; updatedAt?: unknown };
    ok(putBody.revision === revision + 1 && typeof putBody.updatedAt === 'string', 'PUT must answer {revision: n+1, updatedAt}');
    const after = await httpJson(target, path, { controlKey: target.member.controlKey }, timeoutMs);
    ok((after.body as { requiredApprovals?: unknown; source?: unknown }).requiredApprovals === 2 && (after.body as { source?: unknown }).source === 'stored', 'the written policy must read back as stored');
    // Leave the workspace in its default shape for repeat runs.
    await httpJson(target, path, { controlKey: target.owner.controlKey }, timeoutMs, { method: 'PUT', body: { mergePolicy: 'requires_approval', requiredApprovals: 1, revision: revision + 1 } });
  });

  await step('http.me.gitlab.groups.floor', async () => {
    const ok = check('http.me.gitlab.groups.floor');
    const response = await httpJson(target, '/api/v1/me/gitlab/groups?minAccessLevel=10', { controlKey: target.owner.controlKey }, timeoutMs);
    ok(response.status === 200, `groups must be 200 (got ${response.status})`);
    const body = response.body as { personal?: Record<string, unknown>; items?: Array<Record<string, unknown>>; page?: unknown; perPage?: unknown; total?: unknown };
    ok(body.personal?.mergePolicy === 'direct_merge' && typeof body.personal?.workspaceId === 'string', 'personal must be first with mergePolicy direct_merge');
    ok(Array.isArray(body.items), 'items must be an array');
    for (const item of body.items ?? []) {
      ok(typeof item.id === 'number' && typeof item.fullPath === 'string' && typeof item.workspaceId === 'string', 'each group carries id/fullPath/workspaceId');
      ok(typeof item.accessLevel === 'number' && item.accessLevel >= 30, 'no group below Developer (30) may be listed even when asked for 10');
      ok(item.mergePolicy === 'direct_merge' || item.mergePolicy === 'requires_approval', 'each group folds a mergePolicy');
      const approvals = item.requiredApprovals;
      ok(typeof approvals === 'number' && Number.isInteger(approvals) && approvals >= 0 && approvals <= 10, 'each group folds requiredApprovals (0 under direct_merge, 1..10 otherwise)');
      ok(item.mergePolicy === 'direct_merge' ? approvals === 0 : typeof approvals === 'number' && approvals >= 1, 'requiredApprovals agrees with mergePolicy');
    }
    ok(body.page === 1 && typeof body.perPage === 'number' && typeof body.total === 'number', 'page/perPage/total must be present');
    ok(!JSON.stringify(body).includes('glpat') && !JSON.stringify(body).includes('gl-access'), 'groups must not carry a token');
    const badQuery = await httpJson(target, '/api/v1/me/gitlab/groups?perPage=101', { controlKey: target.owner.controlKey }, timeoutMs);
    ok(badQuery.status === 400, `perPage above 100 must be 400 (got ${badQuery.status})`);
  });

  if (target.ownerRuntimeKey) {
    const runtimeKey = target.ownerRuntimeKey;
    await step('http.reveal.gitlab.reserved-name', async () => {
      const ok = check('http.reveal.gitlab.reserved-name');
      const put = await httpJson(target, '/api/v1/me/secrets/GITLAB_ACCESS_TOKEN', { controlKey: target.owner.controlKey }, timeoutMs, { method: 'PUT', body: { value: 'glpat-conformance-1234' } });
      ok(put.status === 400 && (put.body as { error?: unknown }).error === 'reserved_secret_name', `PUT of the pseudo-name must be 400 reserved_secret_name (got ${put.status})`);
      const del = await httpJson(target, '/api/v1/me/secrets/GITLAB_ACCESS_TOKEN', { controlKey: target.owner.controlKey }, timeoutMs, { method: 'DELETE' });
      ok(del.status === 400 && (del.body as { error?: unknown }).error === 'reserved_secret_name', `DELETE of the pseudo-name must be 400 reserved_secret_name (got ${del.status})`);
      const catalog = await httpJson(target, '/api/v1/me/settings', { controlKey: target.owner.controlKey }, timeoutMs);
      ok(((catalog.body as { catalog?: { fixed?: string[] } }).catalog?.fixed ?? []).includes('GITLAB_ACCESS_TOKEN'), 'the catalog lists the pseudo-name');
    });

    await step('http.reveal.gitlab.shape', async () => {
      const ok = check('http.reveal.gitlab.shape');
      const daemonInstanceId = `conf-${runId}`;
      const viaControl = await httpJson(target, '/api/v1/me/secrets/reveal', { controlKey: target.owner.controlKey }, timeoutMs, { method: 'POST', body: { names: ['GITLAB_ACCESS_TOKEN'], purpose: { kind: 'gitlab', daemonInstanceId, operation: 'fetch' } } });
      ok(viaControl.status === 403, `lease via odc_ must be 403 (got ${viaControl.status})`);
      const noOperation = await httpJson(target, '/api/v1/me/secrets/reveal', { controlKey: runtimeKey }, timeoutMs, { method: 'POST', body: { names: ['GITLAB_ACCESS_TOKEN'], purpose: { kind: 'gitlab', daemonInstanceId } } });
      ok(noOperation.status === 400, `kind:gitlab without operation must be 400 (got ${noOperation.status})`);
      const wrongKind = await httpJson(target, '/api/v1/me/secrets/reveal', { controlKey: runtimeKey }, timeoutMs, { method: 'POST', body: { names: ['GITLAB_ACCESS_TOKEN'], purpose: { kind: 'run', daemonInstanceId } } });
      ok(wrongKind.status === 400, `the pseudo-name under kind:run must be 400 (got ${wrongKind.status})`);
      const kindWithoutName = await httpJson(target, '/api/v1/me/secrets/reveal', { controlKey: runtimeKey }, timeoutMs, { method: 'POST', body: { names: ['CODEX_API_KEY'], purpose: { kind: 'gitlab', daemonInstanceId, operation: 'fetch' } } });
      ok(kindWithoutName.status === 400, `kind:gitlab without the pseudo-name must be 400 (got ${kindWithoutName.status})`);
      const lease = await httpJson(target, '/api/v1/me/secrets/reveal', { controlKey: runtimeKey }, timeoutMs, { method: 'POST', body: { names: ['GITLAB_ACCESS_TOKEN'], purpose: { kind: 'gitlab', daemonInstanceId, operation: 'fetch', projectId: `conf-${runId}`, ref: 'main' } } });
      ok(lease.status === 200, `a well-formed lease must be 200 (got ${lease.status})`);
      const body = lease.body as { values?: Record<string, string>; unavailable?: string[]; reasons?: Record<string, string>; expiresAt?: Record<string, string> };
      ok(Array.isArray(body.unavailable) && body.reasons !== undefined, 'lease answers the reveal shape');
      if (body.values?.GITLAB_ACCESS_TOKEN !== undefined) {
        ok(typeof body.expiresAt?.GITLAB_ACCESS_TOKEN === 'string' && !Number.isNaN(Date.parse(body.expiresAt.GITLAB_ACCESS_TOKEN)), 'a revealed token carries an ISO expiresAt');
        // A stale tail never rotates: the same token comes back.
        const stale = await httpJson(target, '/api/v1/me/secrets/reveal', { controlKey: runtimeKey }, timeoutMs, { method: 'POST', body: { names: ['GITLAB_ACCESS_TOKEN'], purpose: { kind: 'gitlab', daemonInstanceId, operation: 'fetch', rejectedTokenTail: 'zzzz' } } });
        ok(stale.status === 200 && (stale.body as { values?: Record<string, string> }).values?.GITLAB_ACCESS_TOKEN === body.values.GITLAB_ACCESS_TOKEN, 'a non-matching rejectedTokenTail must return the current token unchanged');
      } else {
        const reason = body.reasons?.GITLAB_ACCESS_TOKEN;
        ok(reason === 'no_grant' || reason === 'scope_insufficient', `an unavailable lease must name no_grant|scope_insufficient (got ${String(reason)})`);
        ok(body.expiresAt === undefined, 'expiresAt must be absent when nothing was leased');
      }
      // A user-secret-only reveal never carries expiresAt.
      const plain = await httpJson(target, '/api/v1/me/secrets/reveal', { controlKey: runtimeKey }, timeoutMs, { method: 'POST', body: { names: ['CODEX_API_KEY'], purpose: { kind: 'run', daemonInstanceId } } });
      ok(plain.status === 200 && !('expiresAt' in (plain.body as object)), 'a user-secret-only reveal has no expiresAt key');
    });

    // P1 credential scopes: the same assertions run against the real hub in
    // tools/od-hub/tests/credential-conformance.test.ts (credential-conformance.ts).
    await step('http.credentials.route', async () => {
      await checkCredentialRouteConformance({
        hubUrl: target.hubUrl,
        workspaceId: target.workspaceId,
        owner: target.owner,
        member: target.member,
        ownerRuntimeKey: runtimeKey,
        runId,
        timeoutMs,
      }, check('http.credentials.route'));
    });
  }

  await step('http.sync-digest.moves', async () => {
    const ok = check('http.sync-digest.moves');
    const response = await httpJson(target, '/api/v1/collab/sync-digest', {
      controlKey: target.owner.controlKey,
      workspaceId: target.workspaceId,
    }, timeoutMs);
    const after = response.body as Record<string, unknown>;
    ok(digestBefore && after.catalogToken !== digestBefore.catalogToken, 'catalogToken must change after resource/team-project mutations');
  });

  // --- cleanup -----------------------------------------------------------------------
  await step('command.team-projects.remove', async () => {
    const removed = await ownerCommand.json(['team-projects', 'remove', ids.projectId, '--json']) as Record<string, unknown>;
    check('command.team-projects.remove')(removed.ok === true, 'remove must return {ok:true}');
    await ownerCommand.json(['resource', 'remove', ids.projectResourceId, '--json']);
    await rm(pluginSource, { force: true, recursive: true });
    await rm(pluginTarget, { force: true, recursive: true });
    await rm(projectSource, { force: true, recursive: true });
  });

  return { passed };
}

function assertReceipt(
  ok: (condition: unknown, detail: string) => void,
  receipt: Record<string, unknown>,
  target: ConformanceTarget,
  ids: { projectId: string; projectResourceId: string },
  expectedVersion: number,
): void {
  ok(receipt.schemaVersion === 1, 'receipt.schemaVersion must be 1');
  ok(receipt.workspaceId === target.workspaceId, 'receipt.workspaceId must match scope');
  ok(receipt.resourceTeamId === target.workspaceId, 'receipt.resourceTeamId must match scope');
  ok(receipt.viewerMemberId === target.member.memberId, 'receipt.viewerMemberId must be the caller');
  ok(receipt.ownerMemberId === target.owner.memberId, 'receipt.ownerMemberId must be the project owner');
  ok(receipt.ownerMemberId !== receipt.viewerMemberId, 'owner must differ from viewer');
  ok(receipt.projectId === ids.projectId, 'receipt.projectId must match');
  ok(receipt.resourceId === ids.projectResourceId, 'receipt.resourceId must match');
  ok(receipt.ref === 'published', "receipt.ref must be 'published'");
  ok(receipt.version === expectedVersion, `receipt.version must equal expected (${expectedVersion})`);
  ok(typeof receipt.versionId === 'string' && receipt.versionId, 'receipt.versionId required');
  ok(typeof receipt.manifestDigest === 'string' && MANIFEST_DIGEST_PATTERN.test(receipt.manifestDigest), 'receipt.manifestDigest must be sha256:<64 hex>');
  ok(receipt.lifecycleState === 'active', "receipt.lifecycleState must be 'active'");
  const authorizedAt = Date.parse(String(receipt.authorizedAt));
  const expiresAt = Date.parse(String(receipt.expiresAt));
  ok(Number.isFinite(authorizedAt) && Number.isFinite(expiresAt), 'authorizedAt/expiresAt must be ISO timestamps');
  ok(expiresAt > authorizedAt, 'expiresAt must be after authorizedAt');
  ok(expiresAt - authorizedAt <= AUTHORIZED_PULL_RECEIPT_TTL_MS, `receipt lifetime must be <= ${AUTHORIZED_PULL_RECEIPT_TTL_MS}ms`);
}

// ---------------------------------------------------------------------------
// invokers
// ---------------------------------------------------------------------------

type BoundNativeHubCommand = ((args: readonly string[], stdin?: string) => Promise<NativeHubCommandResult>) & {
  json: (args: readonly string[], stdin?: string) => Promise<unknown>;
};

function commandAs(target: ConformanceTarget, account: ConformanceAccount): BoundNativeHubCommand {
  const run = (args: readonly string[], stdin?: string) =>
    target.runCommand({
      args,
      controlKey: account.controlKey,
      workspaceId: target.workspaceId,
      ...(stdin === undefined ? {} : { stdin }),
    });
  const bound = run as BoundNativeHubCommand;
  bound.json = async (args, stdin) => {
    const result = await run(args, stdin);
    if (result.exitCode !== 0) {
      throw new Error(`Native Hub command ${args.join(' ')} exited ${result.exitCode}: ${result.stderr.trim()}`);
    }
    try {
      return JSON.parse(result.stdout) as unknown;
    } catch {
      throw new Error(`Native Hub command ${args.join(' ')} did not print JSON: ${result.stdout.slice(0, 200)}`);
    }
  };
  return bound;
}

/**
 * Invoke commands through the fake hub's `/__e2e/command` control endpoint,
 * skipping process spawn. Only valid against the fake hub.
 */
export function createNativeHubCommandInvoker(hubUrl: string): NativeHubCommandInvoker {
  return async (invocation) => {
    const response = await fetch(new URL('/__e2e/command', hubUrl), {
      method: 'POST',
      headers: {
        authorization: `Bearer ${invocation.controlKey}`,
        'content-type': 'application/json',
        'x-design-loom-workspace-id': invocation.workspaceId,
      },
      body: JSON.stringify({ args: invocation.args, stdin: invocation.stdin ?? '' }),
    });
    const payload = await response.json() as { stdout?: string; message?: string; error?: string };
    if (!response.ok) {
      return {
        exitCode: 1,
        stdout: '',
        stderr: `${payload.message || payload.error || 'fake Native Hub command failed'}\n`,
      };
    }
    return { exitCode: 0, stdout: payload.stdout ?? '', stderr: '' };
  };
}

// ---------------------------------------------------------------------------
// http helpers
// ---------------------------------------------------------------------------

async function httpJson(
  target: ConformanceTarget,
  path: string,
  auth: { controlKey: string; workspaceId?: string },
  timeoutMs: number,
  init: { method?: string; body?: unknown } = {},
): Promise<{ status: number; body: unknown }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(new URL(path, target.hubUrl), {
      method: init.method ?? 'GET',
      headers: {
        authorization: `Bearer ${auth.controlKey}`,
        accept: 'application/json',
        ...(init.body !== undefined ? { 'content-type': 'application/json' } : {}),
        ...(auth.workspaceId ? { 'x-design-loom-workspace-id': auth.workspaceId } : {}),
      },
      ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
      signal: controller.signal,
    });
    const text = await response.text();
    let body: unknown = null;
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      body = text;
    }
    return { status: response.status, body };
  } finally {
    clearTimeout(timer);
  }
}

async function readFirstSseFrame(
  target: ConformanceTarget,
  controlKey: string,
  timeoutMs: number,
): Promise<{ event: string; data: unknown }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(new URL('/api/v1/collab/events', target.hubUrl), {
      headers: {
        authorization: `Bearer ${controlKey}`,
        accept: 'text/event-stream',
        'x-design-loom-workspace-id': target.workspaceId,
      },
      signal: controller.signal,
    });
    if (!response.ok || !response.body) {
      throw new Error(`events stream responded ${response.status}`);
    }
    if (!/text\/event-stream/.test(response.headers.get('content-type') ?? '')) {
      throw new Error('events stream must use content-type text/event-stream');
    }
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    for (;;) {
      const { value, done } = await reader.read();
      if (done) throw new Error('events stream closed before the first frame');
      buffer += decoder.decode(value, { stream: true });
      const end = buffer.indexOf('\n\n');
      if (end < 0) continue;
      const frame = buffer.slice(0, end);
      let event = 'message';
      const dataLines: string[] = [];
      for (const line of frame.split('\n')) {
        if (line.startsWith('event:')) event = line.slice(6).trim();
        else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
      }
      const raw = dataLines.join('\n');
      return { event, data: raw ? JSON.parse(raw) as unknown : null };
    }
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
