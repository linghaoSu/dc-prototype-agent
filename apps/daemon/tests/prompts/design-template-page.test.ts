// H3 — the template-page directive is a host contract with one source; every
// composer path must carry it when a run starts from a template and none may
// carry it otherwise. Same five variants as the H2 component-marks test.

import { describe, expect, it } from 'vitest';
import {
  composeSystemPrompt as composeContracts,
  renderDesignTemplatePageDirective,
  summarizeDesignTemplateStructure,
  DESIGN_TEMPLATE_PAGE_HEADING,
  OD_NEXT_PROMPT_STAGE_CONTRACT_V2,
  type DesignTemplatePromptContext,
  type OdNextStrategyRequestRecipeV2,
} from '@open-design/contracts';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { composeSystemPrompt } from '../../src/prompts/system.js';

const FIXTURE_DIR = fileURLToPath(new URL('../fixtures/design-templates/dce6/preview/', import.meta.url));
const appCreateHtml = readFileSync(`${FIXTURE_DIR}app-create.html`, 'utf8');

const context: DesignTemplatePromptContext = {
  designSystemId: 'user:dce6-cloud-console',
  template: { id: 'app-create', displayName: '创建命名空间', page: 'preview/app-create.html', kind: 'form', tags: [], source: 'inferred' },
  structure: summarizeDesignTemplateStructure(appCreateHtml),
};
const directive = renderDesignTemplatePageDirective(context)!;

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
};

const VARIANTS = ['classic', 'slim', 'contracts', 'od-next-daemon', 'od-next-contracts'] as const;

function compose(variant: (typeof VARIANTS)[number], input: Record<string, unknown>): string {
  if (variant === 'contracts') return composeContracts(input);
  if (variant === 'od-next-contracts') return composeContracts({ odNextStrategyRecipe: recipe, ...input });
  if (variant === 'od-next-daemon') return composeSystemPrompt({ odNextStrategyRecipe: recipe, ...input });
  return composeSystemPrompt({ promptCoreVariant: variant, ...input });
}

describe('template page host contract (H3)', () => {
  it.each(VARIANTS)('carries the same template skeleton directive on %s', (variant) => {
    const prompt = compose(variant, { ...designSystem, designTemplatePage: context });
    expect(prompt).toContain(directive);
    expect(prompt.split(DESIGN_TEMPLATE_PAGE_HEADING)).toHaveLength(2);
    expect(prompt).toContain('data-od-template-page="app-create"');
    expect(prompt).toContain('<main data-od-id="main"> main');
    // The skeleton, never the template HTML.
    expect(prompt).not.toContain('app-shell.css');
    expect(prompt).not.toContain('modal-head-title');
    if (variant.startsWith('od-next')) {
      expect(prompt).toContain('<od-next-context kind="instruction" name="design-template-page">');
    }
  });

  it.each(VARIANTS)('says nothing about templates on %s when the run has none', (variant) => {
    const prompt = compose(variant, designSystem);
    expect(prompt).not.toContain(DESIGN_TEMPLATE_PAGE_HEADING);
    expect(prompt).not.toContain('data-od-template-page');
  });

  it('composes identical OD Next contexts from the daemon and contracts entry points', () => {
    const daemon = compose('od-next-daemon', { ...designSystem, designTemplatePage: context });
    const contracts = compose('od-next-contracts', { ...designSystem, designTemplatePage: context });
    const block = (prompt: string) => prompt.slice(prompt.indexOf('<od-next-context kind="instruction" name="design-template-page">'));
    expect(block(daemon).split('</od-next-context>')[0]).toBe(block(contracts).split('</od-next-context>')[0]);
  });
});
