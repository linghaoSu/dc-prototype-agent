import fs from 'node:fs/promises';
import path from 'node:path';
import { load } from 'cheerio';

const MAX_PAGES = 64;
const MAX_PAGE_BYTES = 512 * 1024;
const MAX_TOTAL_BYTES = 8 * 1024 * 1024;
const ORIGIN = 'https://opendesign.invalid';
const FLOW_FILE = 'od-flow/flow.json';

/**
 * A local page named where script navigates: an `href=` the script renders,
 * a `location` / `location.href` assignment, `location.assign|replace(…)` or
 * `window.open(…)`. The path stops at its query, fragment or quote, so
 * `./detail.html?id=${id}` names `./detail.html`. A bare string that merely
 * mentions a page (`console.log('detail.html')`) is not navigation.
 */
const SCRIPT_NAVIGATION =
  /(?:\bhref\s*=\s*\\?|\blocation(?:\.href)?\s*=\s*|\blocation\.(?:assign|replace)\(\s*|\bopen\(\s*)["'`]([^"'`\s?#<>]+?\.html?)(?=[?#"'`\\\s])/gi;

function within(root: string, target: string): boolean {
  const relative = path.relative(root, target);
  return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

function pageUrl(relative: string): URL {
  return new URL(relative.split('/').map(encodeURIComponent).join('/'), `${ORIGIN}/`);
}

/** Read only project-owned regular files, within a fixed per-file I/O budget. */
async function readPage(root: string, relative: string): Promise<string | null> {
  try {
    const target = await fs.realpath(path.resolve(root, relative));
    if (!within(root, target)) return null;
    const handle = await fs.open(target, 'r');
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.size > MAX_PAGE_BYTES) return null;
      const buffer = Buffer.alloc(stat.size + 1);
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
      if (bytesRead !== stat.size) return null;
      return buffer.subarray(0, bytesRead).toString('utf8');
    } finally {
      await handle.close();
    }
  } catch {
    return null;
  }
}

function localPath(href: string, base: URL): string | null {
  if (!href || href.startsWith('#') || /^(?:[a-z][a-z\d+.-]*:|\/\/)/i.test(href)) return null;
  try {
    const url = new URL(href, base);
    if (url.origin !== ORIGIN) return null;
    return decodeURIComponent(url.pathname.slice(1));
  } catch {
    return null;
  }
}

/**
 * The pages the Flow canvas records for this project (`od-flow/flow.json`):
 * every edge endpoint and every placed node. Observed navigation there was
 * produced by the running prototype, so it sees links scripts build.
 */
async function flowPages(root: string): Promise<Set<string>> {
  const pages = new Set<string>();
  const raw = await readPage(root, FLOW_FILE);
  if (raw === null) return pages;
  let flow: unknown;
  try { flow = JSON.parse(raw); } catch { return pages; }
  if (!flow || typeof flow !== 'object') return pages;
  const record = flow as { edges?: unknown; layout?: { positions?: unknown } };
  if (Array.isArray(record.edges)) {
    for (const edge of record.edges) {
      for (const end of [(edge as { from?: unknown })?.from, (edge as { to?: unknown })?.to]) {
        const file = (end as { file?: unknown } | undefined)?.file;
        if (typeof file === 'string' && file) pages.add(file);
      }
    }
  }
  const positions = record.layout?.positions;
  if (positions && typeof positions === 'object') {
    for (const id of Object.keys(positions)) {
      const file = new URLSearchParams(id).get('page');
      if (file) pages.add(file);
    }
  }
  return pages;
}

/**
 * A prototype's pages belong to its canonical entry. Accept a changed page
 * only when it is part of the prototype the entry opens: reached from the
 * entry by local HTML links, by navigation its scripts perform (inline,
 * event-handler, or a local `<script src>`), or placed beside the entry on the
 * project's Flow canvas. An unrelated HTML file, an external URL, or an old
 * untouched page is not delivery. This reads files only and never executes
 * scripts or fetches resources.
 */
export async function findTouchedLinkedPage(input: {
  projectRoot: string;
  entryFile: string;
  htmlPaths: ReadonlySet<string>;
  touchedPaths: ReadonlySet<string>;
}): Promise<string | null> {
  let root: string;
  try { root = await fs.realpath(input.projectRoot); } catch { return null; }
  const pending = [input.entryFile];
  const seen = new Set(pending);
  const enqueue = (relative: string | null) => {
    if (!relative || !input.htmlPaths.has(relative) || seen.has(relative)) return;
    // Bound queued work too: a page can name arbitrarily many pages.
    if (seen.size >= MAX_PAGES) return;
    seen.add(relative);
    pending.push(relative);
  };
  const flow = await flowPages(root);
  if (flow.has(input.entryFile)) {
    for (const page of flow) enqueue(page);
  }
  const scriptsRead = new Set<string>();
  let totalBytes = 0;
  for (let index = 0; index < pending.length && index < MAX_PAGES; index += 1) {
    const current = pending[index]!;
    const html = await readPage(root, current);
    if (html === null) continue;
    totalBytes += Buffer.byteLength(html);
    if (totalBytes > MAX_TOTAL_BYTES) return null;
    if (input.touchedPaths.has(current)) return current;
    const $ = load(html);
    const baseHref = $('base[href]').first().attr('href');
    let base = pageUrl(current);
    try { if (baseHref) base = new URL(baseHref, base); } catch { continue; }
    if (base.origin !== ORIGIN) continue;
    for (const element of $('a[href], area[href]').toArray()) {
      enqueue(localPath($(element).attr('href')?.trim() ?? '', base));
    }
    // Script-driven navigation resolves against the document, not the script.
    const scriptTexts: string[] = [];
    for (const element of $('script').toArray()) {
      const src = $(element).attr('src')?.trim();
      if (!src) {
        scriptTexts.push($(element).text());
        continue;
      }
      const scriptPath = localPath(src, base);
      if (!scriptPath || scriptsRead.has(scriptPath)) continue;
      scriptsRead.add(scriptPath);
      const script = await readPage(root, scriptPath);
      if (script === null) continue;
      totalBytes += Buffer.byteLength(script);
      if (totalBytes > MAX_TOTAL_BYTES) return null;
      scriptTexts.push(script);
    }
    for (const element of $('*').toArray()) {
      const attribs = (element as { attribs?: Record<string, string> }).attribs ?? {};
      for (const [name, value] of Object.entries(attribs)) {
        if (/^on/i.test(name)) scriptTexts.push(value);
      }
    }
    for (const text of scriptTexts) {
      for (const match of text.matchAll(SCRIPT_NAVIGATION)) {
        enqueue(localPath(match[1]!, base));
      }
    }
  }
  return null;
}
