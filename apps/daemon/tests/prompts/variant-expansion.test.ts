// H5 V2 — the page-states directive is a host contract with one source; every
// composer path must carry it when a run adds states to a page and none may
// carry it otherwise. Same five variants as the H3 template-page test.

import { describe, expect, it } from 'vitest';
import {
  composeSystemPrompt as composeContracts,
  renderVariantExpansionDirective,
  VARIANT_EXPANSION_HEADING,
  OD_NEXT_PROMPT_STAGE_CONTRACT_V2,
  type ChatVariantExpansionRef,
  type OdNextStrategyRequestRecipeV2,
} from '@open-design/contracts';
import { composeSystemPrompt } from '../../src/prompts/system.js';

const request: ChatVariantExpansionRef = {
  file: 'pages/policies.html',
  mode: 'add-state',
  states: [
    { state: 'data:empty', label: '空列表', axes: { data: 'empty' }, hint: '没有任何告警策略时的空态，带创建引导' },
    { state: 'data:error', label: '加载失败', axes: { data: 'error' } },
  ],
};
const directive = renderVariantExpansionDirective(request)!;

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

describe('page states host contract (H5 V2)', () => {
  it.each(VARIANTS)('carries the same states directive on %s', (variant) => {
    const prompt = compose(variant, { ...designSystem, variantExpansion: request });
    expect(prompt).toContain(directive);
    expect(prompt.split(VARIANT_EXPANSION_HEADING)).toHaveLength(2);
    expect(prompt).toContain('`data:empty` — "空列表" (data = empty): 没有任何告警策略时的空态，带创建引导');
    expect(prompt).toContain("if (state === '<name>')");
    expect(prompt).toContain('The default page (no parameter) must render exactly as before');
    if (variant.startsWith('od-next')) {
      expect(prompt).toContain('<od-next-context kind="instruction" name="variant-expansion">');
    }
  });

  it.each(VARIANTS)('says nothing about page states on %s when the run adds none', (variant) => {
    const prompt = compose(variant, designSystem);
    expect(prompt).not.toContain(VARIANT_EXPANSION_HEADING);
    expect(prompt).not.toContain('data-od-variant-of');
  });

  it('describes copy-page as copies under <page>.variants/ and forbids editing the original', () => {
    const copy = renderVariantExpansionDirective({ ...request, mode: 'copy-page' })!;
    expect(copy).toMatch(/`pages\/policies\.variants\/data-empty-[0-9a-f]{6}\.html`/);
    expect(copy).toContain('Do NOT edit `pages/policies.html`');
    expect(copy).toContain('data-od-variant-of="<state>"');
    expect(copy).not.toContain('od-state');
  });

  it('caps the state list at the per-run limit and the text it carries', () => {
    const many = renderVariantExpansionDirective({
      file: 'p.html', mode: 'add-state',
      states: Array.from({ length: 20 }, (_, i) => ({ state: `s${i}`, label: 'x'.repeat(500), axes: {}, hint: 'y'.repeat(2000) })),
    })!;
    expect(many.match(/^- `s\d+`/gm)).toHaveLength(8);
    expect(new TextEncoder().encode(many).length).toBeLessThanOrEqual(6 * 1024);
    expect(renderVariantExpansionDirective({ file: 'p.html', mode: 'add-state', states: [] })).toBeNull();
    expect(renderVariantExpansionDirective(null)).toBeNull();
  });

  it('composes identical OD Next contexts from the daemon and contracts entry points', () => {
    const daemon = compose('od-next-daemon', { ...designSystem, variantExpansion: request });
    const contracts = compose('od-next-contracts', { ...designSystem, variantExpansion: request });
    const block = (prompt: string) => prompt.slice(prompt.indexOf('<od-next-context kind="instruction" name="variant-expansion">'));
    expect(block(daemon).split('</od-next-context>')[0]).toBe(block(contracts).split('</od-next-context>')[0]);
  });
});
