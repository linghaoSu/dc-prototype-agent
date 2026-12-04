import { afterEach, describe, expect, it } from 'vitest';

import type { AuditRow, HubStore } from '../src/server/store.js';
import { ALICE, BOB, loginViaHttp, startGitLabHub, type GitLabHubFixture } from './helpers/gitlab-hub.js';

/**
 * P1 credential scopes — hub red specs: owner-only credentials, scope
 * bindings with GitLab-role gates, `explicit > project > workspace > system`
 * routing that never falls through a refused layer, the read-only migration
 * view of F11 secrets / F15 login files, and the audit trail.
 * Fixture roles: Alice owner of g1000 + maintainer of g2000; Bob developer of g1000.
 */
const PURPOSE = { kind: 'run', runId: 'run-1', daemonInstanceId: 'd1', agentId: 'codex' };
const ALICE_KEY = 'sk-alice-0000000000-ALPHA';
const BOB_KEY = 'sk-bob-111111111111-BRAVO';

describe.each([['sqlite'], ['memory']] as const)('credential scopes over HTTP (%s)', (storeKind) => {
  const fixtures: GitLabHubFixture[] = [];
  afterEach(async () => {
    for (const f of fixtures.splice(0)) await f.close();
  });

  async function fx(): Promise<GitLabHubFixture> {
    const f = await startGitLabHub({ store: storeKind, env: { HUB_ADMIN_USERS: String(ALICE.id) } });
    fixtures.push(f);
    return f;
  }

  const bearer = (key: string) => ({ authorization: `Bearer ${key}`, 'content-type': 'application/json' });
  const call = (f: GitLabHubFixture, key: string, method: string, path: string, body?: unknown) =>
    fetch(`${f.hubUrl}${path}`, { method, headers: bearer(key), ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const jsonOf = async (res: Response) => (await res.json()) as Record<string, any>;
  const auditOf = async (store: HubStore, action: string): Promise<AuditRow[]> => (await store.listAudit()).filter((row) => row.action === action);

  async function login(f: GitLabHubFixture, id: number) {
    const keys = await loginViaHttp(f, id);
    // Populate the workspace directory mirror (memberships with GitLab access levels).
    expect((await call(f, keys.controlKey, 'GET', '/api/v1/workspaces?fresh=required')).status).toBe(200);
    return keys;
  }

  async function create(f: GitLabHubFixture, key: string, body: Record<string, unknown>) {
    const res = await call(f, key, 'POST', '/api/v1/me/credentials', body);
    expect(res.status).toBe(201);
    return jsonOf(res);
  }

  const bind = (f: GitLabHubFixture, key: string, body: Record<string, unknown>) => call(f, key, 'PUT', '/api/v1/credential-bindings', body);
  const route = async (f: GitLabHubFixture, key: string, body: Record<string, unknown>) => jsonOf(await call(f, key, 'POST', '/api/v1/credential-route', body));

  it('creates owner-only credentials and never returns the secret', async () => {
    const f = await fx();
    const alice = await login(f, ALICE.id);
    const bob = await login(f, BOB.id);
    const res = await call(f, alice.controlKey, 'POST', '/api/v1/me/credentials', { name: 'Team key', kind: 'native-api-key', agents: ['codex'], envName: 'OPENAI_API_KEY', secret: ALICE_KEY });
    const text = await res.text();
    expect(res.status).toBe(201);
    expect(text).not.toContain(ALICE_KEY);
    const created = JSON.parse(text) as Record<string, any>;
    expect(created).toMatchObject({ name: 'Team key', kind: 'native-api-key', agents: ['codex'], tail: 'LPHA', status: 'active', origin: 'stored', readOnly: false });

    const listed = await jsonOf(await call(f, alice.controlKey, 'GET', '/api/v1/me/credentials'));
    expect(listed.credentials.map((c: any) => c.id)).toEqual([created.id]);
    expect(JSON.stringify(listed)).not.toContain(ALICE_KEY);
    // Bob sees nothing of Alice's and cannot touch it.
    expect((await jsonOf(await call(f, bob.controlKey, 'GET', '/api/v1/me/credentials'))).credentials).toEqual([]);
    expect((await call(f, bob.controlKey, 'PATCH', `/api/v1/me/credentials/${created.id}`, { status: 'disabled' })).status).toBe(404);
    expect((await call(f, bob.controlKey, 'DELETE', `/api/v1/me/credentials/${created.id}`)).status).toBe(404);
    // A runtime key cannot manage credentials.
    expect((await call(f, alice.runtimeKey, 'POST', '/api/v1/me/credentials', { name: 'x', kind: 'native-api-key', agents: ['codex'], secret: ALICE_KEY })).status).toBe(403);
    // Values with whitespace / quotes are refused (ci-agent key rule); login JSON must parse.
    expect((await call(f, alice.controlKey, 'POST', '/api/v1/me/credentials', { name: 'bad', kind: 'native-api-key', agents: ['codex'], secret: 'has space' })).status).toBe(400);
    expect((await call(f, alice.controlKey, 'POST', '/api/v1/me/credentials', { name: 'bad', kind: 'native-login-json', agents: ['codex'], secret: '{oops' })).status).toBe(400);
    expect(await auditOf(f.store, 'credential_created')).toHaveLength(1);
  });

  it('gates bindings: own credential only, Developer+ for workspace/project, admin for system, Maintainer unbinds others', async () => {
    const f = await fx();
    const alice = await login(f, ALICE.id);
    const bob = await login(f, BOB.id);
    const aliceCred = await create(f, alice.controlKey, { name: 'A', kind: 'native-api-key', agents: ['codex'], secret: ALICE_KEY });
    const bobCred = await create(f, bob.controlKey, { name: 'B', kind: 'native-api-key', agents: ['codex'], secret: BOB_KEY });

    // Bob cannot bind Alice's credential.
    expect((await bind(f, bob.controlKey, { scope: 'workspace:g1000', runner: 'codex', credentialId: aliceCred.id })).status).toBe(404);
    // Bob (developer of g1000) binds his own credential there.
    const bobBinding = await bind(f, bob.controlKey, { scope: 'workspace:g1000', runner: 'codex', credentialId: bobCred.id });
    expect(bobBinding.status).toBe(201);
    const bobBindingId = (await jsonOf(bobBinding)).binding.id as string;
    // Bob is not a member of g2000: 403.
    expect((await bind(f, bob.controlKey, { scope: 'workspace:g2000', runner: 'codex', credentialId: bobCred.id })).status).toBe(403);
    // A project binding needs its governing workspace.
    expect((await bind(f, bob.controlKey, { scope: 'project:p1', runner: 'codex', credentialId: bobCred.id })).status).toBe(400);
    expect((await bind(f, bob.controlKey, { scope: 'project:p1', workspaceId: 'g1000', runner: 'codex', credentialId: bobCred.id })).status).toBe(201);
    // System scope: Bob is not an admin, Alice is.
    expect((await bind(f, bob.controlKey, { scope: 'system', runner: 'codex', credentialId: bobCred.id })).status).toBe(403);
    expect((await bind(f, alice.controlKey, { scope: 'system', runner: 'codex', credentialId: aliceCred.id })).status).toBe(201);
    // Runner must fit a native credential.
    expect((await bind(f, alice.controlKey, { scope: 'workspace:g1000', runner: 'claude', credentialId: aliceCred.id })).status).toBe(400);

    const aliceBinding = await jsonOf(await bind(f, alice.controlKey, { scope: 'workspace:g1000', runner: 'codex', credentialId: aliceCred.id }));
    // Developer Bob cannot remove Alice's binding; owner Alice (50) can remove Bob's.
    expect((await call(f, bob.controlKey, 'DELETE', `/api/v1/credential-bindings/${aliceBinding.binding.id}`)).status).toBe(403);
    const listed = await jsonOf(await call(f, bob.controlKey, 'GET', '/api/v1/credential-bindings?scope=workspace:g1000'));
    expect(listed.canBind).toBe(true);
    expect(listed.bindings.map((b: any) => [b.credentialId, b.canUnbind])).toEqual([[aliceCred.id, false], [bobCred.id, true]]);
    expect((await call(f, alice.controlKey, 'DELETE', `/api/v1/credential-bindings/${bobBindingId}`)).status).toBe(204);
    // Bob cannot even read g2000's bindings.
    expect((await call(f, bob.controlKey, 'GET', '/api/v1/credential-bindings?scope=workspace:g2000')).status).toBe(403);

    const unbound = await auditOf(f.store, 'credential_unbound');
    expect(unbound).toHaveLength(1);
    expect(unbound[0]).toMatchObject({ actorUserId: String(ALICE.id), target: bobCred.id });
    expect(await auditOf(f.store, 'credential_bound')).toHaveLength(4);
  });

  it('routes explicit > project > workspace > system and never falls through a refused layer', async () => {
    const f = await fx();
    const alice = await login(f, ALICE.id);
    const bob = await login(f, BOB.id);
    const projectCred = await create(f, alice.controlKey, { name: 'project', kind: 'native-api-key', agents: ['codex'], secret: ALICE_KEY });
    const workspaceCred = await create(f, bob.controlKey, { name: 'workspace', kind: 'native-api-key', agents: ['codex'], secret: BOB_KEY });
    const systemCred = await create(f, alice.controlKey, { name: 'system', kind: 'custom-provider', settings: { protocol: 'openai-responses', baseUrl: 'https://gw.example/v1' }, secret: 'sk-system-22222222-CHAR' });
    const own = await create(f, bob.controlKey, { name: 'mine', kind: 'native-api-key', agents: ['codex'], secret: 'sk-bob-own-333333-DELT' });

    const req = { projectId: 'p1', workspaceId: 'g1000', runner: 'codex' };
    expect(await route(f, bob.controlKey, req)).toMatchObject({ ok: false, reason: 'no_binding', layer: null });

    await bind(f, alice.controlKey, { scope: 'system', runner: 'codex', credentialId: systemCred.id });
    expect(await route(f, bob.controlKey, req)).toMatchObject({ ok: true, layer: 'system', credential: { id: systemCred.id } });
    await bind(f, bob.controlKey, { scope: 'workspace:g1000', runner: 'codex', credentialId: workspaceCred.id });
    expect(await route(f, bob.controlKey, req)).toMatchObject({ ok: true, layer: 'workspace', credential: { id: workspaceCred.id } });
    await bind(f, alice.controlKey, { scope: 'project:p1', workspaceId: 'g1000', runner: 'codex', credentialId: projectCred.id });
    // Only bindings count, not who triggers: Bob's run uses Alice's project credential.
    expect(await route(f, bob.controlKey, req)).toMatchObject({ ok: true, layer: 'project', credential: { id: projectCred.id, ownerHubUserId: String(ALICE.id) } });
    // Explicit beats every layer, but only for the caller's own credential.
    expect(await route(f, bob.controlKey, { ...req, explicitCredentialId: own.id })).toMatchObject({ ok: true, layer: 'explicit' });
    expect(await route(f, bob.controlKey, { ...req, explicitCredentialId: projectCred.id })).toMatchObject({ ok: false, reason: 'explicit_not_allowed' });
    // A project binding made under another workspace never counts (g9999 has none of its own → system).
    expect(await route(f, bob.controlKey, { ...req, workspaceId: 'g9999' })).toMatchObject({ ok: true, layer: 'system' });

    // Disable the winning project credential: the run is refused, NOT routed to the workspace layer.
    expect((await call(f, alice.controlKey, 'PATCH', `/api/v1/me/credentials/${projectCred.id}`, { status: 'disabled' })).status).toBe(200);
    expect(await route(f, bob.controlKey, req)).toMatchObject({ ok: false, reason: 'credential_disabled', layer: 'project' });
    // Deleting it removes the binding; the workspace layer now decides.
    expect((await call(f, alice.controlKey, 'DELETE', `/api/v1/me/credentials/${projectCred.id}`)).status).toBe(204);
    expect(await route(f, bob.controlKey, req)).toMatchObject({ ok: true, layer: 'workspace' });

    // The owner leaving the workspace (GitLab demotion below Developer) refuses the binding.
    await f.store.upsertMember({ workspaceId: 'g1000', userId: String(BOB.id), role: 'member', gitlabAccessLevel: 20 });
    expect(await route(f, alice.controlKey, req)).toMatchObject({ ok: false, reason: 'owner_not_member', layer: 'workspace' });
    // A request with no workspace skips straight to the system layer.
    expect(await route(f, alice.controlKey, { projectId: null, workspaceId: null, runner: 'codex' })).toMatchObject({ ok: true, layer: 'system' });
  });

  it('tells a signed-in user whether they are a hub administrator (HUB_ADMIN_USERS), and only about themselves', async () => {
    const f = await fx();
    const alice = await login(f, ALICE.id);
    const bob = await login(f, BOB.id);
    expect(await jsonOf(await call(f, alice.controlKey, 'GET', '/api/v1/me'))).toMatchObject({ user: { id: String(ALICE.id) }, admin: true });
    expect(await jsonOf(await call(f, bob.controlKey, 'GET', '/api/v1/me'))).toMatchObject({ user: { id: String(BOB.id) }, admin: false });
  });

  it('names the credential owner (display name, username, avatar; never the email) on bindings and routes', async () => {
    const f = await fx();
    const alice = await login(f, ALICE.id);
    const bob = await login(f, BOB.id);
    const cred = await create(f, alice.controlKey, { name: 'team', kind: 'native-api-key', agents: ['codex'], secret: ALICE_KEY });
    const bound = await jsonOf(await bind(f, alice.controlKey, { scope: 'workspace:g1000', runner: 'codex', credentialId: cred.id }));
    const owner = { hubUserId: String(ALICE.id), name: ALICE.name, username: ALICE.username, avatarUrl: ALICE.avatar_url };
    expect(bound.binding.owner).toEqual(owner);
    const listed = await jsonOf(await call(f, bob.controlKey, 'GET', '/api/v1/credential-bindings?scope=workspace:g1000'));
    expect(listed.bindings[0].owner).toEqual(owner);
    expect(JSON.stringify(listed)).not.toContain(ALICE.email);
    expect((await jsonOf(await call(f, bob.controlKey, 'GET', `/api/v1/credential-bindings/${bound.binding.id}`))).owner).toEqual(owner);
    const preview = await route(f, bob.controlKey, { projectId: null, workspaceId: 'g1000', runner: 'codex' });
    expect(preview).toMatchObject({ ok: true, owner });
    expect(JSON.stringify(preview)).not.toContain(ALICE.email);
  });

  it('reveals only to a runtime key, through the route, with one audit row', async () => {
    const f = await fx();
    const alice = await login(f, ALICE.id);
    const bob = await login(f, BOB.id);
    const cred = await create(f, alice.controlKey, { name: 'team', kind: 'native-api-key', agents: ['codex'], envName: 'OPENAI_API_KEY', secret: ALICE_KEY });
    await bind(f, alice.controlKey, { scope: 'workspace:g1000', runner: 'codex', credentialId: cred.id });
    const body = { projectId: 'p1', workspaceId: 'g1000', runner: 'codex', reveal: true, purpose: PURPOSE };

    expect((await call(f, bob.controlKey, 'POST', '/api/v1/credential-route', body)).status).toBe(403);
    const preview = await route(f, bob.controlKey, { ...body, reveal: false });
    expect(preview.secret).toBeUndefined();
    expect(await auditOf(f.store, 'credential_used')).toHaveLength(0);

    const revealed = await route(f, bob.runtimeKey, body);
    expect(revealed).toMatchObject({ ok: true, layer: 'workspace', secret: { type: 'value', value: ALICE_KEY, envName: 'OPENAI_API_KEY' } });
    const used = await auditOf(f.store, 'credential_used');
    expect(used).toHaveLength(1);
    expect(used[0]).toMatchObject({ actorUserId: String(BOB.id), target: cred.id, details: { ownerUserId: String(ALICE.id), runner: 'codex', runId: 'run-1', layer: 'workspace' } });
    expect(JSON.stringify(await f.store.listAudit())).not.toContain(ALICE_KEY);

    const denied = await route(f, bob.runtimeKey, { ...body, runner: 'claude' });
    expect(denied).toMatchObject({ ok: false, reason: 'no_binding' });
    expect(await auditOf(f.store, 'credential_denied')).toHaveLength(1);

    // Audit is queryable per credential by its owner only.
    const audit = await jsonOf(await call(f, alice.controlKey, 'GET', `/api/v1/me/credentials/${cred.id}/audit`));
    expect(audit.entries.map((e: any) => e.action)).toEqual(['credential_used', 'credential_bound', 'credential_created']);
    expect((await call(f, bob.controlKey, 'GET', `/api/v1/me/credentials/${cred.id}/audit`)).status).toBe(404);
  });

  it('reads one binding and lets its creator (or an admin) change the model mapping in place', async () => {
    const f = await fx();
    const alice = await login(f, ALICE.id);
    const bob = await login(f, BOB.id);
    const cred = await create(f, bob.controlKey, { name: 'cp', kind: 'copilot', secret: 'gho_bob_token_123456' });
    const other = await create(f, bob.controlKey, { name: 'cp2', kind: 'copilot', secret: 'gho_bob_token_654321' });
    const first = await jsonOf(await bind(f, bob.controlKey, { scope: 'workspace:g1000', runner: 'claude', credentialId: cred.id }));
    await bind(f, bob.controlKey, { scope: 'workspace:g1000', runner: 'claude', credentialId: other.id });
    const id = first.binding.id as string;
    const mapping = { ANTHROPIC_MODEL: 'claude-sonnet-4.5' };
    expect((await call(f, alice.controlKey, 'PATCH', `/api/v1/credential-bindings/${id}`, { modelMapping: mapping })).status).toBe(200); // Alice is a hub admin
    expect((await call(f, bob.controlKey, 'PATCH', `/api/v1/credential-bindings/${id}`, { modelMapping: { bad: 'has space' } })).status).toBe(400);
    const read = await jsonOf(await call(f, bob.controlKey, 'GET', `/api/v1/credential-bindings/${id}`));
    expect(read).toMatchObject({ id, runner: 'claude', modelMapping: mapping, canEdit: true });
    // The mapping edit did not promote the binding: `other` (bound later) still routes first.
    expect(await route(f, bob.controlKey, { projectId: null, workspaceId: 'g1000', runner: 'claude' })).toMatchObject({ credential: { id: other.id } });
    expect((await call(f, bob.controlKey, 'GET', '/api/v1/credential-bindings/cbd_unknown')).status).toBe(404);
  });

  it('a Maintainer+ of the governing workspace edits any binding\'s model mapping there; a Developer only their own', async () => {
    const f = await startGitLabHub({ store: storeKind, env: { HUB_ADMIN_USERS: '' } });
    fixtures.push(f);
    const alice = await login(f, ALICE.id); // owner (50) of g1000, not a hub admin here
    const bob = await login(f, BOB.id); // developer (30) of g1000
    const bobCred = await create(f, bob.controlKey, { name: 'cp', kind: 'copilot', secret: 'gho_bob_token_123456' });
    const aliceCred = await create(f, alice.controlKey, { name: 'cp-a', kind: 'copilot', secret: 'gho_alice_token_1234' });
    const bobBinding = (await jsonOf(await bind(f, bob.controlKey, { scope: 'project:p1', workspaceId: 'g1000', runner: 'claude', credentialId: bobCred.id }))).binding.id as string;
    const aliceBinding = (await jsonOf(await bind(f, alice.controlKey, { scope: 'workspace:g1000', runner: 'claude', credentialId: aliceCred.id }))).binding.id as string;
    const mapping = { ANTHROPIC_MODEL: 'claude-opus-4.5' };

    expect((await jsonOf(await call(f, alice.controlKey, 'GET', `/api/v1/credential-bindings/${bobBinding}`))).canEdit).toBe(true);
    const edited = await call(f, alice.controlKey, 'PATCH', `/api/v1/credential-bindings/${bobBinding}`, { modelMapping: mapping });
    expect(edited.status).toBe(200);
    expect(await jsonOf(edited)).toMatchObject({ modelMapping: mapping, canEdit: true });
    const audited = (await auditOf(f.store, 'credential_mapping_set')).at(-1);
    expect(audited).toMatchObject({ actorUserId: String(ALICE.id), target: bobCred.id });

    expect((await jsonOf(await call(f, bob.controlKey, 'GET', `/api/v1/credential-bindings/${aliceBinding}`))).canEdit).toBe(false);
    expect((await call(f, bob.controlKey, 'PATCH', `/api/v1/credential-bindings/${aliceBinding}`, { modelMapping: mapping })).status).toBe(403);
    expect((await call(f, bob.controlKey, 'PATCH', `/api/v1/credential-bindings/${bobBinding}`, { modelMapping: null })).status).toBe(200);
  });

  it('confirms a live run lost its grant only after re-checking it itself, with one credential_revoked_running row', async () => {
    const f = await fx();
    const alice = await login(f, ALICE.id);
    const bob = await login(f, BOB.id);
    const cred = await create(f, alice.controlKey, { name: 'team', kind: 'native-api-key', agents: ['codex'], secret: ALICE_KEY });
    const bound = (await jsonOf(await bind(f, alice.controlKey, { scope: 'workspace:g1000', runner: 'codex', credentialId: cred.id }))).binding.id as string;
    const route = { projectId: 'p1', workspaceId: 'g1000', runner: 'codex' };
    const report = (key: string, credentialId = cred.id, bindingId: string | null = bound, extra: Record<string, unknown> = {}) =>
      call(f, key, 'POST', `/api/v1/credentials/${credentialId}/revoked-running`, { route: { ...route, ...extra }, bindingId, runId: 'run-9', purpose: PURPOSE });
    // Still valid: nothing to revoke, no row.
    expect(await jsonOf(await report(bob.runtimeKey))).toEqual({ revoked: false });
    // A newer, more specific binding routes fresh runs elsewhere, but the live run's grant still holds.
    const other = await create(f, bob.controlKey, { name: 'project', kind: 'native-api-key', agents: ['codex'], secret: BOB_KEY });
    await bind(f, bob.controlKey, { scope: 'project:p1', workspaceId: 'g1000', runner: 'codex', credentialId: other.id });
    expect(await jsonOf(await report(bob.runtimeKey))).toEqual({ revoked: false });
    expect(await auditOf(f.store, 'credential_revoked_running')).toHaveLength(0);
    // A control key cannot speak for a run.
    expect((await report(bob.controlKey)).status).toBe(403);
    // Disabling the credential revokes the grant.
    expect((await call(f, alice.controlKey, 'PATCH', `/api/v1/me/credentials/${cred.id}`, { status: 'disabled' })).status).toBe(200);
    expect(await jsonOf(await report(bob.runtimeKey))).toEqual({ revoked: true, reason: 'credential_disabled' });
    const rows = await auditOf(f.store, 'credential_revoked_running');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ actorUserId: String(BOB.id), target: cred.id, details: { ownerUserId: String(ALICE.id), runId: 'run-9', runner: 'codex', reason: 'credential_disabled', bindingId: bound } });
    // The owner reads it in the credential's audit.
    const audit = await jsonOf(await call(f, alice.controlKey, 'GET', `/api/v1/me/credentials/${cred.id}/audit`));
    expect(audit.entries[0].action).toBe('credential_revoked_running');
    // The binding goes away (here: the credential is deleted with it); the recorded owner stays.
    expect((await call(f, alice.controlKey, 'DELETE', `/api/v1/me/credentials/${cred.id}`)).status).toBe(204);
    expect(await jsonOf(await report(bob.runtimeKey))).toEqual({ revoked: true, reason: 'binding_removed' });
    expect((await auditOf(f.store, 'credential_revoked_running')).at(-1)).toMatchObject({ details: { ownerUserId: String(ALICE.id), reason: 'binding_removed' } });
    // An explicit pick is re-checked as an explicit route.
    expect(await jsonOf(await report(bob.runtimeKey, other.id, null, { explicitCredentialId: other.id }))).toEqual({ revoked: false });
  });

  it('owner sweep: a credential whose owner GitLab blocked is disabled and audited; an active owner keeps theirs; a fresh grant lifts it', async () => {
    const f = await fx();
    const alice = await login(f, ALICE.id);
    const bob = await login(f, BOB.id);
    const bobCred = await create(f, bob.controlKey, { name: 'bob-team', kind: 'native-api-key', agents: ['codex'], secret: BOB_KEY });
    const aliceCred = await create(f, alice.controlKey, { name: 'alice-team', kind: 'native-api-key', agents: ['codex'], secret: ALICE_KEY });
    await bind(f, bob.controlKey, { scope: 'workspace:g1000', runner: 'codex', credentialId: bobCred.id });
    const sweep = (key: string) => call(f, key, 'POST', '/api/v1/admin/credentials/owner-sweep', {});
    // Hub administrators (control key) only.
    expect((await sweep(bob.controlKey)).status).toBe(403);
    expect((await sweep(alice.runtimeKey)).status).toBe(403);
    // Nobody blocked: nothing changes.
    expect(await jsonOf(await sweep(alice.controlKey))).toMatchObject({ disabledBlocked: 0, disabledDeleted: 0 });

    f.gitlab.blockedUsers.add(BOB.id);
    const result = await jsonOf(await sweep(alice.controlKey));
    expect(result).toMatchObject({ ownersQueried: 2, disabledBlocked: 1, disabledDeleted: 0, disabledCredentialIds: [bobCred.id] });
    const listed = (await f.store.listCredentials(String(BOB.id)))[0]!;
    expect(listed).toMatchObject({ status: 'disabled', disabledReason: 'owner_blocked' });
    expect((await f.store.listCredentials(String(ALICE.id)))[0]).toMatchObject({ id: aliceCred.id, status: 'active' });
    const disabled = (await auditOf(f.store, 'credential_disabled')).at(-1);
    expect(disabled).toMatchObject({ actorUserId: null, target: bobCred.id, details: { ownerUserId: String(BOB.id), reason: 'owner_blocked', via: 'owner-sweep' } });
    // The binding stays, but routes refuse it.
    expect(await route(f, alice.controlKey, { projectId: null, workspaceId: 'g1000', runner: 'codex' })).toMatchObject({ ok: false, reason: 'credential_disabled' });
    // Sweeping again does not write a second row.
    await sweep(alice.controlKey);
    expect((await auditOf(f.store, 'credential_disabled')).filter((row) => row.target === bobCred.id)).toHaveLength(1);

    // Bob is unblocked and signs in again: the owner_blocked state lifts (an owner's own disable would not).
    f.gitlab.blockedUsers.delete(BOB.id);
    await login(f, BOB.id);
    expect((await f.store.listCredentials(String(BOB.id)))[0]).toMatchObject({ status: 'active', disabledReason: null });
    expect((await auditOf(f.store, 'credential_enabled')).at(-1)).toMatchObject({ target: bobCred.id, details: { previousReason: 'owner_blocked' } });
  });

  it('a migration-view F11 secret follows its owner\'s standing: a blocked owner\'s secret stops routing, a fresh grant restores it', async () => {
    const f = await fx();
    const alice = await login(f, ALICE.id);
    const bob = await login(f, BOB.id);
    expect((await call(f, bob.controlKey, 'PUT', '/api/v1/me/secrets/OPENAI_API_KEY', { value: BOB_KEY })).status).toBe(200);
    const secretId = `legacy:secret:${BOB.id}:OPENAI_API_KEY`;
    expect((await bind(f, bob.controlKey, { scope: 'workspace:g1000', runner: 'codex', credentialId: secretId })).status).toBe(201);
    expect(await route(f, alice.controlKey, { projectId: null, workspaceId: 'g1000', runner: 'codex' })).toMatchObject({ ok: true, credential: { id: secretId } });

    // Bob owns no stored credential, but the sweep still asks about him (a bound legacy secret).
    f.gitlab.blockedUsers.add(BOB.id);
    const result = await jsonOf(await call(f, alice.controlKey, 'POST', '/api/v1/admin/credentials/owner-sweep', {}));
    expect(result).toMatchObject({ ownersQueried: 1, disabledBlocked: 0 });
    expect(await route(f, alice.controlKey, { projectId: null, workspaceId: 'g1000', runner: 'codex' })).toMatchObject({ ok: false, reason: 'credential_disabled' });
    const revealed = await route(f, alice.runtimeKey, { projectId: null, workspaceId: 'g1000', runner: 'codex', reveal: true, purpose: PURPOSE });
    expect(revealed).toMatchObject({ ok: false, reason: 'credential_disabled' });
    expect(JSON.stringify(revealed)).not.toContain(BOB_KEY);

    f.gitlab.blockedUsers.delete(BOB.id);
    const bobAgain = await login(f, BOB.id);
    const listed = (await jsonOf(await call(f, bobAgain.controlKey, 'GET', '/api/v1/me/credentials'))).credentials as any[];
    expect(listed.find((c) => c.id === secretId)).toMatchObject({ status: 'active', disabledReason: null });
    expect(await route(f, alice.controlKey, { projectId: null, workspaceId: 'g1000', runner: 'codex' })).toMatchObject({ ok: true, credential: { id: secretId } });
  });

  it('exposes F11 secrets and F15 login files as read-only, bindable migration-view credentials', async () => {
    const f = await fx();
    const bob = await login(f, BOB.id);
    expect((await call(f, bob.controlKey, 'PUT', '/api/v1/me/secrets/OPENAI_API_KEY', { value: BOB_KEY })).status).toBe(200);
    const loginJson = JSON.stringify({ tokens: { access_token: 'tok-bob', refresh_token: 'rt' } });
    expect((await call(f, bob.controlKey, 'PUT', '/api/v1/me/credential-files/codex/auth.json', { value: loginJson, method: 'oauth_file' })).status).toBe(200);

    const listed = (await jsonOf(await call(f, bob.controlKey, 'GET', '/api/v1/me/credentials'))).credentials as any[];
    const secretId = `legacy:secret:${BOB.id}:OPENAI_API_KEY`;
    const fileId = `legacy:file:${BOB.id}:codex`;
    expect(listed.map((c) => [c.id, c.kind, c.origin, c.readOnly])).toEqual([
      [secretId, 'native-api-key', 'legacy-secret', true],
      [fileId, 'native-login-json', 'legacy-login-file', true],
    ]);
    expect((await call(f, bob.controlKey, 'PATCH', `/api/v1/me/credentials/${encodeURIComponent(secretId)}`, { name: 'x' })).status).toBe(409);
    expect((await call(f, bob.controlKey, 'DELETE', `/api/v1/me/credentials/${encodeURIComponent(fileId)}`)).status).toBe(409);

    expect((await bind(f, bob.controlKey, { scope: 'workspace:g1000', runner: 'codex', credentialId: fileId })).status).toBe(201);
    const revealed = await route(f, bob.runtimeKey, { projectId: null, workspaceId: 'g1000', runner: 'codex', reveal: true, purpose: PURPOSE });
    expect(revealed).toMatchObject({ ok: true, credential: { id: fileId }, secret: { type: 'files', files: { 'auth.json': { value: loginJson, revision: 1 } } } });

    // Write-back of a refreshed login goes to the owner's F15 row with revision CAS, through the route.
    const refreshed = JSON.stringify({ tokens: { access_token: 'tok-bob-2', refresh_token: 'rt2' } });
    const wb = (expectedRevision: number) => call(f, bob.runtimeKey, 'PUT', `/api/v1/credentials/${encodeURIComponent(fileId)}/login-file`, {
      route: { projectId: null, workspaceId: 'g1000', runner: 'codex' }, fileKey: 'auth.json', value: refreshed, expectedRevision, purpose: PURPOSE,
    });
    expect((await wb(1)).status).toBe(200);
    expect((await wb(1)).status).toBe(409);
    const after = await route(f, bob.runtimeKey, { projectId: null, workspaceId: 'g1000', runner: 'codex', reveal: true, purpose: PURPOSE });
    expect(after.secret.files['auth.json']).toMatchObject({ value: refreshed, revision: 2 });
  });
});
