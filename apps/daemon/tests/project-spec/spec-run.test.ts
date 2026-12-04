// H4 slice B acceptance 2–4, on the real run path: the daemon composes the
// request, a mock `cursor-agent` (PATH overlay, synthetic traces under
// mocks/fixtures/spec with OD_MOCKS_APPLY_WRITES) writes the draft, and the
// run-end merge turns it into the spec.
//
//   1. full generation → spec.json/html on disk, in the run's version, no
//      outdated section; a direct page edit → exactly the three sections that
//      cite the renamed element are stale → `sections` regeneration through the
//      same endpoint the CLI uses → only those three sections moved
//      (`generatedAt`), every other section is byte-identical in JSON and HTML.
//   2. concurrency: a second update while a run holds the lock is 409
//      SPEC_UPDATE_BUSY; the spec edited during the run → `spec_conflict`,
//      nothing written, lock released.
//   3. rejection: a draft with a dangling element → `partial`, the bad section
//      keeps its bytes and shows up as `section-rejected` in the next report.
//   4. migration: an old `docs/project.spec.html` → the run reads it, the
//      merge renames it to `project.spec.v1.html`, the snapshot id survives.
//   5. `od doc spec update --outdated --follow --yes --json` end to end.

import type http from 'node:http';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path, { delimiter } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PROJECT_DOCUMENT_PATH, PROJECT_FLOW_SUMMARY_PATH, PROJECT_SPEC_DRAFT_PATH, PROJECT_SPEC_LEGACY_DOCUMENT_PATH, PROJECT_SPEC_LOCK_PATH, PROJECT_SPEC_PATH, allSections, extractProjectSpecSectionHtml, type ProjectDocumentDelivery, type ProjectSpec, type ProjectSpecUpdateResponse, type SpecOutdatedReport } from '@open-design/contracts';

import { startServer } from '../../src/server.js';
import { gitAvailable } from '../project-history/helpers.js';
import { APPROVE_PAGE, APPROVE_PAGE_HTML, ORDER_PAGE, ORDER_PAGE_HTML } from './fixture.js';
import { runOdCli } from '../helpers/subprocess.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '../../../..');
const MOCK_BIN = path.join(REPO_ROOT, 'mocks', 'bin');
const FIXTURE_TRACES = path.join(REPO_ROOT, 'mocks', 'fixtures', 'spec');

const EDITED_PAGE = ORDER_PAGE_HTML.replace('data-od-id="approve-note-input"', 'data-od-id="note-input"');
const STALE_SECTIONS = ['screen.order-list.annotations', 'screen.order-list.fields', 'screen.order-list.rules'];
// An element rename moves the Flow digest but not the journey's structure, so the flow section stays fresh.
const REGENERATED = STALE_SECTIONS;

type Version = { versionId: string; kind: string; title: string };
type RunStatus = { id: string; status: string; projectDocumentDelivery?: ProjectDocumentDelivery };

function installMockOverlay(): { promptDir: string; restore: () => void } {
  const promptDir = mkdtempSync(path.join(tmpdir(), 'od-h4-spec-prompts-'));
  const saved = { ...process.env };
  process.env.PATH = `${MOCK_BIN}${delimiter}${saved.PATH ?? ''}`;
  process.env.OD_MOCKS_RECORDINGS_DIR = FIXTURE_TRACES;
  process.env.OD_MOCKS_APPLY_WRITES = '1';
  process.env.OD_MOCKS_NO_DELAY = '1';
  process.env.OD_MOCKS_PROMPT_DUMP_DIR = promptDir;
  process.env.OD_MOCKS_TRACE = 'h4-spec-full';
  delete process.env.OD_MOCKS_HOLD_FILE;
  return {
    promptDir,
    restore: () => {
      for (const key of ['PATH', 'OD_MOCKS_RECORDINGS_DIR', 'OD_MOCKS_APPLY_WRITES', 'OD_MOCKS_NO_DELAY', 'OD_MOCKS_PROMPT_DUMP_DIR', 'OD_MOCKS_TRACE', 'OD_MOCKS_HOLD_FILE']) {
        if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key];
      }
      try {
        const out = execFileSync('pgrep', ['-f', 'mock-agent.mjs --as cursor-agent'], { encoding: 'utf8' });
        for (const line of out.split('\n')) {
          const pid = Number(line.trim());
          if (Number.isInteger(pid) && pid > 0 && pid !== process.pid) { try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ } }
        }
      } catch { /* none */ }
      if (!process.env.H4_KEEP_PROMPTS) rmSync(promptDir, { recursive: true, force: true });
      else console.log(`[h4] prompts kept in ${promptDir}`);
    },
  };
}

describe.skipIf(process.platform === 'win32' || !gitAvailable())('requirement spec generation runs (mock cursor-agent traces)', () => {
  let server: http.Server;
  let baseUrl: string;
  let overlay: ReturnType<typeof installMockOverlay>;
  const projectsRoot = () => path.join(process.env.OD_DATA_DIR!, 'projects');

  beforeAll(async () => {
    overlay = installMockOverlay();
    const started = (await startServer({ port: 0, returnServer: true })) as { url: string; server: http.Server };
    baseUrl = started.url;
    server = started.server;
  });

  afterAll(async () => {
    overlay?.restore();
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  const json = async <T,>(res: Response): Promise<T> => (await res.json()) as T;
  const post = (url: string, body: unknown) => fetch(`${baseUrl}${url}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const history = async (id: string) => json<{ versions: Version[]; current: string | null }>(await fetch(`${baseUrl}/api/projects/${id}/history`));
  const readSpec = async (id: string) => json<ProjectSpec>(await fetch(`${baseUrl}/api/projects/${id}/spec`));
  const outdated = async (id: string) => json<SpecOutdatedReport>(await fetch(`${baseUrl}/api/projects/${id}/spec/outdated?refresh=1`));

  async function recordVersion(id: string, name: string, content: string): Promise<string> {
    const before = new Set((await history(id)).versions.map((v) => v.versionId));
    const w = await post(`/api/projects/${id}/files`, { name, content });
    expect(w.status).toBe(200);
    const startedAt = Date.now();
    for (;;) {
      const fresh = (await history(id)).versions.find((v) => !before.has(v.versionId));
      if (fresh) return fresh.versionId;
      if (Date.now() - startedAt > 8_000) throw new Error(`no version recorded for ${name}`);
      await new Promise((r) => setTimeout(r, 60));
    }
  }

  async function waitForRun(runId: string, timeoutMs = 60_000): Promise<RunStatus> {
    const startedAt = Date.now();
    for (;;) {
      const status = await json<RunStatus>(await fetch(`${baseUrl}/api/runs/${runId}`));
      if (['succeeded', 'failed', 'canceled'].includes(status.status)) return status;
      if (Date.now() - startedAt > timeoutMs) throw new Error(`run ${runId} did not end (${status.status})`);
      await new Promise((r) => setTimeout(r, 100));
    }
  }

  async function waitForVersion(id: string, seen: Set<string>, kind: string): Promise<Version> {
    const startedAt = Date.now();
    for (;;) {
      const fresh = (await history(id)).versions.find((v) => !seen.has(v.versionId) && v.kind === kind);
      if (fresh) return fresh;
      if (Date.now() - startedAt > 8_000) throw new Error(`no ${kind} version recorded`);
      await new Promise((r) => setTimeout(r, 60));
    }
  }

  async function setUpProject(prefix: string): Promise<{ id: string; dir: string }> {
    const id = `${prefix}-${randomUUID().slice(0, 8)}`;
    const created = await post('/api/projects', { id, name: id });
    expect(created.status).toBe(200);
    await recordVersion(id, ORDER_PAGE, ORDER_PAGE_HTML);
    await recordVersion(id, APPROVE_PAGE, APPROVE_PAGE_HTML);
    return { id, dir: path.join(projectsRoot(), id) };
  }

  /** The newest prompt a mock child received, unwrapped from the stream-json user message the cursor-agent runtime sends. */
  async function latestPrompt(): Promise<string> {
    // Detection probes leave empty dumps; the newest non-empty one is the run's.
    const files = (await readdir(overlay.promptDir)).filter((f) => f.endsWith('.prompt.txt')).sort((a, b) => Number(a.split('-')[1]!.split('.')[0]) - Number(b.split('-')[1]!.split('.')[0]));
    let raw = '';
    for (let index = files.length - 1; index >= 0 && !raw; index -= 1) raw = await readFile(path.join(overlay.promptDir, files[index]!), 'utf8');
    const parts: string[] = [];
    for (const line of raw.split('\n')) {
      if (!line.trim().startsWith('{')) continue;
      try {
        const content = (JSON.parse(line) as { message?: { content?: unknown } }).message?.content;
        if (typeof content === 'string') parts.push(content);
        else if (Array.isArray(content)) for (const block of content) if (typeof (block as { text?: unknown }).text === 'string') parts.push((block as { text: string }).text);
      } catch { /* not JSON */ }
    }
    return parts.length > 0 ? parts.join('\n') : raw;
  }

  async function generateFull(id: string, body: Record<string, unknown> = {}): Promise<{ response: ProjectSpecUpdateResponse; status: RunStatus; runVersion: Version }> {
    process.env.OD_MOCKS_TRACE = 'h4-spec-full';
    const seen = new Set((await history(id)).versions.map((v) => v.versionId));
    const accepted = await post(`/api/projects/${id}/spec/update`, { mode: 'full', baseFingerprint: null, agentId: 'cursor-agent', ...body });
    expect(accepted.status, await accepted.clone().text()).toBe(202);
    const response = await json<ProjectSpecUpdateResponse>(accepted);
    const status = await waitForRun(response.runId);
    const runVersion = await waitForVersion(id, seen, 'run');
    return { response, status, runVersion };
  }

  it('full generation lands the spec in the run version; a page edit stales three sections; regenerating them leaves every other section byte-identical', async () => {
    const project = await setUpProject('h4-spec-run');
    const { response, status, runVersion } = await generateFull(project.id);
    expect(status.status).toBe('succeeded');
    expect(status.projectDocumentDelivery, JSON.stringify(status.projectDocumentDelivery)).toMatchObject({ runId: response.runId, status: 'delivered', issues: [] });
    expect(status.projectDocumentDelivery!.written).toEqual(expect.arrayContaining([PROJECT_SPEC_PATH, PROJECT_DOCUMENT_PATH]));
    expect(status.projectDocumentDelivery!.sections!.every((row) => row.outcome === 'added')).toBe(true);
    // The conversation carries the daemon-written rows the web reattaches to.
    const { messages } = await json<{ messages: Array<{ id: string; role: string; runId?: string; runStatus?: string }> }>(await fetch(`${baseUrl}/api/projects/${project.id}/conversations/${response.conversationId}/messages`));
    expect(messages.find((m) => m.id === response.assistantMessageId)).toMatchObject({ role: 'assistant', runId: response.runId, runStatus: 'succeeded' });
    // The prompt carried the skeletons and the request facts, never the full page or a spec.
    const prompt = await latestPrompt();
    expect(prompt).toContain('## Requirement spec request');
    expect(prompt).toContain('"baseFingerprint": null');
    expect(prompt).toContain(`### ${ORDER_PAGE}`);
    expect(prompt).toContain('data-od-id="approve-note-input"');
    expect(prompt).not.toContain('font:14px sans-serif');
    expect(prompt).toContain('## Requirement spec draft contract');
    // Files, version, outdated.
    const spec = await readSpec(project.id);
    expect(spec.screens.map((s) => s.id).sort()).toEqual(['screen.approve', 'screen.order-list']);
    expect(allSections(spec)).toHaveLength(13);
    expect(spec.screens[0]!.sections.fields!.generatedBy).toEqual({ runId: response.runId, agentId: 'cursor-agent' });
    const html = await readFile(path.join(project.dir, PROJECT_DOCUMENT_PATH), 'utf8');
    expect(html).toContain('data-od-spec-section="screen.order-list.fields"');
    await expect(readFile(path.join(project.dir, PROJECT_SPEC_DRAFT_PATH), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(readFile(path.join(project.dir, PROJECT_SPEC_LOCK_PATH), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
    const versionFiles = await json<{ files: Array<{ path: string }> }>(await fetch(`${baseUrl}/api/projects/${project.id}/history/${runVersion.versionId}`));
    expect(versionFiles.files.map((f) => f.path)).toEqual(expect.arrayContaining([PROJECT_SPEC_PATH, PROJECT_DOCUMENT_PATH, PROJECT_FLOW_SUMMARY_PATH]));
    expect((await outdated(project.id)).sections).toEqual([]);

    // One field renamed in the workspace → exactly the three sections citing it.
    await writeFile(path.join(project.dir, ORDER_PAGE), EDITED_PAGE);
    const report = await outdated(project.id);
    expect(report.sections.map((row) => row.id).sort()).toEqual(STALE_SECTIONS);
    expect(report.sections.every((row) => row.reasons.length === 1 && row.reasons[0]!.kind === 'element-missing')).toBe(true);
    expect(report.flowSourceDigest).not.toBe(spec.flow.body.flowSourceDigest);
    expect(report.specFingerprint).toBe(spec.fingerprint);

    // Regenerate those three through the endpoint `od doc spec update --outdated` uses.
    const before = new Map(allSections(spec).map(({ section }) => [section.id, JSON.stringify(section)]));
    process.env.OD_MOCKS_TRACE = 'h4-spec-sections';
    const seen = new Set((await history(project.id)).versions.map((v) => v.versionId));
    const accepted = await post(`/api/projects/${project.id}/spec/update`, {
      mode: 'sections', sectionIds: report.sections.map((row) => row.id), baseFingerprint: report.specFingerprint,
      reason: report.sections.map((row) => ({ sectionId: row.id, reasons: row.reasons })),
      conversationId: response.conversationId, agentId: 'cursor-agent',
    });
    expect(accepted.status, await accepted.clone().text()).toBe(202);
    const second = await json<ProjectSpecUpdateResponse>(accepted);
    expect(second.conversationId).toBe(response.conversationId);
    const secondStatus = await waitForRun(second.runId);
    expect(secondStatus.projectDocumentDelivery, JSON.stringify(secondStatus.projectDocumentDelivery)).toMatchObject({ status: 'delivered', issues: [] });
    expect(secondStatus.projectDocumentDelivery!.sections!.map((row) => [row.id, row.outcome]).sort()).toEqual(REGENERATED.map((id) => [id, 'replaced']));
    await waitForVersion(project.id, seen, 'run');
    const sectionsPrompt = await latestPrompt();
    expect(sectionsPrompt).toContain('Update ONLY these 3 section(s)');
    expect(sectionsPrompt).toContain('elements no longer in `pages/order-list.html`: `approve-note-input`');
    expect(sectionsPrompt).toContain('Read-only context');
    expect(sectionsPrompt).toContain('`screen.order-list.stateMachine`: states: pending, approved');
    expect(sectionsPrompt).not.toContain(`### ${APPROVE_PAGE}`);
    expect(sectionsPrompt).toContain('data-od-id="note-input"');

    const after = await readSpec(project.id);
    const afterHtml = await readFile(path.join(project.dir, PROJECT_DOCUMENT_PATH), 'utf8');
    for (const { section } of allSections(after)) {
      if (REGENERATED.includes(section.id)) {
        expect(section.generatedAt).not.toBe(spec.screens[0]!.sections.fields!.generatedAt);
        expect(section.generatedBy).toEqual({ runId: second.runId, agentId: 'cursor-agent' });
        expect(JSON.stringify(section)).toContain('note-input');
      } else {
        expect(JSON.stringify(section)).toBe(before.get(section.id));
        expect(extractProjectSpecSectionHtml(afterHtml, section.id)).toBe(extractProjectSpecSectionHtml(html, section.id));
      }
    }
    expect(after.screens[0]!.sections.fields!.body.fields[0]!.elementId).toBe('note-input');
    // The page edit was recorded as a version when the run was prepared (the
    // regenerated sections cite it), so the order screen's other five sections
    // are now stale for that page change only — none of them lost an element,
    // none of the regenerated ones is listed.
    const finalReport = await outdated(project.id);
    expect(finalReport.sections.map((row) => row.id).sort()).toEqual(['flow.order-approval', 'screen.order-list.acceptance', 'screen.order-list.entryExit', 'screen.order-list.purpose', 'screen.order-list.questions', 'screen.order-list.stateMachine']);
    expect(finalReport.sections.every((row) => row.reasons.length === 1 && row.reasons[0]!.kind === 'page-changed')).toBe(true);
  }, 180_000);

  it('a second update while a run holds the lock is 409 SPEC_UPDATE_BUSY; a spec edited during the run is a spec_conflict', async () => {
    const project = await setUpProject('h4-spec-busy');
    const first = await generateFull(project.id);
    expect(first.status.projectDocumentDelivery?.status).toBe('delivered');
    const spec = await readSpec(project.id);
    await writeFile(path.join(project.dir, ORDER_PAGE), EDITED_PAGE);
    const report = await outdated(project.id);
    const hold = path.join(tmpdir(), `od-h4-hold-${randomUUID()}`);
    await writeFile(hold, 'hold');
    process.env.OD_MOCKS_HOLD_FILE = hold;
    process.env.OD_MOCKS_TRACE = 'h4-spec-sections';
    try {
      const body = { mode: 'sections', sectionIds: report.sections.map((row) => row.id), baseFingerprint: report.specFingerprint, agentId: 'cursor-agent' };
      const accepted = await post(`/api/projects/${project.id}/spec/update`, body);
      expect(accepted.status, await accepted.clone().text()).toBe(202);
      const running = await json<ProjectSpecUpdateResponse>(accepted);
      const busy = await post(`/api/projects/${project.id}/spec/update`, body);
      expect(busy.status).toBe(409);
      expect(await json<{ error: { code: string }; runId: string }>(busy)).toMatchObject({ error: { code: 'SPEC_UPDATE_BUSY' }, runId: running.runId });
      // Someone answers a question by hand while the run is still working: the spec's fingerprint moves.
      const patched = await fetch(`${baseUrl}/api/projects/${project.id}/spec/questions/g1`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ status: 'dropped' }) });
      expect(patched.status).toBe(200);
      const edited = await readSpec(project.id);
      expect(edited.fingerprint).not.toBe(spec.fingerprint);
      await rm(hold, { force: true });
      const status = await waitForRun(running.runId);
      expect(status.status).toBe('succeeded');
      expect(status.projectDocumentDelivery).toMatchObject({ status: 'incomplete', issues: ['spec_conflict'] });
      expect(status.projectDocumentDelivery!.sections!.every((row) => row.outcome === 'rejected' && row.issue === 'spec_conflict')).toBe(true);
      // Nothing was written: the hand edit is what the spec holds; the lock and draft are gone.
      expect(await readSpec(project.id)).toEqual(edited);
      await expect(readFile(path.join(project.dir, PROJECT_SPEC_LOCK_PATH), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
      await expect(readFile(path.join(project.dir, PROJECT_SPEC_DRAFT_PATH), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
      // A stale base is refused before any run starts.
      const stale = await post(`/api/projects/${project.id}/spec/update`, body);
      expect(stale.status).toBe(409);
      expect((await json<{ error: { code: string } }>(stale)).error.code).toBe('SPEC_BASE_STALE');
      // The retry button re-issues the ended run's own request against the CURRENT spec (the web sends only `retryOfRunId`).
      const retried = await post(`/api/projects/${project.id}/spec/update`, { retryOfRunId: running.runId, agentId: 'cursor-agent' });
      expect(retried.status, await retried.clone().text()).toBe(202);
      const retry = await json<ProjectSpecUpdateResponse>(retried);
      expect(retry.conversationId).toBe(running.conversationId);
      const retryStatus = await waitForRun(retry.runId);
      expect(retryStatus.projectDocumentDelivery, JSON.stringify(retryStatus.projectDocumentDelivery)).toMatchObject({ status: 'delivered' });
      expect(retryStatus.projectDocumentDelivery!.sections!.map((row) => [row.id, row.outcome]).sort()).toEqual(STALE_SECTIONS.map((id) => [id, 'replaced']));
      expect((await post(`/api/projects/${project.id}/spec/update`, { retryOfRunId: 'no-such-run' })).status).toBe(400);
    } finally {
      delete process.env.OD_MOCKS_HOLD_FILE;
      await rm(hold, { force: true });
    }
  }, 180_000);

  it('a draft with a dangling element is partial: the good section is replaced, the bad one keeps its bytes and is reported section-rejected', async () => {
    const project = await setUpProject('h4-spec-partial');
    await generateFull(project.id);
    const spec = await readSpec(project.id);
    await writeFile(path.join(project.dir, ORDER_PAGE), EDITED_PAGE);
    const report = await outdated(project.id);
    process.env.OD_MOCKS_TRACE = 'h4-spec-sections-partial';
    const accepted = await post(`/api/projects/${project.id}/spec/update`, { mode: 'sections', sectionIds: ['screen.order-list.fields', 'screen.order-list.rules'], baseFingerprint: report.specFingerprint, agentId: 'cursor-agent' });
    expect(accepted.status, await accepted.clone().text()).toBe(202);
    const status = await waitForRun((await json<ProjectSpecUpdateResponse>(accepted)).runId);
    expect(status.projectDocumentDelivery).toMatchObject({ status: 'partial' });
    expect(status.projectDocumentDelivery!.issues).toEqual(expect.arrayContaining(['section_rejected', 'dangling_element_ref']));
    const outcomes = Object.fromEntries(status.projectDocumentDelivery!.sections!.map((row) => [row.id, row]));
    expect(outcomes['screen.order-list.fields']).toMatchObject({ outcome: 'rejected', issue: 'dangling_element_ref' });
    expect(outcomes['screen.order-list.rules']).toMatchObject({ outcome: 'replaced' });
    expect(outcomes['screen.order-list.purpose']).toMatchObject({ outcome: 'rejected', issue: 'unrequested' });
    const after = await readSpec(project.id);
    expect(JSON.stringify(after.screens[0]!.sections.fields)).toBe(JSON.stringify(spec.screens[0]!.sections.fields));
    expect(after.screens[0]!.sections.rules!.body.rules[0]!.elementIds).toEqual(['note-input', 'agree-btn']);
    const next = await outdated(project.id);
    // The kept section still cites the pre-edit version, so it is stale for the page change too.
    expect(next.sections.find((row) => row.id === 'screen.order-list.fields')!.reasons.map((r) => r.kind).sort()).toEqual(['element-missing', 'page-changed', 'section-rejected']);
    expect(next.sections.some((row) => row.id === 'screen.order-list.rules')).toBe(false);
  }, 180_000);

  it('migrates an old HTML document: the run reads it as reference, the merge keeps it as project.spec.v1.html and the snapshot id survives', async () => {
    const project = await setUpProject('h4-spec-migrate');
    const legacy = `<!doctype html><html><head><style>.x{}</style></head><body><h1>订单审批</h1>
<figure class="snap" data-od-snapshot="order-list" data-src="../${ORDER_PAGE}" data-viewport="1440x900"><figcaption>列表</figcaption></figure>
<ol class="questions"><li>驳回是否需要原因？</li></ol></body></html>`;
    await recordVersion(project.id, PROJECT_DOCUMENT_PATH, legacy);
    const notFound = await fetch(`${baseUrl}/api/projects/${project.id}/spec`);
    expect(notFound.status).toBe(404);
    expect(await json<{ legacyHtml: boolean }>(notFound)).toMatchObject({ legacyHtml: true });
    // A full generation of a project with the old document must name the migration explicitly, and only that path.
    expect((await post(`/api/projects/${project.id}/spec/update`, { mode: 'full', baseFingerprint: null, migrateFrom: 'docs/other.html' })).status).toBe(400);
    // The legacy document's 1440x900 figure is a Flow node of its own.
    const flowBefore = await json<{ sourceDigest: string; nodes: Array<{ id: string }> }>(await fetch(`${baseUrl}/api/projects/${project.id}/flow`));
    expect(flowBefore.nodes.some((node) => node.id.endsWith('viewport=1440x900'))).toBe(true);
    const { status, runVersion } = await generateFull(project.id, { migrateFrom: PROJECT_DOCUMENT_PATH });
    // The kept copy still carries that figure, so the node stays; only a deleted v1 would retire it.
    const flowAfter = await json<typeof flowBefore>(await fetch(`${baseUrl}/api/projects/${project.id}/flow`));
    expect(flowAfter.sourceDigest).toBe(flowBefore.sourceDigest);
    expect(status.projectDocumentDelivery, JSON.stringify(status.projectDocumentDelivery)).toMatchObject({ status: 'delivered' });
    expect(status.projectDocumentDelivery!.written).toEqual(expect.arrayContaining([PROJECT_SPEC_PATH, PROJECT_DOCUMENT_PATH, PROJECT_SPEC_LEGACY_DOCUMENT_PATH]));
    const prompt = await latestPrompt();
    expect(prompt).toContain('Previous document (`docs/project.spec.html`), to migrate');
    expect(prompt).toContain('data-od-snapshot="order-list"');
    expect(prompt).not.toContain('.x{}');
    expect(prompt).toContain('Migration: the request carries the previous HTML document');
    expect(await readFile(path.join(project.dir, PROJECT_SPEC_LEGACY_DOCUMENT_PATH), 'utf8')).toBe(legacy);
    const html = await readFile(path.join(project.dir, PROJECT_DOCUMENT_PATH), 'utf8');
    expect(html).toContain('data-od-spec-section=');
    const spec = await readSpec(project.id);
    expect(spec.screens.find((s) => s.id === 'screen.order-list')!.sections.annotations!.body.snapshot.id).toBe('order-list');
    const versionFiles = await json<{ files: Array<{ path: string }> }>(await fetch(`${baseUrl}/api/projects/${project.id}/history/${runVersion.versionId}`));
    expect(versionFiles.files.map((f) => f.path)).toEqual(expect.arrayContaining([PROJECT_SPEC_LEGACY_DOCUMENT_PATH, PROJECT_SPEC_PATH]));
  }, 180_000);

  it('a canceled run releases the lock and removes its draft; a dead run\'s lock and draft are taken over, never merged', async () => {
    const project = await setUpProject('h4-spec-cancel');
    await generateFull(project.id);
    await writeFile(path.join(project.dir, ORDER_PAGE), EDITED_PAGE);
    const report = await outdated(project.id);
    const body = { mode: 'sections', sectionIds: report.sections.map((row) => row.id), baseFingerprint: report.specFingerprint, agentId: 'cursor-agent' };
    const hold = path.join(tmpdir(), `od-h4-cancel-${randomUUID()}`);
    await writeFile(hold, 'hold');
    process.env.OD_MOCKS_HOLD_FILE = hold;
    process.env.OD_MOCKS_TRACE = 'h4-spec-sections';
    try {
      const accepted = await post(`/api/projects/${project.id}/spec/update`, body);
      expect(accepted.status, await accepted.clone().text()).toBe(202);
      const running = await json<ProjectSpecUpdateResponse>(accepted);
      const lock = JSON.parse(await readFile(path.join(project.dir, PROJECT_SPEC_LOCK_PATH), 'utf8')) as { runId: string };
      expect(lock.runId).toBe(running.runId);
      // A draft left by "someone else" while the run holds the lock still belongs to the lock holder's slot.
      await writeFile(path.join(project.dir, PROJECT_SPEC_DRAFT_PATH), '{"version":2,"mode":"sections","baseFingerprint":null,"sections":[]}');
      const canceled = await post(`/api/runs/${running.runId}/cancel`, {});
      expect(canceled.status, await canceled.clone().text()).toBeLessThan(300);
      const status = await waitForRun(running.runId);
      expect(status.status).toBe('canceled');
      // Cleanup is tied to the FINAL terminal state, not to the close handler's success branch.
      const deadline = Date.now() + 10_000;
      for (;;) {
        const lockGone = await readFile(path.join(project.dir, PROJECT_SPEC_LOCK_PATH), 'utf8').then(() => false, () => true);
        const draftGone = await readFile(path.join(project.dir, PROJECT_SPEC_DRAFT_PATH), 'utf8').then(() => false, () => true);
        if (lockGone && draftGone) break;
        if (Date.now() > deadline) throw new Error('lock/draft not cleaned after cancel');
        await new Promise((r) => setTimeout(r, 100));
      }
      expect(await readSpec(project.id)).toMatchObject({ fingerprint: report.specFingerprint });
    } finally {
      delete process.env.OD_MOCKS_HOLD_FILE;
      await rm(hold, { force: true });
    }
    // A lock whose run the daemon no longer knows (a restart) is stale: the next
    // update takes it over and discards the orphaned draft instead of merging it.
    await mkdir(path.join(project.dir, 'od-spec'), { recursive: true });
    await writeFile(path.join(project.dir, PROJECT_SPEC_LOCK_PATH), JSON.stringify({ runId: `gone-${randomUUID()}`, at: new Date().toISOString() }));
    await writeFile(path.join(project.dir, PROJECT_SPEC_DRAFT_PATH), JSON.stringify({ version: 2, mode: 'sections', baseFingerprint: report.specFingerprint, sections: [{ id: 'screen.order-list.fields', kind: 'fields', body: { fields: [{ id: 'ghost', label: 'orphan', source: 'system', required: false }] }, sourceRefs: [{ file: ORDER_PAGE }] }] }));
    const accepted = await post(`/api/projects/${project.id}/spec/update`, body);
    expect(accepted.status, await accepted.clone().text()).toBe(202);
    const takeover = await json<ProjectSpecUpdateResponse>(accepted);
    const status = await waitForRun(takeover.runId);
    expect(status.projectDocumentDelivery, JSON.stringify(status.projectDocumentDelivery)).toMatchObject({ status: 'delivered' });
    const after = await readSpec(project.id);
    expect(JSON.stringify(after.screens[0]!.sections.fields)).not.toContain('orphan');
    expect(after.screens[0]!.sections.fields!.body.fields[0]!.elementId).toBe('note-input');
  }, 180_000);

  it('od doc spec update --outdated --follow runs the section regeneration end to end', async () => {
    const project = await setUpProject('h4-spec-cli');
    await generateFull(project.id);
    const spec = await readSpec(project.id);
    await writeFile(path.join(project.dir, ORDER_PAGE), EDITED_PAGE);
    await outdated(project.id);
    process.env.OD_MOCKS_TRACE = 'h4-spec-sections';
    const env: NodeJS.ProcessEnv = { ...process.env };
    delete env.OD_PROJECT_ID;
    // A timeout or a CLI that never started throws with the elapsed time, budget and stream tails.
    const run = async (args: string[]) => {
      const { stdout, stderr, code } = await runOdCli(['doc', 'spec', 'update', '--project', project.id, '--daemon-url', baseUrl, '--agent', 'cursor-agent', ...args], { localBudgetMs: 120_000, cwd: REPO_ROOT, env, maxBuffer: 8 * 1024 * 1024 });
      return { stdout, stderr, code };
    };
    // Without --yes on a non-TTY: the plan, exit 2, no run.
    const plan = await run(['--outdated']);
    expect(plan.code).toBe(2);
    expect(plan.stderr).toContain('screen.order-list.fields');
    expect(plan.stderr).toContain('pass --yes to confirm');
    const seen = new Set((await history(project.id)).versions.map((v) => v.versionId));
    const followed = await run(['--outdated', '--follow', '--yes', '--json']);
    expect(followed.code, followed.stderr).toBe(0);
    const lines = followed.stdout.trim().split('\n');
    const final = JSON.parse(lines[lines.length - 1]!) as { runId: string; request: { mode: string; sectionIds: string[] }; status: string; projectDocumentDelivery: ProjectDocumentDelivery };
    expect(final.request.mode).toBe('sections');
    expect(final.request.sectionIds.sort()).toEqual(REGENERATED);
    expect(final.status).toBe('succeeded');
    expect(final.projectDocumentDelivery, JSON.stringify(final.projectDocumentDelivery)).toMatchObject({ status: 'delivered', issues: [] });
    expect(lines.some((line) => line.includes('"event":"end"'))).toBe(true);
    await waitForVersion(project.id, seen, 'run').catch(async (error) => { throw new Error(`${(error as Error).message}; history=${JSON.stringify((await history(project.id)).versions)} delivery=${JSON.stringify(final.projectDocumentDelivery)}`); });
    const after = await readSpec(project.id);
    expect(after.screens[0]!.sections.fields!.generatedBy).toEqual({ runId: final.runId, agentId: 'cursor-agent' });
    expect(JSON.stringify(after.screens[0]!.sections.purpose)).toBe(JSON.stringify(spec.screens[0]!.sections.purpose));
    // --json keeps stdout machine-readable: the progress line went to stderr.
    expect(followed.stdout).not.toContain('[doc] started');
    expect(followed.stderr).toContain('[doc] started');
    // What is left is the page change the run recorded for the screen's other sections; the plan names them and starts nothing.
    const remaining = await run(['--outdated']);
    expect(remaining.code).toBe(2);
    expect(remaining.stderr).toContain('screen.order-list.purpose');
    expect(remaining.stderr).not.toContain('screen.order-list.fields');
  }, 240_000);
});
