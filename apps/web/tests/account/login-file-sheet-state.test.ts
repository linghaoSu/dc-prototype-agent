import { describe, expect, it } from 'vitest';
import { HUB_CREDENTIAL_FILE_TABLE, LOGIN_FILE_MAX_BYTES } from '@open-design/contracts';

import { defaultLoginPair, evaluateLoginFileSheet, utf8ByteLength } from '../../src/runtime/account/login-file-sheet-state';

describe('F15b login-file-sheet-state', () => {
  it('T-sheet-a: select options === table; unknown pair cannot save; method is table method', () => {
    expect(HUB_CREDENTIAL_FILE_TABLE).toHaveLength(4);
    const view = evaluateLoginFileSheet('opencode', 'auth.json', '{"anthropic":{"type":"oauth"}}', []);
    expect(view.pair).toEqual({ agent: 'opencode', fileKey: 'auth.json', method: 'oauth_file' });
    expect(view.canSave).toBe(true);
    const unknown = evaluateLoginFileSheet('nope', 'auth.json', '{"tokens":{"access_token":"x"}}', []);
    expect(unknown.pair).toBeNull();
    expect(unknown.canSave).toBe(false);
  });

  it('T-sheet-b: empty / not JSON / over cap / jsonc disable save; 65536-byte object enables', () => {
    expect(evaluateLoginFileSheet('codex', 'auth.json', '', []).refuse).toBe('empty');
    expect(evaluateLoginFileSheet('codex', 'auth.json', '', []).canSave).toBe(false);
    expect(evaluateLoginFileSheet('codex', 'auth.json', '{', []).refuse).toBe('not_json');
    expect(evaluateLoginFileSheet('codex', 'auth.json', '// jsonc', []).refuse).toBe('not_json');
    const over = `{"x":"${'a'.repeat(LOGIN_FILE_MAX_BYTES)}}"`;
    expect(utf8ByteLength(over)).toBeGreaterThan(LOGIN_FILE_MAX_BYTES);
    expect(evaluateLoginFileSheet('opencode', 'opencode.json', over, []).refuse).toBe('too_large');
    const pad = LOGIN_FILE_MAX_BYTES - '{"k":""}'.length;
    const exact = `{"k":"${'a'.repeat(pad)}"}`;
    expect(utf8ByteLength(exact)).toBe(LOGIN_FILE_MAX_BYTES);
    const ok = evaluateLoginFileSheet('opencode', 'opencode.json', exact, []);
    expect(ok.refuse).toBeNull();
    expect(ok.canSave).toBe(true);
  });

  it('T-sheet-c: existing pair is replace with tail', () => {
    const view = evaluateLoginFileSheet('codex', 'auth.json', '{"OPENAI_API_KEY":"sk"}', [
      { agent: 'codex', fileKey: 'auth.json', fingerprintTail: 'a9f2' },
    ]);
    expect(view.mode).toBe('replace');
    expect(view.existingTail).toBe('a9f2');
  });

  it('T-present-warn: {} for codex auth.json warns but can still save', () => {
    const view = evaluateLoginFileSheet('codex', 'auth.json', '{}', []);
    expect(view.presentWarn).toBe(true);
    expect(view.canSave).toBe(true);
    expect(view.refuse).toBeNull();
  });

  it('D5: default pair prefers missing opencode/auth.json', () => {
    expect(defaultLoginPair([])).toEqual({ agent: 'opencode', fileKey: 'auth.json', method: 'oauth_file' });
    expect(defaultLoginPair([{ agent: 'opencode', fileKey: 'auth.json' }]).agent).not.toBeUndefined();
    expect(defaultLoginPair([
      { agent: 'codex', fileKey: 'auth.json' },
      { agent: 'opencode', fileKey: 'auth.json' },
      { agent: 'opencode', fileKey: 'opencode.json' },
      { agent: 'claude', fileKey: '.credentials.json' },
    ])).toEqual({ agent: 'codex', fileKey: 'auth.json', method: 'oauth_file' });
  });
});
