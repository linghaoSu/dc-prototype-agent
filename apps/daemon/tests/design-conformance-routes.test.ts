// H1 — route-level coverage for design conformance: the per-page report
// route and the conformance half of POST /api/artifacts/lint, exercised
// against the booted daemon with the bundled `default` design system.

import type http from 'node:http';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { DesignConformanceCachedSummary, LintArtifactResponse, ProjectFileConformanceResponse } from '@open-design/contracts';

import { patchArtifactManifestMetadata, writeProjectFile } from '../src/projects.js';
import { startServer } from '../src/server.js';

const PAGE = `<!doctype html><html><head><style>
:root { --bg: #fafafa; --fg: #1d1d1b; --accent: #2563eb; --space-4: 16px; --radius-sm: 6px; --text-sm: 14px; --font-body: Inter, sans-serif; }
body { background: var(--bg); color: var(--fg); font-family: var(--font-body); }
.btn { padding: 0 var(--space-4); border-radius: var(--radius-sm); font-size: var(--text-sm); }
.off { color: #ff3366; }
</style></head><body>
<button class="btn btn-primary" data-od-id="go">Go</button>
<p class="off" data-od-id="warn">x</p>
<button class="cta" data-od-id="cta">Hand-rolled</button>
</body></html>`;

describe('design conformance routes', () => {
  let server: http.Server;
  let baseUrl: string;
  let projectsDir: string;

  beforeAll(async () => {
    const started = await startServer({ port: 0, returnServer: true }) as { url: string; server: http.Server };
    baseUrl = started.url;
    server = started.server;
    projectsDir = path.join(process.env.OD_DATA_DIR!, 'projects');
  });

  afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

  async function createProject(designSystemId: string | null, metadata?: Record<string, unknown>): Promise<string> {
    const id = `conf-${randomUUID()}`;
    const resp = await fetch(`${baseUrl}/api/projects`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id, name: `conformance ${designSystemId ?? 'none'}`, designSystemId, ...(metadata ? { metadata } : {}) }),
    });
    expect(resp.status, await resp.clone().text()).toBe(200);
    return id;
  }

  it('GET /files/:name/conformance reports deviations against the project design system', async () => {
    const projectId = await createProject('dce6');
    await writeProjectFile(projectsDir, projectId, 'home.html', PAGE);
    const resp = await fetch(`${baseUrl}/api/projects/${projectId}/files/home.html/conformance`);
    expect(resp.status).toBe(200);
    const body = (await resp.json()) as ProjectFileConformanceResponse;
    expect(body.designSystemId).toBe('dce6');
    expect(body.report?.designSystem).toEqual({ id: 'dce6', title: expect.any(String), digest: expect.stringMatching(/^[0-9a-f]{64}$/) });
    expect(body.report?.file).toBe('home.html');
    const kinds = body.report!.issues.map((i) => [i.kind, i.detail, i.location.elements[0]?.odId]);
    expect(kinds).toContainEqual(['token.color', 'literal', 'warn']);
    expect(kinds).toContainEqual(['component.unknown', 'unstyled-control', 'cta']);
    // The page's own :root uses different values than the default brand → overrides are reported too.
    expect(body.report!.issues.some((i) => i.detail === 'overridden')).toBe(true);
    expect(body.report!.summary.coverage.components.byComponent).toMatchObject({ buttons: 1 });
  });

  it('the per-page route and the lint endpoint (what `od lint --json` prints) agree issue for issue', async () => {
    const projectId = await createProject('dce6');
    await writeProjectFile(projectsDir, projectId, 'same.html', PAGE);
    const viaRoute = (await (await fetch(`${baseUrl}/api/projects/${projectId}/files/same.html/conformance`)).json()) as ProjectFileConformanceResponse;
    const viaLint = (await (await fetch(`${baseUrl}/api/artifacts/lint`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ html: PAGE, designSystemId: 'dce6', path: 'same.html' }),
    })).json()) as LintArtifactResponse;
    const { checkedAt: _a, ...routeReport } = viaRoute.report!;
    const { checkedAt: _b, ...lintReport } = viaLint.conformance!;
    expect(lintReport).toEqual(routeReport);
    expect(routeReport.issues.length).toBeGreaterThan(0);
  });

  it('tells the caller when the project has no design system, and 404s a missing page', async () => {
    const projectId = await createProject(null);
    await writeProjectFile(projectsDir, projectId, 'plain.html', '<p>x</p>');
    const none = (await (await fetch(`${baseUrl}/api/projects/${projectId}/files/plain.html/conformance`)).json()) as ProjectFileConformanceResponse;
    expect(none).toEqual({ designSystemId: null, report: null, reason: 'no-design-system' });

    const bound = await createProject('dce6');
    await writeProjectFile(projectsDir, bound, 'notes.md', '# notes');
    const missing = await fetch(`${baseUrl}/api/projects/${bound}/files/missing.html/conformance`);
    expect(missing.status, await missing.clone().text()).toBe(404);
    const notHtml = await fetch(`${baseUrl}/api/projects/${bound}/files/notes.md/conformance`);
    expect(((await notHtml.json()) as ProjectFileConformanceResponse).reason).toBe('not-html');
  });

  it('POST /api/artifacts/lint adds `conformance` for an explicit id, inline sources, or a project binding', async () => {
    const post = async (body: Record<string, unknown>) => {
      const resp = await fetch(`${baseUrl}/api/artifacts/lint`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
      expect(resp.ok).toBe(true);
      return (await resp.json()) as LintArtifactResponse;
    };
    const plain = await post({ html: PAGE });
    expect(plain.conformance).toBeUndefined();

    const byId = await post({ html: PAGE, designSystemId: 'dce6', path: 'home.html' });
    expect(byId.conformance?.designSystem.id).toBe('dce6');
    expect(byId.conformance?.file).toBe('home.html');
    expect(byId.conformance?.summary.issueCount).toBeGreaterThan(0);

    const ghost = await post({ html: PAGE, designSystemId: 'no-such-brand' });
    expect(ghost.conformance).toBeUndefined();

    const inline = await post({ html: PAGE, designSystemSources: { tokensCss: ':root { --accent: #2563eb; --danger: #ff3366; --fg: #1d1d1b; --bg: #fafafa; --space-4: 16px; --radius-sm: 6px; --text-sm: 14px; --font-body: Inter, sans-serif; }' } });
    // With the page's own palette declared as the design system, nothing deviates.
    expect(inline.conformance?.designSystem.id).toBe('inline');
    expect(inline.conformance?.issues).toEqual([]);

    const projectId = await createProject('dce6');
    const byProject = await post({ html: PAGE, projectId });
    expect(byProject.conformance?.designSystem.id).toBe('dce6');
  });

  it('resolves nested and URL-encoded page paths, and refuses path escapes', async () => {
    const projectId = await createProject('dce6');
    // Unicode names survive the write path's sanitiser; the route takes them percent-encoded.
    await writeProjectFile(projectsDir, projectId, 'pages/子目录/首页.html', PAGE);
    const nested = await fetch(`${baseUrl}/api/projects/${projectId}/files/pages/${encodeURIComponent('子目录')}/${encodeURIComponent('首页.html')}/conformance`);
    expect(nested.status, await nested.clone().text()).toBe(200);
    const body = (await nested.json()) as ProjectFileConformanceResponse;
    expect(body.report?.file).toBe('pages/子目录/首页.html');
    expect(body.report?.issues.length).toBeGreaterThan(0);

    const escape = await fetch(`${baseUrl}/api/projects/${projectId}/files/..%2F..%2Fetc%2Fpasswd/conformance`);
    expect([400, 404]).toContain(escape.status);
    const dotdot = await fetch(`${baseUrl}/api/projects/${projectId}/files/pages/../../x.html/conformance`);
    expect([400, 404]).toContain(dotdot.status);
  });

  it('404s a revoked team mirror on both the page route and a project-scoped lint', async () => {
    const projectId = await createProject('dce6', { teamMirrorRevokedAt: Date.now() });
    await writeProjectFile(projectsDir, projectId, 'home.html', PAGE);
    expect((await fetch(`${baseUrl}/api/projects/${projectId}/files/home.html/conformance`)).status).toBe(404);
    const lint = await fetch(`${baseUrl}/api/artifacts/lint`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ html: PAGE, projectId }) });
    expect(lint.status).toBe(404);
    const unknown = await fetch(`${baseUrl}/api/artifacts/lint`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ html: PAGE, projectId: 'conf-does-not-exist' }) });
    expect(unknown.status).toBe(404);
  });

  it('skips a page beyond the size cap instead of blocking on it', async () => {
    const projectId = await createProject('dce6');
    const huge = `${PAGE}<!-- ${'x'.repeat(1_600_000)} -->`;
    await writeProjectFile(projectsDir, projectId, 'huge.html', huge);
    const started = Date.now();
    const body = (await (await fetch(`${baseUrl}/api/projects/${projectId}/files/huge.html/conformance`)).json()) as ProjectFileConformanceResponse;
    expect(Date.now() - started).toBeLessThan(2000);
    expect(body.report?.skipped).toMatchObject({ reason: 'too-large' });
    expect(body.report?.summary.issueCount).toBe(0);
  });

  it('caches a summary in the page sidecar through patchArtifactManifestMetadata', async () => {
    const projectId = await createProject('dce6');
    await writeProjectFile(projectsDir, projectId, 'cached.html', PAGE);
    const cached: DesignConformanceCachedSummary = {
      version: 1,
      designSystemId: 'dce6',
      designSystemDigest: 'd'.repeat(64),
      sourceSha256: 'b'.repeat(64),
      fileSize: 1,
      fileMtime: 1,
      checkedAt: '2026-11-01T00:00:00.000Z',
      summary: { ok: false, issueCount: 1, bySeverity: { error: 1, warning: 0, info: 0 }, byKind: { 'token.color': 1 }, coverage: { declarations: { checked: 1, tokenized: 0, ratio: 0 }, components: { recognized: 0, unknown: 0, byLib: {}, byComponent: {} } } },
    };
    const manifest = await patchArtifactManifestMetadata(projectsDir, projectId, 'cached.html', { designConformance: cached });
    expect((manifest?.metadata as Record<string, unknown> | undefined)?.designConformance).toEqual(cached);
    const onDisk = JSON.parse(await readFile(path.join(projectsDir, projectId, 'cached.html.artifact.json'), 'utf8'));
    expect(onDisk.metadata.designConformance).toEqual(cached);
    expect(onDisk.kind).toBe('html');
    // The file listing carries it, so the viewer badge needs no extra request.
    const listed = (await (await fetch(`${baseUrl}/api/projects/${projectId}/files`)).json()) as { files?: Array<{ name: string; artifactManifest?: { metadata?: Record<string, unknown> } }> } | Array<{ name: string; artifactManifest?: { metadata?: Record<string, unknown> } }>;
    const files = Array.isArray(listed) ? listed : listed.files ?? [];
    expect(files.find((f) => f.name === 'cached.html')?.artifactManifest?.metadata?.designConformance).toEqual(cached);
  });
});
