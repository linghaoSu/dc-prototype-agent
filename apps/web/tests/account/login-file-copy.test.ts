import { describe, expect, it } from 'vitest';

import { en } from '../../src/i18n/locales/en';

const KEYS = [
  'settings.loginAdd',
  'settings.loginAddTitle',
  'settings.loginReplaceTitle',
  'settings.loginSheetHint',
  'settings.loginChooseFile',
  'settings.loginLoaded',
  'settings.loginReplaceHint',
  'settings.loginPresentWarn',
  'settings.loginNotJson',
  'settings.loginTooLarge',
  'settings.loginQuota',
  'settings.loginSave',
  'settings.loginReplace',
  'settings.loginAgent',
  'settings.loginFile',
  'chat.runError.loginMissingMessage',
  'chat.runError.loginInvalidMessage',
  'chat.runError.loginFileInvalidMessage',
  'settings.hubConnectBody',
] as const;

describe('F15b T-copy', () => {
  it('new login* English strings name neither /tmp nor CODEX_HOME nor XDG_', () => {
    for (const key of KEYS) {
      const value = en[key];
      expect(value, key).not.toMatch(/\/tmp/);
      expect(value, key).not.toMatch(/CODEX_HOME/);
      expect(value, key).not.toMatch(/XDG_/);
      expect(value, key).not.toMatch(/~\//);
      expect(value, key).not.toMatch(/\bod auth\b/);
    }
  });
});
