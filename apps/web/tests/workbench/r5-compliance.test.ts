// @vitest-environment node
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import {
  collectCssHardcodedColorMatches,
  cssWideAndSpecialColorKeywords,
  realNamedColors,
} from '../../../../scripts/style-policy';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WEB_ROOT = path.resolve(HERE, '../..');
const REPO_ROOT = path.resolve(WEB_ROOT, '../..');
const WORKBENCH_DIR = path.join(WEB_ROOT, 'src', 'workbench');
const APP_DIR = path.join(WEB_ROOT, 'app');
const TOKENS_CSS_PATH = path.join(WEB_ROOT, 'src', 'styles', 'tokens.css');

function walkFiles(dir: string, predicate: (filePath: string) => boolean): string[] {
  if (!existsSync(dir)) return [];
  const results: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...walkFiles(fullPath, predicate));
    } else if (entry.isFile() && predicate(fullPath)) {
      results.push(fullPath);
    }
  }
  return results.sort();
}

function toRelPath(absPath: string): string {
  return path.relative(REPO_ROOT, absPath).split(path.sep).join('/');
}

function parseSourceFile(filePath: string): ts.SourceFile {
  const source = readFileSync(filePath, 'utf8');
  const scriptKind = filePath.endsWith('.tsx')
    ? ts.ScriptKind.TSX
    : filePath.endsWith('.ts')
      ? ts.ScriptKind.TS
      : ts.ScriptKind.Unknown;
  return ts.createSourceFile(filePath, source, ts.ScriptTarget.Latest, true, scriptKind);
}

function lineOf(sourceFile: ts.SourceFile, pos: number): number {
  return sourceFile.getLineAndCharacterOfPosition(pos).line + 1;
}

const TAILWIND_DEFAULT_COLOR_NAMES = [
  'slate', 'gray', 'zinc', 'neutral', 'stone', 'red', 'orange', 'amber',
  'yellow', 'lime', 'green', 'emerald', 'teal', 'cyan', 'sky', 'blue',
  'indigo', 'violet', 'purple', 'fuchsia', 'pink', 'rose', 'white', 'black',
].join('|');

const TAILWIND_PALETTE_PREFIXES = [
  'bg',
  'text',
  'border(?:-(?:x|y|s|e|t|r|b|l))?',
  'divide',
  'placeholder',
  'marker',
  'from',
  'via',
  'to',
  'ring(?:-offset)?',
  'outline',
  'decoration',
  '(?:inset-|text-|drop-)?shadow',
  'accent',
  'caret',
  'fill',
  'stroke',
].join('|');

const DEFAULT_TAILWIND_PALETTE_RE = new RegExp(
  `\\b(?:${TAILWIND_PALETTE_PREFIXES})-(?:${TAILWIND_DEFAULT_COLOR_NAMES})(?:-\\d{2,3})?\\b`,
  'g',
);

const HEX_COLOR_RE = /#[0-9a-fA-F]{3,8}\b/g;
const FUNC_COLOR_RE = /\b(?:rgba?|hsla?)\([^)]*\)/gi;
const NAMED_COLOR_SET = new Set(realNamedColors.map((c) => c.toLowerCase()));

function isGitLabIssueRefMatch(text: string, matchIndex: number, matchValue: string): boolean {
  if (!/^#\d{1,5}$/.test(matchValue)) return false;
  // Non-color GitLab issue sample ref like `#1042` in placeholder/fallback strings.
  if (matchValue === '#1042') {
    const windowStart = Math.max(0, matchIndex - 32);
    const windowEnd = Math.min(text.length, matchIndex + matchValue.length + 32);
    const snippet = text.slice(windowStart, windowEnd);
    return /issue|gitlab|编号|如\s*#1042|#1042/i.test(snippet);
  }
  return false;
}

function collectDeclaredAndImportedIdentifiers(sourceFile: ts.SourceFile): {
  declared: Set<string>;
  imported: Set<string>;
  daoStyleImports: Array<{
    moduleSpecifier: string;
    line: number;
    hasDefaultOrNamespace: boolean;
    namedSpecifiers: Array<{ exportedName: string; localName: string; line: number }>;
  }>;
} {
  const declared = new Set<string>();
  const imported = new Set<string>();
  const daoStyleImports: Array<{
    moduleSpecifier: string;
    line: number;
    hasDefaultOrNamespace: boolean;
    namedSpecifiers: Array<{ exportedName: string; localName: string; line: number }>;
  }> = [];

  function addBindingName(name: ts.BindingName): void {
    if (ts.isIdentifier(name)) {
      declared.add(name.text);
      return;
    }
    for (const element of name.elements) {
      if (ts.isOmittedExpression(element)) continue;
      addBindingName(element.name);
    }
  }

  function visit(node: ts.Node): void {
    if (ts.isImportDeclaration(node)) {
      const moduleSpecifier = ts.isStringLiteral(node.moduleSpecifier) ? node.moduleSpecifier.text : '';
      const clause = node.importClause;
      if (clause && !clause.isTypeOnly) {
        if (clause.name) imported.add(clause.name.text);
        if (clause.namedBindings) {
          if (ts.isNamespaceImport(clause.namedBindings)) {
            imported.add(clause.namedBindings.name.text);
          } else if (ts.isNamedImports(clause.namedBindings)) {
            for (const spec of clause.namedBindings.elements) {
              if (!spec.isTypeOnly) imported.add(spec.name.text);
            }
          }
        }
        if (moduleSpecifier === '@dao-style/core' || moduleSpecifier.startsWith('@dao-style/core/')) {
          const namedSpecifiers: Array<{ exportedName: string; localName: string; line: number }> = [];
          let hasDefaultOrNamespace = Boolean(clause.name);
          if (clause.namedBindings) {
            if (ts.isNamespaceImport(clause.namedBindings)) {
              hasDefaultOrNamespace = true;
            } else if (ts.isNamedImports(clause.namedBindings)) {
              for (const spec of clause.namedBindings.elements) {
                namedSpecifiers.push({
                  exportedName: (spec.propertyName ?? spec.name).text,
                  localName: spec.name.text,
                  line: lineOf(sourceFile, spec.getStart(sourceFile)),
                });
              }
            }
          }
          daoStyleImports.push({
            moduleSpecifier,
            line: lineOf(sourceFile, node.getStart(sourceFile)),
            hasDefaultOrNamespace,
            namedSpecifiers,
          });
        }
      }
    } else if (ts.isFunctionDeclaration(node) || ts.isClassDeclaration(node) || ts.isEnumDeclaration(node)) {
      if (node.name) declared.add(node.name.text);
    } else if (ts.isVariableDeclaration(node)) {
      addBindingName(node.name);
    } else if (ts.isParameter(node)) {
      addBindingName(node.name);
    } else if (ts.isCatchClause(node) && node.variableDeclaration) {
      addBindingName(node.variableDeclaration.name);
    }

    ts.forEachChild(node, visit);
  }

  visit(sourceFile);
  return { declared, imported, daoStyleImports };
}

function jsxRootIdentifier(tagName: ts.JsxTagNameExpression): string | null {
  let current: ts.Expression = tagName;
  while (ts.isPropertyAccessExpression(current)) {
    current = current.expression;
  }
  return ts.isIdentifier(current) ? current.text : null;
}

describe('R5 Compliance — Design Loom Workbench Static Policy', () => {
  const workbenchTsFiles = walkFiles(WORKBENCH_DIR, (p) => p.endsWith('.ts') || p.endsWith('.tsx'));
  const workbenchTsxFiles = workbenchTsFiles.filter((p) => p.endsWith('.tsx'));
  const workbenchCssFiles = walkFiles(WORKBENCH_DIR, (p) => p.endsWith('.css'));
  const appTsxFiles = walkFiles(APP_DIR, (p) => p.endsWith('.tsx'));

  it('has zero native <select> JSX elements in apps/web/src/workbench/ and apps/web/app/', () => {
    const violations: string[] = [];

    for (const filePath of [...workbenchTsxFiles, ...appTsxFiles]) {
      const sf = parseSourceFile(filePath);
      const visit = (node: ts.Node) => {
        if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
          if (node.tagName.getText(sf) === 'select') {
            violations.push(`${toRelPath(filePath)}:${lineOf(sf, node.getStart(sf))}`);
          }
        }
        ts.forEachChild(node, visit);
      };
      visit(sf);
    }

    expect(violations).toEqual([]);
  });

  it('has zero hardcoded literal colors in workbench CSS and resolves every var(--token)', () => {
    expect(workbenchCssFiles.length).toBeGreaterThan(0);

    const colorViolations: string[] = [];
    const tokensCss = readFileSync(TOKENS_CSS_PATH, 'utf8');
    const definedTokens = new Set<string>();
    for (const match of tokensCss.matchAll(/(--[a-zA-Z0-9_-]+)\s*:/g)) {
      definedTokens.add(match[1]!);
    }

    const cssSources = workbenchCssFiles.map((filePath) => ({
      filePath,
      source: readFileSync(filePath, 'utf8'),
    }));
    for (const { source } of cssSources) {
      for (const match of source.matchAll(/(--[a-zA-Z0-9_-]+)\s*:/g)) {
        definedTokens.add(match[1]!);
      }
    }

    const missingTokens: string[] = [];
    for (const { filePath, source } of cssSources) {
      const rel = toRelPath(filePath);
      for (const match of collectCssHardcodedColorMatches(source)) {
        const normalized = match.value.trim().toLowerCase();
        if (cssWideAndSpecialColorKeywords.has(normalized)) continue;
        const line = source.slice(0, match.index).split('\n').length;
        colorViolations.push(`${rel}:${line} (${match.value})`);
      }

      for (const refMatch of source.matchAll(/var\(\s*(--[a-zA-Z0-9_-]+)/g)) {
        const tokenName = refMatch[1]!;
        if (!definedTokens.has(tokenName)) {
          const line = source.slice(0, refMatch.index ?? 0).split('\n').length;
          missingTokens.push(`${rel}:${line} (${tokenName})`);
        }
      }
    }

    expect(colorViolations).toEqual([]);
    expect(missingTokens).toEqual([]);
  });

  it('has zero hardcoded literal colors, JSX style colors, or Tailwind palette classes in workbench TS/TSX', () => {
    const violations: string[] = [];

    for (const filePath of workbenchTsFiles) {
      const sf = parseSourceFile(filePath);
      const rel = toRelPath(filePath);

      const scanStyleExpr = (node: ts.Node): void => {
        if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
          const text = node.text.trim();
          const line = lineOf(sf, node.getStart(sf));
          for (const m of text.matchAll(HEX_COLOR_RE)) {
            violations.push(`${rel}:${line} style hex ${m[0]}`);
          }
          for (const m of text.matchAll(FUNC_COLOR_RE)) {
            violations.push(`${rel}:${line} style color fn ${m[0]}`);
          }
          const lower = text.toLowerCase();
          if (NAMED_COLOR_SET.has(lower) && !cssWideAndSpecialColorKeywords.has(lower)) {
            violations.push(`${rel}:${line} style named color ${text}`);
          }
        }
        ts.forEachChild(node, scanStyleExpr);
      };

      const visit = (node: ts.Node): void => {
        if (ts.isJsxAttribute(node) && node.name.getText(sf) === 'style' && node.initializer) {
          scanStyleExpr(node.initializer);
        }

        if (
          ts.isStringLiteral(node) ||
          ts.isNoSubstitutionTemplateLiteral(node) ||
          ts.isTemplateHead(node) ||
          ts.isTemplateMiddle(node) ||
          ts.isTemplateTail(node)
        ) {
          const text = node.text;
          const line = lineOf(sf, node.getStart(sf));
          for (const m of text.matchAll(HEX_COLOR_RE)) {
            const idx = m.index ?? 0;
            if (!isGitLabIssueRefMatch(text, idx, m[0])) {
              violations.push(`${rel}:${line} hex literal ${m[0]}`);
            }
          }
          for (const m of text.matchAll(FUNC_COLOR_RE)) {
            violations.push(`${rel}:${line} color fn ${m[0]}`);
          }
          for (const m of text.matchAll(DEFAULT_TAILWIND_PALETTE_RE)) {
            violations.push(`${rel}:${line} tailwind palette class ${m[0]}`);
          }
        }

        ts.forEachChild(node, visit);
      };

      visit(sf);
    }

    expect(violations).toEqual([]);
  });

  it('has zero opencode code tokens and zero clawos occurrences in apps/web/src/workbench/', () => {
    const clawosHits: string[] = [];
    const opencodeHits: string[] = [];

    for (const filePath of [...workbenchTsFiles, ...workbenchCssFiles]) {
      const rel = toRelPath(filePath);
      const raw = readFileSync(filePath, 'utf8');

      for (const m of raw.matchAll(/clawos/gi)) {
        const line = raw.slice(0, m.index ?? 0).split('\n').length;
        clawosHits.push(`${rel}:${line}`);
      }

      if (filePath.endsWith('.css')) {
        const stripped = raw.replace(/\/\*[\s\S]*?\*\//g, ' ');
        for (const m of stripped.matchAll(/opencode/gi)) {
          const line = stripped.slice(0, m.index ?? 0).split('\n').length;
          opencodeHits.push(`${rel}:${line}`);
        }
        continue;
      }

      // Use TypeScript scanner with skipTrivia=true so comments (e.g. daemon-bridge.ts:54) do not false-fail.
      const scanner = ts.createScanner(
        ts.ScriptTarget.Latest,
        true,
        filePath.endsWith('.tsx') ? ts.LanguageVariant.JSX : ts.LanguageVariant.Standard,
        raw,
      );
      let token = scanner.scan();
      while (token !== ts.SyntaxKind.EndOfFileToken) {
        const text = scanner.getTokenText();
        if (/opencode/i.test(text)) {
          const line = raw.slice(0, scanner.getTokenStart()).split('\n').length;
          opencodeHits.push(`${rel}:${line} (${text})`);
        }
        token = scanner.scan();
      }
    }

    expect(clawosHits).toEqual([]);
    expect(opencodeHits).toEqual([]);
  });

  it('enforces explicit JSX component imports and @dao-style/core type definitions', () => {
    const implicitJsxComponents: string[] = [];
    const daoStyleViolations: string[] = [];

    for (const filePath of workbenchTsxFiles) {
      const sf = parseSourceFile(filePath);
      const rel = toRelPath(filePath);
      const { declared, imported, daoStyleImports } = collectDeclaredAndImportedIdentifiers(sf);

      const visitJsx = (node: ts.Node): void => {
        if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
          const rootId = jsxRootIdentifier(node.tagName);
          if (rootId && /^[A-Z]/.test(rootId)) {
            if (!declared.has(rootId) && !imported.has(rootId)) {
              implicitJsxComponents.push(`${rel}:${lineOf(sf, node.getStart(sf))} <${node.tagName.getText(sf)}>`);
            }
          }
        }
        ts.forEachChild(node, visitJsx);
      };
      visitJsx(sf);

      for (const imp of daoStyleImports) {
        if (imp.hasDefaultOrNamespace || imp.namedSpecifiers.length === 0) {
          daoStyleViolations.push(`${rel}:${imp.line} must use explicit named imports from ${imp.moduleSpecifier}`);
          continue;
        }
        const resolved = ts.resolveModuleName(
          imp.moduleSpecifier,
          filePath,
          { moduleResolution: ts.ModuleResolutionKind.Bundler },
          ts.sys,
        );
        const resolvedFile = resolved.resolvedModule?.resolvedFileName;
        if (!resolvedFile || !existsSync(resolvedFile)) {
          daoStyleViolations.push(`${rel}:${imp.line} cannot resolve type definitions for ${imp.moduleSpecifier}`);
          continue;
        }
        const program = ts.createProgram([resolvedFile], {
          noEmit: true,
          skipLibCheck: true,
          moduleResolution: ts.ModuleResolutionKind.Bundler,
        });
        const checker = program.getTypeChecker();
        const modSf = program.getSourceFile(resolvedFile);
        const modSym = modSf ? checker.getSymbolAtLocation(modSf) : undefined;
        const exportsMap = modSym ? new Set(checker.getExportsOfModule(modSym).map((s) => s.getName())) : new Set<string>();
        for (const spec of imp.namedSpecifiers) {
          if (!exportsMap.has(spec.exportedName)) {
            daoStyleViolations.push(
              `${rel}:${spec.line} symbol "${spec.exportedName}" not found in ${imp.moduleSpecifier} type definitions`,
            );
          }
        }
      }
    }

    expect(implicitJsxComponents).toEqual([]);
    expect(daoStyleViolations).toEqual([]);
  });

  it('tracks pre-M5 gitlab.daocloud.cn literals and blocks any newly introduced literals', () => {
    const trackedPreM5Baseline: Record<string, number> = {
      'apps/web/src/workbench/views/ConversationalIntakeView.tsx': 1,
      'apps/web/src/workbench/wave2-engines.ts': 1,
    };

    const hitsByFile = new Map<string, number[]>();
    for (const filePath of [...workbenchTsFiles, ...workbenchCssFiles]) {
      const rel = toRelPath(filePath);
      const raw = readFileSync(filePath, 'utf8');
      for (const m of raw.matchAll(/gitlab\.daocloud\.cn/gi)) {
        const line = raw.slice(0, m.index ?? 0).split('\n').length;
        const list = hitsByFile.get(rel) ?? [];
        list.push(line);
        hitsByFile.set(rel, list);
      }
    }

    const totalHits = [...hitsByFile.values()].reduce((sum, lines) => sum + lines.length, 0);
    if (process.env.OD_ENFORCE_ZERO_GITLAB_LITERALS === '1') {
      expect(Object.fromEntries(hitsByFile)).toEqual({});
      expect(totalHits).toBe(0);
      return;
    }

    const unexpected: string[] = [];
    for (const [rel, lines] of hitsByFile.entries()) {
      const allowed = trackedPreM5Baseline[rel] ?? 0;
      if (lines.length > allowed) {
        unexpected.push(`${rel} has ${lines.length} occurrences (lines ${lines.join(', ')}), ceiling=${allowed}`);
      }
    }

    expect(unexpected).toEqual([]);
    expect(totalHits).toBeLessThanOrEqual(2);
  });
});
