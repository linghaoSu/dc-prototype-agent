// H4 slice A acceptance at the HTTP boundary (real daemon, real git history):
//   1. GET /spec returns the JSON byte-for-byte; GET /spec/html renders the same
//      bytes twice and equals the service's rendering of that JSON.
//   2. Renaming one `data-od-id` on disk (no version) marks only the sections
//      that reference it, `element-missing`; recording a version of the page
//      marks every section of that page `page-changed`.
//   3. `POST /files docs/project.spec.json` (and the HTML once a spec exists)
//      is refused; the other files still write.
//   4. DELETE /spec/screens and PATCH /spec/questions rewrite the spec, the
//      HTML, and record an `edit` version.

import type http from 'node:http';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  PROJECT_DOCUMENT_PATH,
  PROJECT_SPEC_PATH,
  deriveArchifyDocuments,
  renderProjectSpecHtml,
  type ProjectFlowResponse,
  type ProjectSpec,
  type SpecOutdatedReport,
} from '@open-design/contracts';

import { startServer } from '../../src/server.js';
import { gitAvailable } from '../project-history/helpers.js';
import { APPROVE_PAGE, APPROVE_PAGE_HTML, ORDER_PAGE, ORDER_PAGE_HTML, buildDaemonFixtureSpec } from './fixture.js';

type Version = { versionId: string; kind: string; title: string; isCurrent: boolean };

describe.skipIf(!gitAvailable())('requirement spec routes (H4 slice A)', () => {
  let server: http.Server;
  let baseUrl: string;
  const projectsRoot = () => path.join(process.env.OD_DATA_DIR!, 'projects');

  beforeAll(async () => {
    const started = (await startServer({ port: 0, returnServer: true })) as { url: string; server: http.Server };
    baseUrl = started.url;
    server = started.server;
  });

  afterAll(async () => {
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  const json = async <T,>(res: Response): Promise<T> => (await res.json()) as T;
  const postFile = (id: string, name: string, content: string) => fetch(`${baseUrl}/api/projects/${id}/files`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name, content }),
  });

  async function history(id: string): Promise<{ versions: Version[]; current: string | null }> {
    return json(await fetch(`${baseUrl}/api/projects/${id}/history`));
  }

  /** Writes through the file API and waits for the debounced version it records. */
  async function recordVersion(id: string, name: string, content: string): Promise<string> {
    const before = new Set((await history(id)).versions.map((v) => v.versionId));
    expect((await postFile(id, name, content)).status).toBe(200);
    const startedAt = Date.now();
    for (;;) {
      const now = await history(id);
      const fresh = now.versions.find((v) => !before.has(v.versionId));
      if (fresh) return fresh.versionId;
      if (Date.now() - startedAt > 8_000) throw new Error(`no version recorded for ${name}`);
      await new Promise((r) => setTimeout(r, 60));
    }
  }

  async function createProjectWithPages(): Promise<{ id: string; dir: string; versionId: string; flow: ProjectFlowResponse }> {
    const id = `spec-routes-${randomUUID().slice(0, 8)}`;
    const created = await fetch(`${baseUrl}/api/projects`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id, name: id }) });
    expect(created.status).toBe(200);
    await recordVersion(id, ORDER_PAGE, ORDER_PAGE_HTML);
    const versionId = await recordVersion(id, APPROVE_PAGE, APPROVE_PAGE_HTML);
    const flow = await json<ProjectFlowResponse>(await fetch(`${baseUrl}/api/projects/${id}/flow`));
    return { id, dir: path.join(projectsRoot(), id), versionId, flow };
  }

  async function installSpec(project: { id: string; dir: string; versionId: string; flow: ProjectFlowResponse }): Promise<ProjectSpec> {
    const nodeFor = (file: string) => project.flow.nodes.find((node) => node.file === file && node.state === null)!;
    const edge = project.flow.edges.find((e) => e.from === nodeFor(ORDER_PAGE).id && e.to === nodeFor(APPROVE_PAGE).id);
    const spec = buildDaemonFixtureSpec({
      projectId: project.id,
      versionId: project.versionId,
      flowSourceDigest: project.flow.sourceDigest,
      orderNodeId: nodeFor(ORDER_PAGE).id,
      approveNodeId: nodeFor(APPROVE_PAGE).id,
      edgeId: edge?.id ?? null,
    });
    await mkdir(path.join(project.dir, 'docs'), { recursive: true });
    await writeFile(path.join(project.dir, PROJECT_SPEC_PATH), `${JSON.stringify(spec, null, 2)}\n`);
    return spec;
  }

  it('serves the spec, its subsets and a deterministic rendering', async () => {
    const project = await createProjectWithPages();
    expect(project.flow.nodes.length).toBeGreaterThanOrEqual(2);
    const spec = await installSpec(project);

    const full = await fetch(`${baseUrl}/api/projects/${project.id}/spec`);
    expect(full.status).toBe(200);
    expect(await json<ProjectSpec>(full)).toEqual(spec);

    const section = await json<{ section: { id: string; kind: string }; screen: { id: string } }>(await fetch(`${baseUrl}/api/projects/${project.id}/spec?section=screen.order-list.fields`));
    expect(section.section.kind).toBe('fields');
    expect(section.screen.id).toBe('screen.order-list');
    const screen = await json<{ screen: { id: string } }>(await fetch(`${baseUrl}/api/projects/${project.id}/spec?screen=screen.approve`));
    expect(screen.screen.id).toBe('screen.approve');
    const unknownSection = await fetch(`${baseUrl}/api/projects/${project.id}/spec?section=nope.x`);
    expect(unknownSection.status).toBe(404);
    expect((await json<{ error: { code: string } }>(unknownSection)).error.code).toBe('SPEC_SECTION_NOT_FOUND');

    const first = await fetch(`${baseUrl}/api/projects/${project.id}/spec/html`);
    expect(first.status).toBe(200);
    expect(first.headers.get('content-type')).toContain('text/html');
    const html1 = await first.text();
    const html2 = await (await fetch(`${baseUrl}/api/projects/${project.id}/spec/html`)).text();
    expect(html2).toBe(html1);
    // Served away from docs/, the document carries a <base> so its relative URLs still resolve through the raw file route.
    const baseHref = `/api/projects/${project.id}/raw/docs/`;
    expect(html1).toContain(`<base href="${baseHref}">`);
    expect(html1).toBe(renderProjectSpecHtml({ spec, snapshotLock: null, diagrams: {}, lang: spec.meta.lang, baseHref }));
    expect(html1).toContain('data-od-spec-section="screen.order-list.annotations"');

    const outdated = await json<SpecOutdatedReport>(await fetch(`${baseUrl}/api/projects/${project.id}/spec/outdated`));
    expect(outdated.sections).toEqual([]);
    expect(outdated.specFingerprint).toBe(spec.fingerprint);
    expect(outdated.workingVersionId).toBe(project.versionId);
    // The report is cached under od-spec/ (daemon reserved, not a project file).
    const cache = JSON.parse(await readFile(path.join(project.dir, 'od-spec', 'outdated.json'), 'utf8')) as { key: { specFingerprint: string } };
    expect(cache.key.specFingerprint).toBe(spec.fingerprint);
    expect((await fetch(`${baseUrl}/api/projects/${project.id}/files/od-spec/outdated.json`)).status).toBeGreaterThanOrEqual(400);
  });

  it('marks element-missing for the referencing sections only, then page-changed for the whole page once a version is recorded', async () => {
    const project = await createProjectWithPages();
    await installSpec(project);
    // Working-tree edit, no version: one id renamed.
    const edited = ORDER_PAGE_HTML.replace('data-od-id="approve-note-input"', 'data-od-id="note-input"');
    await writeFile(path.join(project.dir, ORDER_PAGE), edited);

    const afterEdit = await json<SpecOutdatedReport>(await fetch(`${baseUrl}/api/projects/${project.id}/spec/outdated?refresh=1`));
    const elementMissing = afterEdit.sections.filter((row) => row.reasons.some((r) => r.kind === 'element-missing'));
    expect(elementMissing.map((row) => row.id).sort()).toEqual(['screen.order-list.annotations', 'screen.order-list.fields', 'screen.order-list.rules']);
    for (const row of elementMissing) {
      expect(row.reasons.filter((r) => r.kind === 'element-missing')).toEqual([{ kind: 'element-missing', file: ORDER_PAGE, elementIds: ['approve-note-input'] }]);
    }
    // No section of that page is page-changed yet: nothing was recorded.
    expect(afterEdit.sections.some((row) => row.reasons.some((r) => r.kind === 'page-changed'))).toBe(false);
    expect(afterEdit.sections.some((row) => row.id.startsWith('screen.approve.'))).toBe(false);

    const v2 = await recordVersion(project.id, ORDER_PAGE, edited);
    const afterVersion = await json<SpecOutdatedReport>(await fetch(`${baseUrl}/api/projects/${project.id}/spec/outdated`));
    expect(afterVersion.workingVersionId).toBe(v2);
    const pageChanged = afterVersion.sections.filter((row) => row.reasons.some((r) => r.kind === 'page-changed')).map((row) => row.id).sort();
    expect(pageChanged).toEqual([
      'flow.order-approval',
      'screen.order-list.acceptance', 'screen.order-list.annotations', 'screen.order-list.entryExit', 'screen.order-list.fields',
      'screen.order-list.purpose', 'screen.order-list.questions', 'screen.order-list.rules', 'screen.order-list.stateMachine',
    ]);
    expect(afterVersion.sections.find((row) => row.id === 'screen.order-list.purpose')!.reasons).toEqual([
      { kind: 'page-changed', file: ORDER_PAGE, fromVersion: project.versionId, toVersion: v2 },
    ]);
    expect(afterVersion.sections.some((row) => row.id.startsWith('screen.approve.'))).toBe(false);
  });

  it('refuses POST /files on the spec files, answers 404 with the legacy hint, and keeps ordinary writes working', async () => {
    const project = await createProjectWithPages();
    // Before any spec: the JSON is still refused (merger only); the HTML is the legacy flow's to write.
    expect((await postFile(project.id, PROJECT_SPEC_PATH, '{}')).status).toBe(400);
    expect((await postFile(project.id, PROJECT_DOCUMENT_PATH, '<!doctype html><p>legacy</p>')).status).toBe(200);
    const notFound = await fetch(`${baseUrl}/api/projects/${project.id}/spec`);
    expect(notFound.status).toBe(404);
    expect(await json<{ error: { code: string }; legacyHtml: boolean }>(notFound)).toMatchObject({ error: { code: 'SPEC_NOT_FOUND' }, legacyHtml: true });

    await installSpec(project);
    const refusedHtml = await postFile(project.id, PROJECT_DOCUMENT_PATH, '<!doctype html><p>agent</p>');
    expect(refusedHtml.status).toBe(400);
    expect(await refusedHtml.text()).toContain('requirement spec');
    expect((await postFile(project.id, 'docs/notes.md', '# ok')).status).toBe(200);
    // Derived diagrams are the renderer's too; other diagrams are not.
    expect((await postFile(project.id, 'docs/diagrams/spec-flow-order-approval.html', '<p>x</p>')).status).toBe(400);
    expect((await postFile(project.id, 'docs/diagrams/mine.html', '<p>x</p>')).status).toBe(200);
    expect((await postFile(project.id, 'od-spec/draft.json', '{}')).status).toBeGreaterThanOrEqual(400);
  });

  it('removes a screen and answers a question as recorded edits, re-rendering the document', async () => {
    const project = await createProjectWithPages();
    const spec = await installSpec(project);
    const before = (await history(project.id)).versions.length;

    const removed = await fetch(`${baseUrl}/api/projects/${project.id}/spec/screens/screen.approve`, { method: 'DELETE' });
    expect(removed.status).toBe(200);
    const afterRemove = await json<ProjectSpec>(removed);
    expect(afterRemove.screens.map((s) => s.id)).toEqual(['screen.order-list']);
    expect(afterRemove.fingerprint).not.toBe(spec.fingerprint);
    expect(afterRemove.screens[0]!.sections.fields).toEqual(spec.screens[0]!.sections.fields);
    const onDisk = JSON.parse(await readFile(path.join(project.dir, PROJECT_SPEC_PATH), 'utf8')) as ProjectSpec;
    expect(onDisk).toEqual(afterRemove);
    const html = await readFile(path.join(project.dir, PROJECT_DOCUMENT_PATH), 'utf8');
    // A manual edit never runs Archify inside the request: it links only the diagrams already on disk (none here).
    const diagrams: Record<string, string> = {};
    for (const doc of deriveArchifyDocuments(afterRemove)) {
      if (await readFile(path.join(project.dir, doc.output), 'utf8').then(() => true, () => false)) diagrams[doc.sectionId] = doc.output;
    }
    expect(diagrams).toEqual({});
    expect(html).toBe(renderProjectSpecHtml({ spec: afterRemove, snapshotLock: null, diagrams, lang: 'zh-CN' }));
    expect(html).not.toContain('data-od-spec-screen="screen.approve"');
    expect((await fetch(`${baseUrl}/api/projects/${project.id}/spec/screens/screen.approve`, { method: 'DELETE' })).status).toBe(404);

    const patched = await fetch(`${baseUrl}/api/projects/${project.id}/spec/questions/g1`, {
      method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ status: 'answered', answer: '否，逐单审批。' }),
    });
    expect(patched.status).toBe(200);
    const afterPatch = await json<ProjectSpec>(patched);
    expect(afterPatch.questions!.body.items[0]).toEqual({ id: 'g1', text: '是否需要批量审批？', status: 'answered', answer: '否，逐单审批。', answeredVia: 'manual' });
    expect(afterPatch.questions!.fingerprint).not.toBe(spec.questions!.fingerprint);
    expect((await fetch(`${baseUrl}/api/projects/${project.id}/spec/questions/nope`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ status: 'dropped' }) })).status).toBe(404);
    expect((await fetch(`${baseUrl}/api/projects/${project.id}/spec/questions/g1`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ status: 'weird' }) })).status).toBe(400);

    const startedAt = Date.now();
    for (;;) {
      const now = await history(project.id);
      const edits = now.versions.filter((v) => v.kind === 'edit');
      if (now.versions.length >= before + 1 && edits.length >= 1) {
        expect(edits.some((v) => /requirement spec/.test(v.title))).toBe(true);
        break;
      }
      if (Date.now() - startedAt > 8_000) throw new Error('no edit version recorded for the spec');
      await new Promise((r) => setTimeout(r, 60));
    }
  });
});
