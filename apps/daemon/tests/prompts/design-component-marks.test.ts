import { describe, expect, it } from 'vitest';
import {
  composeSystemPrompt as composeContracts,
  buildDesignComponentCatalog,
  renderDesignComponentMarksDirective,
  DESIGN_COMPONENT_MARKS_HEADING,
  OD_NEXT_PROMPT_STAGE_CONTRACT_V2,
  PROTOTYPE_DESIGN_SOURCE_RULE,
  type ComponentsManifest,
  type OdNextStrategyRequestRecipeV2,
} from '@open-design/contracts';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { composeSystemPrompt } from '../../src/prompts/system.js';

const FIXTURE_DIR = fileURLToPath(new URL('../fixtures/design-components/', import.meta.url));
const manifest = JSON.parse(readFileSync(`${FIXTURE_DIR}dce6.components.manifest.json`, 'utf8')) as ComponentsManifest;
const fixtureHtml = readFileSync(`${FIXTURE_DIR}dce6.components.html`, 'utf8');
const catalog = buildDesignComponentCatalog(manifest, { fixtureHtml });
const directive = renderDesignComponentMarksDirective(catalog)!;

const recipe: OdNextStrategyRequestRecipeV2 = {
  recipe: 'od-next-plan-build-v2', strategyId: 'od-next-strategy', strategyVersion: '2.0.0', snapshotId: 'snapshot',
  packageHash: 'a'.repeat(64), taskProfileDigest: 'b'.repeat(64), taskProfileVersion: '2.0.0', taskType: 'prototype', executionProfile: 'filesystem',
  coreStrategy: '# Core\nPreserve task identity.', generalOrchestration: '# Orchestration\nPrepare a plan.', taskSkill: '# Prototype\nBuild the screen.',
  activeStages: OD_NEXT_PROMPT_STAGE_CONTRACT_V2.map((stage) => ({ name: stage.id, atoms: stage.atoms.map((name) => ({ name })) })),
};

const designSystem = {
  designSystemBody: '# dce6 cloud console\n\nBlue console brand.',
  designSystemTitle: 'dce6 cloud console',
  designSystemTokensCss: ':root { --accent: #226BDB; }',
  designSystemComponentsManifest: 'components.manifest schema v1 for dce6-cloud-console',
  designSystemComponentCatalog: catalog,
};

const VARIANTS = ['classic', 'slim', 'contracts', 'od-next-daemon', 'od-next-contracts'] as const;

function compose(variant: (typeof VARIANTS)[number], input: Record<string, unknown>): string {
  if (variant === 'contracts') return composeContracts(input);
  if (variant === 'od-next-contracts') return composeContracts({ odNextStrategyRecipe: recipe, ...input });
  if (variant === 'od-next-daemon') return composeSystemPrompt({ odNextStrategyRecipe: recipe, ...input });
  return composeSystemPrompt({ promptCoreVariant: variant, ...input });
}

describe('data-od-component host contract (H2 component marks)', () => {
  it('builds the dce6 catalog with designer names from the fixture', () => {
    const button = catalog.entries.find((entry) => entry.ref === 'core/button');
    expect(button).toMatchObject({ displayName: '按钮', tag: 'dao-button', previewPage: 'preview/components/core/button.html' });
    expect(button?.selectors).toEqual(['dao-button', '.dao-button']);
    expect(button?.hintSelectors).toEqual(['.btn']);
    expect(catalog.libs.find((lib) => lib.id === 'core')?.displayName).toBe('dao-style');
  });

  it.each(VARIANTS)('carries the same component-marks directive on %s when a design system is active', (variant) => {
    const prompt = compose(variant, designSystem);
    expect(prompt).toContain(directive);
    expect(prompt.split(DESIGN_COMPONENT_MARKS_HEADING)).toHaveLength(2);
    expect(prompt).toContain('data-od-component="<lib>/<name>"');
    expect(prompt).toContain('`core/button` — 按钮');
    expect(prompt).toContain('`extend/stepper`');
    if (variant.startsWith('od-next')) {
      expect(prompt).toContain('<od-next-context kind="instruction" name="design-component-marks">');
    }
  });

  it.each(VARIANTS)('never mentions data-od-component on %s without a design system', (variant) => {
    const prompt = compose(variant, {});
    expect(prompt).not.toContain('data-od-component');
    expect(prompt).not.toContain(DESIGN_COMPONENT_MARKS_HEADING);
  });

  it.each(VARIANTS)('drops the directive on %s when the design system has no component catalog', (variant) => {
    const { designSystemComponentCatalog: _omit, ...withoutCatalog } = designSystem;
    const prompt = compose(variant, withoutCatalog);
    expect(prompt).toContain('dce6 cloud console');
    expect(prompt).not.toContain('data-od-component');
  });

  it('keeps the daemon and contracts OD Next composers byte-identical', () => {
    expect(compose('od-next-daemon', designSystem)).toBe(compose('od-next-contracts', designSystem));
  });
});

describe('prototype source and placement rules', () => {
  it.each(VARIANTS)('requires original Sketch placement and pixel evidence on %s', (variant) => {
    const prompt = compose(variant, { ...designSystem, metadata: { kind: 'prototype' } });
    expect(prompt.split(PROTOTYPE_DESIGN_SOURCE_RULE)).toHaveLength(2);
    expect(prompt).toContain('query the original .sketch');
    expect(prompt).toContain('optional bottom view switch');
    expect(prompt).toContain('zero pixels with a channel difference above 16');
  });
});
