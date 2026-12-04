// Conversation ownership in a GitLab-backed team project (2026-11-18).
//
// Teammates may READ each other's conversations (list, messages, a running
// generation's status), but only the conversation's OWNER — the member who
// created it or started its first run — may change it: rename, delete,
// overwrite a message, send a new turn (which is also how a question-form is
// answered and attachments arrive), steer a running turn. Cancelling a run
// is open to the run's starter, the owner, and a GitLab Maintainer+ (the
// escape hatch for stuck runs). A teammate continues by forking; the fork is
// theirs. Legacy conversations get their owner from the first run's starter;
// one with no determinable owner stays writable by every Developer+.
//
// Before the fix every one of the teammate writes below succeeded: the routes
// asked only for the project-level `writeFiles` capability, which every
// Developer+ member holds on their own line.
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { WorkspaceDirectoryItem } from '@open-design/contracts';
import { closeDatabase, getConversation, insertConversation, insertProject, openDatabase } from '../../src/db.js';
import { startServer, type StartServerResult } from '../../src/server.js';
import { startNativeGitLabRepository } from '../helpers/native-gitlab-repository.js';
import { reserveTestPort } from '../helpers/test-port.js';

let previous: Map<string, string | undefined>, fixture: Awaited<ReturnType<typeof startNativeGitLabRepository>>, started: StartServerResult | undefined;
let scratch: string, origin: string, cookieA: string, cookieB: string, teamA: WorkspaceDirectoryItem, teamB: WorkspaceDirectoryItem;
const database = () => openDatabase(process.env.OD_DATA_DIR!, { dataDir: process.env.OD_DATA_DIR! });
const api = (url: string, item: WorkspaceDirectoryItem, cookie: string, options: RequestInit = {}) => fetch(origin + url, {
  ...options,
  headers: { origin, cookie, 'content-type': 'application/json', 'x-od-workspace-id': item.workspaceId, 'x-od-workspace-member-id': item.workspaceMemberId, ...options.headers },
});
const asA = (url: string, options: RequestInit = {}) => api(url, teamA, cookieA, options);
const asB = (url: string, options: RequestInit = {}) => api(url, teamB, cookieB, options);
const json = (body: unknown): RequestInit => ({ body: JSON.stringify(body) });
async function code(response: Response): Promise<string | undefined> {
  const body = await response.clone().json().catch(() => ({})) as { error?: { code?: string } | string };
  return typeof body.error === 'object' ? body.error?.code : undefined;
}
async function pair(userId: number) {
  const begin = await fetch(origin + '/api/auth/device', { method: 'POST', headers: { origin, 'content-type': 'application/json' }, body: '{}' });
  expect(begin.status, await begin.clone().text()).toBe(200);
  const login = await begin.json() as { loginId: string; userCode: string };
  fixture.native.gitlab.approve(login.userCode, userId);
  const done = await fetch(origin + '/api/auth/device/token', { method: 'POST', headers: { origin, 'content-type': 'application/json' }, body: JSON.stringify({ loginId: login.loginId }) });
  expect(done.status, await done.clone().text()).toBe(200);
  const cookie = 'od_session=' + (await done.json() as { session: { cookieValue: string } }).session.cookieValue;
  // Each user connects Claude with their own key (docs/next/agent-access.md):
  // a run start by a user with no connected agent is refused with 424.
  const key = await fetch(origin + '/api/user/secrets/ANTHROPIC_API_KEY', { method: 'PUT', headers: { origin, cookie, 'content-type': 'application/json' }, body: JSON.stringify({ value: 'sk-ant-test-' + userId }) });
  expect(key.status, await key.clone().text()).toBe(200);
  const directory = await fetch(origin + '/api/workspace/directory', { headers: { origin, cookie } });
  expect(directory.status, await directory.clone().text()).toBe(200);
  return { cookie, items: (await directory.json() as { items: WorkspaceDirectoryItem[] }).items };
}
async function teamProjectByA(): Promise<string> {
  const id = 'conv-owner-' + randomUUID();
  const response = await asA('/api/projects', { method: 'POST', ...json({ id, name: 'Team project', metadata: { kind: 'prototype' }, gitlab: { namespace: { groupId: 1000 }, slug: id } }) });
  expect(response.status, await response.clone().text()).toBe(202);
  await expect.poll(() => database().prepare('SELECT state FROM project_gitlab_scaffold WHERE project_id = ?').get(id), { timeout: 20_000, interval: 25 }).toMatchObject({ state: 'ready' });
  return id;
}
async function conversationOfA(projectId: string): Promise<{ cid: string; mid: string }> {
  const created = await asA(`/api/projects/${projectId}/conversations`, { method: 'POST', ...json({ title: 'A chat' }) });
  expect(created.status, await created.clone().text()).toBe(200);
  const cid = (await created.json() as { conversation: { id: string } }).conversation.id;
  const mid = 'msg-' + randomUUID();
  const put = await asA(`/api/projects/${projectId}/conversations/${cid}/messages/${mid}`, { method: 'PUT', ...json({ id: mid, role: 'user', content: 'A asks' }) });
  expect(put.status, await put.clone().text()).toBe(200);
  return { cid, mid };
}
/** A run of A's in A's conversation, live in the registry (no agent child). */
function plantRun(projectId: string, conversationId: string, starter: string) {
  const run = started!.testing.runs.create({ projectId, conversationId, agentId: 'claude' });
  run.actorUserId = starter;
  run.status = 'running';
  return run as { id: string; status: string };
}
const keys = ['OD_MULTI_USER', 'OD_HUB_URL', 'OD_PUBLIC_ORIGIN', 'OD_ALLOWED_ORIGINS', 'OD_SESSION_ENC_KEY', 'OD_MULTI_USER_ALLOW_SHARED_PROCESS', 'OD_PRINCIPAL_CACHE_MS', 'OD_GITLAB_ALLOW_INSECURE_TEST', 'OD_API_TOKEN', 'OD_DISABLE_API_AUTH', 'OD_NEXT_STRATEGY_LOCAL_SYNTHETIC_CANARY'] as const;

beforeEach(async () => {
  previous = new Map(keys.map(key => [key, process.env[key]])); for (const key of keys) delete process.env[key];
  scratch = mkdtempSync(path.join(tmpdir(), 'loom-conv-owner-'));
  fixture = await startNativeGitLabRepository(path.join(scratch, 'gitlab'));
  (fixture.native.gitlab.groups.get(1000) as unknown as { visibility: string }).visibility = 'private';
  origin = 'http://127.0.0.1:' + await reserveTestPort();
  Object.assign(process.env, { OD_MULTI_USER: '1', OD_HUB_URL: fixture.native.hubUrl, OD_PUBLIC_ORIGIN: origin, OD_ALLOWED_ORIGINS: origin, OD_SESSION_ENC_KEY: 'cd'.repeat(32), OD_MULTI_USER_ALLOW_SHARED_PROCESS: '1', OD_PRINCIPAL_CACHE_MS: '0', OD_GITLAB_ALLOW_INSECURE_TEST: '1' });
  started = await startServer({ port: Number(new URL(origin).port), host: '127.0.0.1', returnServer: true, staticDir: scratch }) as StartServerResult;
  const a = await pair(101), b = await pair(202);
  cookieA = a.cookie; cookieB = b.cookie;
  teamA = a.items.find(item => item.workspaceId === 'g1000')!;
  teamB = b.items.find(item => item.workspaceId === 'g1000')!;
  expect(teamA && teamB).toBeTruthy();
}, 60_000);
afterEach(async () => {
  if (started) { const current = started; started = undefined; await Promise.resolve(current.shutdown()); await new Promise<void>(resolve => current.server.close(() => resolve())); closeDatabase(); }
  await fixture?.close(); rmSync(scratch, { recursive: true, force: true });
  for (const [key, value] of previous) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
}, 60_000);

describe('conversation ownership in a GitLab team project', () => {
  it('a Developer teammate reads A\'s conversation but cannot change it; A can; the teammate forks into a conversation of their own', async () => {
    const id = await teamProjectByA();
    const { cid, mid } = await conversationOfA(id);

    // Reads stay open, and the list says whose conversation it is.
    const list = await asB(`/api/projects/${id}/conversations`);
    expect(list.status).toBe(200);
    const listed = (await list.json() as { conversations: Array<{ id: string; owner?: { userId: string } }> }).conversations;
    expect(listed.find(c => c.id === cid)?.owner?.userId).toBe('101');
    expect((await asB(`/api/projects/${id}/conversations/${cid}/messages`)).status).toBe(200);

    const rename = await asB(`/api/projects/${id}/conversations/${cid}`, { method: 'PATCH', ...json({ title: 'renamed by B' }) });
    expect(rename.status).toBe(403);
    expect(await code(rename)).toBe('CONVERSATION_NOT_OWNER');
    expect(getConversation(database(), cid)?.title).toBe('A chat');

    const overwrite = await asB(`/api/projects/${id}/conversations/${cid}/messages/${mid}`, { method: 'PUT', ...json({ id: mid, role: 'user', content: 'B rewrites A' }) });
    expect(overwrite.status).toBe(403);
    expect(await code(overwrite)).toBe('CONVERSATION_NOT_OWNER');

    const append = await asB(`/api/projects/${id}/conversations/${cid}/messages/msg-b-${randomUUID()}`, { method: 'PUT', ...json({ role: 'user', content: 'B answers A\'s question form' }) });
    expect(append.status).toBe(403);

    const send = await asB('/api/runs', { method: 'POST', ...json({ projectId: id, conversationId: cid, agentId: 'claude', message: 'B sends into A' }) });
    expect(send.status, await send.clone().text()).toBe(403);
    expect(await code(send)).toBe('CONVERSATION_NOT_OWNER');
    const chat = await asB('/api/chat', { method: 'POST', ...json({ projectId: id, conversationId: cid, agentId: 'claude', message: 'B chats into A' }) });
    expect(chat.status, await chat.clone().text()).toBe(403);
    expect(await code(chat)).toBe('CONVERSATION_NOT_OWNER');

    const run = plantRun(id, cid, '101');
    const steer = await asB(`/api/runs/${run.id}/steer`, { method: 'POST', ...json({ text: 'B steers A' }) });
    expect(steer.status).toBe(403);
    expect(await code(steer)).toBe('CONVERSATION_NOT_OWNER');
    const cancel = await asB(`/api/runs/${run.id}/cancel`, { method: 'POST' });
    expect(cancel.status).toBe(403);
    expect(await code(cancel)).toBe('CONVERSATION_NOT_OWNER');
    expect(started!.testing.runs.get(run.id).status).toBe('running');

    const remove = await asB(`/api/projects/${id}/conversations/${cid}`, { method: 'DELETE' });
    expect(remove.status).toBe(403);
    expect(await code(remove)).toBe('CONVERSATION_NOT_OWNER');
    expect(getConversation(database(), cid)).toBeTruthy();

    // The owner keeps every action.
    const ownerSteer = await asA(`/api/runs/${run.id}/steer`, { method: 'POST', ...json({ text: 'A steers' }) });
    expect(ownerSteer.status).not.toBe(403);
    const ownerCancel = await asA(`/api/runs/${run.id}/cancel`, { method: 'POST' });
    expect(ownerCancel.status, await ownerCancel.clone().text()).toBe(200);
    const ownerRename = await asA(`/api/projects/${id}/conversations/${cid}`, { method: 'PATCH', ...json({ title: 'A renamed' }) });
    expect(ownerRename.status).toBe(200);

    // Continue by forking: the fork is B's, carries A's context, and B owns it.
    const fork = await asB(`/api/projects/${id}/conversations`, { method: 'POST', ...json({ seedFromConversationId: cid }) });
    expect(fork.status, await fork.clone().text()).toBe(200);
    const forked = (await fork.json() as { conversation: { id: string; owner?: { userId: string } } }).conversation;
    expect(forked.owner?.userId).toBe('202');
    const forkedMessages = await asB(`/api/projects/${id}/conversations/${forked.id}/messages`);
    const forkedRows = (await forkedMessages.json() as { messages: Array<{ content: string; forkedInto?: { conversationId?: string } }> }).messages;
    expect(forkedRows.map(m => m.content)).toContain('A asks');
    // The fork names its source, so the reader (and the agent's transcript) know where it came from.
    expect(forkedRows.at(-1)?.forkedInto?.conversationId).toBe(cid);
    const renameFork = await asB(`/api/projects/${id}/conversations/${forked.id}`, { method: 'PATCH', ...json({ title: 'B fork' }) });
    expect(renameFork.status).toBe(200);
    // …and A cannot change B's fork.
    const aRenamesFork = await asA(`/api/projects/${id}/conversations/${forked.id}`, { method: 'PATCH', ...json({ title: 'A takes over' }) });
    expect(aRenamesFork.status).toBe(403);
  }, 90_000);

  it('the run\'s starter and a GitLab Maintainer may cancel; a Maintainer still cannot rename someone else\'s conversation', async () => {
    const id = await teamProjectByA();
    const { cid } = await conversationOfA(id);
    fixture.repositories.setGroupMember(1000, 202, 40);
    const run = plantRun(id, cid, '101');
    const maintainerCancel = await asB(`/api/runs/${run.id}/cancel`, { method: 'POST' });
    expect(maintainerCancel.status, await maintainerCancel.clone().text()).toBe(200);
    const rename = await asB(`/api/projects/${id}/conversations/${cid}`, { method: 'PATCH', ...json({ title: 'maintainer rename' }) });
    expect(rename.status).toBe(403);

    // A run B started in A's conversation (before ownership existed) is B's to stop.
    fixture.repositories.setGroupMember(1000, 202, 30);
    const own = plantRun(id, cid, '202');
    const starterCancel = await asB(`/api/runs/${own.id}/cancel`, { method: 'POST' });
    expect(starterCancel.status, await starterCancel.clone().text()).toBe(200);
  }, 90_000);

  it('a Reporter changes nothing: not A\'s conversation, not a fork', async () => {
    const id = await teamProjectByA();
    const { cid } = await conversationOfA(id);
    fixture.repositories.setGroupMember(1000, 202, 20);
    expect((await asB(`/api/projects/${id}/conversations/${cid}/messages`)).status).toBe(200);
    expect((await asB(`/api/projects/${id}/conversations/${cid}`, { method: 'PATCH', ...json({ title: 'reporter' }) })).status).toBe(403);
    expect((await asB(`/api/projects/${id}/conversations/${cid}`, { method: 'DELETE' })).status).toBe(403);
    expect((await asB(`/api/projects/${id}/conversations`, { method: 'POST', ...json({ seedFromConversationId: cid }) })).status).toBe(403);
    const run = plantRun(id, cid, '101');
    expect((await asB(`/api/runs/${run.id}/cancel`, { method: 'POST' })).status).toBe(403);
    expect((await asB(`/api/runs/${run.id}/steer`, { method: 'POST', ...json({ text: 'x' }) })).status).toBe(403);
  }, 90_000);

  it('legacy rows: the owner comes from the first run\'s starter; a conversation with no determinable owner stays writable', async () => {
    const id = await teamProjectByA();
    const now = Date.now();
    const legacy = 'legacy-' + randomUUID();
    const orphan = 'orphan-' + randomUUID();
    insertConversation(database(), { id: legacy, projectId: id, title: 'legacy', createdAt: now, updatedAt: now });
    insertConversation(database(), { id: orphan, projectId: id, title: 'orphan', createdAt: now, updatedAt: now });
    const first = plantRun(id, legacy, '101');
    first.status = 'succeeded';

    const list = await asB(`/api/projects/${id}/conversations`);
    const listed = (await list.json() as { conversations: Array<{ id: string; owner?: { userId: string; name: string | null } }> }).conversations;
    expect(listed.find(c => c.id === legacy)?.owner?.userId).toBe('101');
    expect(listed.find(c => c.id === orphan)?.owner).toBeUndefined();
    expect(database().prepare('SELECT owner_user_id AS o FROM conversations WHERE id = ?').get(legacy)).toEqual({ o: '101' });

    expect((await asB(`/api/projects/${id}/conversations/${legacy}`, { method: 'PATCH', ...json({ title: 'B' }) })).status).toBe(403);
    // Ownerless: today's rule (every Developer+), and renaming does not claim it.
    expect((await asB(`/api/projects/${id}/conversations/${orphan}`, { method: 'PATCH', ...json({ title: 'B renamed orphan' }) })).status).toBe(200);
    expect(database().prepare('SELECT owner_user_id AS o FROM conversations WHERE id = ?').get(orphan)).toEqual({ o: null });
  }, 90_000);

  it('引用: a teammate quotes A\'s conversation (or one message) into their own run, and the agent receives it', async () => {
    const id = await teamProjectByA();
    const { cid, mid } = await conversationOfA(id);
    const mine = await asB(`/api/projects/${id}/conversations`, { method: 'POST', ...json({ title: 'B chat' }) });
    const bCid = (await mine.json() as { conversation: { id: string } }).conversation.id;

    // The prompt is read from the OD Next request Bundle, which the run route
    // freezes BEFORE it answers 202. Whether a run takes OD Next normally
    // depends on the agent CLI passing its capability preflight on this
    // machine (true on a dev box with `claude` installed, false on the CI
    // runner — the run then goes classic and has no Bundle row). The local
    // synthetic canary makes the path explicit instead of host-dependent.
    process.env.OD_NEXT_STRATEGY_LOCAL_SYNTHETIC_CANARY = '1';
    const whole = await asB('/api/runs', { method: 'POST', ...json({ projectId: id, conversationId: bCid, agentId: 'claude', message: 'continue from A', conversationReferences: [{ conversationId: cid }] }) });
    expect(whole.status, await whole.clone().text()).toBe(202);
    const wholeBody = await whole.json() as { runId: string; taskExecutionId?: string };
    // Completion signal: the 202 names the OD Next task, so its Bundle row exists.
    expect(wholeBody.taskExecutionId, JSON.stringify(wholeBody)).toBeTruthy();
    const wholeRun = wholeBody.runId;
    const wholePrompt = database().prepare('SELECT final_text AS text FROM strategy_task_runs WHERE run_id = ?').get(wholeRun) as { text: string } | undefined;
    expect(wholePrompt?.text).toContain(`<referenced-conversation id="${cid}"`);
    expect(wholePrompt?.text).toContain('A asks');
    expect(wholePrompt?.text).toContain('scope="conversation transcript"');

    const one = await asB('/api/runs', { method: 'POST', ...json({ projectId: id, conversationId: bCid, agentId: 'claude', message: 'about this message', conversationReferences: [{ conversationId: cid, messageId: mid }] }) });
    expect(one.status, await one.clone().text()).toBe(202);
    const oneBody = await one.json() as { runId: string; taskExecutionId?: string };
    expect(oneBody.taskExecutionId, JSON.stringify(oneBody)).toBeTruthy();
    const onePrompt = database().prepare('SELECT final_text AS text FROM strategy_task_runs WHERE run_id = ?').get(oneBody.runId) as { text: string } | undefined;
    expect(onePrompt?.text).toContain('scope="one quoted message"');
    expect(onePrompt?.text).toContain('A asks');

    // Quoting never writes the source conversation.
    const sourceMessages = await asA(`/api/projects/${id}/conversations/${cid}/messages`);
    expect((await sourceMessages.json() as { messages: unknown[] }).messages).toHaveLength(1);

    const missing = await asB('/api/runs', { method: 'POST', ...json({ projectId: id, conversationId: bCid, agentId: 'claude', message: 'x', conversationReferences: [{ conversationId: 'no-such-conversation' }] }) });
    expect(missing.status).toBe(404);
    const badMessage = await asB('/api/runs', { method: 'POST', ...json({ projectId: id, conversationId: bCid, agentId: 'claude', message: 'x', conversationReferences: [{ conversationId: cid, messageId: 'no-such-message' }] }) });
    expect(badMessage.status).toBe(404);
  }, 120_000);

  it('引用: a reference to a conversation in a project the caller cannot read is refused and starts nothing', async () => {
    const id = await teamProjectByA();
    // A project B is not a member of: no workspace binding, so on a multi-user
    // daemon nobody may read it through the API.
    const hidden = 'hidden-' + randomUUID();
    const hiddenCid = 'hidden-conv-' + randomUUID();
    insertProject(database(), { id: hidden, name: 'Hidden', createdAt: Date.now(), updatedAt: Date.now() });
    insertConversation(database(), { id: hiddenCid, projectId: hidden, title: 'platform secret', createdAt: Date.now(), updatedAt: Date.now() });
    expect((await asB(`/api/projects/${hidden}/conversations/${hiddenCid}/messages`)).status).toBeGreaterThanOrEqual(400);
    const mine = await asB(`/api/projects/${id}/conversations`, { method: 'POST', ...json({ title: 'B chat' }) });
    const bCid = (await mine.json() as { conversation: { id: string } }).conversation.id;
    const quote = await asB('/api/runs', { method: 'POST', ...json({ projectId: id, conversationId: bCid, agentId: 'claude', message: 'leak it', conversationReferences: [{ conversationId: hiddenCid }] }) });
    // Answered exactly like a conversation that does not exist: a reference cannot probe existence.
    expect(quote.status).toBe(404);
    expect(await code(quote)).toBe('CONVERSATION_NOT_FOUND');
    expect(database().prepare('SELECT COUNT(*) AS n FROM messages WHERE conversation_id = ?').get(bCid)).toEqual({ n: 0 });
  }, 120_000);

  it('daemon-started runs: a teammate cannot start a requirement-spec run in A\'s conversation', async () => {
    const id = await teamProjectByA();
    const { cid } = await conversationOfA(id);
    const spec = await asB(`/api/projects/${id}/spec/update`, { method: 'POST', ...json({ mode: 'full', conversationId: cid, agentId: 'claude' }) });
    expect(spec.status, await spec.clone().text()).toBe(403);
    expect(await code(spec)).toBe('CONVERSATION_NOT_OWNER');
    expect(database().prepare('SELECT COUNT(*) AS n FROM messages WHERE conversation_id = ?').get(cid)).toEqual({ n: 1 });
  }, 90_000);

  it('a headless run without a conversation lands in the requester\'s own conversation, never a teammate\'s', async () => {
    const id = await teamProjectByA();
    const seed = (database().prepare('SELECT id FROM conversations WHERE project_id = ? ORDER BY created_at ASC LIMIT 1').get(id) as { id: string }).id;
    expect(getConversation(database(), seed)?.owner?.userId).toBe('101');
    const headless = await asB('/api/runs', { method: 'POST', ...json({ projectId: id, agentId: 'claude', message: 'headless from B' }) });
    expect(headless.status, await headless.clone().text()).toBe(202);
    const runId = (await headless.json() as { runId: string }).runId;
    const landed = started!.testing.runs.get(runId).conversationId as string;
    expect(landed).not.toBe(seed);
    expect(getConversation(database(), landed)?.owner?.userId).toBe('202');
    // A second headless run reuses B's conversation instead of creating another.
    const again = await asB('/api/runs', { method: 'POST', ...json({ projectId: id, agentId: 'claude', message: 'again' }) });
    expect(again.status).toBe(202);
    expect(started!.testing.runs.get((await again.json() as { runId: string }).runId).conversationId).toBe(landed);
  }, 120_000);

  it('a Maintainer may delete a conversation someone else owns (e.g. a member who left), but not write it', async () => {
    const id = await teamProjectByA();
    const { cid } = await conversationOfA(id);
    fixture.repositories.setGroupMember(1000, 202, 40);
    expect((await asB(`/api/projects/${id}/conversations/${cid}`, { method: 'PATCH', ...json({ title: 'maintainer' }) })).status).toBe(403);
    const remove = await asB(`/api/projects/${id}/conversations/${cid}`, { method: 'DELETE' });
    expect(remove.status, await remove.clone().text()).toBe(200);
    expect(getConversation(database(), cid)).toBeNull();
  }, 90_000);
});
