// H3 follow-up — design-system pages shown in sandboxed frames (template
// picker, chip card, H2 component card) and opened in a new tab load their
// stylesheets WITHOUT the session cookie: a sandboxed frame has an opaque
// origin, and relative subresources never carry app headers. On a multi-user
// daemon the authenticated `/static/` route therefore answered the HTML and
// refused every `<link>`/`<img>` with PRINCIPAL_REQUIRED (bare, unstyled page).
//
// Same answer as project previews (B1/B2): the authenticated listing routes
// hand out a bearer *scope path*, `/api/design-systems/:id/preview/<scope>/…`,
// minted for the requesting holder; the served HTML's `<base>` points inside
// that scope so every relative asset rides the same capability. `/static/`
// stays authenticated — a design system may be team-private.

import { request as httpRequest, type Server } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { startServer, type StartServerResult } from '../../src/server.js';
import { CONTROL_A, personalRowFor, startFakeHub, type FakeHub } from '../helpers/fake-auth-hub.js';
import { createUserPrincipal, identityKeyForControlKey } from '../../src/auth/principal.js';
import { reserveTestPort } from '../helpers/test-port.js';

const API_TOKEN = 'service-token-' + 's'.repeat(32);
const ENV_KEYS = [
  'OD_MULTI_USER', 'OD_HUB_URL', 'OD_PUBLIC_ORIGIN', 'OD_ALLOWED_ORIGINS', 'OD_SESSION_ENC_KEY',
  'OD_MULTI_USER_ALLOW_SHARED_PROCESS', 'OD_PRINCIPAL_CACHE_MS', 'OD_API_TOKEN', 'OD_BIND_HOST',
  'OD_DISABLE_API_AUTH', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'OPENAI_API_KEY', 'CODEX_API_KEY', 'OD_WORKSPACE_CONTEXT_SOURCE', 'OD_TEAM_PROJECTS_TRANSPORT', 'OD_RESOURCE_TRANSPORT', 'OD_COLLAB_TRANSPORT',
] as const;
const previousEnv = new Map<string, string | undefined>();

let DS_DIR_ID = '';
let DS_ID = '';
let ENC = '';

let hub: FakeHub;
let started: StartServerResult;
let server: Server;
let baseUrl = '';
let staticDir: string;

type Resp = { status: number; body: string; json: () => any; contentType: string };

function raw(method: string, urlPath: string, headers: Record<string, string> = {}): Promise<Resp> {
  const target = new URL(urlPath, baseUrl);
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      { hostname: target.hostname, port: target.port, path: target.pathname + target.search, method, headers },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          resolve({ status: res.statusCode ?? 0, body: text, json: () => JSON.parse(text), contentType: String(res.headers['content-type'] ?? '') });
        });
      },
    );
    req.on('error', reject);
    req.end();
  });
}
const asA = (extra: Record<string, string> = {}) => ({ authorization: `Bearer ${CONTROL_A}`, 'content-type': 'application/json', ...extra });

/** Locate the directory the daemon created for the design system (personal or team root). */
function findDesignSystemDir(dirId: string): string {
  const base = path.join(process.env.OD_DATA_DIR!, 'design-systems');
  const direct = path.join(base, dirId);
  if (existsSync(direct)) return direct;
  const stack = [base];
  while (stack.length > 0) {
    const current = stack.pop()!;
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const next = path.join(current, entry.name);
      if (entry.name === dirId) return next;
      stack.push(next);
    }
  }
  throw new Error(`design system directory ${dirId} not found under ${base}`);
}

/** The daemon creates (and binds) the design system; the test only drops the dce6-shaped package files into it. */
async function createUserDesignSystemViaApi(): Promise<void> {
  const created = await fetch(`${baseUrl}/api/design-systems`, { method: 'POST', headers: asA(), body: JSON.stringify({ title: 'dce6 scoped', status: 'published' }) });
  expect(created.status, await created.clone().text()).toBe(201);
  const body = (await created.json()) as { id: string };
  DS_ID = body.id;
  DS_DIR_ID = DS_ID.replace(/^user:/, '');
  ENC = encodeURIComponent(DS_ID);
  installPackageFiles(findDesignSystemDir(DS_DIR_ID));
}

function installPackageFiles(root: string): void {
  mkdirSync(path.join(root, 'preview', 'components', 'core'), { recursive: true });
  mkdirSync(path.join(root, 'assets', 'logo'), { recursive: true });
  writeFileSync(path.join(root, 'DESIGN.md'), '# dce6\n\n> Category: Imported\n> Console brand.\n\nBlue.\n');
  writeFileSync(path.join(root, 'tokens.css'), ':root { --accent: #226BDB; }\n');
  writeFileSync(path.join(root, 'assets', 'logo', 'cube.svg'), '<svg xmlns="http://www.w3.org/2000/svg"/>');
  writeFileSync(path.join(root, 'preview', 'app-shell.css'), '.topbar{}');
  mkdirSync(path.join(root, 'assets', 'fonts'), { recursive: true });
  writeFileSync(path.join(root, 'assets', 'fonts', 'Icons.woff2'), Buffer.from([0x77, 0x4f, 0x46, 0x32, 0, 1, 0, 0]));
  writeFileSync(path.join(root, 'icons.css'), '@font-face{font-family:"Icons";src:url("assets/fonts/Icons.woff2") format("woff2")}');
  writeFileSync(path.join(root, 'preview', 'app-create.html'), `<!doctype html><html><head>
<base href="/api/projects/ds-${DS_DIR_ID}/raw/preview/">
<title>DCE · 创建命名空间</title>
<link rel="stylesheet" href="../tokens.css" />
<link rel="stylesheet" href="../icons.css" />
<link rel="stylesheet" href="./app-shell.css" />
</head><body><header data-od-id="topbar"><img src="../assets/logo/cube.svg"></header><main data-od-id="main"><h1>创建命名空间</h1></main></body></html>`);
  writeFileSync(path.join(root, 'preview', 'components', 'core', 'button.html'), '<!doctype html><html><head><title>按钮</title><link rel="stylesheet" href="../../../tokens.css"></head><body><button class="btn">x</button></body></html>');
  writeFileSync(path.join(root, 'components.manifest.json'), JSON.stringify({
    schemaVersion: 'od-components-manifest/v1', brandId: DS_DIR_ID, source: { componentsHtml: 'components.html' },
    fixture: { styleBlockCount: 0, selectorCount: 0, classCount: 0, elementCount: 0 },
    tokens: { declared: [], referenced: [], unusedDeclared: [], undeclaredReferenced: [] }, selectors: [], classes: [], elements: [], groups: [],
    components: [{ name: 'button', tag: 'dao-button', lib: 'core', page: 'preview/components/core/button.html' }],
  }));
  writeFileSync(path.join(root, 'manifest.json'), JSON.stringify({
    schemaVersion: 'od-design-system-project/v1', id: DS_DIR_ID, name: 'dce6 scoped', category: 'Imported',
    source: { type: 'local', path: '/tmp/dce6' }, files: { design: 'DESIGN.md', tokens: 'tokens.css' }, assetsDir: 'assets',
    componentsManifest: 'components.manifest.json',
    preview: { dir: 'preview', pages: [{ path: 'preview/app-create.html', role: 'app:create', title: 'App Preview — 创建表单' }] },
  }, null, 2));
}

/** Every URL a browser would fetch for the document, resolved against its own `<base>`. */
function subresourceUrls(html: string): string[] {
  const base = /<base href="([^"]+)"/.exec(html)?.[1];
  expect(base, 'document base').toBeTruthy();
  const refs = [...html.matchAll(/(?:href|src)="([^"]+)"/g)].map((m) => m[1]!).filter((ref) => !/^(?:https?:|#|data:)/.test(ref) && ref !== base);
  return refs.map((ref) => new URL(ref, new URL(base!, 'http://x')).pathname);
}

beforeAll(async () => {
  for (const key of ENV_KEYS) previousEnv.set(key, process.env[key]);
  hub = await startFakeHub();
  staticDir = mkdtempSync(path.join(os.tmpdir(), 'od-ds-preview-scope-static-'));
  writeFileSync(path.join(staticDir, 'index.html'), '<!doctype html><div>shell</div>');
});

afterAll(async () => {
  await hub.close();
  rmSync(staticDir, { force: true, recursive: true });
  for (const key of ENV_KEYS) {
    const previous = previousEnv.get(key);
    if (previous === undefined) delete process.env[key];
    else process.env[key] = previous;
  }
});

describe('design-system preview scopes on a multi-user daemon', () => {
  beforeEach(async () => {
    hub.log.length = 0;
    hub.meMode = 'ok';
    hub.keys.set(CONTROL_A, { userId: 'user-a', email: 'a@example.test' });
    hub.directories.clear();
    hub.directories.set('user-a', [personalRowFor('user-a')]);
    const port = await reserveTestPort();
    const publicOrigin = `http://127.0.0.1:${port}`;
    for (const key of ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'OPENAI_API_KEY', 'CODEX_API_KEY', 'OD_DISABLE_API_AUTH', 'OD_WORKSPACE_CONTEXT_SOURCE', 'OD_TEAM_PROJECTS_TRANSPORT', 'OD_RESOURCE_TRANSPORT', 'OD_COLLAB_TRANSPORT']) delete process.env[key];
    process.env.OD_MULTI_USER = '1';
    process.env.OD_HUB_URL = hub.url;
    process.env.OD_PUBLIC_ORIGIN = publicOrigin;
    process.env.OD_ALLOWED_ORIGINS = publicOrigin;
    process.env.OD_SESSION_ENC_KEY = 'cd'.repeat(32);
    process.env.OD_MULTI_USER_ALLOW_SHARED_PROCESS = '1';
    process.env.OD_PRINCIPAL_CACHE_MS = '60000';
    process.env.OD_API_TOKEN = API_TOKEN;
    started = (await startServer({ port, host: '127.0.0.1', returnServer: true, staticDir })) as StartServerResult;
    server = started.server;
    baseUrl = started.url;
    await createUserDesignSystemViaApi();
  }, 120_000);

  afterEach(async () => {
    if (started) await Promise.resolve(started.shutdown());
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('the listing hands out a scoped preview URL; the page and every asset it references load without credentials', async () => {
    const listing = await raw('GET', `/api/design-systems/${ENC}/templates`, asA());
    expect(listing.status).toBe(200);
    const template = listing.json().templates.find((t: { id: string }) => t.id === 'app-create');
    expect(template.previewUrl).toMatch(new RegExp(`^/api/design-systems/${ENC.replace(/%/g, '%')}/preview/[A-Za-z0-9_-]{8,}/preview/app-create\\.html$`));

    // What the sandboxed frame and the new tab do: fetch with no cookie, no bearer.
    const page = await raw('GET', template.previewUrl);
    expect(page.status).toBe(200);
    expect(page.body).toContain('创建命名空间');
    expect(page.body).not.toContain('/api/projects/ds-');
    const scopeRoot = template.previewUrl.replace(/preview\/app-create\.html$/, '');
    expect(page.body).toContain(`<base href="${scopeRoot}preview/">`);
    const assets = subresourceUrls(page.body);
    expect(assets).toHaveLength(4);
    for (const asset of assets) {
      expect(asset.startsWith(scopeRoot), asset).toBe(true);
      const res = await raw('GET', asset);
      expect(res.status, asset).toBe(200);
    }
  });

  // #48: the Design System tab's kit view embeds the same template pages, but
  // it builds their URLs from the detail route's packageInfo, not from the
  // templates listing — so it kept the authenticated /static form and the
  // sandboxed frame's icon font came back PRINCIPAL_REQUIRED.
  it('the detail route hands the kit view a preview base; the icon font and its sheet load through it with no credentials and the right MIME', async () => {
    const detail = await raw('GET', `/api/design-systems/${ENC}`, asA());
    expect(detail.status).toBe(200);
    const previewBase = detail.json().packageInfo?.previewBase as string | undefined;
    expect(previewBase).toMatch(new RegExp(`^/api/design-systems/${ENC.replace(/%/g, '%')}/preview/[A-Za-z0-9_-]{8,}/$`));
    for (const [rel, type] of [['icons.css', 'text/css'], ['assets/fonts/Icons.woff2', 'font/woff2'], ['preview/app-create.html', 'text/html']] as const) {
      const res = await raw('GET', `${previewBase}${rel}`);
      expect(res.status, rel).toBe(200);
      expect(res.contentType, rel).toContain(type);
    }
    expect((await raw('GET', `/api/design-systems/${ENC}/static/assets/fonts/Icons.woff2`)).status).toBe(401);
  });

  it('component preview pages (H2) and /based-on templates ride the same scope', async () => {
    const projectId = `ds-scope-${Date.now()}`;
    const createResp = await fetch(`${baseUrl}/api/projects`, { method: 'POST', headers: asA(), body: JSON.stringify({ id: projectId, name: projectId, designSystemId: DS_ID }) });
    expect(createResp.status, await createResp.text().catch(() => '')).toBe(200);
    const wrote = await fetch(`${baseUrl}/api/projects/${projectId}/files`, { method: 'POST', headers: asA(), body: JSON.stringify({ name: 'page.html', content: '<!doctype html><html><body><button data-od-id="a" data-od-component="core/button">x</button></body></html>' }) });
    expect(wrote.status).toBe(200);
    const components = await raw('GET', `/api/projects/${projectId}/files/page.html/components`, asA());
    expect(components.status).toBe(200);
    const button = components.json().components[0];
    expect(button.previewUrl).toMatch(/\/preview\/[A-Za-z0-9_-]{8,}\/preview\/components\/core\/button\.html$/);
    const buttonPage = await raw('GET', button.previewUrl);
    expect(buttonPage.status).toBe(200);
    for (const asset of subresourceUrls(buttonPage.body)) expect((await raw('GET', asset)).status, asset).toBe(200);
  });

  it('#39: the host renews a live scope in place; past the hour the old scope serves through its grace while a replacement is issued, then it is gone', async () => {
    const renewHeaders = asA({ 'x-od-preview-scope-renewal': '1' });
    const listing = await raw('GET', `/api/design-systems/${ENC}/templates`, asA());
    const previewUrl: string = listing.json().templates.find((t: { id: string }) => t.id === 'app-create').previewUrl;
    const scope = /\/preview\/([^/]+)\//.exec(previewUrl)![1]!;
    const renewUrl = (s: string) => `/api/design-systems/${ENC}/preview/${s}/renew`;
    // A frame cannot renew: the host header is required.
    expect((await raw('POST', renewUrl(scope), asA())).status).toBe(403);
    const live = await raw('POST', renewUrl(scope), renewHeaders);
    expect(live.status, live.body).toBe(200);
    expect(live.json()).toMatchObject({ scope, replaced: false });
    expect(live.json().expiresAt).toBeGreaterThan(Date.now() + 55 * 60 * 1000);

    // Only the clock moves; the daemon's registry reads it through Date.now.
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(Date.now() + 61 * 60 * 1000);
      // Expired, in the grace: the thumbnail already on screen keeps loading …
      expect((await raw('GET', previewUrl)).status).toBe(200);
      // … and the host's renewal yields a replacement for the same holder.
      const renewed = await raw('POST', renewUrl(scope), renewHeaders);
      expect(renewed.status, renewed.body).toBe(200);
      const body = renewed.json() as { scope: string; replaced: boolean; expiresAt: number };
      expect(body.replaced).toBe(true);
      expect(body.scope).not.toBe(scope);
      const swapped = previewUrl.replace(`/preview/${scope}/`, `/preview/${body.scope}/`);
      expect((await raw('GET', swapped)).status).toBe(200);
      // The listing now hands out the replacement, not the graced scope.
      expect((await raw('GET', `/api/design-systems/${ENC}/templates`, asA())).json().templates[0].previewUrl).toContain(`/preview/${body.scope}/`);

      vi.setSystemTime(Date.now() + 6 * 60 * 1000);
      // Gone: the auth middleware no longer admits the path (401), and the holder cannot renew it (404).
      expect([401, 404]).toContain((await raw('GET', previewUrl)).status);
      expect((await raw('POST', renewUrl(scope), renewHeaders)).status).toBe(404);
      expect((await raw('GET', swapped)).status).toBe(200);
    } finally {
      vi.useRealTimers();
    }
  });

  it('#72: after a daemon restart forgets the scope (renewal 404), the host mints a fresh one that serves the same page', async () => {
    const renewHeaders = asA({ 'x-od-preview-scope-renewal': '1' });
    const listing = await raw('GET', `/api/design-systems/${ENC}/templates`, asA());
    const previewUrl: string = listing.json().templates.find((t: { id: string }) => t.id === 'app-create').previewUrl;
    const live = /\/preview\/([^/]+)\//.exec(previewUrl)![1]!;
    // What the daemon sees after a restart: a well-formed scope it has never heard of.
    const scope = 'forgotten-scope-0001';
    const forgottenUrl = previewUrl.replace(`/preview/${live}/`, `/preview/${scope}/`);
    expect([401, 404]).toContain((await raw('GET', forgottenUrl)).status);
    expect((await raw('POST', `/api/design-systems/${ENC}/preview/${scope}/renew`, renewHeaders)).status).toBe(404);
    // A frame cannot mint: the host header is required.
    expect((await raw('POST', `/api/design-systems/${ENC}/preview-scope`, asA())).status).toBe(403);
    // An anonymous request cannot either.
    expect([401, 403]).toContain((await raw('POST', `/api/design-systems/${ENC}/preview-scope`, { 'x-od-preview-scope-renewal': '1' })).status);
    const minted = await raw('POST', `/api/design-systems/${ENC}/preview-scope`, renewHeaders);
    expect(minted.status, minted.body).toBe(200);
    const fresh = minted.json() as { scope: string; expiresAt: number; replaced: boolean };
    expect(fresh.scope).not.toBe(scope);
    expect(fresh.expiresAt).toBeGreaterThan(Date.now() + 55 * 60 * 1000);
    const swapped = forgottenUrl.replace(`/preview/${scope}/`, `/preview/${fresh.scope}/`);
    expect((await raw('GET', swapped)).status).toBe(200);
    // The fresh scope renews like any other.
    expect((await raw('POST', `/api/design-systems/${ENC}/preview/${fresh.scope}/renew`, renewHeaders)).status).toBe(200);
  });

  it('#65: a repair source in the requester\'s personal space is readable from a team-scoped request; a team they left is not', async () => {
    // dce6: the team copy is repaired from a team workspace, while the design system it was copied
    // from (DS_ID, created by beforeEach) lives in the requester's personal space.
    const teamRow = { workspaceId: 'team-t', workspaceName: 'Team T', workspaceType: 'team' as const, workspaceMemberId: 'memA-T', role: 'admin' as const, gitlabAccessLevel: 40 as const, memberStatus: 'active' as const, lifecycleState: 'active' as const };
    hub.directories.set('user-a', [personalRowFor('user-a'), teamRow]);
    started.testing.workspaceAuthorities.evict(identityKeyForControlKey(CONTROL_A));
    const teamPair = { 'x-od-workspace-id': 'team-t', 'x-od-workspace-member-id': 'memA-T' };
    // The ordinary read gate, scoped to the team, does not see a personal design system.
    expect((await raw('GET', `/api/design-systems/${ENC}`, asA(teamPair))).status).toBe(403);
    const created = await fetch(`${baseUrl}/api/design-systems`, { method: 'POST', headers: asA(teamPair), body: JSON.stringify({ title: 'team only', status: 'published' }) });
    expect(created.status, await created.clone().text()).toBe(201);
    const teamDs = ((await created.json()) as { id: string }).id;

    const principal = createUserPrincipal({ kind: 'user', hubUserId: 'user-a', user: { id: 'user-a', email: 'a@example.test' }, source: { via: 'bearer' }, hubUrl: hub.url, controlKey: CONTROL_A, runtimeKey: null });
    const teamScoped = {
      principal, method: 'GET', query: {}, daemonVouched: true,
      get: (name: string) => (teamPair as Record<string, string>)[name.toLowerCase()],
    };
    expect(await started.testing.canReadDesignSystemAnywhere(teamScoped, DS_ID)).toBe(true);
    expect(await started.testing.canReadDesignSystemAnywhere(teamScoped, teamDs)).toBe(true);

    // A leaves Team T: its design system is no longer a source; the personal one still is.
    hub.directories.set('user-a', [personalRowFor('user-a')]);
    started.testing.workspaceAuthorities.evict(identityKeyForControlKey(CONTROL_A));
    const personalPair = { 'x-od-workspace-id': `uuser-a`, 'x-od-workspace-member-id': 'mem-user-a' };
    const personalScoped = { ...teamScoped, get: (name: string) => (personalPair as Record<string, string>)[name.toLowerCase()] };
    expect(await started.testing.canReadDesignSystemAnywhere(personalScoped, teamDs)).toBe(false);
    expect(await started.testing.canReadDesignSystemAnywhere(personalScoped, DS_ID)).toBe(true);
  });

  it('#39: a holder removed from the team can neither renew the scope nor keep loading through it once its verification window closes', async () => {
    // A is also a member of team T and lists a team-created design system from there.
    const teamRow = { workspaceId: 'team-t', workspaceName: 'Team T', workspaceType: 'team' as const, workspaceMemberId: 'memA-T', role: 'admin' as const, gitlabAccessLevel: 40 as const, memberStatus: 'active' as const, lifecycleState: 'active' as const };
    hub.directories.set('user-a', [personalRowFor('user-a'), teamRow]);
    started.testing.workspaceAuthorities.evict(identityKeyForControlKey(CONTROL_A));
    const teamPair = { 'x-od-workspace-id': 'team-t', 'x-od-workspace-member-id': 'memA-T' };
    const created = await fetch(`${baseUrl}/api/design-systems`, { method: 'POST', headers: asA(teamPair), body: JSON.stringify({ title: 'team dce6', status: 'published' }) });
    expect(created.status, await created.clone().text()).toBe(201);
    const teamDs = ((await created.json()) as { id: string }).id;
    installPackageFiles(findDesignSystemDir(teamDs.replace(/^user:/, '')));
    const enc = encodeURIComponent(teamDs);
    const listing = await raw('GET', `/api/design-systems/${enc}/templates`, asA(teamPair));
    expect(listing.status, listing.body).toBe(200);
    const previewUrl: string = listing.json().templates.find((t: { id: string }) => t.id === 'app-create').previewUrl;
    const scope = /\/preview\/([^/]+)\//.exec(previewUrl)![1]!;
    const renewUrl = `/api/design-systems/${enc}/preview/${scope}/renew`;
    const renewHeaders = asA({ 'x-od-preview-scope-renewal': '1', ...teamPair });
    expect((await raw('POST', renewUrl, renewHeaders)).status).toBe(200);
    expect((await raw('GET', previewUrl)).status).toBe(200);

    // Membership changed upstream: A is no longer in T. The daemon's cached directory is evicted as the B1 test does.
    hub.directories.set('user-a', [personalRowFor('user-a')]);
    started.testing.workspaceAuthorities.evict(identityKeyForControlKey(CONTROL_A));
    const refused = await raw('POST', renewUrl, renewHeaders);
    expect(refused.status, refused.body).toBe(403);
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      // The serve path re-checks the holder once its verification window (60 s) closed: refused, scope revoked.
      vi.setSystemTime(Date.now() + 2 * 60 * 1000);
      const page = await raw('GET', previewUrl);
      expect(page.status).toBe(403);
      expect(page.body).not.toContain('创建命名空间');
      expect([401, 403, 404]).toContain((await raw('GET', previewUrl)).status);
    } finally {
      vi.useRealTimers();
    }
  });

  it('the authenticated static route still refuses anonymous reads, and a bogus scope is refused', async () => {
    expect((await raw('GET', `/api/design-systems/${ENC}/static/tokens.css`)).status).toBe(401);
    expect((await raw('GET', `/api/design-systems/${ENC}/static/tokens.css`, asA())).status).toBe(200);
    expect([401, 403, 404]).toContain((await raw('GET', `/api/design-systems/${ENC}/preview/not-a-real-scope-xxxxxxxx/tokens.css`)).status);
    // A scope minted for one design system does not open another's files.
    const listing = await raw('GET', `/api/design-systems/${ENC}/templates`, asA());
    const scopeRoot = listing.json().templates[0].previewUrl.replace(/preview\/app-create\.html$/, '');
    const scope = /\/preview\/([^/]+)\/$/.exec(scopeRoot)![1]!;
    expect([401, 403, 404]).toContain((await raw('GET', `/api/design-systems/dce6/preview/${scope}/tokens.css`)).status);
  });
});
