import { describe, expect, it } from 'vitest';

import { safeNextPath } from '../../src/auth/safe-next.js';

const ORIGIN = 'https://od.example.test';

describe('safeNextPath', () => {
  it('keeps a same-origin path with query and hash', () => {
    expect(safeNextPath('/x?y=1', ORIGIN)).toBe('/x?y=1');
    expect(safeNextPath('/projects/p1#tab', ORIGIN)).toBe('/projects/p1#tab');
    expect(safeNextPath('/', ORIGIN)).toBe('/');
  });

  it.each([
    ['//evil.example', 'protocol-relative'],
    ['/\\evil.example', 'backslash variant'],
    ['\\\\evil.example', 'double backslash'],
    ['https://evil.example', 'absolute URL'],
    ['http://od.example.test/x', 'absolute same host (scheme differs)'],
    ['/api/auth/login', 'api path'],
    ['/api', 'api root'],
    ['/API/auth/login', 'uppercase api path (Express routing is case-insensitive)'],
    ['/Api', 'mixed-case api root'],
    ['/aPi/projects?x=1', 'mixed-case api path with query'],
    ['/x\n', 'newline'],
    ['/x\t', 'tab'],
    ['/x y', 'space'],
    ['/x%0d%0aSet-Cookie:a=b', 'encoded CRLF is kept only if it stays a path'],
    ['a'.repeat(3000), 'too long'],
    ['/' + 'a'.repeat(3000), 'too long path'],
    ['', 'empty'],
    ['relative', 'relative'],
    ['javascript:alert(1)', 'javascript scheme'],
    ['/..//evil.example', 'dot-dot protocol relative'],
  ])('rejects %s (%s)', (input) => {
    const out = safeNextPath(input, ORIGIN);
    if (input === '/x%0d%0aSet-Cookie:a=b') {
      // Percent-encoded bytes stay encoded; the caller emits them in a Location
      // header where they cannot split a header line.
      expect(out).toBe('/x%0d%0aSet-Cookie:a=b');
      return;
    }
    expect(out).toBe('/');
  });

  it('rejects non-string input', () => {
    expect(safeNextPath(undefined, ORIGIN)).toBe('/');
    expect(safeNextPath(null, ORIGIN)).toBe('/');
    expect(safeNextPath(['/x'], ORIGIN)).toBe('/');
    expect(safeNextPath(42, ORIGIN)).toBe('/');
  });

  it('normalises dot segments within the same origin', () => {
    expect(safeNextPath('/a/../b', ORIGIN)).toBe('/b');
    expect(safeNextPath('/a/./b', ORIGIN)).toBe('/a/b');
  });
});
