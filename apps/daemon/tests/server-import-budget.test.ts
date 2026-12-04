// #66: a hook that imports the daemon's server module pays for evaluating the
// whole server graph (hundreds of modules) inside the hook. Vitest's default
// hook budget is 10 s, and on a machine under load (> 20 on 8 cores) that
// import alone takes 8–10 s, so a bare `beforeAll(() => import('…/server.js'))`
// fails on the budget, not on anything it tests. Every hook or test that
// imports the server module — directly, or through a helper it calls — must
// state its own budget (`SERVER_IMPORT_HOOK_BUDGET_MS` from
// `helpers/server-module.ts`, or an explicit one). A top-level `await import`
// runs during collection, which no hook budget bounds, and is left alone.

import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const TESTS_DIR = path.dirname(fileURLToPath(import.meta.url));
const SERVER_IMPORT = /import\(\s*['"](?:\.\.\/)+src\/server\.js['"]\s*\)/u;
const BLOCK_OPEN = /^(\s*)(beforeAll|beforeEach|afterAll|afterEach|it(?:\.\w+)?|test(?:\.\w+)?)\(/u;
const FUNCTION_OPEN = /^\s*(?:export\s+)?(?:async\s+)?function\s+(\w+)|^\s*(?:export\s+)?const\s+(\w+)\s*=\s*async\b/u;

function testFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    if (name === 'node_modules' || name === 'fixtures') continue;
    if (statSync(full).isDirectory()) out.push(...testFiles(full));
    else if (/\.test\.tsx?$/u.test(name)) out.push(full);
  }
  return out;
}

interface Enclosing { kind: 'block'; line: number; name: string; timeout: string | null }
interface EnclosingFunction { kind: 'function'; line: number; name: string }

/** The hook/test block or named function the line sits in, or null at top level. */
function enclosingOf(lines: string[], index: number): Enclosing | EnclosingFunction | null {
  for (let j = index; j >= 0; j -= 1) {
    const fn = j !== index ? FUNCTION_OPEN.exec(lines[j]!) : null;
    if (fn) return { kind: 'function', line: j + 1, name: (fn[1] ?? fn[2])! };
    const block = BLOCK_OPEN.exec(lines[j]!);
    if (!block) continue;
    const indent = block[1]!.length;
    for (let k = j + 1; k < lines.length; k += 1) {
      const line = lines[k]!;
      if (!line.trim() || line.length - line.trimStart().length !== indent || !line.trimStart().startsWith('}')) continue;
      const timeout = /^\s*\}\s*,\s*([^)]+?)\s*\)/u.exec(line)?.[1] ?? null;
      return { kind: 'block', line: j + 1, name: block[2]!, timeout };
    }
    return { kind: 'block', line: j + 1, name: block[2]!, timeout: null };
  }
  return null;
}

/** `file:line hook` for every server import that would run under a bare default budget. */
function unbudgetedServerImports(file: string): string[] {
  const lines = readFileSync(file, 'utf8').split('\n');
  const relative = path.relative(TESTS_DIR, file);
  const findings: string[] = [];
  const checkBlock = (index: number, via: string) => {
    const enclosing = enclosingOf(lines, index);
    if (!enclosing) return; // top level: collection phase
    if (enclosing.kind === 'block') {
      if (!enclosing.timeout) findings.push(`${relative}:${enclosing.line} ${enclosing.name}${via}`);
      return;
    }
    // A helper: every hook or test calling it carries the import's cost.
    const call = new RegExp(`\\b${enclosing.name}\\(`, 'u');
    lines.forEach((line, callIndex) => {
      if (callIndex + 1 === enclosing.line || !call.test(line)) return;
      checkBlock(callIndex, ` (via ${enclosing.name})`);
    });
  };
  lines.forEach((line, index) => { if (SERVER_IMPORT.test(line)) checkBlock(index, ''); });
  return findings;
}

describe('server module imports carry their own budget (#66)', () => {
  it('no hook or test imports src/server.js under the bare default timeout', () => {
    // This file names the import in its fixture strings; it never runs one.
    const self = fileURLToPath(import.meta.url);
    const findings = testFiles(TESTS_DIR).filter((file) => file !== self).flatMap(unbudgetedServerImports);
    expect(findings, 'pass SERVER_IMPORT_HOOK_BUDGET_MS (tests/helpers/server-module.ts) as the hook/test timeout').toEqual([]);
  });

  it('recognises the shapes it guards: bare hook, budgeted hook, helper, top level', () => {
    const scan = (source: string) => {
      const lines = source.split('\n');
      const found: string[] = [];
      lines.forEach((line, index) => {
        if (!SERVER_IMPORT.test(line)) return;
        const enclosing = enclosingOf(lines, index);
        found.push(!enclosing ? 'top' : enclosing.kind === 'function' ? `fn:${enclosing.name}` : `${enclosing.name}:${enclosing.timeout ?? 'bare'}`);
      });
      return found;
    };
    expect(scan([
      "const top = await import('../src/server.js');",
      'beforeAll(async () => {',
      "  const { startServer } = await import('../src/server.js');",
      '});',
      '  beforeEach(async () => {',
      "    await import('../../src/server.js');",
      '  }, SERVER_IMPORT_HOOK_BUDGET_MS);',
      'async function boot() {',
      "  return import('../src/server.js');",
      '}',
    ].join('\n'))).toEqual(['top', 'beforeAll:bare', 'beforeEach:SERVER_IMPORT_HOOK_BUDGET_MS', 'fn:boot']);
  });
});
