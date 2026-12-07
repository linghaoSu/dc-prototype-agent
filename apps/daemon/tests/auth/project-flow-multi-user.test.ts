import { randomUUID, createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProjectFlowResponse, ProjectFlowSyncResponse, RequirementsListResponse, SpecSnapshotRef } from '@open-design/contracts';
import { startServer, type StartServerResult } from '../../src/server.js';
import * as snapshots from '../../src/services/spec-snapshots.js';
import * as runServices from '../../src/runtimes/runs.js';
import * as viewerServices from '../../src/services/project-flow-viewer.js';
import { PROJECT_FLOW_TOOL_ENDPOINTS } from '../../src/tool-tokens.js';
import { CONTROL_A, CONTROL_B, personalRowFor, startFakeHub, type FakeHub } from '../helpers/fake-auth-hub.js';
import { reserveTestPort } from '../helpers/test-port.js';

const root = process.env.OD_DATA_DIR!, staticDir = path.join(root, 'flow-http-static');
let previous: Map<string, string | undefined>, hub: FakeHub, started: StartServerResult | undefined, origin: string, projectId: string;
let cookieA: string, cookieB: string;
let captures: SpecSnapshotRef[], revoked: string[], captureHook: ((url: string, ref: SpecSnapshotRef) => Promise<Buffer>) | null;
let runs: ReturnType<typeof runServices.createChatRunService>;
const fakePng = (ref: SpecSnapshotRef) => Buffer.concat([Buffer.from('89504e470d0a1a0a0000000d4948445200000500000003c0', 'hex'), Buffer.from(JSON.stringify(ref))]);
const deferred = () => { let resolve!: () => void; const promise = new Promise<void>(r => { resolve = r; }); return { promise, resolve }; };
const headers = (auth = cookieA) => ({ origin, ...(auth ? auth.startsWith('od_session=') ? { cookie: auth } : { authorization: 'Bearer ' + auth } : {}) });
const request = (method: string, route: string, auth = cookieA, body?: unknown) => fetch(origin + route, { method, headers: { ...headers(auth), ...(body === undefined ? {} : { 'content-type': 'application/json' }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
const endpoint = () => '/api/projects/' + projectId;
async function status(auth = cookieA) { const response = await request('GET', endpoint() + '/flow', auth); expect(response.status, await response.clone().text()).toBe(200); return await response.json() as ProjectFlowResponse; }
async function put(name: string, content: string) { const response = await request('POST', endpoint() + '/files', cookieA, { name, content }); expect(response.status, await response.clone().text()).toBe(200); }
async function pair(user: 'user-a' | 'user-b') {
  hub.authorizeUserId = user;
  const beginning = await request('POST', '/api/auth/device', '', {}); expect(beginning.status).toBe(200);
  const login = await beginning.json() as { loginId: string };
  const paired = await request('POST', '/api/auth/device/token', '', { loginId: login.loginId }); expect(paired.status).toBe(200);
  return 'od_session=' + (await paired.json() as { session: { cookieValue: string } }).session.cookieValue;
}
async function boot() { started = await startServer({ port: Number(new URL(origin).port), host: '127.0.0.1', returnServer: true, staticDir }) as StartServerResult; }
async function stop() { if (started) { await Promise.resolve(started.shutdown()); await new Promise<void>(resolve => started!.server.close(() => resolve())); started = undefined; } }

beforeEach(async () => {
  previous = new Map(keys.map(key => [key, process.env[key]])); for (const key of keys) delete process.env[key];
  captures = []; revoked = []; captureHook = null; hub = await startFakeHub();
  origin = 'http://127.0.0.1:' + await reserveTestPort();
  Object.assign(process.env, { OD_MULTI_USER: '1', OD_HUB_URL: hub.url, OD_PUBLIC_ORIGIN: origin, OD_ALLOWED_ORIGINS: origin, OD_SESSION_ENC_KEY: 'ab'.repeat(32), OD_MULTI_USER_ALLOW_SHARED_PROCESS: '1', OD_PRINCIPAL_CACHE_MS: '60000', CLAUDE_BIN: path.join(root, 'no-such-claude') });
  mkdirSync(staticDir, { recursive: true }); writeFileSync(path.join(staticDir, 'index.html'), '<p>Flow integration</p>');
  const factory = snapshots.createSpecSnapshotService;
  vi.spyOn(snapshots, 'createSpecSnapshotService').mockImplementation(deps => factory({ ...deps,
    previewScopes: { mint: (id, workspace, options) => deps.previewScopes.mint(id, workspace, options), revoke: scope => { revoked.push(scope); deps.previewScopes.revoke(scope); } },
    capture: async (url, ref) => { captures.push(ref); return captureHook ? captureHook(url, ref) : fakePng(ref); },
  }));
  const runFactory = runServices.createChatRunService;
  vi.spyOn(runServices, 'createChatRunService').mockImplementation(options => { runs = runFactory(options); return runs; });
  await boot(); cookieA = await pair('user-a'); cookieB = await pair('user-b'); projectId = 'flow-http-' + randomUUID();
  expect((await request('POST', '/api/projects', cookieA, { id: projectId, name: 'Native Flow' })).status).toBe(200);
  await put('pages/main.html', '<!doctype html><title>Main</title><link rel="stylesheet" href="../assets/theme.css"><a href="next.html">Next</a><section data-od-state="drawer">Drawer</section>');
  await put('pages/next.html', '<!doctype html><title>Next</title><a href="main.html">Back</a>');
  await put('assets/theme.css', 'body{color:red}');
});
afterEach(async () => { await stop(); vi.restoreAllMocks(); await hub.close(); rmSync(staticDir, { recursive: true, force: true }); for (const [key, value] of previous) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } });

const keys = ['OD_MULTI_USER', 'OD_HUB_URL', 'OD_HUB_CONTROL_KEY', 'OD_PUBLIC_ORIGIN', 'OD_ALLOWED_ORIGINS', 'OD_SESSION_ENC_KEY', 'OD_MULTI_USER_ALLOW_SHARED_PROCESS', 'OD_PRINCIPAL_CACHE_MS', 'OD_API_TOKEN', 'OD_DISABLE_API_AUTH', 'CLAUDE_BIN'] as const;

describe('Feishu intake through the actual multi-user daemon', () => {
  it('saves and acknowledges the project writer’s message and refuses the other signed-in sender', async () => {
    const intakeProjectId = 'intake-http-' + randomUUID();
    const intakeProject = '/api/projects/' + intakeProjectId;
    const created = await request('POST', '/api/projects', cookieB, { id: intakeProjectId, name: 'Orders' });
    expect(created.status, await created.clone().text()).toBe(200);
    const chatId = 'oc_intake_' + randomUUID();
    const configured = await request('PUT', intakeProject + '/feishu-bot', cookieB, {
      enabled: true, chatId, enableBotChatCommand: true,
    });
    expect(configured.status, await configured.clone().text()).toBe(200);
    const accepted = '1'.repeat(64);
    const denied = '2'.repeat(64);
    const sentAt = Date.now() + 1;
    hub.feishuIntake.set(denied, { hubUserId: 'user-a', chatId, sentAt, text: '添加其他内容' });
    hub.feishuIntake.set(accepted, { hubUserId: 'user-b', chatId, sentAt, text: '增加订单导出' });
    // The sweep visits user-a before user-b. Bob's acknowledgement completes after Alice's write check.
    await vi.waitFor(() => expect(hub.feishuIntake.has(accepted)).toBe(false), { timeout: 50_000, interval: 250 });

    const response = await request('GET', intakeProject + '/requirements', cookieB);
    expect(response.status, await response.clone().text()).toBe(200);
    const { requirements } = await response.json() as RequirementsListResponse;
    expect(requirements.find((row) => row.id === 'feishu-' + accepted.slice(0, 32))).toMatchObject({
      title: '增加订单导出', status: 'draft',
      draftSections: [{ title: { zh: '飞书群消息', en: 'Feishu group message' }, body: { zh: '增加订单导出', en: '增加订单导出' } }],
    });
    expect(requirements.some((row) => row.id === 'feishu-' + denied.slice(0, 32))).toBe(false);
    expect(hub.feishuIntake.has(denied)).toBe(true);
  }, 65_000);
});

describe('Flow through the actual multi-user daemon composition', () => {
  it('returns the sandbox reader only for the authorized current Flow revision, without private image URLs or capture writes', async () => {
    const current = await status(), route = endpoint() + '/flow/viewer?expectedRevision=' + current.revision + '&locale=zh-CN';
    const own = await request('GET', route); expect(own.status, await own.clone().text()).toBe(200);
    expect(own.headers.get('cache-control')).toBe('private, no-store');
    const viewer = await own.json() as { revision: string; channel: string; html: string };
    expect(viewer.revision).toBe(current.revision); expect(viewer.channel).toMatch(/^[A-Za-z0-9_-]{32}$/);
    expect(viewer.html).toContain('Archify.focus ='); expect(viewer.html).toContain("connect-src 'none'");
    expect(viewer.html).not.toContain('/api/projects/'); expect(captures).toEqual([]);
    expect(existsSync(path.join(root, 'projects', projectId, 'od-flow'))).toBe(false);
    expect((await request('GET', route, cookieB)).status).toBe(403);
    expect((await request('GET', endpoint() + '/flow/viewer?expectedRevision=' + '0'.repeat(64))).status).toBe(409);
    expect((await request('GET', endpoint() + '/flow/viewer?expectedRevision=wrong')).status).toBe(400);
    expect((await request('GET', route + '&locale=wrong;script')).status).toBe(400);
    expect((await request('GET', route + '&presentation=original')).status).toBe(200);
    for (const query of ['presentation=unknown', 'presentation=business&presentation=original']) {
      expect((await request('GET', route + '&' + query)).status).toBe(400);
    }
    const entered = deferred(), release = deferred(), render = viewerServices.renderProjectFlowViewer;
    vi.spyOn(viewerServices, 'renderProjectFlowViewer').mockImplementation(async (...args) => { entered.resolve(); await release.promise; return render(...args); });
    const pending = request('GET', route); await entered.promise;
    hub.directories.set('user-a', []); release.resolve();
    expect((await pending).status).toBe(403);
  });
  it('scans read-only, persists layout CAS, records manual navigation and invalidates only dependent states', async () => {
    const initial = await status(), id = initial.nodes.find(node => node.file === 'pages/main.html' && node.state === null)!.id;
    expect(initial.nodes).toHaveLength(3); expect(initial.edges).toHaveLength(2); expect(captures).toHaveLength(0); expect(existsSync(path.join(root, 'projects', projectId, 'od-flow'))).toBe(false);
    const layout = await request('PUT', endpoint() + '/flow/layout', cookieA, { expectedRevision: 0, positions: { [id]: { x: 30, y: -20 } } }); expect(layout.status).toBe(200);
    expect((await request('PUT', endpoint() + '/flow/layout', cookieA, { expectedRevision: 0, positions: {} })).status).toBe(409);
    const synced = await request('POST', endpoint() + '/flow/sync', cookieA, {}); expect(synced.status, await synced.clone().text()).toBe(200); expect((await synced.json() as ProjectFlowSyncResponse).captured).toHaveLength(3);
    await put('assets/theme.css', 'body{color:blue}'); const stale = await status(); expect(stale.nodes.filter(node => node.file === 'pages/main.html').every(node => node.capture.status === 'stale')).toBe(true); expect(stale.nodes.find(node => node.file === 'pages/next.html')!.capture.status).toBe('fresh');
    const before = captures.length, fresh = await request('POST', endpoint() + '/flow/sync', cookieA, { expectedRevision: stale.revision }); expect(fresh.status).toBe(200); expect(captures.length - before).toBe(2);
    const current = await status(); expect(current.layout).toEqual({ revision: 1, positions: { [id]: { x: 30, y: -20 } } });
    const edge = { from: current.nodes[0], to: null, externalUrl: 'https://example.test/help?section=canvas', label: 'Help', provenance: 'manual' };
    expect((await request('POST', endpoint() + '/flow/edges', cookieA, edge)).status).toBe(200);
    expect((await status()).edges.some(item => item.externalUrl === edge.externalUrl && item.provenance === 'manual')).toBe(true);
    expect((await request('POST', endpoint() + '/flow/edges', cookieA, { ...edge, externalUrl: 'https://example.test/?access_token=private' })).status).toBe(400);
    await stop(); await boot(); expect((await status()).nodes.every(node => node.capture.status === 'fresh')).toBe(true); expect((await status()).layout.positions[id]).toEqual({ x: 30, y: -20 });
  });
  it('serves sealed private PNGs, rejects another user and closes raw/tool/preview access to the reserved tree', async () => {
    const response = await request('POST', endpoint() + '/flow/sync', cookieA, {}); expect(response.status).toBe(200); const flow = await response.json() as ProjectFlowSyncResponse;
    const image = flow.nodes[0]!.capture.imageUrl!, own = await request('GET', image); expect(own.status).toBe(200); expect(own.headers.get('cache-control')).toBe('private, no-store'); expect(own.headers.get('content-type')).toContain('image/png');
    expect((await request('GET', image, cookieB)).status).toBe(403); expect((await request('GET', endpoint() + '/flow', cookieB)).status).toBe(403);
    const listed = await request('GET', endpoint() + '/files'); expect(await listed.text()).not.toContain('od-flow');
    const filename = image.split('/').at(-1)!;
    for (const rel of ['od-flow/flow.json', 'od-flow/images/' + filename]) {
      expect((await request('GET', endpoint() + '/raw/' + rel)).status).not.toBe(200);
      expect((await request('GET', endpoint() + '/preview/' + rel)).status).not.toBe(200);
      expect((await request('POST', endpoint() + '/files', cookieA, { name: rel, content: 'caller bytes', flowInternalAccess: true })).status).toBe(404);
    }
    const grant = started!.testing.toolTokenRegistry.mint({ runId: 'nonexistent-run', projectId });
    expect((await request('GET', endpoint() + '/flow', grant.token)).status).toBe(403);
    const wrong = started!.testing.toolTokenRegistry.mint({ runId: 'nonexistent-run', projectId: 'another-project' }); expect((await request('GET', endpoint() + '/flow', wrong.token)).status).toBe(403);
    const metadata = readFileSync(path.join(root, 'projects', projectId, 'od-flow/flow.json'), 'utf8'); for (const secret of [origin, hub.url, cookieA, CONTROL_B, ...revoked]) expect(metadata).not.toContain(secret);
  });
  it('requires fresh membership on warm GET and image access and maps directory outage to 503', async () => {
    const captured = await request('POST', endpoint() + '/flow/sync', cookieA, {}), flow = await captured.json() as ProjectFlowSyncResponse, image = flow.nodes[0]!.capture.imageUrl!;
    const bytes = readFileSync(path.join(root, 'projects', projectId, 'od-flow/flow.json'));
    hub.directories.set('user-a', null);
    for (const route of [endpoint() + '/flow', image]) { const response = await request('GET', route); expect(response.status).toBe(503); expect((await response.json() as { error: { code: string } }).error.code).toBe('HUB_UNAVAILABLE'); }
    hub.directories.set('user-a', []); expect((await request('GET', endpoint() + '/flow')).status).toBe(403); expect((await request('POST', endpoint() + '/flow/sync', cookieA, {})).status).toBe(403);
    expect(readFileSync(path.join(root, 'projects', projectId, 'od-flow/flow.json'))).toEqual(bytes);
    hub.directories.set('user-a', [personalRowFor('user-a')]); expect((await status()).nodes.every(node => node.capture.status === 'fresh')).toBe(true);
  });
  it('revocation during capture returns 403, revokes the preview scope and publishes no files', async () => {
    const entered = deferred(), release = deferred(); captureHook = async (_url, ref) => { entered.resolve(); await release.promise; return fakePng(ref); };
    const id = (await status()).nodes[0]!.id, pending = request('POST', endpoint() + '/flow/sync', cookieA, { ids: [id] });
    await entered.promise; hub.directories.set('user-a', []); release.resolve(); expect((await pending).status).toBe(403); expect(revoked).toHaveLength(1);
    expect(existsSync(path.join(root, 'projects', projectId, 'od-flow/flow.json'))).toBe(false);
  });
  it('an actual HTTP-created Run tool grant resolves its original actor without caller workspace or identity fields', async () => {
    // user-a has Claude connected (an own key), so the agent gate admits the
    // chat; CLAUDE_BIN points nowhere, so the Run ends at start-up.
    hub.settings.set('user-a', { revision: 0, settings: {}, secrets: [{ name: 'ANTHROPIC_API_KEY', tail: 'test' }] });
    hub.secrets.set('user-a', { ANTHROPIC_API_KEY: 'sk-ant-flow-test' });
    const chat = await request('POST', '/api/chat', cookieA, { projectId, agentId: 'claude', message: 'Render native Flow' }); expect(chat.status, await chat.clone().text()).toBe(200); await chat.text();
    const run = runs.list({ projectId })[0]!; expect(run.agentId).toBe('claude'); expect(run.actor?.hubUserId).toBe('user-a');
    const grant = started!.testing.toolTokenRegistry.mint({ runId: run.id, projectId });
    for (const route of PROJECT_FLOW_TOOL_ENDPOINTS) expect(grant.allowedEndpoints).toContain(route);
    expect((await request('GET', endpoint() + '/flow', grant.token)).status).toBe(200);
    const synced = await request('POST', endpoint() + '/flow/sync', grant.token, { actor: { hubUserId: 'user-b' } }); expect(synced.status).toBe(200); const flow = await synced.json() as ProjectFlowSyncResponse;
    expect((await request('GET', flow.nodes[0]!.capture.imageUrl!, grant.token)).status).toBe(200); expect((await request('GET', flow.nodes[0]!.capture.imageUrl!, cookieB)).status).toBe(403);
  });
  it('captures a real browser PNG for the exact named state and viewport and survives restart without implicit capture', async () => {
    await stop(); vi.restoreAllMocks(); await boot();
    await put('pages/main.html', '<!doctype html><title>State</title><style>body{margin:0;background:#123456}h1{color:white;padding:30px}</style><h1 id="state">Default</h1><script>const state=new URLSearchParams(location.search).get("od-state");if(state === "drawer"){document.body.style.background="#bc6400";document.querySelector("h1").textContent="Drawer state"}</script>');
    await put('docs/spec.html', '<figure data-od-snapshot="mobile" data-src="../pages/main.html" data-state="drawer" data-viewport="390x844"></figure>');
    const before = await status(), node = before.nodes.find(item => item.state === 'drawer' && item.viewport.width === 390)!;
    const result = await request('POST', endpoint() + '/flow/sync', cookieA, { ids: [node.id] }); expect(result.status, await result.clone().text()).toBe(200); const flow = await result.json() as ProjectFlowSyncResponse;
    const image = flow.nodes.find(item => item.id === node.id)!.capture.imageUrl!, response = await request('GET', image), png = Buffer.from(await response.arrayBuffer());
    expect(response.status).toBe(200); expect(png.subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a'); expect(png.readUInt32BE(16)).toBe(780); expect(png.readUInt32BE(20)).toBe(1688);
    const evidence = path.resolve('../../.tmp/selfhost-rebase/flow-http-real-png'); mkdirSync(evidence, { recursive: true }); writeFileSync(path.join(evidence, 'drawer-390x844.png'), png); writeFileSync(path.join(evidence, 'witness.json'), JSON.stringify({ nodeId: node.id, viewport: node.viewport, bytes: png.length, sha256: createHash('sha256').update(png).digest('hex'), realBrowser: true, captureOverride: false }));
    expect(readdirSync(path.join(root, 'browser-sessions'))).toEqual([]);
    await stop(); await boot(); expect((await status()).nodes.find(item => item.id === node.id)!.capture.status).toBe('fresh'); expect((await request('GET', image)).status).toBe(200);
  });
});
