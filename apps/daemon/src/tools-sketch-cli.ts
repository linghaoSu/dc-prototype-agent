import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';

import type { SketchExtract } from './sketch-extract/index.js';

/**
 * The extractor and differ load only when a sketch command runs: `cli.ts`
 * imports this file statically, so a static import here would put the whole
 * sketch-extract module tree into every `od` cold start (#26a,
 * tests/cli-cold-start.test.ts).
 */
const loadSketchExtract = () => import('./sketch-extract/index.js');

interface ToolCliResult {
  exitCode: number;
}

const SKETCH_USAGE = `Usage:
  od tools sketch extract --file <design.sketch> [--label <name>] [--out <dir|file>] [--exclude-symbols <prefix>]... [--compact] [--json]
  od tools sketch diff --from <old.sketch-extract.json> --to <new.sketch-extract.json> [--out <file>] [--limit <n>] [--json]
  od tools sketch index --extract <x.sketch-extract.json> --out <file> [--json]

extract reads a .sketch archive (document.json, meta.json, pages/*.json) and
writes a normalised od-sketch-extract/v1 JSON: pages, symbol masters keyed by
symbolID (frame, style, layer tree summary, overrides, nested symbol ids),
shared layer and text styles, swatches, colour assets, library references and
the colour / typography / radius / spacing / shadow values in use. The same
input always gives the same bytes; images are referenced by their archive
path (images/<sha1>.<ext>), never copied. The file is identified only by its
sha256, byte size and --label (default: the file name without .sketch); its
path is never recorded, so it may be any readable path, e.g. a mounted file
store. --out <dir> writes <dir>/<label>.sketch-extract.json; without --out the
extraction goes to stdout. The archive is read entry by entry, not loaded.
--exclude-symbols drops a symbol family (repeatable): "Icon" or "Icon/"
matches "Icon / add" but not "Iconography / …".

diff compares two extractions by id and reports added, removed, renamed
(same id, new name) and changed pages, symbols, styles, swatches and library
references, plus values in use that appeared or disappeared. Without --json it
prints a text summary listing at most --limit entries per section (default 30);
--json prints the full od-sketch-diff/v1 document; --out also writes it.

index writes a digest of an extraction: every symbol master reduced to id,
name, page, frame, nested symbol ids and a sha256 of the rest (contentSha256);
styles, swatches, colour assets, library references, pages and value sets stay
whole. It is small enough to commit beside a design system (source/) and can be
either side of diff, which then reports symbol changes without field-level
detail. Same input, same bytes.

All commands run locally and need no daemon.
`;

interface ParsedOptions {
  command: string | undefined;
  file?: string;
  label?: string;
  out?: string;
  from?: string;
  to?: string;
  extract?: string;
  excludeSymbols: string[];
  limit?: number;
  compact: boolean;
  json: boolean;
  help: boolean;
}

function writeJson(value: unknown, stream: NodeJS.WriteStream = process.stdout): void {
  stream.write(`${JSON.stringify(value)}\n`);
}

function fail(message: string, details?: unknown): ToolCliResult {
  writeJson({ ok: false, error: { message, ...(details === undefined ? {} : { details }) } }, process.stderr);
  return { exitCode: 1 };
}

function parseOptions(args: string[]): ParsedOptions | { error: string } {
  const [command, ...rest] = args;
  const help = command === '-h' || command === '--help';
  const options: ParsedOptions = {
    command: help ? undefined : command,
    excludeSymbols: [],
    compact: false,
    json: false,
    help,
  };
  const valueOf = (flag: string, index: number): string | { error: string } => {
    const value = rest[index];
    return value && !value.startsWith('--') ? value : { error: `${flag} requires a value` };
  };
  for (let index = 0; index < rest.length; index += 1) {
    const arg = rest[index];
    if (arg === '--file' || arg === '--label' || arg === '--out' || arg === '--from' || arg === '--to' || arg === '--extract' || arg === '--exclude-symbols' || arg === '--limit') {
      const value = valueOf(arg, ++index);
      if (typeof value !== 'string') return value;
      if (arg === '--file') options.file = value;
      else if (arg === '--label') options.label = value;
      else if (arg === '--out') options.out = value;
      else if (arg === '--from') options.from = value;
      else if (arg === '--to') options.to = value;
      else if (arg === '--extract') options.extract = value;
      else if (arg === '--exclude-symbols') options.excludeSymbols.push(value);
      else {
        const limit = Number(value);
        if (!Number.isInteger(limit) || limit < 0) return { error: '--limit requires a non-negative integer' };
        options.limit = limit;
      }
    } else if (arg === '--compact') {
      options.compact = true;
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

async function isDirectory(target: string): Promise<boolean> {
  try {
    return (await stat(target)).isDirectory();
  } catch {
    return false;
  }
}

/** `--out <dir>` (existing, or ending in a separator) gets `<label>.sketch-extract.json`; anything else is the file. */
export async function resolveExtractOutPath(out: string, label: string): Promise<string> {
  if (/[\\/]$/u.test(out) || (await isDirectory(out))) {
    return path.join(out, `${label}.sketch-extract.json`);
  }
  return out;
}

async function writeOutput(target: string, content: string): Promise<void> {
  await mkdir(path.dirname(path.resolve(target)), { recursive: true });
  await writeFile(target, content);
}

async function runExtract(options: ParsedOptions): Promise<ToolCliResult> {
  const { SketchExtractError, extractSketchFile, stableStringify } = await loadSketchExtract();
  if (!options.file) return fail('extract requires --file <design.sketch>');
  const started = Date.now();
  const label = options.label ?? path.basename(options.file).replace(/\.sketch$/iu, '');
  let extract: SketchExtract;
  try {
    extract = await extractSketchFile(options.file, { label, excludeSymbolPrefixes: options.excludeSymbols });
  } catch (error) {
    if (error instanceof SketchExtractError) return fail(error.message, { code: error.code });
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'EACCES' || code === 'EISDIR') return fail(`cannot read ${options.file}: ${(error as Error).message}`);
    throw error;
  }
  const content = stableStringify(extract, options.compact ? 0 : 2);
  if (!options.out) {
    process.stdout.write(content);
    return { exitCode: 0 };
  }
  const outPath = await resolveExtractOutPath(options.out, extract.file.label);
  await writeOutput(outPath, content);
  const result = {
    ok: true,
    out: outPath,
    bytes: Buffer.byteLength(content),
    durationMs: Date.now() - started,
    file: { label: extract.file.label, sha256: extract.file.sha256, sizeBytes: extract.file.sizeBytes },
    counts: {
      pages: extract.pages.length,
      symbols: extract.symbols.length,
      excludedSymbols: extract.filters.excludedSymbolCount,
      layerStyles: extract.layerStyles.length,
      textStyles: extract.textStyles.length,
      swatches: extract.swatches.length,
      colorsUsedByLayers: extract.tokens.usedByLayers.colors.length,
      typographyUsedByLayers: extract.tokens.usedByLayers.typography.length,
      warnings: extract.warnings.length,
    },
  };
  if (options.json) writeJson(result);
  else {
    process.stdout.write(
      `Wrote ${outPath} (${result.bytes} bytes, ${result.durationMs} ms): ${result.counts.pages} pages, ` +
        `${result.counts.symbols} symbols, ${result.counts.layerStyles} layer styles, ${result.counts.textStyles} text styles, ` +
        `${result.counts.swatches} swatches${result.counts.warnings ? `, ${result.counts.warnings} id warnings` : ''}\n`,
    );
  }
  return { exitCode: 0 };
}

async function loadExtract(file: string, label: string): Promise<SketchExtract> {
  // An assertion function must be called through an explicitly typed name (TS2775).
  const assertSketchExtract: (value: unknown, label: string) => asserts value is SketchExtract = (await loadSketchExtract()).assertSketchExtract;
  const parsed: unknown = JSON.parse(await readFile(file, 'utf8'));
  assertSketchExtract(parsed, `${label} (${file})`);
  return parsed;
}

async function runDiff(options: ParsedOptions): Promise<ToolCliResult> {
  const { diffSketchExtracts, formatSketchDiffText, stableStringify } = await loadSketchExtract();
  if (!options.from || !options.to) return fail('diff requires --from <extract.json> and --to <extract.json>');
  let from: SketchExtract;
  let to: SketchExtract;
  try {
    from = await loadExtract(options.from, '--from');
    to = await loadExtract(options.to, '--to');
  } catch (error) {
    return fail((error as Error).message);
  }
  const diff = diffSketchExtracts(from, to);
  if (options.out) await writeOutput(options.out, stableStringify(diff));
  if (options.json) process.stdout.write(stableStringify(diff, 0));
  else process.stdout.write(formatSketchDiffText(diff, options.limit === undefined ? {} : { limit: options.limit }));
  return { exitCode: 0 };
}

async function runIndex(options: ParsedOptions): Promise<ToolCliResult> {
  const { digestSketchExtract, stableStringify } = await loadSketchExtract();
  if (!options.extract || !options.out) return fail('index requires --extract <x.sketch-extract.json> and --out <file>');
  let extract: SketchExtract;
  try {
    extract = await loadExtract(options.extract, '--extract');
  } catch (error) {
    return fail((error as Error).message);
  }
  const content = stableStringify(digestSketchExtract(extract));
  await writeOutput(options.out, content);
  const result = { ok: true, out: options.out, bytes: Buffer.byteLength(content), file: { label: extract.file.label, sha256: extract.file.sha256 }, symbols: extract.symbols.length };
  if (options.json) writeJson(result);
  else process.stdout.write(`Wrote ${options.out} (${result.bytes} bytes): digest of ${result.file.label}, ${result.symbols} symbols\n`);
  return { exitCode: 0 };
}

export async function runSketchToolCli(args: string[]): Promise<ToolCliResult> {
  const parsed = parseOptions(args);
  if ('error' in parsed) {
    process.stderr.write(SKETCH_USAGE);
    return fail(parsed.error);
  }
  if (parsed.help || !parsed.command) {
    process.stdout.write(SKETCH_USAGE);
    return { exitCode: parsed.help ? 0 : 1 };
  }
  if (parsed.command === 'extract') return runExtract(parsed);
  if (parsed.command === 'diff') return runDiff(parsed);
  if (parsed.command === 'index') return runIndex(parsed);
  process.stderr.write(SKETCH_USAGE);
  return fail(`unknown sketch command: ${parsed.command}`);
}
