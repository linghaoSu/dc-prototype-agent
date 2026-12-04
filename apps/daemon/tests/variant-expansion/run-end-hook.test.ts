// H5 V2 review item 1 — the run-end hook checks ONE document per design-system
// load. `add-state` branches are JavaScript, so the static page is a single
// document: it is checked once and recorded on every state as a page-level
// result (`conformanceScope: 'page'`), never as N copies of the same count
// dressed up as per-state verdicts. `copy-page` copies are distinct documents,
// each checked, still with one design-system load for the run.

import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { variantCopyFile, type DesignConformanceReport, type PageVariantsIndex } from '@open-design/contracts';
import type { ChatRun } from '../../src/runtimes/chat-run-records.js';
import { createRunEndHooks, type RunEndHookDeps } from '../../src/runtimes/run-end-hooks.js';
import { createDesignConformanceService } from '../../src/services/design-conformance/service.js';

const tempDirs: string[] = [];
afterEach(async () => { await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true }))); });

const PAGE = (states: string[]) => `<!doctype html><html><head><title>t</title></head><body><main data-od-id="main"><span style="color:#ff00aa">x</span></main>
<script>var state = new URLSearchParams(location.search).get('od-state');${states.map((s) => ` if (state === ${JSON.stringify(s)}) {}`).join('')}</script></body></html>`;

async function projectsRoot(projectId: string, files: Record<string, string>): Promise<{ projectsDir: string; projectRoot: string }> {
  const projectsDir = await mkdtemp(path.join(os.tmpdir(), 'od-h5-hook-'));
  tempDirs.push(projectsDir);
  const projectRoot = path.join(projectsDir, projectId);
  for (const [rel, content] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(projectRoot, rel)), { recursive: true });
    await writeFile(path.join(projectRoot, rel), content, 'utf8');
  }
  return { projectsDir, projectRoot };
}

function makeDeps(run: ChatRun, projectsDir: string, cwd: string, overrides: Partial<RunEndHookDeps>): { deps: RunEndHookDeps; diagnostics: Array<Record<string, unknown>> } {
  const diagnostics: Array<Record<string, unknown>> = [];
  const unreachable = (name: string) => () => { throw new Error(`${name} must not be called`); };
  const deps: RunEndHookDeps = {
    run, cwd, currentPrompt: null, message: null, streamFormat: 'json', designTemplate: null,
    projectRecord: { id: run.projectId!, designSystemId: 'user:ds', metadata: {} } as RunEndHookDeps['projectRecord'],
    designSystemSelection: null, designSystemComponentCatalog: null, designTemplatePage: null, designTemplateResolution: null, designAuthority: null, strategyTaskAtStart: null,
    db: {} as RunEndHookDeps['db'], projectsDir,
    runs: { emit: (_run, _event, data) => { diagnostics.push(data); }, isTerminal: () => false, persistState: () => undefined },
    analytics: null, getAppVersion: () => 'test',
    runArtifactBaselines: { peek: () => undefined, take: () => undefined },
    strategyWriteEvidence: { finish: () => undefined },
    chatArtifacts: { blobs: {} as RunEndHookDeps['chatArtifacts']['blobs'] },
    desktopArtifactExporter: unreachable('exporter') as never, emitProjectEvent: () => undefined,
    loadDesignTemplatePage: unreachable('loadDesignTemplatePage') as never,
    projectSpecService: { revertUnmanagedWrites: unreachable('x') as never, refreshAfterRun: unreachable('x') as never, mergeDraft: unreachable('x') as never },
    acquireDesignRuntimeSourceAuthority: unreachable('x') as never, generationScope: () => null,
    projectHistory: { available: false, list: unreachable('x') as never, commitRun: unreachable('x') as never },
    projectFlowService: { status: unreachable('x') as never }, gitlabProjectRecord: () => null, gitlabOwnLine: { push: unreachable('x') as never },
    ...overrides,
  };
  return { deps, diagnostics };
}

function countingService() {
  let loads = 0;
  const service = createDesignConformanceService({
    loadDesignSystem: async (id) => { loads += 1; return { id, title: 'ds', sources: { tokensCss: ':root{--accent:#226BDB}' } }; },
    readProjectFile: async () => null,
    patchArtifactManifestMetadata: async () => null,
  });
  return { service, loads: () => loads };
}

async function readIndex(projectRoot: string, rel: string): Promise<PageVariantsIndex> {
  const manifest = JSON.parse(await readFile(path.join(projectRoot, `${rel}.artifact.json`), 'utf8')) as { metadata: { variants: PageVariantsIndex } };
  return manifest.metadata.variants;
}

describe('recordVariantStatesBeforeSuccess: one design-system load, one document per check', () => {
  it('add-state: two states → the design system loads once and both carry the same page-scoped summary', async () => {
    const { projectsDir, projectRoot } = await projectsRoot('p1', { 'list.html': PAGE(['data:empty', 'data:error']) });
    const run = { id: 'run-1', projectId: 'p1', status: 'running', events: [], clients: new Set(), variantExpansion: { file: 'list.html', mode: 'add-state', states: [
      { state: 'data:empty', label: '空', axes: { data: 'empty' } }, { state: 'data:error', label: '错', axes: { data: 'error' } },
    ] } } as unknown as ChatRun;
    const { service, loads } = countingService();
    let checks = 0;
    const counting = { designSystemIdFor: service.designSystemIdFor, checker: async (...args: Parameters<typeof service.checker>) => { const fn = await service.checker(...args); return fn && ((input: { html: string; file?: string }): DesignConformanceReport => { checks += 1; return fn(input); }); } };
    const { deps, diagnostics } = makeDeps(run, projectsDir, projectRoot, { designConformance: counting });
    await createRunEndHooks(deps).recordVariantStatesBeforeSuccess();
    expect(diagnostics.map((d) => d.type)).toEqual(['variant_states_recorded']);
    expect(loads()).toBe(1);
    expect(checks).toBe(1);
    const index = await readIndex(projectRoot, 'list.html');
    expect(index.states.map((s) => s.state)).toEqual(['data:empty', 'data:error']);
    for (const entry of index.states) {
      expect(entry.conformanceScope).toBe('page');
      expect(entry.conformance?.issueCount).toBeGreaterThan(0);
    }
    expect(index.states[0]!.conformance).toEqual(index.states[1]!.conformance);
  });

  it('copy-page: two copies → one load, one check per copy, each copy-scoped', async () => {
    const copyA = variantCopyFile('list.html', 'data:empty'), copyB = variantCopyFile('list.html', 'data:error');
    expect(copyA).toMatch(/^list\.variants\/data-empty-[0-9a-f]{6}\.html$/);
    const { projectsDir, projectRoot } = await projectsRoot('p2', {
      'list.html': PAGE([]),
      [copyA]: '<!doctype html><html><head></head><body data-od-variant-of="data:empty"><main data-od-id="main">empty</main></body></html>',
      [copyB]: '<!doctype html><html><head></head><body data-od-variant-of="data:error"><main data-od-id="main"><b style="color:#ff00aa">e</b></main></body></html>',
    });
    const run = { id: 'run-2', projectId: 'p2', status: 'running', events: [], clients: new Set(), variantExpansion: { file: 'list.html', mode: 'copy-page', states: [
      { state: 'data:empty', label: '空', axes: {} }, { state: 'data:error', label: '错', axes: {} },
    ] } } as unknown as ChatRun;
    const { service, loads } = countingService();
    let checks = 0;
    const counting = { designSystemIdFor: service.designSystemIdFor, checker: async (...args: Parameters<typeof service.checker>) => { const fn = await service.checker(...args); return fn && ((input: { html: string; file?: string }): DesignConformanceReport => { checks += 1; return fn(input); }); } };
    const { deps } = makeDeps(run, projectsDir, projectRoot, { designConformance: counting });
    await createRunEndHooks(deps).recordVariantStatesBeforeSuccess();
    expect(loads()).toBe(1);
    expect(checks).toBe(2);
    const index = await readIndex(projectRoot, 'list.html');
    expect(index.copies).toEqual([{ state: 'data:empty', file: copyA }, { state: 'data:error', file: copyB }]);
    expect(index.states.map((s) => s.conformanceScope)).toEqual(['copy', 'copy']);
    expect(index.states[0]!.conformance).not.toEqual(index.states[1]!.conformance);
  });
});
