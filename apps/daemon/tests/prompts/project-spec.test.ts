// H4 — the requirement-spec draft contract is a host contract with one source;
// every composer path must carry it on a `project-document` run and none may
// carry it otherwise. Same five variants as the H2/H3 parity tests.

import { describe, expect, it } from 'vitest';
import {
  composeSystemPrompt as composeContracts,
  renderProjectSpecDirective,
  PROJECT_SPEC_DIRECTIVE_HEADING,
  PROJECT_SPEC_DRAFT_PATH,
  OD_NEXT_PROMPT_STAGE_CONTRACT_V2,
  type OdNextStrategyRequestRecipeV2,
  type ProjectSpecDirectiveInput,
} from '@open-design/contracts';
import { composeSystemPrompt } from '../../src/prompts/system.js';

const recipe: OdNextStrategyRequestRecipeV2 = {
  recipe: 'od-next-plan-build-v2', strategyId: 'od-next-strategy', strategyVersion: '2.0.0', snapshotId: 'snapshot',
  packageHash: 'a'.repeat(64), taskProfileDigest: 'b'.repeat(64), taskProfileVersion: '2.0.0', taskType: 'prototype', executionProfile: 'filesystem',
  coreStrategy: '# Core\nPreserve task identity.', generalOrchestration: '# Orchestration\nPrepare a plan.', taskSkill: '# Prototype\nBuild the screen.',
  activeStages: OD_NEXT_PROMPT_STAGE_CONTRACT_V2.map((stage) => ({ name: stage.id, atoms: stage.atoms.map((name) => ({ name })) })),
};

const VARIANTS = ['classic', 'slim', 'contracts', 'od-next-daemon', 'od-next-contracts'] as const;

function compose(variant: (typeof VARIANTS)[number], input: Record<string, unknown>): string {
  if (variant === 'contracts') return composeContracts(input);
  if (variant === 'od-next-contracts') return composeContracts({ odNextStrategyRecipe: recipe, ...input });
  if (variant === 'od-next-daemon') return composeSystemPrompt({ odNextStrategyRecipe: recipe, ...input });
  return composeSystemPrompt({ promptCoreVariant: variant, ...input });
}

const full: ProjectSpecDirectiveInput = { mode: 'full', executionProfile: 'filesystem' };
const sections: ProjectSpecDirectiveInput = { mode: 'sections', executionProfile: 'filesystem' };

describe('requirement spec host contract (H4)', () => {
  it.each(VARIANTS)('carries the same draft directive on %s for a full generation', (variant) => {
    const prompt = compose(variant, { projectSpecRequest: full });
    const directive = renderProjectSpecDirective(full)!;
    expect(prompt).toContain(directive);
    expect(prompt.split(PROJECT_SPEC_DIRECTIVE_HEADING)).toHaveLength(2);
    expect(prompt).toContain(PROJECT_SPEC_DRAFT_PATH);
    expect(prompt).toContain('Full mode: `meta` is required');
    expect(prompt).not.toContain('Sections mode: output ONLY');
    if (variant.startsWith('od-next')) {
      expect(prompt).toContain('<od-next-context kind="instruction" name="project-spec">');
    }
  });

  it.each(VARIANTS)('carries the sections-only rule on %s for a section regeneration', (variant) => {
    const prompt = compose(variant, { projectSpecRequest: sections });
    expect(prompt).toContain(renderProjectSpecDirective(sections)!);
    expect(prompt).toContain('Sections mode: output ONLY');
    expect(prompt).not.toContain('Full mode: `meta` is required');
  });

  it.each(VARIANTS)('says nothing about the spec draft on %s when the run is not a document run', (variant) => {
    const prompt = compose(variant, { designSystemBody: '# brand', designSystemTitle: 'brand' });
    expect(prompt).not.toContain(PROJECT_SPEC_DIRECTIVE_HEADING);
    expect(prompt).not.toContain(PROJECT_SPEC_DRAFT_PATH);
    expect(prompt).not.toContain('name="project-spec"');
  });

  it('tells a text_artifact run to deliver the draft as an artifact block instead of a file', () => {
    const prompt = compose('contracts', { streamFormat: 'plain', projectSpecRequest: { mode: 'full' } });
    expect(prompt).toContain('<artifact identifier="od-spec-draft"');
    const filesystem = compose('classic', { projectSpecRequest: { mode: 'full' } });
    expect(filesystem).toContain(`Write the draft to \`${PROJECT_SPEC_DRAFT_PATH}\``);
  });

  it('composes identical OD Next contexts from the daemon and contracts entry points', () => {
    const daemon = compose('od-next-daemon', { projectSpecRequest: full });
    const contracts = compose('od-next-contracts', { projectSpecRequest: full });
    const block = (prompt: string) => prompt.slice(prompt.indexOf('<od-next-context kind="instruction" name="project-spec">'));
    expect(block(daemon).split('</od-next-context>')[0]).toBe(block(contracts).split('</od-next-context>')[0]);
  });
});
