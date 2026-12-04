import { describe, expect, it } from 'vitest';

import { composeSystemPrompt } from '../src/prompts/system.js';
import { composeOdNextStrategyStableRequestContextV2 } from '../src/prompts/od-next-strategy.js';
import { DESIGN_COMPONENT_MARKS_HEADING, renderDesignComponentMarksDirective } from '../src/prompts/design-components.js';
import type { DesignComponentCatalog } from '../src/design-systems/component-catalog.js';

const catalog: DesignComponentCatalog = {
  brandId: 'dce6-cloud-console',
  libs: [{ id: 'core', displayName: 'dao-style', docsUrl: 'http://192.0.2.100:30000' }],
  entries: [
    { ref: 'core/button', lib: 'core', name: 'button', displayName: '按钮', tag: 'dao-button', selectors: ['dao-button'], hintSelectors: ['.btn'], source: 'components' },
    { ref: 'core/tag', lib: 'core', name: 'tag', displayName: '标签', tag: 'dao-tag', selectors: [], hintSelectors: ['.tag'], source: 'components' },
  ],
};

describe('API/BYOK and OD Next component-marks contract', () => {
  it('emits the shared directive in the legacy branch only with an active design system', () => {
    const directive = renderDesignComponentMarksDirective(catalog)!;
    const withDs = composeSystemPrompt({
      designSystemBody: '# dce6', designSystemTitle: 'dce6', designSystemComponentCatalog: catalog,
    });
    expect(withDs).toContain(directive);
    expect(withDs.indexOf('## Active design system — dce6')).toBeLessThan(withDs.indexOf(DESIGN_COMPONENT_MARKS_HEADING));

    expect(composeSystemPrompt({ designSystemComponentCatalog: catalog })).not.toContain('data-od-component');
    expect(composeSystemPrompt({ designSystemBody: '# dce6' })).not.toContain('data-od-component');
  });

  it('drops the directive on web-clone runs like the rest of the design-system guidance', () => {
    const prompt = composeSystemPrompt({
      designSystemBody: '# dce6', designSystemComponentCatalog: catalog, metadata: { intent: 'web-clone' } as never,
    });
    expect(prompt).not.toContain('data-od-component');
  });

  it('carries the directive into the OD Next stable context as a host instruction block', () => {
    const context = composeOdNextStrategyStableRequestContextV2({
      designSystemBody: '# dce6', designSystemComponentCatalog: catalog,
    });
    expect(context).toContain('<od-next-context kind="instruction" name="design-component-marks">');
    expect(context).toContain('`core/button` — 按钮');
    expect(composeOdNextStrategyStableRequestContextV2({ designSystemComponentCatalog: catalog })).not.toContain('design-component-marks');
  });
});
