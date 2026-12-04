import { describe, expect, it } from 'vitest';
import type { DesignSystemSummary, PromptTemplateSummary, SkillSummary } from '../../src/types';
import {
  LOCALIZED_CONTENT_IDS,
  localizeDesignSystemSummary,
  localizePromptTemplateSummary,
  localizeSkillDescription,
  localizeSkillName,
  localizeSkillPrompt,
  hasLocalizedContent,
} from '../../src/i18n/content';
import { LOCALES } from '../../src/i18n/types';

describe('localized resource content', () => {
  it('derives localized ids only from localized dictionaries', () => {
    const ids = LOCALIZED_CONTENT_IDS['zh-CN'];
    expect(Object.keys(LOCALIZED_CONTENT_IDS)).toEqual(['zh-CN']);
    expect(ids.skills).toContain('ad-creative');
    expect(ids.skills).not.toContain('no-such-skill');
    expect(ids.designSystems).toContain('airbnb');
    expect(ids.designSystems).not.toContain('no-such-design-system');
    expect(ids.promptTemplates).toContain('3d-stone-staircase-evolution-infographic');
    expect(ids.promptTemplates).not.toContain('no-such-prompt-template');
  });

  it('prefers localized skill copy and falls back to english when a skill has none', () => {
    const localizedSkill = {
      id: 'ad-creative',
      examplePrompt: '  English prompt from source.  ',
      description: '  English description from source.  ',
    } as unknown as SkillSummary;

    expect(localizeSkillPrompt('zh-CN', localizedSkill)).toBe('生成并迭代广告创意，包括标题、描述和主文案。');
    expect(localizeSkillDescription('zh-CN', localizedSkill)).toBe(
      '生成并迭代广告创意，包括标题、描述和主文案。适用于付费社交和搜索广告的迭代。',
    );
    expect(localizeSkillPrompt('en', localizedSkill)).toBe('English prompt from source.');
    expect(localizeSkillDescription('en', localizedSkill)).toBe('English description from source.');

    const unlocalizedSkill = { ...localizedSkill, id: 'no-such-skill' } as unknown as SkillSummary;
    expect(localizeSkillPrompt('zh-CN', unlocalizedSkill)).toBe('English prompt from source.');
    expect(localizeSkillDescription('zh-CN', unlocalizedSkill)).toBe('English description from source.');
  });

  it('uses inline skill display metadata before falling back to source fields', () => {
    const inlineSkill = {
      id: 'inline-skill',
      name: 'inline-skill',
      displayName: {
        en: 'Inline Skill',
        'zh-CN': '内联技能',
      },
      description: ' English description from source. ',
      descriptionI18n: {
        en: 'English inline description.',
        'zh-CN': '中文内联描述。',
      },
      examplePrompt: ' English prompt from source. ',
      examplePromptI18n: {
        en: 'English inline prompt.',
        'zh-CN': '中文内联 prompt。',
      },
    } as unknown as SkillSummary;

    expect(localizeSkillName('zh-CN', inlineSkill)).toBe('内联技能');
    expect(localizeSkillName('en', inlineSkill)).toBe('Inline Skill');
    expect(localizeSkillDescription('zh-CN', inlineSkill)).toBe('中文内联描述。');
    expect(localizeSkillDescription('en', inlineSkill)).toBe('English inline description.');
    expect(localizeSkillPrompt('zh-CN', inlineSkill)).toBe('中文内联 prompt。');
    expect(localizeSkillPrompt('en', inlineSkill)).toBe('English inline prompt.');
  });

  it('falls back to english design system summaries when localized copy is missing', () => {
    const englishOnlySystem = {
      id: 'no-such-design-system',
      summary: ' English summary from source. ',
      category: 'English category',
    } as DesignSystemSummary;

    expect(localizeDesignSystemSummary('zh-CN', englishOnlySystem)).toBe(' English summary from source. ');
    expect(localizeDesignSystemSummary('zh-CN', { ...englishOnlySystem, id: 'airbnb' })).toBe(
      '旅行交易市场。温暖的珊瑚色点缀、以摄影为驱动、圆润的 UI。',
    );
  });

  it('prefers localized prompt template fields and falls back to english fields and tags', () => {
    const translatedTemplate = {
      id: '3d-stone-staircase-evolution-infographic',
      surface: 'image',
      title: 'English title',
      summary: 'English summary',
      category: 'Infographic',
      tags: ['3d', 'unknown-tag'],
      source: { repo: 'repo', license: 'MIT' },
    } satisfies PromptTemplateSummary;

    const localized = localizePromptTemplateSummary('zh-CN', { ...translatedTemplate, tags: ['3d-render', 'unknown-tag'] });
    expect(localized.title).toBe('3D 石阶演化信息图');
    expect(localized.summary).toBe(
      '将扁平的演化时间线转化为逼真的 3D 石阶信息图，配以精细的生物渲染和结构化的侧边面板。',
    );
    expect(localized.category).toBe('信息图');
    expect(localized.tags).toEqual(['3d 渲染', 'unknown-tag']);
    expect(
      localizePromptTemplateSummary('zh-CN', { ...translatedTemplate, category: 'Unknown category' }).category,
    ).toBe('Unknown category');
    expect(localizePromptTemplateSummary('en', translatedTemplate)).toBe(translatedTemplate);

    const englishOnlyTemplate = {
      ...translatedTemplate,
      id: 'no-such-prompt-template',
      title: ' English title from source ',
      summary: ' English summary from source ',
      category: 'General',
      tags: ['unknown-tag'],
    } satisfies PromptTemplateSummary;

    expect(localizePromptTemplateSummary('zh-CN', englishOnlyTemplate)).toMatchObject({
      title: ' English title from source ',
      summary: ' English summary from source ',
      category: '通用',
      tags: ['unknown-tag'],
    });
  });

  // Coverage lock (PR #3755 review): every supported non-English locale must
  // resolve a built-in-content bundle — either its own `content.<locale>.ts`
  // (or inline `XX_*` tables) registered in LOCALIZED_CONTENT.
  // When a locale has no bundle, built-in skill / design-system /
  // prompt-template copy silently renders English for that locale — the exact
  // gap this PR fixes (it was missing for `it`). This locks every non-English
  // locale to a resolvable bundle so a future locale addition can't regress.
  it('resolves a built-in-content bundle for every supported non-English locale', () => {
    const missing = LOCALES.filter(
      (locale) => locale !== 'en' && !hasLocalizedContent(locale),
    );
    expect(
      missing,
      `These locales have no built-in-content bundle (add content.<locale>.ts and ` +
        `register it in LOCALIZED_CONTENT, or add an intentional fallback): ${missing.join(', ')}`,
    ).toEqual([]);
  });
});
