import { createHash } from 'node:crypto';
import { posix } from 'node:path';
import { parse as parseJavaScript } from '@babel/parser';
import { load } from 'cheerio';
import { parse as parseCss } from 'postcss';

const MAX_FILES = 256;
export const MAX_PROTOTYPE_DEPENDENCY_BYTES = 16 * 1024 * 1024;
const MAX_TEXT_BYTES = 2 * 1024 * 1024;
const hash = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex');

/** Resolve a browser URL in a project without admitting encoded separators,
 * hidden paths or a traversal outside the actor's project tree. */
export function resolvePrototypeResource(from: string, input: string): string | null {
  const raw = input.trim().split(/[?#]/, 1)[0] ?? '';
  if (!raw || raw.startsWith('//') || /^[a-z][a-z0-9+.-]*:/i.test(raw) || /[\\\x00-\x1f]/.test(raw)) return null;
  const parts = raw.startsWith('/') ? [] : from.split('/').slice(0, -1);
  for (const segment of raw.split('/')) {
    let part: string;
    try { part = decodeURIComponent(segment); } catch { return null; }
    if (/[\\/\x00-\x1f]/.test(part) || /%[0-9a-f]{2}/i.test(part)) return null;
    if (!part || part === '.') continue;
    if (part === '..') { if (!parts.length) return null; parts.pop(); continue; }
    if (part.startsWith('.')) return null;
    parts.push(part);
  }
  return parts.length ? parts.join('/') : null;
}

function cssResourceString(value: string): string {
  return '"' + value.replace(/["\\]/gu, '\\$&') + '"';
}

export function mapPrototypeCssUrls(text: string, mapUrl: (url: string) => string): string {
  // Match comments and quoted strings before URL functions so literal CSS values stay intact.
  const token = /\/\*[\s\S]*?\*\/|"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|(?<![-\w\u0080-\u{10ffff}])url\(\s*(?:"([^"]*)"|'([^']*)'|([^\s)]*))\s*\)/giu;
  const urls = (value: string) => value.replace(
    token,
    (match, doubleQuoted: string | undefined, singleQuoted: string | undefined, unquoted: string | undefined) => {
      const url = doubleQuoted ?? singleQuoted ?? unquoted;
      if (url === undefined) return match;
      const mapped = mapUrl(url);
      return mapped === url ? match : 'url(' + cssResourceString(mapped) + ')';
    },
  );
  try {
    const css = parseCss(text);
    css.walkDecls(declaration => { declaration.value = urls(declaration.value); });
    css.walkAtRules(rule => {
      rule.params = urls(rule.params);
      if (rule.name.toLowerCase() === 'import') {
        rule.params = rule.params.replace(/^(\s*)(["'])([^"']+)\2/u, (match, space: string, _quote: string, url: string) => {
          const mapped = mapUrl(url);
          return mapped === url ? match : space + cssResourceString(mapped);
        });
      }
    });
    return css.toString();
  } catch {
    urls(text);
    return text;
  }
}

function cssResources(text: string): string[] {
  const result: string[] = [];
  mapPrototypeCssUrls(text, (url) => {
    result.push(url);
    return url;
  });
  return result;
}

function jsResources(text: string): string[] {
  const result: string[] = [];
  const literal = (node: any): string | null => node?.type === 'StringLiteral' ? node.value : null;
  let tree: unknown;
  try { tree = parseJavaScript(text, { sourceType: 'unambiguous', errorRecovery: true }); }
  catch { return result; }
  const visit = (value: unknown): void => {
    if (!value || typeof value !== 'object') return;
    if (Array.isArray(value)) { for (const child of value) visit(child); return; }
    const node = value as Record<string, any>;
    let resource: string | null = null;
    if (['ImportDeclaration', 'ExportNamedDeclaration', 'ExportAllDeclaration', 'ImportExpression'].includes(node.type)) {
      resource = literal(node.source);
      if (resource && !/^(?:\.|\/)/.test(resource)) resource = null; // bare package specifier
    } else if (node.type === 'CallExpression' && node.callee?.type === 'Import') {
      resource = literal(node.arguments?.[0]);
      if (resource && !/^(?:\.|\/)/.test(resource)) resource = null;
    } else if (node.type === 'NewExpression' && node.callee?.name === 'URL' || node.type === 'CallExpression' && node.callee?.name === 'fetch') {
      resource = literal(node.arguments?.[0]);
    }
    if (resource) result.push(resource);
    for (const [key, child] of Object.entries(node)) if (!['loc', 'comments', 'tokens', 'errors'].includes(key)) visit(child);
  };
  visit(tree);
  return result;
}

/** Static local dependencies only. A status read never fetches remote content
 * or executes scripts; observed runtime resources can be supplied separately. */
export function prototypeResources(file: string, text: string): string[] {
  const extension = posix.extname(file).toLowerCase();
  if (extension === '.css') return cssResources(text).map(value => resolvePrototypeResource(file, value)).filter((value): value is string => value !== null);
  if (['.js', '.mjs', '.cjs'].includes(extension)) return jsResources(text).map(value => resolvePrototypeResource(file, value)).filter((value): value is string => value !== null);
  if (!['.html', '.htm'].includes(extension)) return [];
  const document = load(text);
  const baseHref = document('base[href]').first().attr('href');
  const base = baseHref ? resolvePrototypeResource(file, baseHref.endsWith('/') ? baseHref + 'index.html' : baseHref) : file;
  if (!base) return [];
  const raw: string[] = [];
  document('[src], [poster], object[data]').each((_index, element) => {
    for (const attribute of ['src', 'poster', 'data']) {
      const value = document(element).attr(attribute); if (value) raw.push(value);
    }
  });
  document('link[href]').each((_index, element) => {
    const rel = (document(element).attr('rel') ?? '').toLowerCase().split(/\s+/);
    if (rel.some(value => ['stylesheet', 'icon', 'preload', 'modulepreload'].includes(value))) raw.push(document(element).attr('href')!);
  });
  document('[srcset]').each((_index, element) => {
    for (const entry of (document(element).attr('srcset') ?? '').split(',')) {
      const value = entry.trim().split(/\s+/, 1)[0]; if (value) raw.push(value);
    }
  });
  document('style').each((_index, element) => { raw.push(...cssResources(document(element).html() ?? '')); });
  document('[style]').each((_index, element) => { raw.push(...cssResources(`a{${document(element).attr('style')}}`)); });
  document('script:not([src])').each((_index, element) => { raw.push(...jsResources(document(element).html() ?? '')); });
  return [...new Set(raw.map(value => resolvePrototypeResource(base, value)).filter((value): value is string => value !== null))];
}

export interface PrototypeDependencyFingerprint {
  sourceHash: string;
  digest: string;
  files: Array<{ file: string; hash: string | null }>;
}

/** One authorized status scan can reuse shared dependency summaries without
 * retaining their buffers. Discard this function before another request or
 * capture validation: neither bytes nor missing paths are cross-call authority. */
export function createPrototypeFingerprinter(read: (name: string) => Promise<Buffer | null>) {
  const summaries = new Map<string, Promise<{ hash: string; size: number; resources: string[] } | null>>();
  const summary = (name: string) => {
    let result = summaries.get(name);
    if (!result) {
      // A large project still observes the existing per-prototype limits; the
      // shared memo is bounded independently and eviction only repeats a read.
      if (summaries.size >= MAX_FILES) summaries.delete(summaries.keys().next().value!);
      result = (async () => {
        const buffer = await read(name);
        if (buffer === null) return null;
        const text = /\.(?:html?|css|[cm]?js)$/i.test(name);
        if (text && buffer.length > MAX_TEXT_BYTES) throw new Error('prototype source size exceeds the capture limit');
        return { hash: hash(buffer), size: buffer.length, resources: text ? prototypeResources(name, buffer.toString('utf8')) : [] };
      })();
      summaries.set(name, result);
    }
    return result;
  };
  return async (file: string, observed: readonly string[] = []): Promise<PrototypeDependencyFingerprint | null> => {
    if (resolvePrototypeResource('index.html', '/' + file) !== file) return null;
    const queue = [file, ...observed.filter(name => resolvePrototypeResource('index.html', '/' + name) === name)];
    const files = new Map<string, string | null>();
    let bytes = 0, sourceHash: string | null = null;
    while (queue.length) {
      const current = queue.shift()!;
      if (files.has(current)) continue;
      if (files.size >= MAX_FILES) throw new Error('prototype dependency count exceeds the capture limit');
      const item = await summary(current);
      if (current === file && item === null) return null;
      if (item === null) { files.set(current, null); continue; }
      bytes += item.size;
      if (bytes > MAX_PROTOTYPE_DEPENDENCY_BYTES) throw new Error('prototype dependency size exceeds the capture limit');
      files.set(current, item.hash);
      if (current === file) sourceHash = item.hash;
      queue.push(...item.resources);
    }
    const entries = [...files].sort(([left], [right]) => left.localeCompare(right)).map(([name, digest]) => ({ file: name, hash: digest }));
    return { sourceHash: sourceHash!, digest: hash(JSON.stringify(entries)), files: entries };
  };
}

/** The reader closes over the authorized actor/clone. A standalone fingerprint
 * always starts fresh, including missing dependencies and capture CAS checks. */
export function fingerprintPrototype(
  file: string,
  read: (name: string) => Promise<Buffer | null>,
  observed: readonly string[] = [],
): Promise<PrototypeDependencyFingerprint | null> {
  return createPrototypeFingerprinter(read)(file, observed);
}
