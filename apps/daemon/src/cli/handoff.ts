// H6 — `od handoff bundle`: the developer handoff package for a coding agent.
// One read of `GET /api/projects/:id/dev-handoff` (the same route the MCP
// `get_handoff` tool and the "开发交付包" export use), written as
//
//   handoff.json          the bundle verbatim (screenshots re-pointed locally)
//   components.json       the project-wide component map
//   spec.json             the requirement spec, when the project has one
//   DESIGN-HANDOFF.md     the handoff guide, rendered from the same facts as the export zip
//   DESIGN-MANIFEST.json  its machine-readable twin
//   screenshots/*.png     one capture per page that has one
//   src/**                the project's pages, styles, scripts and assets (#88; --no-sources skips)
//
// Kept out of cli.ts so it is unit-testable without the module-evaluation dispatch.

import { lstat, mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

import {
  DESIGN_HANDOFF_FILENAME,
  absolutizeBundleUrls,
  DESIGN_MANIFEST_FILENAME,
  HANDOFF_BUNDLE_FILENAME,
  HANDOFF_COMPONENTS_FILENAME,
  HANDOFF_SCREENSHOTS_DIR,
  HANDOFF_SOURCES_DIR,
  HANDOFF_SPEC_FILENAME,
  buildDesignHandoffContent,
  buildDesignManifestContent,
  componentMapFromBundle,
  handoffPackageRenderInput,
  handoffScreenshotPath,
  localizeBundleScreenshots,
  type DevHandoffBundle,
} from '@open-design/contracts';
import { DESIGN_LOOM_PRODUCT } from '@open-design/release';

const CLI = DESIGN_LOOM_PRODUCT.cliName;

export const HANDOFF_CLI_HELP = `Usage:
  ${CLI} handoff bundle <projectId> [--out <dir> | --json] [--no-screenshots] [--no-sources] [--variants none|indexed|all]
                        [--workspace <id> --workspace-member <id>] [--daemon-url <url>]

Collects everything a coding agent needs to implement the project, read from
the daemon in one call:

  handoff.json          pages (with design-conformance summaries and spec
                        screen ids), the design-system components used, design
                        tokens, the requirement spec and its outdated sections
  components.json       which design-system components the project uses, how
                        often and on which pages (library / component / element)
  spec.json             the requirement spec, when the project has one
  DESIGN-HANDOFF.md     the implementation guide (same text as the export zip)
  DESIGN-MANIFEST.json  the guide's machine-readable twin
  screenshots/*.png     one capture per page, from the Flow view
  src/**                the project's own pages, stylesheets, scripts and
                        assets at their project paths, so DESIGN-HANDOFF.md's
                        "Start from src/index.html" opens in a browser

--no-sources writes the facts only (no src/); the guide then names
project-relative paths. Daemon-reserved trees (od-flow/, od-spec/) never ship,
and vendor/ files only when a page references them. The vendored design-system
package is listed as reference, not as product screens.

--variants picks which named page states handoff.json lists: none, the states
the page's own index knows (default), or those plus every state the page
declares.

Without --out the files go to ./handoff-<projectId>/. --json prints the bundle
to stdout and writes nothing. Inside a run the run's tool token is used; on a
multi-user server a terminal authenticates with the OD_CONTROL_KEY from \`${CLI} auth login\`.
Pages the handoff could not cover are listed under "Not covered" and in
DESIGN-HANDOFF.md, so an incomplete list is never silent.

The same bundle is available to agents over MCP as get_handoff (and the
component list alone as get_component_map), and to designers as the
"开发交付包" entry of the share menu.

Not to be confused with \`${CLI} project handoff\`, which synthesizes a prompt
for resuming a conversation in another model; this command packages the
design for implementation.

Exit codes: 0 ok, 1 daemon or write failure, 2 usage, 3 project not found.`;

export interface HandoffCliDeps {
  baseUrl: (flags: Record<string, string>) => Promise<string>;
  fetch?: typeof fetch;
  env?: Record<string, string | undefined>;
  cwd?: string;
  stdout?: (text: string) => void;
  stderr?: (text: string) => void;
}

const VALUE_FLAGS = new Set(['daemon-url', 'out', 'workspace', 'workspace-member', 'member', 'variants']);
const BOOL_FLAGS = new Set(['json', 'no-screenshots', 'no-sources', 'help', 'h']);
const SOURCE_FETCH_CONCURRENCY = 6;

/**
 * Writes `bytes` at `<dir>/<segments…>` without following a symlink that
 * already sits on that path inside the output directory (a pre-existing
 * `--out` tree must not redirect the package's files elsewhere).
 */
async function writeInside(dir: string, segments: string[], bytes: Buffer): Promise<void> {
  let current = dir;
  for (const [index, segment] of segments.entries()) {
    current = path.join(current, segment);
    const stat = await lstat(current).catch(() => null);
    if (stat?.isSymbolicLink()) throw new Error(`refusing to write through the symlink ${current}`);
    if (index < segments.length - 1 && !stat) {
      await mkdir(current).catch((error: NodeJS.ErrnoException) => { if (error.code !== 'EEXIST') throw error; });
      if ((await lstat(current)).isSymbolicLink()) throw new Error(`refusing to write through the symlink ${current}`);
    }
  }
  await writeFile(current, bytes);
}

/** A project path that stays inside `src/` when joined (no `..`, no absolute, no empty segment). */
export function isSafeSourcePath(file: string): boolean {
  return file.length > 0 && !file.startsWith('/') && !file.includes('\\') && file.split('/').every((segment) => segment !== '' && segment !== '.' && segment !== '..');
}

class UsageError extends Error {}

function parse(args: string[]): { positional: string[]; flags: Record<string, string> } {
  const positional: string[] = [];
  const flags: Record<string, string> = {};
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg.startsWith('--') || arg === '-h') {
      const name = arg === '-h' ? 'h' : arg.slice(2);
      if (BOOL_FLAGS.has(name)) flags[name] = '1';
      else if (VALUE_FLAGS.has(name) && args[i + 1] !== undefined && !args[i + 1]!.startsWith('--')) flags[name] = args[++i]!;
      else throw new UsageError(`unknown or incomplete option ${arg}`);
    } else {
      positional.push(arg);
    }
  }
  return { positional, flags };
}

export function formatHandoffSummary(bundle: DevHandoffBundle, written: { dir: string; files: string[]; screenshots: number; sources?: number } | null): string {
  const lines: string[] = [];
  lines.push(`${bundle.projectName} — ${bundle.pages.length} page${bundle.pages.length === 1 ? '' : 's'}`);
  lines.push(`Design system: ${bundle.designSystem ? `${bundle.designSystem.title ?? bundle.designSystem.id} (${bundle.designSystem.id})` : 'none'}`);
  const instances = bundle.components.reduce((sum, component) => sum + component.count, 0);
  lines.push(`Components: ${bundle.components.length} kind${bundle.components.length === 1 ? '' : 's'}, ${instances} instance${instances === 1 ? '' : 's'}${bundle.components.length === 0 ? ` (mark pages with \`${CLI} page annotate\` first)` : ''}`);
  lines.push(`Design tokens: ${bundle.tokens.length}`);
  if (bundle.spec) {
    const outdated = bundle.specOutdated?.sections.filter((section) => section.reasons.length > 0).length ?? 0;
    lines.push(`Requirement spec: ${bundle.spec.screens.length} screen${bundle.spec.screens.length === 1 ? '' : 's'}${outdated > 0 ? `, ${outdated} outdated section${outdated === 1 ? '' : 's'}` : ''}`);
  } else {
    lines.push('Requirement spec: none yet');
  }
  if (bundle.conformance) {
    lines.push(`Design conformance: ${bundle.conformance.checked} page${bundle.conformance.checked === 1 ? '' : 's'} checked, ${bundle.conformance.issues} issue${bundle.conformance.issues === 1 ? '' : 's'} on ${bundle.conformance.pagesWithIssues} page${bundle.conformance.pagesWithIssues === 1 ? '' : 's'}`);
  }
  // Pages without a capture are counted on the Screenshots line below.
  const notCovered = bundle.skipped.filter((entry) => entry.reason !== 'no-screenshot');
  if (notCovered.length > 0) {
    lines.push(`Not covered: ${notCovered.map((entry) => `${entry.file} (${entry.reason})`).join(', ')}`);
  }
  if (bundle.designSystemPackage) {
    const pkg = bundle.designSystemPackage;
    lines.push(pkg.dir !== null
      ? `Design system package: ${pkg.dir}/ (${pkg.previewPages.length} preview page${pkg.previewPages.length === 1 ? '' : 's'}, reference only)`
      : `Design system tokens copy: ${pkg.tokensCss} (reference only)`);
  }
  const captured = bundle.pages.filter((page) => page.screenshot).length;
  const shots = written ? written.screenshots : captured;
  lines.push(`Screenshots: ${shots} of ${bundle.pages.length} page${bundle.pages.length === 1 ? '' : 's'}${shots < bundle.pages.length ? ' (open the Flow view to capture the rest)' : ''}`);
  if (written && written.sources !== undefined) {
    const missing = bundle.sources?.missing?.length ?? 0;
    lines.push(`Sources: ${written.sources} file${written.sources === 1 ? '' : 's'} under ${HANDOFF_SOURCES_DIR}/${missing > 0 ? `, ${missing} could not be read` : ''}`);
  }
  if (written) {
    lines.push('');
    lines.push(`Written to ${written.dir}:`);
    for (const file of written.files) lines.push(`  ${file}`);
  }
  return lines.join('\n');
}

export async function runHandoffCli(args: string[], deps: HandoffCliDeps): Promise<number> {
  const out = deps.stdout ?? ((text: string) => process.stdout.write(text));
  const err = deps.stderr ?? ((text: string) => process.stderr.write(text));
  const env = deps.env ?? process.env;
  const cwd = deps.cwd ?? process.cwd();
  if (args.length === 0 || args[0] === 'help' || args.includes('--help') || args.includes('-h')) {
    out(`${HANDOFF_CLI_HELP}\n`);
    return args.length === 0 ? 2 : 0;
  }
  const [verb, ...rest] = args;
  if (verb !== 'bundle') {
    err(`unknown verb "${verb}"\n\n${HANDOFF_CLI_HELP}\n`);
    return 2;
  }
  let parsed: { positional: string[]; flags: Record<string, string> };
  try {
    parsed = parse(rest);
  } catch (error) {
    err(`${(error as Error).message}\n\n${HANDOFF_CLI_HELP}\n`);
    return 2;
  }
  const { positional, flags } = parsed;
  const projectId = positional[0]?.trim();
  if (!projectId || positional.length > 1) {
    err(`Usage: ${CLI} handoff bundle <projectId> [--out <dir> | --json]\n`);
    return 2;
  }
  if (flags.json && flags.out) {
    err('--json prints the bundle and writes nothing; drop --out or --json.\n');
    return 2;
  }
  const variants = flags.variants ?? 'indexed';
  if (variants !== 'none' && variants !== 'indexed' && variants !== 'all') {
    err('--variants takes none, indexed or all.\n');
    return 2;
  }

  const headers: Record<string, string> = { accept: 'application/json' };
  if (env.OD_TOOL_TOKEN) headers.authorization = `Bearer ${env.OD_TOOL_TOKEN}`;
  const workspaceId = flags.workspace?.trim();
  const workspaceMemberId = (flags['workspace-member'] ?? flags.member)?.trim();
  if (workspaceId && workspaceMemberId) {
    headers['x-od-workspace-id'] = workspaceId;
    headers['x-od-workspace-member-id'] = workspaceMemberId;
  }
  const doFetch = deps.fetch ?? fetch;
  const base = (await deps.baseUrl(flags)).replace(/\/$/, '');

  let resp: Response;
  try {
    resp = await doFetch(`${base}/api/projects/${encodeURIComponent(projectId)}/dev-handoff${variants !== 'indexed' ? `?variants=${variants}` : ''}`, { headers, redirect: 'error' });
  } catch (error) {
    err(`Could not reach the daemon at ${base}: ${(error as Error).message}\n`);
    return 1;
  }
  if (!resp.ok) {
    const body = (await resp.json().catch(() => null)) as { error?: { code?: string; message?: string } } | null;
    const code = body?.error?.code ?? `HTTP_${resp.status}`;
    const message = body?.error?.message ?? `HTTP ${resp.status}`;
    if (flags.json) out(`${JSON.stringify({ error: { code, message } })}\n`);
    else err(`Could not assemble the handoff: ${message} (${code})\n`);
    return resp.status === 404 ? 3 : 1;
  }
  const remote = (await resp.json()) as DevHandoffBundle;
  if (flags.json) {
    out(`${JSON.stringify(remote, null, 2)}\n`);
    return 0;
  }

  const dir = path.resolve(cwd, flags.out?.trim() || `handoff-${projectId}`);
  const files: string[] = [];
  let written: DevHandoffBundle | null = null;
  try {
    await mkdir(dir, { recursive: true });
    const saved = new Set<string>();
    if (!flags['no-screenshots']) {
      for (const page of remote.pages) {
        if (!page.screenshot) continue;
        const imageUrl = page.screenshot.imageUrl.startsWith('/') ? `${base}${page.screenshot.imageUrl}` : page.screenshot.imageUrl;
        try {
          const image = await doFetch(imageUrl, { headers: { ...headers, accept: 'image/png' }, redirect: 'error' });
          if (!image.ok) continue;
          const relative = handoffScreenshotPath(page.file);
          await writeInside(dir, relative.split('/'), Buffer.from(await image.arrayBuffer()));
          saved.add(page.file);
          files.push(relative);
        } catch {
          // A missing capture is not a failed bundle; the page row keeps its daemon URL.
        }
      }
    }
    // #88: the project's own files under src/, read raw (the bytes the project holds).
    const includeSources = !flags['no-sources'] && Boolean(remote.sources);
    const shipped: string[] = [];
    const missing: string[] = [];
    if (includeSources) {
      const queue = remote.sources!.files.filter(isSafeSourcePath);
      missing.push(...remote.sources!.files.filter((file) => !isSafeSourcePath(file)));
      const next = async (): Promise<void> => {
        for (let file = queue.shift(); file !== undefined; file = queue.shift()) {
          try {
            const resp = await doFetch(`${base}/api/projects/${encodeURIComponent(projectId)}/raw/${file.split('/').map(encodeURIComponent).join('/')}`, { headers: { ...headers, accept: '*/*' }, redirect: 'error' });
            if (!resp.ok) { missing.push(file); continue; }
            await writeInside(dir, [HANDOFF_SOURCES_DIR, ...file.split('/')], Buffer.from(await resp.arrayBuffer()));
            shipped.push(file);
          } catch {
            missing.push(file);
          }
        }
      };
      await Promise.all(Array.from({ length: SOURCE_FETCH_CONCURRENCY }, next));
      shipped.sort((a, b) => a.localeCompare(b));
      missing.sort((a, b) => a.localeCompare(b));
    }
    // URLs leave the daemon with the files: resolve them against its origin,
    // then point saved captures at the local copies.
    const localized = localizeBundleScreenshots(absolutizeBundleUrls(remote, base), saved);
    const bundle: DevHandoffBundle = remote.sources === undefined
      ? localized
      : { ...localized, sources: includeSources ? { ...remote.sources!, files: shipped, ...(missing.length > 0 ? { missing } : {}) } : null };
    const render = handoffPackageRenderInput(bundle, { sourcesIncluded: includeSources, ...(remote.sources ? { files: remote.sources.files } : {}) });
    const write = async (name: string, content: string) => {
      await writeInside(dir, [name], Buffer.from(content, 'utf8'));
      files.unshift(name);
    };
    if (bundle.spec) await write(HANDOFF_SPEC_FILENAME, `${JSON.stringify(bundle.spec, null, 2)}\n`);
    await write(DESIGN_MANIFEST_FILENAME, buildDesignManifestContent(render));
    await write(DESIGN_HANDOFF_FILENAME, buildDesignHandoffContent(render));
    await write(HANDOFF_COMPONENTS_FILENAME, `${JSON.stringify(componentMapFromBundle(bundle), null, 2)}\n`);
    await write(HANDOFF_BUNDLE_FILENAME, `${JSON.stringify(bundle, null, 2)}\n`);
    if (shipped.length > 0) files.push(`${HANDOFF_SOURCES_DIR}/`);
    written = bundle;
  } catch (error) {
    err(`Could not write the bundle to ${dir}: ${(error as Error).message}\n`);
    return 1;
  }
  out(`${formatHandoffSummary(written ?? remote, { dir, files, screenshots: files.filter((file) => file.startsWith(`${HANDOFF_SCREENSHOTS_DIR}/`)).length, ...(written?.sources ? { sources: written.sources.files.length } : {}) })}\n`);
  return 0;
}
