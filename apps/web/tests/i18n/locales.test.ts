import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { resolveSystemLocale } from '../../src/i18n';
import { en } from '../../src/i18n/locales/en';
import { zhCN } from '../../src/i18n/locales/zh-CN';
import { LOCALES, LOCALE_LABEL, type Dict, type Locale } from '../../src/i18n/types';

const EXPECTED_LOCALES = ['en', 'zh-CN'];

function placeholders(value: string): string[] {
  const names: string[] = [];
  for (const match of value.matchAll(/\{(\w+)\}/g)) {
    if (match[1]) {
      names.push(match[1]);
    }
  }
  return names.sort();
}

async function loadDict(locale: Locale): Promise<Dict> {
  const module = await import(`../../src/i18n/locales/${locale}.ts`);
  const dict = Object.values(module).find((value): value is Dict => {
    return Boolean(value) && typeof value === 'object';
  });
  if (!dict) {
    throw new Error(`No dictionary export found for locale ${locale}`);
  }
  return dict;
}

function explicitLocaleKeys(locale: Locale): string[] {
  const source = readFileSync(new URL(`../../src/i18n/locales/${locale}.ts`, import.meta.url), 'utf8');
  return Array.from(source.matchAll(/^\s*['"]([^'"]+)['"]:/gm), (match) => match[1] ?? '').filter(Boolean);
}

describe('i18n locales', () => {
  it('resolves the initial locale from browser language preferences', () => {
    expect(resolveSystemLocale(['zh-Hans-CN', 'en-US'])).toBe('zh-CN');
    expect(resolveSystemLocale(['zh-Hant-HK', 'en-US'])).toBe('zh-CN');
    expect(resolveSystemLocale(['zh-Hant-HK'])).toBe('zh-CN');
    expect(resolveSystemLocale(['zh-TW'])).toBe('zh-CN');
    expect(resolveSystemLocale(['ja', 'en-US'])).toBe('en');
    expect(resolveSystemLocale(['pt-PT', 'en-US'])).toBe('en');
    expect(resolveSystemLocale(['nl-NL', 'en-US'])).toBe('en');
    expect(resolveSystemLocale(['ja-JP'])).toBeNull();
    expect(resolveSystemLocale(['nl-NL'])).toBeNull();
  });

  it('resolves Flow business actions and separates submitted generation from completion in every locale', async () => {
    const keys = ['flow.businessOverview', 'flow.originalRelationships', 'flow.organizeBusiness',
      'flow.organizeBusinessTooltip', 'flow.businessRelationsStale'] as const;
    for (const locale of LOCALES) {
      const dict = await loadDict(locale);
      for (const key of keys) expect(dict[key].trim(), `${locale}.${key}`).not.toBe('');
    }
    expect(en['flow.organizeBusiness']).toBe('AI organize business relations');
    expect(zhCN['flow.organizeBusiness']).toBe('AI 整理业务关系');
    expect(zhCN['flow.organizeBusinessTooltip']).toBe('同时更新项目业务说明');
    expect(en['flow.documentGenerationSubmitted']).toMatch(/submitted/i);
    expect(en['flow.documentGenerationSubmitted']).not.toMatch(/completed|open here/i);
    expect(zhCN['flow.documentGenerationSubmitted']).not.toMatch(/打开|已完成/);
  });

  it('registers every supported locale in the language menu', () => {
    expect(LOCALES).toEqual(EXPECTED_LOCALES);
    expect(LOCALE_LABEL).toEqual({ en: 'English', 'zh-CN': '简体中文' });
  });

  it('localizes the Home prototype creation type in every supported locale', async () => {
    const expected: Record<Locale, string> = {
      en: 'Prototype',
      'zh-CN': '原型',
    };

    for (const locale of LOCALES) {
      const dict = await loadDict(locale);
      expect(dict['homeHero.chip.prototype'], `${locale}.homeHero.chip.prototype`).toBe(
        expected[locale],
      );
    }
  });

  // PR #7303 round 3: the ACP handshake-refusal copy used to be an English
  // paragraph the DAEMON wrote into `run.error`, so a Chinese UI showed a
  // Chinese title over an English body. It is a dictionary entry now — pin the
  // language the product signed off, and let the parity test below prove the
  // other locale exists with the same placeholders.
  it('localizes the ACP CLI session refusal card', async () => {
    const zh = await loadDict('zh-CN');
    expect(zh['chat.runError.title.cliSessionRefused']).toBe('智能体版本不兼容');
    expect(zh['chat.runError.cliSessionRefusedMessage']).toBe(
      'Design Loom 暂不支持当前智能体版本，请更换为支持的版本后再试。',
    );

    // Product supplementary copy revision 96 has no interpolation slots. A locale with a
    // `{version}` placeholder would render a literal `{version}` at the user,
    // because nothing supplies one — which is exactly how a half-reverted
    // version variant would escape into production copy.
    for (const locale of LOCALES) {
      const dict = await loadDict(locale);
      expect(
        dict['chat.runError.cliSessionRefusedMessage'],
        `${locale}.cliSessionRefusedMessage`,
      ).not.toMatch(/\{\w+\}/);
    }

    // No locale may quietly fall back to English prose for these keys.
    for (const locale of LOCALES) {
      if (locale === 'en') continue;
      const dict = await loadDict(locale);
      for (const key of [
        'chat.runError.title.cliSessionRefused',
        'chat.runError.cliSessionRefusedMessage',
      ] as const) {
        expect(dict[key], `${locale}.${key}`).not.toBe(en[key]);
        expect(dict[key], `${locale}.${key}`).not.toMatch(/TODO/i);
      }
    }
  });

  it('keeps locale dictionaries aligned with English keys and placeholders', async () => {
    const englishKeys = Object.keys(en).sort();

    for (const locale of LOCALES) {
      const dict = await loadDict(locale);
      expect(Object.keys(dict).sort()).toEqual(englishKeys);

      for (const key of englishKeys) {
        const dictKey = key as keyof Dict;
        expect(placeholders(dict[dictKey]), `${locale}.${key}`).toEqual(
          placeholders(en[dictKey]),
        );
      }
    }
  });

  it('keeps Chinese integrations copy translated instead of falling back to English', () => {
    const translatedKeys: Array<keyof Dict> = [
      'entry.navIntegrations',
      'integrations.kicker',
      'integrations.lede',
      'integrations.agentReady',
      'integrations.tabLabel.skills',
      'integrations.tabHint.useEverywhere',
      'integrations.skillsTitle',
      'tasks.comingSoon',
    ];

    for (const key of translatedKeys) {
      expect(zhCN[key], `zh-CN.${key}`).not.toBe(en[key]);
    }
  });

  it('explains API provider draft activation in English and Chinese', () => {
    expect(en['settings.byokDraftNotice']).toBe(
      'Complete the required fields to save this provider. Your current setup will remain active.',
    );
    expect(zhCN['settings.byokDraftNotice']).toBe(
      '填写必填项后即可保存此提供商；当前配置将继续保持生效。',
    );
  });

  it('keeps Routines settings page copy translated in Chinese (issue #1372)', () => {
    const translatedKeys: Array<keyof Dict> = [
      'routines.title',
      'routines.subtitle',
      'routines.newAutomation',
      'routines.runNow',
      'routines.pause',
      'routines.resume',
      'routines.history',
      'routines.delete',
      'routines.describe.daily',
      'routines.describe.weekly',
      'routines.status.succeeded',
      'routines.status.failed',
      'routines.modeCreate',
      'routines.confirmDelete',
      'routines.errorPickProject',
    ];

    for (const key of translatedKeys) {
      expect(zhCN[key], `zh-CN.${key}`).not.toBe(en[key]);
    }
  });

  // Tier-1 locale parity lock (issue #1894):
  //
  // Most locale modules use `...en` spread so missing translations silently
  // fall back to English at runtime — that satisfies the dictionary-shape
  // test above (`Object.keys(dict)` is complete) but hides drift between
  // English and the rendered locale. `zh-CN` is the one locale today that
  // declares every key explicitly with no `...en` spread, so a new English
  // key without a matching `zh-CN` entry is a *real* hole, not a benign
  // fallback. The two cases below lock that property in place: any future
  // PR that lets `zh-CN` drift, or reintroduces an implicit spread, fails
  // CI loudly instead of regressing translation coverage in silence.
  it('keeps zh-CN explicitly translated for every English key (tier-1 parity lock)', () => {
    const englishKeys = Object.keys(en).sort();
    const explicit = explicitLocaleKeys('zh-CN').sort();

    expect(
      explicit,
      'zh-CN must explicitly declare every English key (no implicit `...en` spread fallback). ' +
        'Add the missing translations to `apps/web/src/i18n/locales/zh-CN.ts` rather than re-introducing the spread.',
    ).toEqual(englishKeys);
  });

  it('keeps the zh-CN locale source free of the `...en` spread fallback', () => {
    const source = readFileSync(
      new URL('../../src/i18n/locales/zh-CN.ts', import.meta.url),
      'utf8',
    );

    expect(
      source,
      'zh-CN.ts must not use `...en` spread — every key must be explicitly translated. ' +
        'If you need to add new keys, declare them with their Chinese values directly.',
    ).not.toMatch(/\.\.\.en\b/);
  });

  // Brand / proper-noun lock: these labels are product or technical proper
  // nouns and must stay verbatim English in EVERY locale, never translated.
  // (e.g. the plugin-details "Integrity" field was wrongly localized to
  // 完整性 / Integrität / etc.; lock it so a future translation pass can't
  // re-localize it.)
  it('keeps brand/proper-noun labels verbatim English across every locale', async () => {
    const verbatim: Array<{ key: keyof Dict; value: string }> = [
      { key: 'plugins.availableDetails.integrity', value: 'Integrity' },
    ];
    for (const locale of LOCALES) {
      const dict = await loadDict(locale);
      for (const { key, value } of verbatim) {
        expect(dict[key], `${locale}.${String(key)}`).toBe(value);
      }
    }
  });

  /*
   * `assistant.waitingFirstOutput` briefly had a reader (2026-09-03 → 2026-09-07):
   * an ACP turn silent for 60s swapped the in-shell row's copy to it. Product
   * reverted that copy on 2026-09-07 — the row reads 「思考中」 again — so the key
   * is back to being a dead key. See
   * `tests/components/chat/waiting-first-output.test.tsx` for the revert, and
   * `ExecutionShell.tsx` for why the *detection* behind it stayed.
   *
   * ⚠️ **The key and its translations stay.** Product removed a rendering,
   * not the situation it describes; the plan of record is to bring it back in a
   * different form (same call product made for S12 on 2026-08-27). Deleting the
   * key now means re-translating it into every locale later — and it is exactly
   * the dead-key period that let the bug below slip in unnoticed the first time.
   *
   * That dead period had already hidden a mistranslation: `tr` read
   * 「İlk girdi için bekleniyor」— *waiting for first **input***, the exact
   * inverse of what the line reports. This test is what keeps the next dead
   * period from hiding another one.
   *
   * ⚠️ **What this test can and cannot prove.** Asserting a translated string
   * against the file that defines it is a tautology — it can never tell you
   * whether the Turkish is *good*, only that it is not the specific broken
   * string we already found. So the two halves below claim exactly that much:
   *
   *  · the key resolves to non-empty text in every locale (a real
   *    completeness check — `types.ts` forces the key to exist, not to be
   *    filled in with something), and
   *  · no locale's value carries its own language's word for **input**, which
   *    is a lint pinning one known regression shut, not evidence of quality.
   *
   * The `input`-word list stays SHORT and evidence-backed: only languages
   * where a wrong-direction word was actually observed, or where the
   * input/output pair is close enough to swap by accident. Guessing an
   * "input" word for a language nobody here reads would make this test lie in
   * the other direction.
   */
  it('never says "waiting for first INPUT" in any locale (assistant.waitingFirstOutput)', async () => {
    const inputWords: Partial<Record<Locale, RegExp>> = {
      en: /\binput\b/i,
    };
    for (const locale of LOCALES) {
      const dict = await loadDict(locale);
      const value = dict['assistant.waitingFirstOutput'];
      expect(typeof value, `${locale} must define assistant.waitingFirstOutput`).toBe('string');
      expect(value.trim(), `${locale}.assistant.waitingFirstOutput must not be blank`).not.toBe('');
      const wrongDirection = inputWords[locale];
      if (wrongDirection) {
        expect(
          value,
          `${locale}.assistant.waitingFirstOutput reports the model's first OUTPUT, not its input`,
        ).not.toMatch(wrongDirection);
      }
    }
  });
});
