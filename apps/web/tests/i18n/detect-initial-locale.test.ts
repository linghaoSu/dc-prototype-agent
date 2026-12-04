// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { installMockOpenDesignHost } from '@open-design/host/testing';
import { detectInitialLocale } from '../../src/i18n';

const LS_KEY = 'open-design:locale';
const LS_SOURCE_KEY = 'open-design:locale-source';

function setStoredLocale(locale: string, source: 'manual' | 'untagged' = 'manual'): void {
  window.localStorage.setItem(LS_KEY, locale);
  if (source === 'manual') {
    window.localStorage.setItem(LS_SOURCE_KEY, 'manual');
  } else {
    window.localStorage.removeItem(LS_SOURCE_KEY);
  }
}

function setNavigatorLanguages(languages: readonly string[]): void {
  Object.defineProperty(window.navigator, 'languages', {
    configurable: true,
    get: () => languages,
  });
  Object.defineProperty(window.navigator, 'language', {
    configurable: true,
    get: () => languages[0] ?? 'en',
  });
}

// Track the installed mock so each test can swap it out without leaking
// state into the next case (installMockOpenDesignHost returns an
// uninstall callback that restores the previous value).
let uninstallHost: (() => void) | null = null;

function installHostWithOsLocale(value: unknown): void {
  uninstallHost?.();
  uninstallHost = installMockOpenDesignHost({
    host: {
      // The mock host's defaultHost() already sets client.type to
      // 'desktop'; we only override the field exercised here.
      client: { osLocale: value as string | undefined },
    },
  });
}

function clearHost(): void {
  uninstallHost?.();
  uninstallHost = null;
}

describe('detectInitialLocale priority chain', () => {
  beforeEach(() => {
    window.localStorage.clear();
    clearHost();
    setNavigatorLanguages(['en-US']);
  });

  afterEach(() => {
    window.localStorage.clear();
    clearHost();
  });

  it('prefers a manually-tagged localStorage pick over host and navigator', () => {
    setStoredLocale('en', 'manual');
    installHostWithOsLocale('zh-CN');
    setNavigatorLanguages(['zh-CN']);

    expect(detectInitialLocale()).toBe('en');
  });

  it('maps a manual pick of a retired Chinese locale onto zh-CN', () => {
    setStoredLocale('zh-TW', 'manual');
    installHostWithOsLocale('en-US');
    setNavigatorLanguages(['en-US']);

    expect(detectInitialLocale()).toBe('zh-CN');
  });

  it('follows the browser language for a manual pick of a retired non-Chinese locale', () => {
    setStoredLocale('ja', 'manual');
    installHostWithOsLocale('zh-CN');
    setNavigatorLanguages(['zh-CN']);

    expect(detectInitialLocale()).toBe('zh-CN');
    // Rewritten so it is decided once, still as the person's own pick.
    expect(window.localStorage.getItem(LS_KEY)).toBe('zh-CN');
    expect(window.localStorage.getItem(LS_SOURCE_KEY)).toBe('manual');
  });

  it('lands on en for a retired locale when the browser is not Chinese', () => {
    setStoredLocale('ja', 'manual');
    setNavigatorLanguages(['fr-FR', 'de']);

    expect(detectInitialLocale()).toBe('en');
    expect(window.localStorage.getItem(LS_KEY)).toBe('en');
  });

  it('keeps a supported manual pick without rewriting it', () => {
    setStoredLocale('zh-CN', 'manual');
    setNavigatorLanguages(['en-US']);

    expect(detectInitialLocale()).toBe('zh-CN');
    expect(window.localStorage.getItem(LS_KEY)).toBe('zh-CN');
  });

  it('ignores an untagged localStorage value when a fresh host locale is available', () => {
    setStoredLocale('en', 'untagged');
    installHostWithOsLocale('zh-CN');

    expect(detectInitialLocale()).toBe('zh-CN');
  });

  it('follows the browser language for an unknown manual pick', () => {
    setStoredLocale('xx-YY', 'manual');
    setNavigatorLanguages(['zh-CN']);

    expect(detectInitialLocale()).toBe('zh-CN');
    expect(window.localStorage.getItem(LS_KEY)).toBe('zh-CN');
  });

  it('uses the desktop host OS locale when no localStorage pick exists', () => {
    installHostWithOsLocale('zh-CN');
    setNavigatorLanguages(['en-US']);

    expect(detectInitialLocale()).toBe('zh-CN');
  });

  it('routes host OS locale strings through resolveSystemLocale (zh-Hant → zh-CN)', () => {
    installHostWithOsLocale('zh-Hant-TW');
    setNavigatorLanguages(['en-US']);

    expect(detectInitialLocale()).toBe('zh-CN');
  });

  it('falls back to navigator when host osLocale is missing or not a string', () => {
    installHostWithOsLocale(undefined);
    setNavigatorLanguages(['zh-HK']);
    expect(detectInitialLocale()).toBe('zh-CN');

    installHostWithOsLocale(42);
    setNavigatorLanguages(['en-GB']);
    expect(detectInitialLocale()).toBe('en');
  });

  it('falls back to navigator when host osLocale is not in the supported set', () => {
    installHostWithOsLocale('ja-JP');
    setNavigatorLanguages(['fr-FR', 'zh-TW']);

    expect(detectInitialLocale()).toBe('zh-CN');
  });

  it('falls back to en when nothing else is available', () => {
    clearHost();
    setNavigatorLanguages([]);

    expect(detectInitialLocale()).toBe('en');
  });
});
