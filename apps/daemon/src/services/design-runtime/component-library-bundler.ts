import { createHash } from 'node:crypto';
import { readFile, realpath } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join, relative, sep } from 'node:path';
import { build, type Metafile, type Plugin } from 'esbuild';
import {
  codeImportPackageName, DesignSystemSemVerSchema, type ComponentLibrariesDocument, type JsonValue, type LibraryComponent, type LibraryPreviewPackageEvidence,
} from '@open-design/contracts';
import { findInstalledLibraryPackage, type InstalledLibraryPackage } from './component-library-catalog.js';

const MAX_INPUT_FILES = 6000;
const MAX_INPUT_BYTES = 64 * 1024 * 1024;
const MAX_JAVASCRIPT = 8 * 1024 * 1024;
const MAX_CSS = 2 * 1024 * 1024;
const BUILD_BUDGET_MS = 30_000;
const CACHE_ENTRIES = 64;

const inside = (root: string, path: string) => { const rel = relative(root, path); return rel === '' || rel !== '..' && !rel.startsWith(`..${sep}`) && !rel.startsWith(sep); };
const toolDirectory = fileURLToPath(new URL('../../../', import.meta.url));
/** Vue and its internal packages always come from the daemon's pinned runtime, never the project. */
const runtimePackages = new Set(['vue', '@vue/runtime-dom', '@vue/runtime-core', '@vue/reactivity', '@vue/shared']);
const runtimeVersion = '3.5.42';
const runtimeFiles = new Set<string>();
let vueDirectory: Promise<string> | null = null;
/** The pinned vue package directory; its own dependency links resolve Vue's internal packages. */
const pinnedVueDirectory = () => vueDirectory ??= realpath(join(toolDirectory, 'node_modules', 'vue'));

export class LibraryPreviewError extends Error {}

export interface LibraryPreviewBuild {
  javascript: string; css: string; digest: string; packages: LibraryPreviewPackageEvidence[];
}

interface CacheEntry { key: string; fingerprint: string; value: LibraryPreviewBuild }
const cache = new Map<string, CacheEntry>();

/**
 * Bundles one catalogued export against the project's installed packages. Only package
 * roots the project installed (plus its own setup module) may contribute bytes; nothing
 * is executed in the daemon. Output is cached by component, host declaration and the
 * exact installed versions — package bytes change only by reinstalling a version.
 */
export async function bundleLibraryComponent(input: {
  projectRoot: string; document: ComponentLibrariesDocument; component: LibraryComponent;
  /** The request's actor-scoped project reader (GitLab-backed projects resolve to the requester's clone). */
  readAuthorizedFile(path: string): Promise<Uint8Array>;
}): Promise<LibraryPreviewBuild> {
  const { document, component } = input;
  const root = await realpath(input.projectRoot);
  const library = document.packages.find((pkg) => pkg.id === component.libraryId);
  if (!library) throw new LibraryPreviewError(`Library ${component.libraryId} is not declared.`);
  const host = document.host;

  const specifiers = [library.entry ?? library.name, ...document.packages.flatMap((pkg) => pkg.styles), ...host.plugins.map((plugin) => plugin.from), ...host.messages.map((entry) => entry.from)];
  const setupBytes = host.setup ? Buffer.from(await input.readAuthorizedFile(host.setup)) : null;
  // Installed roots are the trust boundary; the framework runtime comes from the daemon's own pinned copy.
  const roots = new Map<string, InstalledLibraryPackage>();
  const locate = async (name: string) => {
    if (roots.has(name)) return roots.get(name)!;
    const found = await findInstalledLibraryPackage(root, name);
    if (!found) throw new LibraryPreviewError(`${name} is not installed in this project. Install it with the project's package manager, then retry.`);
    roots.set(name, found); return found;
  };
  for (const specifier of specifiers) await locate(codeImportPackageName(specifier)!);

  const fingerprint = JSON.stringify([...roots.values()].map((pkg) => [pkg.name, pkg.version, pkg.root]).sort());
  const key = createHash('sha256').update(JSON.stringify([component.id, component.exportName, library, document.packages.map((pkg) => pkg.styles), host,
    setupBytes ? createHash('sha256').update(setupBytes).digest('hex') : null])).digest('hex');
  const cached = cache.get(key);
  if (cached && cached.fingerprint === fingerprint) { cache.delete(key); cache.set(key, cached); return cached.value; }

  const entry = entrySource(document, component, library.entry ?? library.name, Boolean(setupBytes));
  const plugin: Plugin = { name: 'installed-library-preview', setup(builder) {
    builder.onResolve({ filter: /^od-library-preview:setup$/ }, () => ({ path: 'setup', namespace: 'od-library-setup' }));
    builder.onLoad({ filter: /.*/, namespace: 'od-library-deferred' }, (args) => ({ contents: `throw new Error(${JSON.stringify(`${args.path} is loaded on demand and is not available in component previews.`)});`, loader: 'js' }));
    builder.onLoad({ filter: /.*/, namespace: 'od-library-setup' }, () => ({ contents: setupBytes!, loader: host.setup!.endsWith('.ts') ? 'ts' : 'js', resolveDir: root }));
    builder.onResolve({ filter: /.*/ }, async (args) => {
      if (args.pluginData?.verified) return;
      if (args.kind === 'entry-point' || args.namespace === 'od-library-setup' && args.path.startsWith('.')) {
        if (args.namespace === 'od-library-setup') return { errors: [{ text: `The preview setup module cannot import ${args.path}; import installed packages only.` }] };
        return;
      }
      if (args.path.startsWith('data:') && (args.kind === 'url-token' || args.kind === 'import-rule')) return { path: args.path, external: true };
      // Lazily loaded optional features (a code editor behind await import()) stay out of a
      // component preview; the sandbox rejects the import if a demo actually reaches it.
      if (args.kind === 'dynamic-import') return { path: args.path, namespace: 'od-library-deferred' };
      if (/^(?:https?:|data:|node:|file:)/.test(args.path) || args.path.startsWith('/')) return { errors: [{ text: `Unsupported preview import ${args.path}.` }] };
      const bare = !args.path.startsWith('.');
      const name = bare ? codeImportPackageName(args.path) : null;
      if (bare && !name) return { errors: [{ text: `Unsupported package import ${args.path}.` }] };
      // The pinned runtime keeps compiled library templates and the renderer on one Vue;
      // libraries importing Vue internals (@vue/shared) receive the same pinned copies.
      if (name && runtimePackages.has(name)) {
        const resolveDir = name === 'vue' ? toolDirectory : runtimeFiles.has(args.importer) ? args.resolveDir : await pinnedVueDirectory();
        const target = name === 'vue' ? 'vue/dist/vue.runtime.esm-bundler.js' : args.path;
        const resolved = await builder.resolve(target, { resolveDir, kind: args.kind, pluginData: { verified: true } });
        if (resolved.errors.length || !resolved.path) return resolved.errors.length ? { errors: resolved.errors } : { errors: [{ text: `Cannot resolve ${args.path}.` }] };
        const absolute = await realpath(resolved.path);
        const owner = await runtimeOwner(absolute);
        if (owner !== name) return { errors: [{ text: `${args.path} did not resolve to the pinned ${name}@${runtimeVersion}.` }] };
        runtimeFiles.add(absolute);
        return { ...resolved, path: absolute };
      }
      let resolved = await builder.resolve(args.path, { resolveDir: args.resolveDir, kind: args.kind, importer: args.importer, pluginData: { verified: true } });
      // Some published packages import extensionless subpaths through a "./*" export.
      for (const extension of ['.mjs', '.js']) {
        if (!resolved.errors.length || !bare || /\.[a-z0-9]+$/i.test(args.path)) break;
        const retry = await builder.resolve(`${args.path}${extension}`, { resolveDir: args.resolveDir, kind: args.kind, importer: args.importer, pluginData: { verified: true } });
        if (!retry.errors.length) resolved = retry;
      }
      if (resolved.errors.length || resolved.external || !resolved.path) return resolved.errors.length ? { errors: resolved.errors } : { errors: [{ text: `Cannot resolve ${args.path}.` }] };
      const absolute = await realpath(resolved.path);
      if (runtimeFiles.has(args.importer) && await runtimeOwner(absolute)) { runtimeFiles.add(absolute); return { ...resolved, path: absolute }; }
      if (!inside(root, absolute)) return { errors: [{ text: `${args.path} resolves outside the project; only packages installed in this project can be previewed.` }] };
      return { ...resolved, path: absolute };
    });
  } };

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), BUILD_BUDGET_MS);
  let result;
  try {
    result = await Promise.race([
      build({
        stdin: { contents: entry, resolveDir: root, loader: 'js', sourcefile: 'od-library-preview.js' },
        bundle: true, write: false, outdir: 'od-library-preview', platform: 'browser', format: 'iife', target: 'es2020', minify: true,
        metafile: true, logLevel: 'silent', legalComments: 'none', sourcemap: false, conditions: ['browser', 'import', 'module'],
        mainFields: ['module', 'browser', 'main'],
        define: {
          'process.env.NODE_ENV': '"production"', __VUE_OPTIONS_API__: 'true', __VUE_PROD_DEVTOOLS__: 'false', __VUE_PROD_HYDRATION_MISMATCH_DETAILS__: 'false',
          // vue-i18n compiles messages with new Function unless the JIT AST compiler is selected; the preview CSP forbids eval.
          __INTLIFY_JIT_COMPILATION__: 'true', __INTLIFY_DROP_MESSAGE_COMPILER__: 'false', __VUE_I18N_FULL_INSTALL__: 'true', __VUE_I18N_LEGACY_API__: 'false', __INTLIFY_PROD_DEVTOOLS__: 'false',
        },
        loader: { '.woff2': 'dataurl', '.woff': 'dataurl', '.ttf': 'dataurl', '.eot': 'dataurl', '.png': 'dataurl', '.jpg': 'dataurl', '.gif': 'dataurl', '.svg': 'dataurl', '.webp': 'dataurl' },
        plugins: [plugin],
      }),
      new Promise<never>((_, reject) => controller.signal.addEventListener('abort', () => reject(new LibraryPreviewError('Library preview bundling exceeded its time budget.')))),
    ]);
  } catch (error) {
    if (error instanceof LibraryPreviewError) throw error;
    const errors = error && typeof error === 'object' && 'errors' in error ? (error as { errors: { text: string }[] }).errors : [];
    throw new LibraryPreviewError(errors.length ? errors.slice(0, 5).map((entry) => entry.text).join(' ') : error instanceof Error ? error.message : String(error));
  } finally { clearTimeout(timer); }

  const inputs = Object.entries(result.metafile.inputs);
  const inputBytes = inputs.reduce((total, [, meta]) => total + meta.bytes, 0);
  if (inputs.length > MAX_INPUT_FILES || inputBytes > MAX_INPUT_BYTES) throw new LibraryPreviewError(`Library preview read ${inputs.length} files (${Math.round(inputBytes / 1048576)} MB), beyond its budget.`);
  const javascript = result.outputFiles.find((file) => file.path.endsWith('.js'))?.text ?? '';
  const css = result.outputFiles.find((file) => file.path.endsWith('.css'))?.text ?? '';
  if (javascript.length > MAX_JAVASCRIPT || css.length > MAX_CSS) throw new LibraryPreviewError('Library preview output exceeded its byte budget.');

  const value: LibraryPreviewBuild = {
    javascript, css,
    digest: `sha256:${createHash('sha256').update(javascript).update('\0').update(css).digest('hex')}`,
    packages: await packageEvidence(result.metafile, root),
  };
  cache.set(key, { key, fingerprint, value });
  while (cache.size > CACHE_ENTRIES) cache.delete(cache.keys().next().value!);
  return value;
}

const runtimeOwners = new Map<string, string | null>();
/** Names the pinned runtime package that owns a file, by reading its nearest package manifest. */
async function runtimeOwner(file: string): Promise<string | null> {
  for (let directory = dirname(file); directory !== dirname(directory); directory = dirname(directory)) {
    if (runtimeOwners.has(directory)) return runtimeOwners.get(directory)!;
    try {
      const manifest = JSON.parse(await readFile(join(directory, 'package.json'), 'utf8')) as Record<string, unknown>;
      if (typeof manifest.name !== 'string' || !/node_modules[\\/]/.test(directory)) continue;
      const owner = runtimePackages.has(manifest.name) && manifest.version === runtimeVersion ? manifest.name : null;
      runtimeOwners.set(directory, owner); return owner;
    } catch { continue; }
  }
  return null;
}

/** Test seam: bundles are cached per daemon process. */
export function clearLibraryPreviewCache(): void { cache.clear(); }

async function packageEvidence(metafile: Metafile, root: string): Promise<LibraryPreviewPackageEvidence[]> {
  // Only inputs that reached the output count as evidence; tree-shaken reads do not.
  const kept = new Set<string>();
  for (const output of Object.values(metafile.outputs)) for (const path of Object.keys(output.inputs)) kept.add(path);
  const groups = new Map<string, { name: string; version?: string; origin: LibraryPreviewPackageEvidence['origin']; files: number; bytes: number; hash: ReturnType<typeof createHash> }>();
  const versions = new Map<string, string | undefined>();
  for (const [path, meta] of Object.entries(metafile.inputs).sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)) {
    if (!kept.has(path)) continue;
    let name = 'od-library-preview'; let version: string | undefined; let origin: LibraryPreviewPackageEvidence['origin'] = 'generated';
    const normalized = path.split(sep).join('/');
    const owner = /^(.*\/node_modules\/((?:@[^/]+\/)?[^/]+))\//.exec(normalized);
    if (normalized.startsWith('od-library-setup:')) { name = 'preview-setup'; origin = 'current-project'; }
    else if (owner) {
      name = owner[2]!;
      const directory = join(root, owner[1]!);
      if (!versions.has(directory)) versions.set(directory, await installedVersion(directory));
      version = versions.get(directory);
      // The framework runtime is the daemon's pinned copy, not a project installation.
      origin = inside(root, directory) ? 'installed-package' : 'generated';
    }
    const key = `${origin}:${name}@${version ?? ''}`;
    const group = groups.get(key) ?? { name, ...(version ? { version } : {}), origin, files: 0, bytes: 0, hash: createHash('sha256') };
    group.files += 1; group.bytes += meta.bytes; group.hash.update(normalized).update('\0').update(String(meta.bytes)).update('\0');
    groups.set(key, group);
  }
  return [...groups.values()].map(({ hash, ...group }) => ({ ...group, digest: `sha256:${hash.digest('hex')}` }))
    .sort((left, right) => left.name < right.name ? -1 : left.name > right.name ? 1 : left.origin < right.origin ? -1 : 1);
}

async function installedVersion(directory: string): Promise<string | undefined> {
  try {
    const manifest: unknown = JSON.parse(await readFile(join(directory, 'package.json'), 'utf8'));
    const version = manifest && typeof manifest === 'object' ? (manifest as Record<string, unknown>).version : undefined;
    return typeof version === 'string' && DesignSystemSemVerSchema.safeParse(version).success ? version : undefined;
  } catch { return undefined; }
}

function entrySource(document: ComponentLibrariesDocument, component: LibraryComponent, from: string, hasSetup: boolean): string {
  const host = document.host;
  const lines: string[] = [`import { createApp, h, defineComponent, shallowRef } from 'vue';`];
  for (const pkg of document.packages) for (const style of pkg.styles) lines.push(`import ${JSON.stringify(style)};`);
  lines.push(`import { ${component.exportName} as __Component } from ${JSON.stringify(from)};`);
  host.messages.forEach((entry, index) => lines.push(entry.export === 'default' ? `import __messages${index} from ${JSON.stringify(entry.from)};` : `import { ${entry.export} as __messages${index} } from ${JSON.stringify(entry.from)};`));
  host.plugins.forEach((plugin, index) => lines.push(plugin.export === 'default' ? `import __plugin${index} from ${JSON.stringify(plugin.from)};` : `import { ${plugin.export} as __plugin${index} } from ${JSON.stringify(plugin.from)};`));
  if (hasSetup) lines.push(`import __setup from 'od-library-preview:setup';`);
  const json = (value: JsonValue | undefined) => `JSON.parse(${JSON.stringify(JSON.stringify(value ?? null))})`;
  lines.push(`const __deep = (target, source) => { for (const key of Object.keys(source ?? {})) { const value = source[key]; target[key] = value && typeof value === 'object' && !Array.isArray(value) && target[key] && typeof target[key] === 'object' ? __deep({ ...target[key] }, value) : value; } return target; };`);
  lines.push(`const __messages = {};`);
  host.messages.forEach((entry, index) => lines.push(`__messages[${JSON.stringify(entry.locale)}] = __deep(__messages[${JSON.stringify(entry.locale)}] ?? {}, __messages${index});`));
  lines.push(`const __report = (status, message) => globalThis.__OD_PREVIEW_REPORT__?.(status, message);`);
  lines.push(`const __props = shallowRef({});`);
  lines.push(`let __failed = false;`);
  lines.push(`const __Root = defineComponent({ name: 'OdLibraryPreview', errorCaptured(error) { __failed = true; __report('error', String(error)); return false; }, render() { const { $slots, ...props } = __props.value; const slots = {}; for (const [name, text] of Object.entries($slots ?? {})) slots[name] = () => String(text); return h(__Component, props, slots); } });`);
  lines.push(`const __app = createApp(__Root);`);
  lines.push(`__app.config.errorHandler = (error) => { __failed = true; __report('error', String(error)); };`);
  lines.push(`__app.config.warnHandler = () => {};`);
  host.plugins.forEach((plugin, index) => {
    const options = plugin.options === undefined ? '' : plugin.receivesMessages ? `({ ...${json(plugin.options)}, messages: __messages })` : `(${json(plugin.options)})`;
    lines.push(plugin.options === undefined ? `__app.use(__plugin${index});` : `__app.use(__plugin${index}${options});`);
  });
  if (hasSetup) lines.push(`if (typeof __setup === 'function') __setup(__app, { messages: __messages });`);
  lines.push(`__app.mount('#od-preview-root');`);
  lines.push(`const __update = (value) => { __failed = false; __props.value = JSON.parse(JSON.stringify(value)); queueMicrotask(() => setTimeout(() => { if (!__failed) __report('rendered'); }, 0)); };`);
  lines.push(`Object.defineProperty(globalThis, '__OD_COMPONENT_PREVIEW_UPDATE_PROPS__', { value: __update, writable: false, configurable: false });`);
  return lines.join('\n');
}
