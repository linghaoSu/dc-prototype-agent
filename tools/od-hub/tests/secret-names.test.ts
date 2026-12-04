import { describe, expect, it } from 'vitest';

import {
  FIXED_SECRET_NAMES,
  GITLAB_OPERATIONS,
  isReservedSecretName,
  isSecretName,
  isValidSecretValue,
  MAX_REVEAL_NAMES,
  MAX_SECRET_VALUE,
  parseRevealBody,
  parseRunPurpose,
  parseSecretName,
  REVEAL_PURPOSE_KINDS,
  SECRET_ID_PATTERN,
  SECRET_NAME_PREFIXES,
  tailOf,
} from '../src/server/secret-names.js';

/** F11a §2 shared name grammar and the pure reveal-body parser. */
describe('secret names', () => {
  it('exports the sorted fixed set, the two prefixes, and the id pattern', () => {
    expect([...FIXED_SECRET_NAMES]).toEqual(['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CODEX_API_KEY', 'CURSOR_API_KEY', 'GITLAB_ACCESS_TOKEN', 'OPENAI_API_KEY']);
    expect([...FIXED_SECRET_NAMES]).toEqual([...FIXED_SECRET_NAMES].sort());
    expect([...SECRET_NAME_PREFIXES]).toEqual(['BYOK_API_KEY:', 'MEDIA_API_KEY:']);
    expect(SECRET_ID_PATTERN.source).toBe('^[a-z0-9-]{1,32}$');
    expect(MAX_SECRET_VALUE).toBe(4096);
    expect(MAX_REVEAL_NAMES).toBe(32);
    expect([...REVEAL_PURPOSE_KINDS]).toEqual(['run', 'sync', 'routine', 'media', 'memory', 'gitlab']);
    expect([...GITLAB_OPERATIONS]).toEqual(['clone', 'fetch', 'push', 'publish', 'approve', 'merge', 'resolve', 'tag', 'pages', 'api', 'read']);
    expect(isReservedSecretName('GITLAB_ACCESS_TOKEN')).toBe(true);
    expect(isReservedSecretName('ANTHROPIC_API_KEY')).toBe(false);
  });

  it('accepts the six fixed names and well-formed prefixed names', () => {
    for (const name of FIXED_SECRET_NAMES) {
      expect(isSecretName(name)).toBe(true);
      expect(parseSecretName(name)).toEqual({ kind: 'fixed' });
    }
    expect(isSecretName('BYOK_API_KEY:acme-1')).toBe(true);
    expect(parseSecretName('BYOK_API_KEY:acme-1')).toEqual({ kind: 'byok', id: 'acme-1' });
    expect(isSecretName('MEDIA_API_KEY:x')).toBe(true);
    expect(parseSecretName('MEDIA_API_KEY:x')).toEqual({ kind: 'media', id: 'x' });
    expect(isSecretName(`MEDIA_API_KEY:${'a'.repeat(32)}`)).toBe(true);
  });

  it.each([
    'anthropic_api_key',
    'BYOK_API_KEY:',
    'BYOK_API_KEY:A',
    'BYOK_API_KEY:a:b',
    `MEDIA_API_KEY:${'a'.repeat(33)}`,
    'ANTHROPIC_API_KEY ',
    ' ANTHROPIC_API_KEY',
    '',
    'BYOK_API_KEY',
    'BYOK_API_KEY:a_b',
    'FOO',
    'ANTHROPIC_API_KEY:x',
  ])('rejects %j', (name) => {
    expect(isSecretName(name)).toBe(false);
    expect(parseSecretName(name)).toBeNull();
  });

  it('rejects non-string input without throwing', () => {
    expect(isSecretName(undefined as unknown as string)).toBe(false);
    expect(isSecretName(12 as unknown as string)).toBe(false);
  });
});

describe('tailOf / isValidSecretValue', () => {
  it('tailOf returns the last 4 chars only for values of 8+ chars', () => {
    expect(tailOf('1234567')).toBe('');
    expect(tailOf('12345678')).toBe('5678');
    expect(tailOf('sk-abcdefgh')).toBe('efgh');
    expect(tailOf('')).toBe('');
  });

  it('accepts 1..4096 printable UTF-16 units and rejects control characters', () => {
    expect(isValidSecretValue('a')).toBe(true);
    expect(isValidSecretValue('x'.repeat(4096))).toBe(true);
    expect(isValidSecretValue('sk-live ok with spaces')).toBe(true);
    expect(isValidSecretValue('')).toBe(false);
    expect(isValidSecretValue('x'.repeat(4097))).toBe(false);
    expect(isValidSecretValue('a\nb')).toBe(false);
    expect(isValidSecretValue('a\x7fb')).toBe(false);
    expect(isValidSecretValue('a\x00b')).toBe(false);
    expect(isValidSecretValue('a\tb')).toBe(false);
    expect(isValidSecretValue(42)).toBe(false);
    expect(isValidSecretValue(null)).toBe(false);
    expect(isValidSecretValue(undefined)).toBe(false);
    expect(isValidSecretValue(['a'])).toBe(false);
  });
});

describe('parseRevealBody', () => {
  const purpose = { kind: 'run', runId: 'r1', daemonInstanceId: 'd1', agentId: 'claude' };

  it('accepts a well-formed body, dedupes and sorts names, and copies only known purpose fields', () => {
    const out = parseRevealBody({ names: ['OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'OPENAI_API_KEY'], purpose: { ...purpose, extra: 'ignored' } });
    expect(out).toEqual({
      names: ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY'],
      purpose: { kind: 'run', runId: 'r1', daemonInstanceId: 'd1', agentId: 'claude' },
    });
    expect('extra' in (out as { purpose: object }).purpose).toBe(false);
  });

  it('accepts every non-gitlab purpose kind, including memory, with optional fields omitted', () => {
    for (const kind of REVEAL_PURPOSE_KINDS.filter((k) => k !== 'gitlab')) {
      const out = parseRevealBody({ names: ['CODEX_API_KEY'], purpose: { kind, daemonInstanceId: 'd1' } });
      expect(out).toEqual({ names: ['CODEX_API_KEY'], purpose: { kind, daemonInstanceId: 'd1' } });
    }
  });

  it('rejects a names field that is not 1..32 strings', () => {
    expect(parseRevealBody({ names: [], purpose })).toEqual({ error: 'invalid_request' });
    expect(parseRevealBody({ purpose })).toEqual({ error: 'invalid_request' });
    expect(parseRevealBody({ names: 'ANTHROPIC_API_KEY', purpose })).toEqual({ error: 'invalid_request' });
    expect(parseRevealBody({ names: ['ANTHROPIC_API_KEY', 7], purpose })).toEqual({ error: 'invalid_request' });
    const many = Array.from({ length: 33 }, (_, i) => `BYOK_API_KEY:p${i}`);
    expect(parseRevealBody({ names: many, purpose })).toEqual({ error: 'invalid_request' });
    // 33 entries that collapse to <= 32 are still refused: the cap is on the array as sent.
    expect(parseRevealBody({ names: Array.from({ length: 33 }, () => 'ANTHROPIC_API_KEY'), purpose })).toEqual({ error: 'invalid_request' });
    expect(parseRevealBody({ names: Array.from({ length: 32 }, (_, i) => `BYOK_API_KEY:p${i}`), purpose })).toMatchObject({ names: expect.any(Array) });
  });

  it('refuses the whole request naming every offender when a name fails the grammar', () => {
    expect(parseRevealBody({ names: ['BOGUS'], purpose })).toEqual({ error: 'invalid_secret_name', names: ['BOGUS'] });
    expect(parseRevealBody({ names: ['ANTHROPIC_API_KEY', 'zzz', 'BOGUS', 'zzz'], purpose })).toEqual({ error: 'invalid_secret_name', names: ['BOGUS', 'zzz'] });
  });

  it('validates purpose shape', () => {
    expect(parseRevealBody({ names: ['ANTHROPIC_API_KEY'] })).toEqual({ error: 'invalid_request' });
    expect(parseRevealBody({ names: ['ANTHROPIC_API_KEY'], purpose: 'run' })).toEqual({ error: 'invalid_request' });
    expect(parseRevealBody({ names: ['ANTHROPIC_API_KEY'], purpose: { kind: 'evil', daemonInstanceId: 'd1' } })).toEqual({ error: 'invalid_request' });
    expect(parseRevealBody({ names: ['ANTHROPIC_API_KEY'], purpose: { kind: 'run' } })).toEqual({ error: 'invalid_request' });
    expect(parseRevealBody({ names: ['ANTHROPIC_API_KEY'], purpose: { kind: 'run', daemonInstanceId: '' } })).toEqual({ error: 'invalid_request' });
    expect(parseRevealBody({ names: ['ANTHROPIC_API_KEY'], purpose: { kind: 'run', daemonInstanceId: 'has space' } })).toEqual({ error: 'invalid_request' });
    expect(parseRevealBody({ names: ['ANTHROPIC_API_KEY'], purpose: { kind: 'run', daemonInstanceId: 'd'.repeat(129) } })).toEqual({ error: 'invalid_request' });
    expect(parseRevealBody({ names: ['ANTHROPIC_API_KEY'], purpose: { kind: 'run', daemonInstanceId: 'd1', runId: 'r 1' } })).toEqual({ error: 'invalid_request' });
    expect(parseRevealBody({ names: ['ANTHROPIC_API_KEY'], purpose: { kind: 'run', daemonInstanceId: 'd1', runId: 'r'.repeat(129) } })).toEqual({ error: 'invalid_request' });
    expect(parseRevealBody({ names: ['ANTHROPIC_API_KEY'], purpose: { kind: 'run', daemonInstanceId: 'd1', runId: 7 } })).toEqual({ error: 'invalid_request' });
    expect(parseRevealBody({ names: ['ANTHROPIC_API_KEY'], purpose: { kind: 'run', daemonInstanceId: 'd1', agentId: 'a'.repeat(65) } })).toEqual({ error: 'invalid_request' });
    expect(parseRevealBody({ names: ['ANTHROPIC_API_KEY'], purpose: { kind: 'run', daemonInstanceId: 'd1', agentId: 'a'.repeat(64), runId: 'r'.repeat(128) } })).toMatchObject({ names: ['ANTHROPIC_API_KEY'] });
  });

  it('checks names before purpose so a bad name is reported even with a bad purpose', () => {
    expect(parseRevealBody({ names: ['BOGUS'], purpose: {} })).toEqual({ error: 'invalid_secret_name', names: ['BOGUS'] });
  });

  // ---- F14b §3.1 lease grammar (T5-h) ----------------------------------------------------
  describe('kind:gitlab lease fields', () => {
    const gl = { kind: 'gitlab', daemonInstanceId: 'd1', operation: 'push' };

    it('accepts a lease with every optional field and copies them verbatim', () => {
      const out = parseRevealBody({ names: ['GITLAB_ACCESS_TOKEN'], purpose: { ...gl, projectId: 'proj_1', ref: 'work/alice/x', rejectedTokenTail: 'ab-_', runId: 'r1' } });
      expect(out).toEqual({
        names: ['GITLAB_ACCESS_TOKEN'],
        purpose: { kind: 'gitlab', daemonInstanceId: 'd1', runId: 'r1', operation: 'push', projectId: 'proj_1', ref: 'work/alice/x', rejectedTokenTail: 'ab-_' },
      });
    });

    it('accepts every operation and lets user secrets ride along', () => {
      for (const operation of GITLAB_OPERATIONS) {
        const readClaims = operation === 'read' ? { verb: 'tree', targetRepositoryId: 7 } : {};
        expect(parseRevealBody({ names: ['GITLAB_ACCESS_TOKEN'], purpose: { ...gl, operation, ...readClaims } })).toMatchObject({ purpose: { operation } });
      }
      expect(parseRevealBody({ names: ['OPENAI_API_KEY', 'GITLAB_ACCESS_TOKEN'], purpose: gl })).toMatchObject({ names: ['GITLAB_ACCESS_TOKEN', 'OPENAI_API_KEY'] });
    });

    it('requires operation from the closed enum', () => {
      expect(parseRevealBody({ names: ['GITLAB_ACCESS_TOKEN'], purpose: { kind: 'gitlab', daemonInstanceId: 'd1' } })).toEqual({ error: 'invalid_request' });
      expect(parseRevealBody({ names: ['GITLAB_ACCESS_TOKEN'], purpose: { ...gl, operation: 'rm-rf' } })).toEqual({ error: 'invalid_request' });
      expect(parseRevealBody({ names: ['GITLAB_ACCESS_TOKEN'], purpose: { ...gl, operation: 7 } })).toEqual({ error: 'invalid_request' });
    });

    it('kind:gitlab ⇔ GITLAB_ACCESS_TOKEN ∈ names', () => {
      expect(parseRevealBody({ names: ['OPENAI_API_KEY'], purpose: gl })).toEqual({ error: 'invalid_request' });
      expect(parseRevealBody({ names: ['GITLAB_ACCESS_TOKEN'], purpose: { kind: 'run', daemonInstanceId: 'd1' } })).toEqual({ error: 'invalid_request' });
      expect(parseRevealBody({ names: ['GITLAB_ACCESS_TOKEN', 'OPENAI_API_KEY'], purpose: { kind: 'sync', daemonInstanceId: 'd1' } })).toEqual({ error: 'invalid_request' });
    });

    it.each([
      ['operation', 'push'],
      ['projectId', 'p1'],
      ['ref', 'main'],
      ['rejectedTokenTail', 'abcd'],
    ])('rejects %s under a non-gitlab kind', (field, value) => {
      expect(parseRevealBody({ names: ['OPENAI_API_KEY'], purpose: { kind: 'run', daemonInstanceId: 'd1', [field]: value } })).toEqual({ error: 'invalid_request' });
    });

    it.each([
      ['projectId', 'a b'], ['projectId', ''], ['projectId', 'x'.repeat(129)], ['projectId', 'a/b'], ['projectId', 3],
      ['ref', ''], ['ref', 'a..b'], ['ref', '-flag'], ['ref', 'has space'], ['ref', 'x'.repeat(257)], ['ref', 1],
      ['rejectedTokenTail', 'abc'], ['rejectedTokenTail', 'abcde'], ['rejectedTokenTail', 'ab$d'], ['rejectedTokenTail', 4],
    ])('rejects %s=%j', (field, value) => {
      expect(parseRevealBody({ names: ['GITLAB_ACCESS_TOKEN'], purpose: { ...gl, [field]: value } })).toEqual({ error: 'invalid_request' });
    });

    // #27 G1 — `operation:'read'` (agent read-only GitLab access, spec §6).
    describe("operation:'read' claims", () => {
      const rd = { kind: 'gitlab', daemonInstanceId: 'd1', operation: 'read' };

      it('read is a member of the closed operation enum', () => {
        expect(GITLAB_OPERATIONS).toContain('read');
      });

      it('accepts targetRepositoryId + verb (+ path, run, project, ref) and copies them verbatim', () => {
        expect(parseRevealBody({ names: ['GITLAB_ACCESS_TOKEN'], purpose: { ...rd, runId: 'r1', projectId: 'proj_1', ref: 'main', targetRepositoryId: 4217, targetRepositoryPath: 'eng/infery-ui', verb: 'read' } })).toEqual({
          names: ['GITLAB_ACCESS_TOKEN'],
          purpose: { kind: 'gitlab', daemonInstanceId: 'd1', runId: 'r1', operation: 'read', projectId: 'proj_1', ref: 'main', targetRepositoryId: 4217, targetRepositoryPath: 'eng/infery-ui', verb: 'read' },
        });
      });

      it('a path alone names the target; resolve may name none (a suffix search has neither yet)', () => {
        expect(parseRevealBody({ names: ['GITLAB_ACCESS_TOKEN'], purpose: { ...rd, targetRepositoryPath: 'eng/infery-ui', verb: 'tree' } })).toMatchObject({ purpose: { verb: 'tree', targetRepositoryPath: 'eng/infery-ui' } });
        expect(parseRevealBody({ names: ['GITLAB_ACCESS_TOKEN'], purpose: { ...rd, verb: 'resolve' } })).toMatchObject({ purpose: { verb: 'resolve' } });
      });

      it.each([
        [{ targetRepositoryId: 7 }],
        [{ verb: 'tree' }],
        [{ verb: 'push', targetRepositoryId: 7 }],
        [{ verb: 'tree', targetRepositoryId: 0 }],
        [{ verb: 'tree', targetRepositoryId: -1 }],
        [{ verb: 'tree', targetRepositoryId: 1.5 }],
        [{ verb: 'tree', targetRepositoryId: '7' }],
        [{ verb: 'tree', targetRepositoryPath: 'single' }],
        [{ verb: 'tree', targetRepositoryPath: 'a/../b' }],
        [{ verb: 'tree', targetRepositoryPath: `a/${'b'.repeat(256)}` }],
      ])('rejects a malformed read purpose %j', (claims) => {
        expect(parseRevealBody({ names: ['GITLAB_ACCESS_TOKEN'], purpose: { ...rd, ...claims } })).toEqual({ error: 'invalid_request' });
      });

      it.each([
        [{ targetRepositoryId: 7 }],
        [{ verb: 'tree' }],
        [{ targetRepositoryPath: 'a/b' }],
      ])('rejects read-only claims %j under another gitlab operation', (claims) => {
        expect(parseRevealBody({ names: ['GITLAB_ACCESS_TOKEN'], purpose: { ...gl, ...claims } })).toEqual({ error: 'invalid_request' });
      });

      it.each([['targetRepositoryId', 7], ['verb', 'tree'], ['targetRepositoryPath', 'a/b']])('rejects %s under a non-gitlab kind', (field, value) => {
        expect(parseRevealBody({ names: ['OPENAI_API_KEY'], purpose: { kind: 'run', daemonInstanceId: 'd1', [field]: value } })).toEqual({ error: 'invalid_request' });
        expect(parseRunPurpose({ kind: 'run', daemonInstanceId: 'd1', [field]: value })).toBeNull();
      });
    });

    it('accepts boundary-valid claims', () => {
      expect(parseRevealBody({ names: ['GITLAB_ACCESS_TOKEN'], purpose: { ...gl, projectId: 'A-z.0_9'.padEnd(128, 'x'), ref: 'refs/heads/x.y-z@{1}'.padEnd(256, 'q') } })).toMatchObject({ names: ['GITLAB_ACCESS_TOKEN'] });
    });
  });
});
