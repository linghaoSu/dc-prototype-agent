import { describe, expect, it } from 'vitest';
import { ProjectDesignRuntimeRegisterLocalBindingRequestSchema, ProjectDesignRuntimeStateSchema, ProjectDesignRuntimeCreateHandoffRequestSchema, ProjectDesignRuntimeEmitHandoffRequestSchema, defaultProjectDesignValidationSettings } from '../../src/api/design-runtime.js';

const code = { schemaVersion: 1, id: 'project/card', framework: 'react', name: 'Card', sourcePath: 'src/Card.tsx', exportName: 'Card', props: {} };
const binding = { schemaVersion: 1, id: 'local/card', componentRef: 'local:card', framework: 'react', status: 'bound', verified: true, definitionRevision: 2, codeComponentId: code.id };
const source = { framework: code.framework, sourcePath: code.sourcePath, exportName: code.exportName, codeComponentId: code.id };
const state = { schemaVersion: 1, revision: 1, validationSettings: defaultProjectDesignValidationSettings(), generationTargets: { schemaVersion: 1 as const, outputs: [] }, registry: null,
  codeIndex: { schemaVersion: 1, id: 'project', components: [] }, projectCodeIndex: { schemaVersion: 1, id: 'project', components: [code] },
  bindings: { schemaVersion: 1, id: 'project', bindings: [binding] },
  projectComponents: { schemaVersion: 1, id: 'project', components: [{ schemaVersion: 1, id: 'card', name: 'Card', revision: 2, props: {}, propMappings: [], template: { schemaVersion: 1, type: 'text', id: 'text', text: 'Card' } }] },
  document: { schemaVersion: 1, id: 'document', screens: [] }, sharedChanges: { schemaVersion: 1, id: 'project', drafts: [], history: [] },
  dependencies: { schemaVersion: 1, id: 'project', dependencies: [] }, lock: { schemaVersion: 1, id: 'project', dependencies: [] },
};

describe('public local code and handoff contracts', () => {
  it('permits local-only state while rejecting code ownership collisions and DS references without a design system', () => {
    expect(ProjectDesignRuntimeStateSchema.parse(JSON.parse(JSON.stringify(state)))).toEqual(state);
    expect(ProjectDesignRuntimeStateSchema.safeParse({ ...state, projectCodeIndex: undefined }).success).toBe(false);
    expect(ProjectDesignRuntimeStateSchema.safeParse({ ...state, codeIndex: { ...state.codeIndex, components: [code] } }).success).toBe(false);
    expect(ProjectDesignRuntimeStateSchema.safeParse({ ...state, bindings: { ...state.bindings, bindings: [{ ...binding, componentRef: 'ds:acme/card', definitionRevision: undefined }] } }).success).toBe(false);
  });

  it('requires exact local source selection and revision without accepting caller source bytes', () => {
    const request = { expectedRevision: 1, source, binding };
    expect(ProjectDesignRuntimeRegisterLocalBindingRequestSchema.parse(request)).toEqual(request);
    expect(ProjectDesignRuntimeRegisterLocalBindingRequestSchema.safeParse({ ...request, source: { ...source, sourceText: 'injected' } }).success).toBe(false);
    expect(ProjectDesignRuntimeRegisterLocalBindingRequestSchema.safeParse({ ...request, source: { ...source, sourcePath: '../external' } }).success).toBe(false);
    expect(ProjectDesignRuntimeRegisterLocalBindingRequestSchema.safeParse({ ...request, binding: { ...binding, definitionRevision: undefined } }).success).toBe(false);
    expect(ProjectDesignRuntimeRegisterLocalBindingRequestSchema.safeParse({ ...request, source: { ...source, codeComponentId: 'different' } }).success).toBe(false);
  });

  it('accepts only output/history selections and never caller-owned ready flags or evidence', () => {
    const request = { expectedRevision: 1, id: 'handoff', framework: 'react', changeContextSelection: { fromVersion: { designSystemId: 'acme', version: '1.0.0' }, sharedChangeIds: ['change'] } };
    expect(ProjectDesignRuntimeCreateHandoffRequestSchema.parse(request)).toEqual(request);
    expect(ProjectDesignRuntimeEmitHandoffRequestSchema.parse({ ...request, outputs: [{ screenId: 'main', sourcePath: 'src/Main.tsx', exportName: 'Main' }] }).outputs).toHaveLength(1);
    for (const extra of [{ snapshot: {} }, { targetPackages: [] }, { projectSources: [] }, { ready: true }, { changeContext: { upgradeReview: {} } }]) expect(ProjectDesignRuntimeCreateHandoffRequestSchema.safeParse({ ...request, ...extra }).success).toBe(false);
    expect(ProjectDesignRuntimeCreateHandoffRequestSchema.safeParse({ ...request, changeContextSelection: { sharedChangeIds: ['change', 'change'] } }).success).toBe(false);
    expect(ProjectDesignRuntimeCreateHandoffRequestSchema.safeParse({ ...request, changeContextSelection: { fromVersion: { designSystemId: 'acme', version: 'latest' } } }).success).toBe(false);
  });


});
