// The one definition of what a design-system package IS: the files agents may
// pull from a design system (`readDesignSystemPullFile`) and the files a
// version publishes (`packageFromTree`). Both callers list their tree (the
// filesystem or a git commit) and hand the paths here, so the readable files
// and the published package cannot drift.
//
// Pure: no filesystem, no git. `readText` is asked only for the files whose
// content decides membership — declared preview pages (the local stylesheets
// and scripts they link) and the snippet index (the snippets it lists).
//
// Inclusion rules (every result is a path present in `paths`):
//   1. The root roster every design system may carry (`DESIGN_SYSTEM_ROOT_ROSTER`).
//   2. Every string under `manifest.files` (token layers, logos, icon fonts…).
//   3. `usage`, `componentsManifest`, every `sourceFiles.*`, every `fonts[].file`.
//   4. Declared preview pages (`preview.pages[].path`; with no page list but
//      `previewDir: 'preview'`, every `.html` under `preview/`) plus the local
//      `.css`/`.js` each page links.
//   5. Everything under `assets/` when `assetsDir: 'assets'`.
//   6. The `source/snippets/*` entries the declared snippet index lists.
//   7. Reusable component source under `src/components/` (code/style files,
//      only when at least one is a script).
// Anything else — notably undeclared reference documents under `source/`
// (PDFs, office files, archives, Sketch files, catalogues) — is not part of
// the package.

/** Root files every design system may carry, declared or not. */
export const DESIGN_SYSTEM_ROOT_ROSTER = [
  'manifest.json',
  'DESIGN.md',
  'USAGE.md',
  'tokens.css',
  // The root icon-font sheet (`@font-face` + `.icon-*` glyph classes) that
  // template pages link beside `tokens.css`; its fonts live under `assets/`.
  'icons.css',
  'design-tokens.json',
  'tailwind-v4.css',
  'components.html',
  'components.manifest.json',
  'CHANGELOG.md',
] as const;

export interface SelectDesignSystemPackageFilesInput {
  /** Parsed `manifest.json` (anything; read defensively). */
  manifest: unknown;
  /** Every regular-file path of the design system, POSIX-relative to its root. */
  paths: Iterable<string>;
  /** Text of one of `paths`, or `undefined` when unreadable. */
  readText: (path: string) => Promise<string | undefined>;
}

const REUSABLE_COMPONENT_DIR = 'src/components/';
const REUSABLE_COMPONENT_RE = /\.(?:css|js|jsx|json|less|sass|scss|ts|tsx)$/iu;
const REUSABLE_SCRIPT_RE = /\.(?:js|jsx|ts|tsx)$/iu;
const REUSABLE_EXCLUDED = 'src/components/design-system-reference.tsx';

/** A safe, normalized, root-relative POSIX path, or null. */
export function cleanPackagePath(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim().replace(/\\/gu, '/');
  if (!trimmed || trimmed.includes('\0') || trimmed.startsWith('/')) return null;
  const out: string[] = [];
  for (const part of trimmed.split('/')) {
    if (part === '' || part === '.') continue;
    if (part === '..') {
      if (out.length === 0) return null;
      out.pop();
      continue;
    }
    out.push(part);
  }
  return out.length > 0 ? out.join('/') : null;
}

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function dirname(p: string): string {
  const i = p.lastIndexOf('/');
  return i < 0 ? '' : p.slice(0, i);
}

/** Local `.css`/`.js` references in a page, resolved against the page's directory. */
function linkedStylesAndScripts(pagePath: string, html: string): string[] {
  const linked: string[] = [];
  for (const match of html.matchAll(/\b(?:href|src)\s*=\s*["']([^"'#?]+)/giu)) {
    const ref = match[1]!;
    if (/^[a-z][a-z0-9+.-]*:|^\/\//iu.test(ref) || !/\.(?:css|js)$/iu.test(ref)) continue;
    const base = dirname(pagePath);
    const clean = cleanPackagePath(base ? `${base}/${ref}` : ref);
    if (clean) linked.push(clean);
  }
  return linked;
}

function snippetIndexEntries(raw: string): string[] {
  try {
    const parsed = record(JSON.parse(raw));
    const snippets = parsed?.snippets;
    if (!Array.isArray(snippets)) return [];
    const out: string[] = [];
    for (const snippet of snippets) {
      const clean = cleanPackagePath(record(snippet)?.path);
      if (clean?.startsWith('source/snippets/')) out.push(clean);
    }
    return out;
  } catch {
    // A malformed snippets index never widens the package.
    return [];
  }
}

export async function selectDesignSystemPackageFiles(input: SelectDesignSystemPackageFilesInput): Promise<string[]> {
  const present = new Set<string>();
  for (const p of input.paths) {
    const clean = cleanPackagePath(p);
    if (clean === p) present.add(p);
  }
  const selected = new Set<string>();
  const add = (raw: unknown): string | null => {
    const clean = cleanPackagePath(raw);
    if (clean && present.has(clean)) {
      selected.add(clean);
      return clean;
    }
    return null;
  };

  for (const p of DESIGN_SYSTEM_ROOT_ROSTER) add(p);

  const manifest = record(input.manifest);
  if (manifest === null) return [...selected].sort();

  for (const declared of Object.values(record(manifest.files) ?? {})) add(declared);
  add(manifest.usage);
  add(manifest.componentsManifest);
  const sourceFiles = record(manifest.sourceFiles) ?? {};
  for (const declared of Object.values(sourceFiles)) add(declared);
  if (Array.isArray(manifest.fonts)) for (const font of manifest.fonts) add(record(font)?.file);

  // Preview pages and the local stylesheets/scripts they link.
  const preview = record(manifest.preview);
  const pages: string[] = [];
  if (preview && Array.isArray(preview.pages)) {
    for (const page of preview.pages) {
      const clean = add(record(page)?.path);
      if (clean) pages.push(clean);
    }
  } else if (manifest.previewDir === 'preview') {
    for (const p of present) {
      if (p.startsWith('preview/') && /\.html?$/iu.test(p)) {
        selected.add(p);
        pages.push(p);
      }
    }
  }
  for (const page of pages.sort()) {
    if (!/\.html?$/iu.test(page)) continue;
    const html = await input.readText(page);
    if (html === undefined) continue;
    for (const linked of linkedStylesAndScripts(page, html)) add(linked);
  }

  if (manifest.assetsDir === 'assets') {
    for (const p of present) if (p.startsWith('assets/')) selected.add(p);
  }

  const snippetsIndex = cleanPackagePath(sourceFiles.snippets);
  if (snippetsIndex && present.has(snippetsIndex)) {
    const raw = await input.readText(snippetsIndex);
    if (raw !== undefined) for (const entry of snippetIndexEntries(raw)) add(entry);
  }

  for (const p of reusableComponentSourceFiles(present)) selected.add(p);

  return [...selected].sort();
}

/** Reusable component source files the package carries (rule 7), sorted. */
export function reusableComponentSourceFiles(paths: Iterable<string>): string[] {
  const reusable = [...paths].filter((p) => p.startsWith(REUSABLE_COMPONENT_DIR) && REUSABLE_COMPONENT_RE.test(p) && p !== REUSABLE_EXCLUDED).sort();
  return reusable.some((p) => REUSABLE_SCRIPT_RE.test(p)) ? reusable : [];
}
