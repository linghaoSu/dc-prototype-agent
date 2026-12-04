import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createDesignRuntimeStore, migrateDesignRuntimeStore } from '../../../src/storage/design-runtime-store.js';
import { projectComponentFixture } from '../../fixtures/design-runtime/project-components.js';
import { createProjectDesignRuntimeService } from '../../../src/services/design-runtime/project-service.js';
import { mixedProjectCompilerRequest } from '../../fixtures/design-runtime/compiler-selections.js';
import { compileComponentRegistry } from '../../../src/services/design-runtime/registry-compiler.js';

const sfc = (props: string) => `<script setup lang="ts">defineProps<${props}>();</script><template><div /></template>`;
const source = sfc("{ variant?: 'primary' | 'secondary' }");
const selection = { framework: 'vue' as const, sourcePath: 'src/Button.vue', exportName: 'default', componentId: 'button', codeComponentId: 'ui/Button' };
const cardSelection = { ...selection, sourcePath: 'src/Card.vue', componentId: 'card', codeComponentId: 'ui/Card' };
const proofSelection = { ...selection, storySources: [{ sourcePath: 'src/Button.stories.ts', selections: [{ id: 'primary', exportName: 'Primary' }] }] };
const storySource = "import type {Props} from './types'; import Button from './Button.vue'; export default { component: Button }; export const Primary = { args: { variant: 'primary' } };";
const request = { expectedRevision: 0, designSystemId: 'test', selections: [selection] };
let db: Database.Database;
afterEach(() => db?.close());

function setup(readSource = vi.fn(async (_projectId: string, path: string) => path === 'src/Card.vue' ? sfc('{ title: string }') : source)) {
  db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  db.exec("CREATE TABLE projects (id TEXT PRIMARY KEY); INSERT INTO projects VALUES ('project');");
  migrateDesignRuntimeStore(db);
  const store = createDesignRuntimeStore(db);
  const service = createProjectDesignRuntimeService({ store, readSource });
  return { store, service, readSource };
}

describe('project design runtime service', () => {
  it('retains historical React metadata while rejecting new React compilation before source access', async () => {
    const { service, store, readSource } = setup();
    const compiled = compileComponentRegistry({ designSystemId: 'test', selections: [{ sourcePath: 'src/Old.tsx', sourceText: 'export function Old() {}', exportName: 'Old', componentId: 'old', codeComponentId: 'ui/Old' }] });
    const initial = store.read('project');
    const historical = store.write('project', 0, { ...initial, registry: compiled.registry, codeIndex: { ...compiled.codeIndex, id: 'project' }, bindings: { ...initial.bindings, bindings: compiled.bindings } });
    await expect(service.compile('project', { ...request, expectedRevision: historical.revision, selections: [{ ...selection, framework: 'react', sourcePath: 'src/Old.tsx', exportName: 'Old' }] })).rejects.toMatchObject({ status: 410, code: 'CAPABILITY_RETIRED' });
    expect(readSource).not.toHaveBeenCalled();
    expect(service.get('project')).toEqual(historical);
    expect(service.components('project').components[0]?.id).toBe('old');
  });

  it('pins the bounded source authority across recursive reads and rejects final root or permission changes atomically', async () => {
    const { store, readSource } = setup();
    const files = new Map([['src/Button.vue', source], ['src/Button.stories.ts', storySource], ['src/types.ts', "export interface Props{variant?:'primary'|'secondary'}"]]);
    let changed = false;
    const events: string[] = [];
    const acquireCompilationAuthority = vi.fn(async () => ({
      identity: 'captured-project-root',
      readSourceFile: async (path: string) => { events.push(path); const content = files.get(path); if (content === undefined) throw new Error('Missing source'); return { path, encoding: 'utf8' as const, content }; },
      assertCurrent: async () => { events.push('authority'); if (changed) throw new Error('Project root changed'); },
      assertCurrentSync: () => { events.push('final-authority'); if (changed) throw new Error('Project root changed'); },
    }));
    const service = createProjectDesignRuntimeService({ store, readSource, acquireCompilationAuthority });
    const reauthorize = vi.fn(async () => { events.push('permission'); });
    const first = await service.compile('project', { ...request, selections: [proofSelection] }, reauthorize);
    expect(acquireCompilationAuthority).toHaveBeenCalledTimes(1);
    expect(readSource).not.toHaveBeenCalled();
    expect(events).toEqual(['src/Button.vue', 'src/Button.stories.ts', 'src/types.ts', 'src/Button.vue', 'src/Button.stories.ts', 'src/types.ts', 'authority', 'permission', 'final-authority']);
    await expect(service.compile('project', { ...request, selections: [proofSelection], expectedRevision: first.revision }, async () => { changed = true; })).rejects.toThrow('Project root changed');
    expect(store.read('project')).toEqual(first);
    changed = false;
    await expect(service.compile('project', { ...request, selections: [proofSelection], expectedRevision: first.revision }, async () => { throw new Error('Permission revoked'); })).rejects.toThrow('Permission revoked');
    expect(store.read('project')).toEqual(first);
  });

  it('reads grouped story files through project authority, rechecks their bytes, and persists independent Vue compilation atomically', async () => {
    const mixed = mixedProjectCompilerRequest();
    const request = { ...mixed.request, selections: mixed.request.selections.filter((item) => item.framework === 'vue') };
    const sources = new Map([...mixed.sources].filter(([path]) => path.startsWith('src/VueButton')));
    const read = vi.fn(async (_project: string, path: string) => { const text = sources.get(path); if (text === undefined) throw new Error('Missing source'); return text; });
    const { service } = setup(read);
    const state = await service.compile('project', request);
    for (const path of sources.keys()) expect(read.mock.calls.filter((call) => call[1] === path)).toHaveLength(2);
    expect(new Set(read.mock.calls.map((call) => call[1]))).toEqual(new Set(sources.keys()));
    expect(state.registry!.components.map((component) => component.stories?.length)).toEqual([1]);
    expect(JSON.stringify(state)).not.toContain('sourceText');
    sources.set('src/VueButton.stories.ts', 'export default { component: Unknown }; export const Primary = {};');
    await expect(service.compile('project', { ...request, expectedRevision: state.revision })).rejects.toThrow();
    expect(service.get('project')).toEqual(state);
    sources.delete('src/VueButton.stories.ts');
    await expect(service.compile('project', { ...request, expectedRevision: state.revision })).rejects.toMatchObject({ code: 'DESIGN_RUNTIME_SOURCE_UNAVAILABLE' });
    expect(service.get('project')).toEqual(state);
  });
  it('reads selected sources once per proof pass, retains deterministic metadata, and never persists source text', async () => {
    const { service, readSource } = setup();
    const state = await service.compile('project', { ...request, selections: [selection, cardSelection] });
    expect(readSource.mock.calls).toEqual([['project', 'src/Button.vue'], ['project', 'src/Card.vue'], ['project', 'src/Button.vue'], ['project', 'src/Card.vue']]);
    expect(state.revision).toBe(1);
    expect(state.codeIndex.id).toBe('project');
    expect(state.bindings.id).toBe('project');
    expect(state.registry?.components.map((entry) => entry.id)).toEqual(['button', 'card']);
    const persisted = db.prepare('SELECT state_json FROM project_design_runtime').get() as { state_json: string };
    expect(persisted.state_json).not.toContain('sourceText');
    expect(persisted.state_json).not.toContain('defineProps');
    expect(service.components('project', 'BUTTON').components.map((entry) => entry.id)).toEqual(['button']);
    expect(service.codeComponents('project', 'src/card card').components.map((entry) => entry.id)).toEqual(['ui/Card']);
    expect(service.validate('project', { component: 'ds:test/button', props: { variant: 'filled' } }).diagnostics[0]?.code).toBe('ODDS1003');
  });

  it('checks Vue story type dependencies and rejects changed proof bytes before persisting', async () => {
    const files = new Map([['src/Button.vue', source], ['src/Button.stories.ts', storySource], ['src/types.ts', "export interface Props{variant?:'primary'|'secondary'}"]]);
    const read = vi.fn(async (_project: string, path: string) => { const text = files.get(path); if (text === undefined) throw new Error('Missing'); return text; });
    const { service, store } = setup(read);
    const state = await service.compile('project', { ...request, selections: [proofSelection] });
    expect(state.codeIndex.components[0]!.props.variant).toMatchObject({ type: 'enum', values: ['primary', 'secondary'] });
    let typeReads = 0;
    read.mockImplementation(async (_project, path) => { const text = files.get(path); if (text === undefined) throw new Error('Missing'); return path === 'src/types.ts' && ++typeReads === 2 ? "export interface Props{variant:number}" : text; });
    await expect(service.compile('project', { ...request, selections: [proofSelection], expectedRevision: state.revision })).rejects.toMatchObject({ status: 409 });
    expect(store.read('project')).toEqual(state);
  });

  it('keeps the entire previous state on failed compilation or a registry identity change', async () => {
    const { service, readSource } = setup();
    const first = await service.compile('project', request);
    readSource.mockResolvedValue(sfc('{ nested: object }'));
    await expect(service.compile('project', { ...request, expectedRevision: 1 })).rejects.toThrow('Unsupported');
    await expect(service.compile('project', { ...request, expectedRevision: 1, designSystemId: 'other' })).rejects.toMatchObject({ code: 'DESIGN_RUNTIME_REGISTRY_CHANGE_REQUIRES_UPGRADE' });
    expect(service.get('project')).toEqual(first);
  });

  it('preserves explicit unbind and manual mapping while adding only new binding targets', async () => {
    const { service } = setup();
    let state = await service.compile('project', request);
    const original = state.bindings.bindings[0]!;
    state = await service.bind('project', original.id, { expectedRevision: 1, binding: { ...original, propMappings: [{ designProp: 'variant', codeProp: 'variant' }] } });
    state = await service.compile('project', { ...request, expectedRevision: state.revision });
    expect(state.bindings.bindings[0]?.propMappings).toEqual([{ designProp: 'variant', codeProp: 'variant' }]);
    state = service.unbind('project', original.id, { expectedRevision: state.revision });
    state = await service.compile('project', { ...request, expectedRevision: state.revision, selections: [selection, cardSelection] });
    expect(state.bindings.bindings.find((entry) => entry.id === original.id)?.status).toBe('unbound');
    expect(state.bindings.bindings.find((entry) => entry.componentRef === 'ds:test/card')?.status).toBe('bound');
    expect((await service.resolve('project', original.id)).resolution).toMatchObject({ ok: false, diagnostics: [{ code: 'ODDS3004' }] });
  });

  it('marks changed code stale until explicit revalidation and rejects incompatible manual binding', async () => {
    const { service, readSource } = setup();
    let state = await service.compile('project', request);
    const binding = state.bindings.bindings[0]!;
    if (binding.status !== 'bound') throw new Error('Compiler must establish the fixture binding.');
    readSource.mockResolvedValue(sfc("{ variant?: 'primary' | 'secondary' | 'danger' }"));
    state = await service.compile('project', { ...request, expectedRevision: 1 });
    expect(state.bindings.bindings[0]?.status).toBe('stale');
    await expect(service.bind('project', binding.id, { expectedRevision: 2, binding: { ...binding, codeComponentId: 'missing' } })).rejects.toThrow('does not match');
    state = await service.revalidate('project', binding.id, { expectedRevision: 2 });
    expect(state.bindings.bindings[0]?.status).toBe('bound');
    expect((await service.resolve('project', binding.id)).resolution.ok).toBe(true);
  });

  it('checks revision both before source reads and again after asynchronous compilation', async () => {
    const { service, readSource } = setup();
    const first = await service.compile('project', request);
    const binding = first.bindings.bindings[0]!;
    readSource.mockClear();
    await expect(service.compile('project', request)).rejects.toMatchObject({ expectedRevision: 0, currentRevision: 1 });
    expect(readSource).not.toHaveBeenCalled();
    let finish!: (value: string) => void;
    readSource.mockImplementationOnce(() => new Promise<string>((resolve) => { finish = resolve; }));
    const compiling = service.compile('project', { ...request, expectedRevision: 1 });
    await vi.waitFor(() => expect(finish).toBeTypeOf('function'));
    const unbound = service.unbind('project', binding.id, { expectedRevision: 1 });
    finish(source);
    await expect(compiling).rejects.toMatchObject({ expectedRevision: 1, currentRevision: 2 });
    expect(service.get('project')).toEqual(unbound);
  });
});


describe('project component aggregate integration', () => {
  it('keeps invalid staged changes reviewable, blocks publish/save/compile failures atomically, and retains source instances', async () => {
    const { service, readSource } = setup();
    let state = await service.compile('project', request);
    const definition = {
      schemaVersion: 1 as const, id: 'Local', name: 'Local', revision: 1,
      props: { variant: { type: 'enum' as const, values: ['primary', 'secondary'], required: false, default: 'primary' } },
      template: { schemaVersion: 1 as const, type: 'component' as const, id: 'root', ref: 'ds:test/button' },
      propMappings: [{ prop: 'variant', nodeId: 'root', path: ['props', 'variant'] as ['props', string] }],
    };
    state = service.stageComponent('project', { expectedRevision: state.revision, draftId: 'initial', expectedDefinitionRevision: 0, definition }).state;
    expect(state.document).toBeNull();
    expect(state.projectComponents.components).toEqual([]);
    state = service.publishComponent('project', 'initial', { expectedRevision: state.revision, expectedDefinitionRevision: 0 }).state;
    const document = { schemaVersion: 1 as const, id: 'design', screens: [{ schemaVersion: 1 as const, type: 'screen' as const, id: 'screen', children: [{ schemaVersion: 1 as const, type: 'instance' as const, id: 'instance', ref: 'local:Local', overrides: [] }] }] };
    state = service.saveDocument('project', { expectedRevision: state.revision, document });
    readSource.mockResolvedValue(sfc("{ variant?: 'primary' }"));
    await expect(service.compile('project', { ...request, expectedRevision: state.revision })).rejects.toMatchObject({ code: 'DESIGN_RUNTIME_VALIDATION_FAILED', details: { diagnostics: expect.arrayContaining([expect.objectContaining({ code: 'ODDS4005' })]) } });
    expect(service.get('project')).toEqual(state);
    const badDocument = { ...document, screens: [{ ...document.screens[0]!, children: [{ ...document.screens[0]!.children[0]!, ref: 'local:Missing' }] }] };
    expect(() => service.saveDocument('project', { expectedRevision: state.revision, document: badDocument })).toThrow('invalid component references');
    expect(service.get('project')).toEqual(state);
    const bad = { ...definition, revision: 2, template: { ...definition.template, ref: 'ds:test/Missing' } };
    const staged = service.stageComponent('project', { expectedRevision: state.revision, draftId: 'edit', expectedDefinitionRevision: 1, definition: bad });
    state = staged.state;
    expect(staged.impact.proposed.document).toBeNull();
    expect(state.projectComponents.components[0]).toEqual(definition);
    expect(() => service.publishComponent('project', 'edit', { expectedRevision: state.revision, expectedDefinitionRevision: 1 })).toThrow('blocked');
    expect(service.get('project')).toEqual(state);
    const edited = { ...definition, revision: 2, props: { variant: { ...definition.props.variant, default: 'secondary' } } };
    state = service.stageComponent('project', { expectedRevision: state.revision, draftId: 'edit', expectedDefinitionRevision: 1, definition: edited }).state;
    state = service.publishComponent('project', 'edit', { expectedRevision: state.revision, expectedDefinitionRevision: 1 }).state;
    expect(state.document).toEqual(document);
    expect(state.sharedChanges.history.map((entry) => entry.definition.revision)).toEqual([1, 2]);
    expect(service.resolveDocument('project').resolution.document!.screens[0]!.children[0]).toMatchObject({ type: 'component', props: { variant: 'secondary' } });
    expect(() => service.saveDocument('project', { expectedRevision: state.revision - 1, document })).toThrow('changed; refresh');
  });

  it('records deletion rewrites as new immutable surviving revisions and refuses pending affected drafts', () => {
    const { service, store } = setup();
    const fixture = projectComponentFixture();
    fixture.projectComponents.components.push({ ...structuredClone(fixture.projectComponents.components[0]!), id: 'Button2', name: 'Button2' });
    let state = store.write('project', 0, { ...store.read('project'), registry: fixture.registry, projectComponents: fixture.projectComponents, document: fixture.document });
    const pending = { ...fixture.projectComponents.components[1]!, revision: 2 };
    state = service.stageComponent('project', { expectedRevision: state.revision, draftId: 'pending-card', expectedDefinitionRevision: 1, definition: pending }).state;
    const deletion = { action: { type: 'replace' as const, replacementRef: 'local:Button2' } };
    expect(() => service.deleteComponent('project', 'Button', { expectedRevision: state.revision, ...deletion })).toThrow('pending drafts');
    expect(service.get('project')).toEqual(state);
    state = service.discardComponentChange('project', 'pending-card', { expectedRevision: state.revision });
    const previousDocument = structuredClone(state.document);
    state = service.deleteComponent('project', 'Button', { expectedRevision: state.revision, ...deletion });
    expect(state.projectComponents.components.find((entry) => entry.id === 'ApplicationCard')!.revision).toBe(2);
    expect(state.projectComponents.components.find((entry) => entry.id === 'Button2')!.revision).toBe(1);
    expect(service.history('project', 'ApplicationCard').history.map((entry) => entry.definition.revision)).toEqual([1, 2]);
    expect(service.history('project', 'Button').history.map((entry) => entry.definition.revision)).toEqual([1]);
    expect(state.document).toEqual(previousDocument);
    expect(state.sharedChanges.history.find((entry) => entry.componentRef === 'local:ApplicationCard' && entry.definition.revision === 2)!.changeId).toMatch(/^delete[0-9a-f]+$/);
    const button2 = state.projectComponents.components.find((entry) => entry.id === 'Button2')!;
    state = service.stageComponent('project', { expectedRevision: state.revision, draftId: 'pending-button', expectedDefinitionRevision: 1, definition: { ...button2, revision: 2 } }).state;
    expect(service.deletion('project', 'Button2').analysis.diagnostics).toContainEqual(expect.objectContaining({ code: 'ODDS4004' }));
    expect(() => service.deleteComponent('project', 'Button2', { expectedRevision: state.revision, action: { type: 'replace', replacementRef: 'ds:acme/Button' } })).toThrow('pending drafts');
    expect(service.get('project')).toEqual(state);
  });
});
