import { randomBytes } from 'node:crypto';
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { lintComponentsManifest, type ComponentsManifestLintReport } from '@open-design/contracts';

import type { SketchImpactExtract, SketchImpactFile, SketchImpactKept } from './design-systems/sketch-impact.js';
import type { LinkSketchExtract, LinkSketchReport } from './design-systems/sketch-link.js';
import { isDaemonReservedProjectPath } from './project-ignored-dirs.js';

/** Must equal `SKETCH_EXTRACT_SCHEMA` (sketch-extract/types.ts); spelled here so `od --help` loads no sketch module. */
export const SKETCH_EXTRACT_SCHEMA = 'od-sketch-extract/v1';

type JsonObject = Record<string, unknown>;

interface ToolCliResult {
  exitCode: number;
}

interface ParsedOptions {
  command: string | undefined;
  path?: string;
  to?: string;
  /** `copy-assets`: the directory of the page that will link the result, for the relative hrefs in the answer. */
  from?: string;
  force: boolean;
  designSystemId?: string;
  /** `link-sketch`: the design system package directory (or its components.manifest.json). */
  ds?: string;
  /** `link-sketch` / `lint` / `sketch-impact`: an `od tools sketch extract` output. */
  extract?: string;
  /** `sketch-impact`: an `od tools sketch diff` output. */
  diff?: string;
  /** `sketch-impact`: an `od-ds-sketch-kept/v1` file of changes the update keeps (code wins). */
  kept?: string;
  /** `sketch-impact`: package directories to scan for pages (repeatable). */
  scan: string[];
  /** `link-sketch`: ISO timestamp recorded as source.sketch.extractedAt. */
  extractedAt?: string;
  write: boolean;
  /** `lint`: provenance problems are errors. */
  strict: boolean;
  json: boolean;
  help: boolean;
}

/** Exit code for a retryable "not yet" answer (EX_TEMPFAIL), distinct from the 1 of a real failure. */
export const DESIGN_SYSTEMS_RETRY_EXIT_CODE = 75;
/** Where `copy-assets` writes when `--to` is omitted: beside the page, under one directory per design system. */
export const DEFAULT_COPY_ASSETS_DIR = 'assets/design-system';
/** Package directories `sketch-impact` scans for pages unless `--scan` names others. */
export const DEFAULT_IMPACT_SCAN_DIRS: readonly string[] = ['preview', 'system'];

const DESIGN_SYSTEMS_USAGE = `Usage:
  od tools design-systems read --path <manifest-declared-path> [--design-system <id>]
  od tools design-systems copy-assets [--to <dir>] [--from <page-dir>] [--force] [--design-system <id>]
  od tools design-systems lint [--path <components.manifest.json | package dir>] [--extract <x.sketch-extract.json>] [--strict] [--json]
  od tools design-systems link-sketch --ds <package dir | components.manifest.json> --extract <x.sketch-extract.json> [--write] [--extracted-at <iso>] [--json]
  od tools design-systems sketch-impact --ds <package dir> --diff <diff.json> [--extract <new.sketch-extract.json>] [--kept <kept.json>] [--scan <dir>]... [--json]

copy-assets writes the design system's icon font, logos and the stylesheets
that bind them (icons.css, every @font-face sheet) under <dir> (default
${DEFAULT_COPY_ASSETS_DIR}/, relative to the project root = current directory),
keeping their package-relative paths, and prints the written paths as JSON.
All printed paths are relative to the project root; pass --from <page-dir>
(e.g. --from pages) to also get the hrefs to write from pages in that
directory. A file that already exists with other bytes is left alone and
listed under skipped unless --force; <dir> may not enter a daemon-owned
directory (od-flow, od-spec, .od, …). Never paste font bytes into a page.

Exit codes: 0 ok; 1 failure; ${DESIGN_SYSTEMS_RETRY_EXIT_CODE} the design system is
still being prepared — wait the printed retryAfterSec and run the command again.

lint checks the hand-maintained layer of components.manifest.json — libs[]
({ id, name, gitlab?, docs? }) and every components[].lib reference into it —
in the design system's own repository, with no daemon. Exit 1 when a reference
is missing or an entry is malformed; warnings alone exit 0. Default path: ./
It also checks provenance (warnings): source.sketch ({ kind: "sketch", label,
sha256, bytes, extractorVersion, extractedAt? } — never a path), duplicate
components[].sketch.symbolIds, and that implementation "dao-style" resolves to
a declared lib (and its exports[] when listed); "design-only" components are
allowed and counted. With --extract, every recorded symbol id must exist in
that extraction and source.sketch.sha256 must be the extracted file's.
--strict turns an unknown symbol id, a symbol id on two components, an
unresolved dao-style reference and a malformed source.sketch.sha256 into
errors (exit 1); design-only components stay valid.

link-sketch proposes which Sketch symbols each manifest component was drawn
from. A family is a symbol-name prefix ("Button", "Form Elements / Radio").
Families a component declares in sketch.families are authoritative (the
longest declared prefix wins; write one by hand to map what names cannot);
the rest is matched by the first name segment against a component's name /
tag / displayName (exact, or singular-plural folded). A family matching two
components is reported as ambiguous and not linked; second-segment matches
(e.g. "Form Elements / Radio") are listed as suggestions and never written.
Unmatched families (new-component candidates) and components without symbols
are listed. Families in the manifest's sketchIgnoredFamilies ({ family, reason }:
annotations, page mock-ups — not components) are counted, not listed as unmatched. --write records source.sketch and the matched
components[].sketch.{families,symbolIds}; it never adds or removes components
and never drops a recorded id or family. Output is sorted and stable. The file
is replaced atomically (temp file + rename) keeping its indentation, line
endings and trailing newline; hand-wrapped arrays are re-wrapped once.

sketch-impact maps an od tools sketch diff onto the package (read-only): the
components whose Sketch symbols were added, removed, renamed or changed
(recorded sketch.symbolIds first, then the link-sketch rules), tokens.css
custom properties whose value is an old Sketch value (with the candidate new
value), the pages under preview/ and components.html that use an affected
component, read an affected token, paste one or hard-code an old colour
(action "regenerate" or "review"; template pages carry their template id),
and the Sketch families no component owns (each needs a mapping decision).
--extract (the diff's "to" extraction) adds nested impact — components whose
symbols instance a changed symbol — and family sizes. --kept names changes
the update keeps out of the package (code wins: { "all": true }, or
{ "tokens": ["--x"], "values": [{ "from": "#aaa", "to": "#bbb" }] }); pages
whose only reasons are kept changes are "reviewed-unchanged". A page may name
the components it uses with data-od-uses="button,select" (or a <meta
name="od-uses">). Root *.html / *.css (not tokens.css) are always scanned;
--scan replaces the default directories (${DEFAULT_IMPACT_SCAN_DIRS.join(', ')}). Paths in the
output are relative to --ds. Schema od-ds-sketch-impact/v1; output is sorted
and stable.

Environment:
  OD_NODE_BIN     Node-compatible runtime for agent wrapper invocations
  OD_BIN          OpenDesign CLI script for agent wrapper invocations
  OD_DAEMON_URL   Daemon base URL injected into agent runs
  OD_TOOL_TOKEN   Bearer token injected into agent runs

Agent runtime invocation:
  "$OD_NODE_BIN" "$OD_BIN" tools design-systems read --path preview/colors.html
`;

function writeJson(value: unknown, stream: NodeJS.WriteStream = process.stdout): void {
  stream.write(`${JSON.stringify(value)}\n`);
}

function fail(message: string, details?: unknown): ToolCliResult {
  writeJson({ ok: false, error: { message, ...(details === undefined ? {} : { details }) } }, process.stderr);
  return { exitCode: 1 };
}

function parseOptions(args: string[]): ParsedOptions | { error: string } {
  const [command, ...rest] = args;
  const options: ParsedOptions = {
    command: command === '-h' || command === '--help' ? undefined : command,
    force: false,
    write: false,
    strict: false,
    scan: [],
    json: false,
    help: command === '-h' || command === '--help',
  };

  for (let index = 0; index < rest.length; index += 1) {
    const arg = rest[index];
    if (arg === '--path') {
      const value = rest[++index];
      if (!value) return { error: '--path requires a relative file path' };
      options.path = value;
    } else if (arg === '--to') {
      const value = rest[++index];
      if (!value) return { error: '--to requires a relative directory' };
      options.to = value;
    } else if (arg === '--from') {
      const value = rest[++index];
      if (!value) return { error: '--from requires a relative page directory' };
      options.from = value;
    } else if (arg === '--force') {
      options.force = true;
    } else if (arg === '--design-system') {
      const value = rest[++index];
      if (!value) return { error: '--design-system requires an id' };
      options.designSystemId = value;
    } else if (arg === '--ds') {
      const value = rest[++index];
      if (!value) return { error: '--ds requires a design system package directory' };
      options.ds = value;
    } else if (arg === '--extract') {
      const value = rest[++index];
      if (!value) return { error: '--extract requires an od tools sketch extract output file' };
      options.extract = value;
    } else if (arg === '--diff') {
      const value = rest[++index];
      if (!value) return { error: '--diff requires an od tools sketch diff output file' };
      options.diff = value;
    } else if (arg === '--kept') {
      const value = rest[++index];
      if (!value) return { error: '--kept requires an od-ds-sketch-kept/v1 file' };
      options.kept = value;
    } else if (arg === '--scan') {
      const value = rest[++index];
      if (!value || path.isAbsolute(value) || !safeAssetRelativePath(value.replace(/\/+$/u, ''))) return { error: '--scan requires a package-relative directory' };
      options.scan.push(value.replace(/\/+$/u, ''));
    } else if (arg === '--extracted-at') {
      const value = rest[++index];
      if (!value || Number.isNaN(Date.parse(value))) return { error: '--extracted-at requires an ISO timestamp' };
      options.extractedAt = value;
    } else if (arg === '--write') {
      options.write = true;
    } else if (arg === '--strict') {
      options.strict = true;
    } else if (arg === '--json') {
      options.json = true;
    } else if (arg === '-h' || arg === '--help') {
      options.help = true;
    } else {
      return { error: `unknown option: ${arg}` };
    }
  }

  return options;
}

function daemonUrl(): URL | { error: string } {
  const rawUrl = process.env.OD_DAEMON_URL;
  if (!rawUrl) return { error: 'OD_DAEMON_URL is required' };
  try {
    const url = new URL(rawUrl);
    url.pathname = url.pathname.replace(/\/+$/u, '');
    url.search = '';
    url.hash = '';
    return url;
  } catch {
    return { error: 'OD_DAEMON_URL must be a valid URL' };
  }
}

function toolToken(): string | { error: string } {
  const token = process.env.OD_TOOL_TOKEN;
  if (!token) return { error: 'OD_TOOL_TOKEN is required' };
  return token;
}

function endpoint(baseUrl: URL, pathname: string): string {
  const url = new URL(baseUrl.toString());
  url.pathname = `${url.pathname}${pathname}`.replace(/\/+/gu, '/');
  return url.toString();
}

async function requestJson(baseUrl: URL, token: string, pathname: string, init: RequestInit = {}): Promise<{ status: number; body: unknown }> {
  const response = await fetch(endpoint(baseUrl, pathname), {
    ...init,
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/json',
      ...(init.body === undefined ? {} : { 'Content-Type': 'application/json' }),
      ...init.headers,
    },
  });
  const text = await response.text();
  let body: unknown = text;
  if (text.length > 0) {
    try {
      body = JSON.parse(text) as unknown;
    } catch {
      body = { message: text };
    }
  }
  return { status: response.status, body };
}

function normalizeCliError(body: unknown): JsonObject {
  const rawError = body && typeof body === 'object' && 'error' in body ? (body as JsonObject).error : body;
  if (typeof rawError === 'string') return { message: rawError };
  if (!rawError || typeof rawError !== 'object') return { message: String(rawError ?? 'request failed') };
  const error = rawError as JsonObject;
  return {
    ...(typeof error.code === 'string' ? { code: error.code } : {}),
    message: typeof error.message === 'string' ? error.message : String(error.error ?? 'request failed'),
    ...(error.details === undefined ? {} : { details: error.details }),
  };
}

function isPreparing(error: JsonObject): boolean {
  return error.code === 'DESIGN_SYSTEM_PREPARING';
}

function failApi(response: { status: number; body: unknown }): ToolCliResult {
  const error = normalizeCliError(response.body);
  if (isPreparing(error)) {
    const details = error.details && typeof error.details === 'object' ? error.details as JsonObject : {};
    const retryAfterSec = typeof details.retryAfterSec === 'number' ? details.retryAfterSec : 5;
    writeJson({
      ok: false,
      status: response.status,
      retry: true,
      retryAfterSec,
      error: { ...error, message: `${error.message}. Wait ${retryAfterSec}s and run this command again; the files are not missing.` },
    }, process.stderr);
    return { exitCode: DESIGN_SYSTEMS_RETRY_EXIT_CODE };
  }
  writeJson({ ok: false, status: response.status, error }, process.stderr);
  return { exitCode: 1 };
}

async function printApiResult(response: { status: number; body: unknown }): Promise<ToolCliResult> {
  if (response.status < 200 || response.status >= 300) return failApi(response);
  const body = response.body && typeof response.body === 'object' && !Array.isArray(response.body)
    ? response.body as JsonObject
    : { result: response.body };
  writeJson({ ok: true, ...body });
  return { exitCode: 0 };
}

export async function runDesignSystemsToolCli(args: string[]): Promise<ToolCliResult> {
  const options = parseOptions(args);
  if ('error' in options) return fail(options.error);
  if (options.help || !options.command) {
    process.stdout.write(DESIGN_SYSTEMS_USAGE);
    // Asked-for usage is a success; a bare group with no command is a usage error.
    return { exitCode: options.help ? 0 : 1 };
  }

  if (options.command === 'lint') return lintManifestFile(options.path ?? '.', options.json, {}, options.extract, options.strict);
  if (options.command === 'link-sketch') {
    if (!options.ds) return fail('link-sketch requires --ds <design system package dir>');
    if (!options.extract) return fail('link-sketch requires --extract <x.sketch-extract.json>');
    return linkSketchFile({ ds: options.ds, extract: options.extract, write: options.write, json: options.json, ...(options.extractedAt ? { extractedAt: options.extractedAt } : {}) });
  }
  if (options.command === 'sketch-impact') {
    if (!options.ds) return fail('sketch-impact requires --ds <design system package dir>');
    if (!options.diff) return fail('sketch-impact requires --diff <od tools sketch diff output>');
    return sketchImpactFile({
      ds: options.ds,
      diff: options.diff,
      json: options.json,
      ...(options.extract ? { extract: options.extract } : {}),
      ...(options.kept ? { kept: options.kept } : {}),
      ...(options.scan.length ? { scan: options.scan } : {}),
    });
  }

  const baseUrl = daemonUrl();
  if ('error' in baseUrl) return fail(baseUrl.error);
  const token = toolToken();
  if (typeof token !== 'string') return fail(token.error);

  if (options.command === 'copy-assets') {
    return copyAssets(baseUrl, token, options);
  }
  if (options.command !== 'read') return fail(`unknown design-systems command: ${options.command}`);
  if (!options.path) return fail('read requires --path <manifest-declared-path>');

  return printApiResult(
    await requestJson(baseUrl, token, '/api/tools/design-systems/read', {
      method: 'POST',
      body: JSON.stringify({
        path: options.path,
        ...(options.designSystemId ? { designSystemId: options.designSystemId } : {}),
      }),
    }),
  );
}

type AssetBundleFile = { path: string; encoding: 'utf8' | 'base64'; content: string; size?: number };

/** A package-relative path that stays inside the destination: no absolute, no `..`, no empty segment. */
export function safeAssetRelativePath(raw: string): string | null {
  const normalized = raw.replace(/\\/gu, '/');
  if (!normalized || normalized.startsWith('/') || normalized.includes('\0')) return null;
  const parts = normalized.split('/');
  if (parts.some((part) => part === '' || part === '.' || part === '..')) return null;
  return parts.join('/');
}

/** `pages/x.html` → `../assets/design-system/icons.css`: a project-root path as seen from a page directory. */
export function hrefFromPageDir(pageDir: string, projectRootPath: string): string {
  const cleanDir = pageDir.replace(/\\/g, '/').replace(/^\.?\/+|\/+$/gu, '');
  if (!cleanDir || cleanDir === '.') return projectRootPath;
  const up = cleanDir.split('/').filter((part) => part && part !== '.').map(() => '..').join('/');
  return `${up}/${projectRootPath}`;
}

async function copyAssets(baseUrl: URL, token: string, options: ParsedOptions): Promise<ToolCliResult> {
  const destination = (options.to ?? DEFAULT_COPY_ASSETS_DIR).replace(/\/+$/u, '');
  if (path.isAbsolute(destination) || !safeAssetRelativePath(destination)) {
    return fail('--to must be a relative directory inside the project (no absolute path, no "..")');
  }
  if (isDaemonReservedProjectPath(destination)) {
    return fail(`--to may not enter a daemon-owned or ignored directory: ${destination}`);
  }
  const pageDir = options.from ?? '';
  if (pageDir && (path.isAbsolute(pageDir) || !safeAssetRelativePath(pageDir))) {
    return fail('--from must be a relative page directory inside the project');
  }
  const response = await requestJson(baseUrl, token, '/api/tools/design-systems/assets', {
    method: 'POST',
    body: JSON.stringify(options.designSystemId ? { designSystemId: options.designSystemId } : {}),
  });
  if (response.status < 200 || response.status >= 300) return failApi(response);
  const body = response.body as { designSystemId?: string; files?: AssetBundleFile[]; stylesheets?: string[] };
  const files = Array.isArray(body.files) ? body.files : [];
  const root = path.resolve(process.cwd(), destination);
  const written: Array<{ path: string; bytes: number }> = [];
  const unchanged: string[] = [];
  const skipped: Array<{ path: string; reason: 'exists' }> = [];
  for (const file of files) {
    const relative = safeAssetRelativePath(file.path);
    if (!relative) continue;
    const target = path.join(root, ...relative.split('/'));
    const projectPath = `${destination}/${relative}`;
    const bytes = file.encoding === 'base64' ? Buffer.from(file.content, 'base64') : Buffer.from(file.content, 'utf8');
    const existing = await readFile(target).catch(() => null);
    if (existing) {
      if (existing.equals(bytes)) { unchanged.push(projectPath); continue; }
      // A file the project already has with other bytes is the project's
      // (an edited sheet, a different font): never silently replaced.
      if (!options.force) { skipped.push({ path: projectPath, reason: 'exists' }); continue; }
    }
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, bytes);
    written.push({ path: projectPath, bytes: bytes.length });
  }
  const stylesheets = (Array.isArray(body.stylesheets) ? body.stylesheets : [])
    .map((sheet) => safeAssetRelativePath(sheet))
    .filter((sheet): sheet is string => sheet !== null)
    .map((sheet) => `${destination}/${sheet}`);
  const hrefs = stylesheets.map((sheet) => hrefFromPageDir(pageDir, sheet));
  const fromLabel = pageDir ? `a page in ${pageDir}/` : 'a page at the project root';
  writeJson({
    ok: true,
    designSystemId: body.designSystemId ?? null,
    to: destination,
    files: written,
    unchanged,
    skipped,
    stylesheets,
    hint: stylesheets.length > 0
      ? `Paths above are relative to the project root. From ${fromLabel} link ${hrefs.map((href) => `<link rel="stylesheet" href="${href}">`).join(' and ')}; a page in another directory adjusts the leading ../ (or run again with --from <that-dir>). The fonts resolve relative to the stylesheet.`
      : 'No stylesheet binds these assets; reference the files by the printed project-root paths, adjusted for the page\'s own directory.',
    ...(skipped.length > 0 ? { skippedHint: 'Existing files with different bytes were kept; pass --force to replace them.' } : {}),
  });
  return { exitCode: 0 };
}

/**
 * `od tools design-systems lint`: local, daemon-free, for the design system's
 * own repository (a CI job on each v* tag, or the owner before committing).
 */
export async function lintManifestFile(
  target: string,
  json: boolean,
  io: { stdout?: (text: string) => void; stderr?: (text: string) => void } = {},
  extractPath?: string,
  strict = false,
): Promise<ToolCliResult> {
  const out = io.stdout ?? ((text: string) => process.stdout.write(text));
  const err = io.stderr ?? ((text: string) => process.stderr.write(text));
  const failRead = (file: string, message: string): ToolCliResult => {
    if (json) out(`${JSON.stringify({ ok: false, file, error: { message } })}\n`);
    else err(`${message}\n`);
    return { exitCode: 1 };
  };
  const file = await manifestPathOf(target);
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(file, 'utf8'));
  } catch (error) {
    return failRead(file, `could not read ${file}: ${(error as Error).message}`);
  }
  let sketchExtract: LinkSketchExtract | undefined;
  if (extractPath) {
    const loaded = await readSketchExtract(extractPath);
    if ('error' in loaded) return failRead(file, loaded.error);
    sketchExtract = loaded.extract;
  }
  const report = lintComponentsManifest(parsed, {
    ...(strict ? { strict } : {}),
    ...(sketchExtract
      ? { sketchExtract: { sha256: sketchExtract.file.sha256, symbolIds: sketchExtract.symbols.map((symbol) => symbol.id), symbolNames: sketchExtract.symbols.map((symbol) => symbol.name) } }
      : {}),
  });
  if (json) out(`${JSON.stringify({ file, ...report })}\n`);
  else out(`${formatManifestLint(file, report)}\n`);
  return { exitCode: report.ok ? 0 : 1 };
}

async function manifestPathOf(target: string): Promise<string> {
  const file = path.resolve(target);
  try {
    if ((await stat(file)).isDirectory()) return path.join(file, 'components.manifest.json');
  } catch {
    // Resolved by the caller: a missing path reads as a missing manifest.
  }
  return file;
}

/** Reads an `od-sketch-extract/v1` file; only the fields the linker and lint use are checked. */
export async function readSketchExtract(file: string): Promise<{ extract: LinkSketchExtract } | { error: string }> {
  let value: unknown;
  try {
    value = JSON.parse(await readFile(path.resolve(file), 'utf8'));
  } catch (error) {
    return { error: `could not read ${file}: ${(error as Error).message}` };
  }
  const record = value as Partial<LinkSketchExtract> & { schemaVersion?: unknown };
  if (!record || typeof record !== 'object' || record.schemaVersion !== SKETCH_EXTRACT_SCHEMA) {
    return { error: `${file} is not an ${SKETCH_EXTRACT_SCHEMA} extraction (run od tools sketch extract)` };
  }
  if (!record.file || typeof record.file.sha256 !== 'string' || typeof record.file.sizeBytes !== 'number'
    || !record.generator || typeof record.generator.version !== 'string' || !Array.isArray(record.symbols)
    || record.symbols.some((symbol) => !symbol || typeof symbol.id !== 'string' || typeof symbol.name !== 'string')) {
    return { error: `${file} is missing file, generator or symbols; extract the Sketch file again` };
  }
  return { extract: record as LinkSketchExtract };
}

/**
 * Serialises `value` in the layout of `original` (indentation, CRLF vs LF,
 * trailing newline) and replaces `file` atomically: a temp file in the same
 * directory, then rename, so a crash never leaves a half-written manifest.
 */
export function formatJsonLike(value: unknown, original: string): string {
  const crlf = original.includes('\r\n');
  const indent = /^\{\r?\n([ \t]+)"/u.exec(original)?.[1] ?? '  ';
  const body = JSON.stringify(value, null, indent);
  const trailing = /\r?\n$/u.test(original) || original.length === 0 ? '\n' : '';
  const text = `${body}${trailing}`;
  return crlf ? text.replace(/\n/gu, '\r\n') : text;
}

export async function writeJsonAtomically(file: string, value: unknown, original: string): Promise<void> {
  const temp = path.join(path.dirname(file), `.${path.basename(file)}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`);
  try {
    await writeFile(temp, formatJsonLike(value, original));
    await rename(temp, file);
  } catch (error) {
    await rm(temp, { force: true });
    throw error;
  }
}

/** `od tools design-systems link-sketch`: local, daemon-free, like lint. */
export async function linkSketchFile(
  options: { ds: string; extract: string; write: boolean; json: boolean; extractedAt?: string },
  io: { stdout?: (text: string) => void; stderr?: (text: string) => void } = {},
): Promise<ToolCliResult> {
  const out = io.stdout ?? ((text: string) => process.stdout.write(text));
  const err = io.stderr ?? ((text: string) => process.stderr.write(text));
  const file = await manifestPathOf(options.ds);
  /** Reported relative to the package: the output names no absolute path. */
  const fileLabel = path.relative(path.dirname(file), file).split(path.sep).join('/');
  const failWith = (message: string): ToolCliResult => {
    if (options.json) out(`${JSON.stringify({ ok: false, file: fileLabel, error: { message } })}\n`);
    else err(`${message}\n`);
    return { exitCode: 1 };
  };
  let text: string;
  let manifest: unknown;
  try {
    text = await readFile(file, 'utf8');
    manifest = JSON.parse(text);
  } catch (error) {
    return failWith(`could not read ${file}: ${(error as Error).message}`);
  }
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) return failWith(`${file} is not a JSON object`);
  const loaded = await readSketchExtract(options.extract);
  if ('error' in loaded) return failWith(loaded.error);
  // Loaded on use: cli.ts imports this file statically (#26a cold start).
  const { applyLinkSketchReport, linkSketchToManifest } = await import('./design-systems/sketch-link.js');
  const report = linkSketchToManifest(manifest as Record<string, unknown>, loaded.extract, options.extractedAt ? { extractedAt: options.extractedAt } : {});
  let written = false;
  if (options.write && report.changes) {
    const next = applyLinkSketchReport(manifest as Record<string, unknown>, report);
    await writeJsonAtomically(file, next, text);
    written = true;
  }
  if (options.json) out(`${JSON.stringify({ ok: true, file: fileLabel, write: options.write, written, ...report })}\n`);
  else out(`${formatLinkSketch(fileLabel, report, options.write, written)}\n`);
  return { exitCode: 0 };
}

/** Directories `sketch-impact` never walks into. */
const IMPACT_SKIP_DIRS = new Set(['node_modules', 'source', 'assets', 'vendor']);
/** Preview files scanned at most; a package is far below this. */
const IMPACT_MAX_FILES = 2000;

/**
 * The files `sketch-impact` scans: root `*.html` / `*.css` (not `tokens.css`,
 * which is read separately) and every `.html` / `.css` under the scan
 * directories (default `preview/`, `system/`). Paths are package-relative
 * POSIX; dot directories and `node_modules`, `source`, `assets`, `vendor` are
 * skipped.
 */
export async function collectSketchImpactFiles(root: string, dirs: readonly string[] = DEFAULT_IMPACT_SCAN_DIRS): Promise<{ files: SketchImpactFile[]; rootFileNames: string[] }> {
  const files: SketchImpactFile[] = [];
  const rootEntries = await readdir(root, { withFileTypes: true });
  const rootFileNames = rootEntries.filter((entry) => entry.isFile()).map((entry) => entry.name).sort();
  for (const name of rootFileNames) {
    if (!/\.(?:html?|css)$/iu.test(name) || name === 'tokens.css') continue;
    files.push({ path: name, text: await readFile(path.join(root, name), 'utf8') });
  }
  const walk = async (relative: string): Promise<void> => {
    let entries;
    try {
      entries = await readdir(path.join(root, ...relative.split('/')), { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
      if (files.length >= IMPACT_MAX_FILES) return;
      if (entry.name.startsWith('.')) continue;
      const child = `${relative}/${entry.name}`;
      if (entry.isDirectory()) {
        if (!IMPACT_SKIP_DIRS.has(entry.name)) await walk(child);
      } else if (entry.isFile() && /\.(?:html?|css)$/iu.test(entry.name)) {
        files.push({ path: child, text: await readFile(path.join(root, ...child.split('/')), 'utf8') });
      }
    }
  };
  for (const dir of [...new Set(dirs)].sort()) await walk(dir);
  return { files, rootFileNames };
}

/** `od tools design-systems sketch-impact`: local, daemon-free and read-only. */
export async function sketchImpactFile(
  options: { ds: string; diff: string; extract?: string; kept?: string; scan?: string[]; json: boolean },
  io: { stdout?: (text: string) => void; stderr?: (text: string) => void } = {},
): Promise<ToolCliResult> {
  const out = io.stdout ?? ((text: string) => process.stdout.write(text));
  const err = io.stderr ?? ((text: string) => process.stderr.write(text));
  const manifestFile = await manifestPathOf(options.ds);
  const root = path.dirname(manifestFile);
  /** Reported relative to the package: the output names no absolute path. */
  const fileLabel = path.relative(root, manifestFile).split(path.sep).join('/');
  const failWith = (message: string): ToolCliResult => {
    if (options.json) out(`${JSON.stringify({ ok: false, file: fileLabel, error: { message } })}\n`);
    else err(`${message}\n`);
    return { exitCode: 1 };
  };
  let manifest: unknown;
  try {
    manifest = JSON.parse(await readFile(manifestFile, 'utf8'));
  } catch (error) {
    return failWith(`could not read ${manifestFile}: ${(error as Error).message}`);
  }
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) return failWith(`${manifestFile} is not a JSON object`);
  let diff: unknown;
  try {
    diff = JSON.parse(await readFile(path.resolve(options.diff), 'utf8'));
  } catch (error) {
    return failWith(`could not read ${options.diff}: ${(error as Error).message}`);
  }
  // Loaded on use: cli.ts imports this file statically (#26a cold start).
  const { computeSketchImpact, formatSketchImpact, isSketchImpactDiff, SKETCH_DIFF_SCHEMA_ID } = await import('./design-systems/sketch-impact.js');
  if (!isSketchImpactDiff(diff)) return failWith(`${options.diff} is not an ${SKETCH_DIFF_SCHEMA_ID} diff (run od tools sketch diff --out <file>)`);
  let extract: SketchImpactExtract | null = null;
  if (options.extract) {
    const loaded = await readSketchExtract(options.extract);
    if ('error' in loaded) return failWith(loaded.error);
    if (loaded.extract.file.sha256 !== diff.to.sha256) {
      return failWith(`${options.extract} is not the diff's new file (${diff.to.label}); pass the extraction the diff was made --to`);
    }
    extract = loaded.extract as unknown as SketchImpactExtract;
  }
  let kept: SketchImpactKept | null = null;
  if (options.kept) {
    try {
      const value = JSON.parse(await readFile(path.resolve(options.kept), 'utf8')) as unknown;
      const record = value as SketchImpactKept;
      const valid = Boolean(value) && typeof value === 'object' && !Array.isArray(value)
        && (record.all === undefined || typeof record.all === 'boolean')
        && (record.tokens === undefined || (Array.isArray(record.tokens) && record.tokens.every((name) => typeof name === 'string')))
        && (record.values === undefined || (Array.isArray(record.values) && record.values.every((entry) => entry && typeof entry.from === 'string' && (entry.to === undefined || typeof entry.to === 'string'))));
      if (!valid) return failWith(`${options.kept} must be { "all"?: boolean, "tokens"?: string[], "values"?: [{ "from": string, "to"?: string }] }`);
      kept = record;
    } catch (error) {
      return failWith(`could not read ${options.kept}: ${(error as Error).message}`);
    }
  }
  const manifestRecord = manifest as Record<string, unknown>;
  const source = manifestRecord.source && typeof manifestRecord.source === 'object' ? manifestRecord.source as Record<string, unknown> : {};
  const tokensName = typeof source.tokensCss === 'string' && source.tokensCss ? source.tokensCss : 'tokens.css';
  const tokensCss = await readFile(path.join(root, tokensName), 'utf8').catch(() => null);
  const scanDirs = options.scan?.length ? options.scan : [...DEFAULT_IMPACT_SCAN_DIRS];
  const { files, rootFileNames } = await collectSketchImpactFiles(root, scanDirs);
  const report = computeSketchImpact({ manifest: manifestRecord, diff, tokensCss, files, rootFileNames, extract, kept, scannedDirs: [...new Set(scanDirs)].sort() });
  if (options.json) out(`${JSON.stringify({ ok: true, file: fileLabel, ...report })}\n`);
  else out(`${formatSketchImpact(report)}\n`);
  return { exitCode: 0 };
}

export function formatLinkSketch(file: string, report: LinkSketchReport, write: boolean, written: boolean, limit = 30): string {
  const s = report.summary;
  const lines = [
    `${file} ⇄ ${report.source.label} (${report.source.sha256.slice(0, 12)}…, extractor ${report.source.extractorVersion})`,
    `  components: ${s.componentsMatched} matched, ${s.componentsUnmatched} without symbols (of ${s.components})`,
    `  symbol families: ${s.familiesMatched} matched, ${s.familiesAmbiguous} ambiguous, ${s.familiesUnmatched} unmatched`,
    `  symbols: ${s.symbolsMatched} matched, ${s.symbolsAmbiguous} ambiguous, ${s.symbolsUnmatched} unmatched${s.symbolsIgnored ? `, ${s.symbolsIgnored} in ignored families` : ''} (of ${s.symbols}); ${s.symbolIdsToAdd} to add${s.missingRecordedSymbolIds ? `; ${s.missingRecordedSymbolIds} recorded ids not in this extraction` : ''}${s.missingDeclaredFamilies ? `; ${s.missingDeclaredFamilies} declared families not in this extraction` : ''}`,
  ];
  const head = <T>(list: T[]) => list.slice(0, limit);
  const more = (list: unknown[]) => (list.length > limit ? [`    … ${list.length - limit} more (use --json)`] : []);
  if (report.matched.length) {
    lines.push('Matched:');
    for (const entry of head(report.matched)) {
      const families = entry.matches.map((match) => `${match.family} (${match.method} ${match.confidence}, ${match.symbolIds.length})`).join(', ');
      const added = entry.proposedSymbolIds.length - entry.recordedSymbolIds.length;
      lines.push(`    ${entry.name} ← ${families}${added ? ` · +${added}` : ''}${entry.missingSymbolIds.length ? ` · ${entry.missingSymbolIds.length} recorded ids missing` : ''}${entry.missingFamilies.length ? ` · families missing: ${entry.missingFamilies.join(', ')}` : ''}`);
    }
    lines.push(...more(report.matched));
  }
  if (report.ambiguous.length) {
    lines.push('Ambiguous (not linked):');
    for (const entry of head(report.ambiguous)) lines.push(`    ${entry.family} (${entry.symbolCount}) → ${entry.candidates.map((candidate) => `${candidate.name} [${candidate.method}]`).join(' | ')}`);
    lines.push(...more(report.ambiguous));
  }
  if (report.suggestions.length) {
    lines.push('Suggestions (second name segment; not written — add to sketch.families to accept):');
    const byComponent = new Map<string, string[]>();
    for (const entry of report.suggestions) {
      const list = byComponent.get(entry.name) ?? [];
      list.push(`${entry.family} (${entry.method} ${entry.confidence}, ${entry.symbolCount})`);
      byComponent.set(entry.name, list);
    }
    const rows = [...byComponent.entries()];
    for (const [name, families] of head(rows)) lines.push(`    ${name} ? ${families.join(', ')}`);
    lines.push(...more(rows));
  }
  if (report.unmatchedComponents.length) {
    lines.push('Components without Sketch symbols:');
    for (const entry of head(report.unmatchedComponents)) lines.push(`    ${entry.name}${entry.lib ? ` (${entry.lib})` : ''}${entry.missingSymbolIds.length ? ` · ${entry.missingSymbolIds.length} recorded ids missing` : ''}${entry.missingFamilies.length ? ` · families missing: ${entry.missingFamilies.join(', ')}` : ''}`);
    lines.push(...more(report.unmatchedComponents));
  }
  if (report.unmatchedFamilies.length) {
    lines.push('Sketch families without a component (new-component candidates):');
    for (const entry of head(report.unmatchedFamilies)) lines.push(`    ${entry.family || '(unnamed)'} (${entry.symbolCount}) e.g. ${entry.sampleNames[0] ?? ''}`);
    lines.push(...more(report.unmatchedFamilies));
  }
  lines.push(write
    ? (written ? `Wrote ${report.sourceRecordable ? 'source.sketch and ' : ''}components[].sketch.{families,symbolIds}.${report.sourceRecordable ? '' : ' The manifest has no source object, so source.sketch was not recorded.'}` : 'Nothing to write; the manifest already records these links.')
    : (report.changes ? 'Dry run: pass --write to record source.sketch and the matched families and symbol ids.' : 'The manifest already records these links.'));
  return lines.join('\n');
}

export function formatManifestLint(file: string, report: ComponentsManifestLintReport): string {
  const lines = [`${file}: ${report.ok ? 'ok' : 'FAIL'} — ${report.errors} error${report.errors === 1 ? '' : 's'}, ${report.warnings} warning${report.warnings === 1 ? '' : 's'}${report.libs.length ? ` · libs: ${report.libs.join(', ')}` : ' · no libs[] declared'}`];
  const p = report.provenance;
  if (p.sketchSource || p.linkedToSketch || p.implementation.daoStyle || p.implementation.designOnly) {
    lines.push(`  provenance: ${p.sketchSource ? `sketch ${p.sketchSource.label || '?'}` : 'no source.sketch'} · ${p.linkedToSketch}/${p.components} components linked (${p.symbolIds} symbol ids${p.missingSymbolIds ? `, ${p.missingSymbolIds} missing from the extraction` : ''}) · implementation: ${p.implementation.daoStyle} dao-style, ${p.implementation.designOnly} design-only, ${p.implementation.unset} unset`);
  }
  for (const finding of report.findings) lines.push(`  ${finding.severity === 'error' ? 'error  ' : 'warning'} ${finding.path || '(root)'}: ${finding.message} [${finding.code}]`);
  return lines.join('\n');
}
