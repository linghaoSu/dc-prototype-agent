import { describe, expect, it } from 'vitest';
import { composeSystemPrompt as composeContracts, OD_NEXT_PROMPT_STAGE_CONTRACT_V2, type OdNextStrategyRequestRecipeV2 } from '@open-design/contracts';
import { composeSystemPrompt } from '../../src/prompts/system.js';

const recipe: OdNextStrategyRequestRecipeV2 = {
  recipe: 'od-next-plan-build-v2', strategyId: 'od-next-strategy', strategyVersion: '2.0.0', snapshotId: 'snapshot',
  packageHash: 'a'.repeat(64), taskProfileDigest: 'b'.repeat(64), taskProfileVersion: '2.0.0', taskType: 'prototype', executionProfile: 'filesystem',
  coreStrategy: '# Core\nPreserve task identity.', generalOrchestration: '# Orchestration\nPrepare a plan.', taskSkill: '# Prototype\nBuild the screen.',
  activeStages: OD_NEXT_PROMPT_STAGE_CONTRACT_V2.map((stage) => ({ name: stage.id, atoms: stage.atoms.map((name) => ({ name })) })),
};
describe('project prompts without design certification', () => {
  it.each(['classic', 'slim', 'contracts', 'od-next-daemon', 'od-next-contracts'] as const)('omits the design-generation directive on %s', (variant) => {
    const prompt = variant === 'contracts' ? composeContracts({})
      : variant === 'od-next-contracts' ? composeContracts({ odNextStrategyRecipe: recipe })
      : composeSystemPrompt(variant === 'od-next-daemon' ? { odNextStrategyRecipe: recipe } : { promptCoreVariant: variant });
    expect(prompt).not.toContain('## Host design generation policy');
    expect(prompt).not.toContain('od design-runtime');
    expect(prompt).not.toContain('Save generation-targets');
    expect(prompt.length).toBeGreaterThan(0);
  });
});
