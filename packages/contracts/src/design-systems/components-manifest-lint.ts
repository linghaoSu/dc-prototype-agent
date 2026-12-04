/**
 * Lint for the hand-refined layer of `components.manifest.json` — the part a
 * design-system owner maintains by hand in the design system's own repository
 * and ships with each `v*` tag: `libs[]` and the `components[].lib` references
 * into it. Pure; `od tools design-systems lint` runs it in the design system's
 * own repository, so a broken reference is caught where it is written rather
 * than where a page badge shows an id instead of a name.
 */

import { COMPONENT_MANIFEST_IMPLEMENTATIONS, type ComponentManifestLib, type ComponentsManifest } from './components-manifest.js';

export type ComponentsManifestLintCode =
  | 'manifest-invalid'
  | 'lib-id-missing'
  | 'lib-id-invalid'
  | 'lib-id-duplicate'
  | 'lib-name-missing'
  | 'lib-gitlab-invalid'
  | 'lib-docs-invalid'
  | 'lib-llms-invalid'
  | 'component-lib-missing'
  | 'component-lib-unset'
  | 'lib-unused'
  | 'lib-exports-invalid'
  | 'sketch-source-invalid'
  | 'sketch-source-sha256-invalid'
  | 'sketch-source-mismatch'
  | 'component-sketch-invalid'
  | 'component-symbol-missing'
  | 'component-symbol-duplicate'
  | 'component-sketch-family-duplicate'
  | 'component-sketch-family-missing'
  | 'component-implementation-invalid'
  | 'component-implementation-unresolved'
  | 'sketch-ignored-family-invalid'
  | 'sketch-ignored-family-conflict'
  | 'sketch-ignored-family-missing';

export interface ComponentsManifestLintFinding {
  severity: 'error' | 'warning';
  code: ComponentsManifestLintCode;
  /** JSON-pointer-like location, e.g. `libs[1].gitlab` or `components[7].lib`. */
  path: string;
  message: string;
}

export interface ComponentsManifestLintReport {
  ok: boolean;
  errors: number;
  warnings: number;
  findings: ComponentsManifestLintFinding[];
  /** Declared lib ids, after normalization. */
  libs: string[];
  /** Where components came from and how they are implemented (counts only). */
  provenance: ComponentsManifestProvenanceSummary;
}

export interface ComponentsManifestProvenanceSummary {
  /** `source.sketch` is recorded (valid or not). */
  sketchSource: { label: string; sha256: string } | null;
  components: number;
  /** Components with at least one Sketch symbol id. */
  linkedToSketch: number;
  symbolIds: number;
  implementation: { daoStyle: number; designOnly: number; unset: number };
  /** Only when an extraction was supplied: recorded symbol ids it does not contain. */
  missingSymbolIds?: number;
}

/** The part of an `od-sketch-extract/v1` extraction the lint checks against. */
export interface ComponentsManifestLintSketchExtract {
  sha256?: string;
  /** Every symbol id the extraction contains. */
  symbolIds: Iterable<string>;
  /** Every symbol name the extraction contains (for `sketch.families`); omit to skip that check. */
  symbolNames?: Iterable<string>;
}

export interface ComponentsManifestLintOptions {
  /** When given, every recorded `components[].sketch.symbolIds` entry must be one of its symbols. */
  sketchExtract?: ComponentsManifestLintSketchExtract;
  /**
   * Strict mode (`od tools design-systems lint --strict`): an unknown symbol id,
   * a symbol id on two components, an unresolved `dao-style` reference and a
   * malformed `source.sketch.sha256` are errors instead of warnings.
   * `design-only` components stay valid either way.
   */
  strict?: boolean;
}

const LIB_ID = /^[a-z0-9][a-z0-9._-]*$/i;
const SHA256 = /^[0-9a-f]{64}$/;
const ISO_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/;
const REPO_PATH = /^[A-Za-z0-9_.][A-Za-z0-9_.-]*(\/[A-Za-z0-9_.][A-Za-z0-9_.-]*)+$/;

/** An absolute http(s) URL — the only kind of `docs`/`llms` value a link may ever be built from. */
export function isComponentManifestHttpUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === 'http:' || url.protocol === 'https:';
  } catch {
    return false;
  }
}

/** A GitLab reference the daemon can resolve: an http(s) URL or `group[/subgroup]/project`. */
export function isComponentManifestGitLabReference(value: string): boolean {
  const trimmed = value.trim();
  return isComponentManifestHttpUrl(trimmed) || REPO_PATH.test(trimmed.replace(/\.git$/u, ''));
}

export function lintComponentsManifest(input: unknown, options: ComponentsManifestLintOptions = {}): ComponentsManifestLintReport {
  const findings: ComponentsManifestLintFinding[] = [];
  const error = (code: ComponentsManifestLintCode, path: string, message: string) => findings.push({ severity: 'error', code, path, message });
  const warning = (code: ComponentsManifestLintCode, path: string, message: string) => findings.push({ severity: 'warning', code, path, message });
  const provenance: ComponentsManifestProvenanceSummary = {
    sketchSource: null,
    components: 0,
    linkedToSketch: 0,
    symbolIds: 0,
    implementation: { daoStyle: 0, designOnly: 0, unset: 0 },
  };
  const done = (libs: string[]): ComponentsManifestLintReport => ({
    ok: findings.every((finding) => finding.severity !== 'error'),
    errors: findings.filter((finding) => finding.severity === 'error').length,
    warnings: findings.filter((finding) => finding.severity === 'warning').length,
    findings,
    libs,
    provenance,
  });

  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    error('manifest-invalid', '', 'components.manifest.json must be a JSON object');
    return done([]);
  }
  const manifest = input as Partial<ComponentsManifest> & { libs?: unknown; components?: unknown };
  if (typeof manifest.brandId !== 'string' || manifest.brandId.trim().length === 0) {
    error('manifest-invalid', 'brandId', 'brandId is required');
  }

  const libIds: string[] = [];
  /** Each valid id's index in `libs[]` as written, so findings point at the owner's entry. */
  const libIndex = new Map<string, number>();
  /** Declared `exports` per valid lib id; absent when the lib declares none. */
  const libExports = new Map<string, Set<string>>();
  if (manifest.libs !== undefined) {
    if (!Array.isArray(manifest.libs)) {
      error('manifest-invalid', 'libs', 'libs must be an array of { id, name, gitlab?, docs? }');
    } else {
      manifest.libs.forEach((raw, index) => {
        const at = `libs[${index}]`;
        const lib = (raw && typeof raw === 'object' ? raw : {}) as ComponentManifestLib;
        const id = typeof lib.id === 'string' ? lib.id.trim() : '';
        if (!id) {
          error('lib-id-missing', `${at}.id`, 'each lib needs an id (what components[].lib points at)');
        } else if (!LIB_ID.test(id)) {
          error('lib-id-invalid', `${at}.id`, `lib id "${id}" may only contain letters, digits, ".", "_" and "-" (it is the first half of data-od-component)`);
        } else if (libIds.includes(id)) {
          error('lib-id-duplicate', `${at}.id`, `lib id "${id}" is declared more than once`);
        } else {
          libIds.push(id);
          libIndex.set(id, index);
        }
        const name = typeof lib.name === 'string' && lib.name.trim() ? lib.name.trim() : typeof lib.displayName === 'string' && lib.displayName.trim() ? lib.displayName.trim() : '';
        if (!name) warning('lib-name-missing', `${at}.name`, `lib "${id || index}" has no name; designers will see the id`);
        if (lib.gitlab !== undefined && lib.gitlab !== null) {
          if (typeof lib.gitlab !== 'string' || !isComponentManifestGitLabReference(lib.gitlab)) {
            error('lib-gitlab-invalid', `${at}.gitlab`, `gitlab must be a GitLab URL or "group/project" (got ${JSON.stringify(lib.gitlab)})`);
          }
        }
        for (const key of ['docs', 'docsUrl'] as const) {
          const value = lib[key];
          if (value === undefined || value === null) continue;
          if (typeof value !== 'string' || !isComponentManifestHttpUrl(value.trim())) {
            error('lib-docs-invalid', `${at}.${key}`, `${key} must be an http(s) URL (got ${JSON.stringify(value)})`);
          }
        }
        if (lib.llms !== undefined && lib.llms !== null && (typeof lib.llms !== 'string' || !isComponentManifestHttpUrl(lib.llms.trim()))) {
          error('lib-llms-invalid', `${at}.llms`, `llms must be an http(s) URL of the docs site's llms.txt (got ${JSON.stringify(lib.llms)})`);
        }
        if (lib.exports !== undefined && lib.exports !== null) {
          if (!Array.isArray(lib.exports) || lib.exports.some((entry) => typeof entry !== 'string' || !entry.trim())) {
            warning('lib-exports-invalid', `${at}.exports`, 'exports must be an array of non-empty export names');
          } else if (id && libIndex.get(id) === index) {
            libExports.set(id, new Set(lib.exports.map((entry) => entry.trim())));
          }
        }
      });
    }
  }

  /** Provenance findings that `strict` turns into errors. */
  const strictable = options.strict ? error : warning;
  lintSketchSource((manifest as { source?: unknown }).source, options.sketchExtract, provenance, warning, strictable);

  const declaresLibs = libIds.length > 0;
  const used = new Set<string>();
  const extractIds = options.sketchExtract ? new Set(options.sketchExtract.symbolIds) : null;
  if (extractIds) provenance.missingSymbolIds = 0;
  /** symbol id → index of the first component that claims it. */
  const symbolOwner = new Map<string, number>();
  /** family → index of the first component that declares it. */
  const familyOwner = new Map<string, number>();
  const extractFamilies = options.sketchExtract?.symbolNames ? sketchFamilyPrefixes(options.sketchExtract.symbolNames) : null;
  if (manifest.components !== undefined) {
    if (!Array.isArray(manifest.components)) {
      error('manifest-invalid', 'components', 'components must be an array');
    } else {
      provenance.components = manifest.components.length;
      manifest.components.forEach((raw, index) => {
        const component = (raw && typeof raw === 'object' ? raw : {}) as {
          name?: unknown; lib?: unknown; tag?: unknown; export?: unknown; sketch?: unknown; implementation?: unknown;
        };
        const at = `components[${index}]`;
        const label = typeof component.name === 'string' && component.name ? component.name : `#${index}`;
        const lib = typeof component.lib === 'string' ? component.lib.trim() : '';

        // Provenance: which Sketch symbols the component came from.
        if (component.sketch !== undefined && component.sketch !== null) {
          const sketch = component.sketch as { symbolIds?: unknown; families?: unknown };
          const badFamilies = sketch.families !== undefined && (!Array.isArray(sketch.families) || sketch.families.some((family) => typeof family !== 'string' || !family.trim()));
          if (typeof sketch !== 'object' || !Array.isArray(sketch.symbolIds) || sketch.symbolIds.some((id) => typeof id !== 'string' || !id.trim()) || badFamilies) {
            warning('component-sketch-invalid', `${at}.sketch`, `component "${label}": sketch must be { symbolIds: string[], families?: string[] } (Sketch symbol ids and name prefixes)`);
          } else {
            ((sketch.families ?? []) as string[]).forEach((raw, familyIndex) => {
              const family = normalizeSketchFamilyPrefix(raw);
              const owner = familyOwner.get(family);
              if (owner === undefined) familyOwner.set(family, index);
              else if (owner !== index) warning('component-sketch-family-duplicate', `${at}.sketch.families[${familyIndex}]`, `Sketch family "${family}" is declared by components[${owner}] and by "${label}"; link-sketch will not link it`);
              if (extractFamilies && !extractFamilies.has(family)) warning('component-sketch-family-missing', `${at}.sketch.families[${familyIndex}]`, `component "${label}" follows Sketch family "${family}", which has no symbol in the supplied extraction`);
            });
            const ids = sketch.symbolIds as string[];
            if (ids.length > 0) provenance.linkedToSketch += 1;
            provenance.symbolIds += ids.length;
            ids.forEach((id, idIndex) => {
              const owner = symbolOwner.get(id);
              if (owner === undefined) symbolOwner.set(id, index);
              else strictable('component-symbol-duplicate', `${at}.sketch.symbolIds[${idIndex}]`, owner === index
                ? `component "${label}" lists Sketch symbol ${id} twice`
                : `Sketch symbol ${id} is linked to components[${owner}] and to "${label}"; a symbol belongs to one component`);
              if (extractIds && !extractIds.has(id)) {
                provenance.missingSymbolIds = (provenance.missingSymbolIds ?? 0) + 1;
                strictable('component-symbol-missing', `${at}.sketch.symbolIds[${idIndex}]`, `component "${label}" is linked to Sketch symbol ${id}, which the supplied extraction does not contain (removed from Sketch, or a different file)`);
              }
            });
          }
        }

        // Implementation: a library export, or design-only (allowed, counted).
        const implementation = component.implementation;
        if (implementation === undefined || implementation === null) {
          provenance.implementation.unset += 1;
        } else if (typeof implementation !== 'string' || !(COMPONENT_MANIFEST_IMPLEMENTATIONS as readonly string[]).includes(implementation)) {
          provenance.implementation.unset += 1;
          warning('component-implementation-invalid', `${at}.implementation`, `component "${label}": implementation must be ${COMPONENT_MANIFEST_IMPLEMENTATIONS.map((value) => `"${value}"`).join(' or ')} (got ${JSON.stringify(implementation)})`);
        } else if (implementation === 'design-only') {
          provenance.implementation.designOnly += 1;
        } else {
          provenance.implementation.daoStyle += 1;
          const exportName = typeof component.export === 'string' && component.export.trim()
            ? component.export.trim()
            : typeof component.tag === 'string' ? component.tag.trim() : '';
          const unresolved = (why: string) => strictable('component-implementation-unresolved', `${at}.implementation`, `component "${label}" is dao-style but ${why}`);
          if (!lib) unresolved('names no lib');
          else if (!libIds.includes(lib)) unresolved(`its lib "${lib}" is not declared in libs[]`);
          else if (!exportName) unresolved('has neither export nor tag');
          else if (libExports.has(lib) && !libExports.get(lib)!.has(exportName)) unresolved(`lib "${lib}" does not list "${exportName}" in its exports`);
        }

        if (!lib) {
          if (declaresLibs && implementation !== 'design-only') warning('component-lib-unset', `${at}.lib`, `component "${label}" names no lib; it will be referenced as "${manifest.brandId ?? '<brandId>'}/${label}" instead of one of the declared libs`);
          return;
        }
        used.add(lib);
        if (declaresLibs && !libIds.includes(lib)) {
          error('component-lib-missing', `${at}.lib`, `component "${label}" points at lib "${lib}", which libs[] does not declare`);
        }
      });
    }
  }
  lintSketchIgnoredFamilies((manifest as { sketchIgnoredFamilies?: unknown }).sketchIgnoredFamilies, familyOwner, extractFamilies, warning);
  for (const id of libIds) {
    if (!used.has(id)) warning('lib-unused', `libs[${libIndex.get(id)}]`, `lib "${id}" is declared but no component points at it`);
  }
  return done(libIds);
}

function lintSketchSource(
  source: unknown,
  extract: ComponentsManifestLintSketchExtract | undefined,
  provenance: ComponentsManifestProvenanceSummary,
  warning: (code: ComponentsManifestLintCode, path: string, message: string) => void,
  strictable: (code: ComponentsManifestLintCode, path: string, message: string) => void,
): void {
  if (!source || typeof source !== 'object') return;
  const raw = (source as { sketch?: unknown }).sketch;
  if (raw === undefined || raw === null) return;
  const at = 'source.sketch';
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    warning('sketch-source-invalid', at, 'source.sketch must be { kind: "sketch", label, sha256, bytes, extractorVersion, extractedAt? }');
    return;
  }
  const sketch = raw as Record<string, unknown>;
  const label = typeof sketch.label === 'string' ? sketch.label.trim() : '';
  const sha256 = typeof sketch.sha256 === 'string' ? sketch.sha256 : '';
  provenance.sketchSource = { label, sha256 };
  if (sketch.kind !== 'sketch') warning('sketch-source-invalid', `${at}.kind`, `source.sketch.kind must be "sketch" (got ${JSON.stringify(sketch.kind)})`);
  if (!label) warning('sketch-source-invalid', `${at}.label`, 'source.sketch.label is required (the version label, e.g. dce6-20261112)');
  else if (/[\\/]/.test(label)) warning('sketch-source-invalid', `${at}.label`, `source.sketch.label must be a label, not a path (got ${JSON.stringify(label)})`);
  if (!SHA256.test(sha256)) strictable('sketch-source-sha256-invalid', `${at}.sha256`, `source.sketch.sha256 must be 64 lowercase hex characters (got ${JSON.stringify(sketch.sha256)})`);
  if (typeof sketch.bytes !== 'number' || !Number.isSafeInteger(sketch.bytes) || sketch.bytes < 0) warning('sketch-source-invalid', `${at}.bytes`, `source.sketch.bytes must be the file size in bytes (got ${JSON.stringify(sketch.bytes)})`);
  if (typeof sketch.extractorVersion !== 'string' || !sketch.extractorVersion.trim()) warning('sketch-source-invalid', `${at}.extractorVersion`, 'source.sketch.extractorVersion is required (the extraction\'s generator.version)');
  if (sketch.extractedAt !== undefined && (typeof sketch.extractedAt !== 'string' || !ISO_TIMESTAMP.test(sketch.extractedAt))) warning('sketch-source-invalid', `${at}.extractedAt`, `source.sketch.extractedAt must be an ISO timestamp (got ${JSON.stringify(sketch.extractedAt)})`);
  for (const key of Object.keys(sketch)) {
    if (/path|file|dir/i.test(key)) warning('sketch-source-invalid', `${at}.${key}`, `source.sketch records no paths; the file is identified by label, sha256 and bytes only`);
  }
  if (extract?.sha256 && SHA256.test(sha256) && extract.sha256 !== sha256) {
    warning('sketch-source-mismatch', `${at}.sha256`, `the supplied extraction is of a different Sketch file (${extract.sha256.slice(0, 12)}…) than the one the manifest was linked against (${sha256.slice(0, 12)}…)`);
  }
}

function lintSketchIgnoredFamilies(
  raw: unknown,
  familyOwner: Map<string, number>,
  extractFamilies: Set<string> | null,
  warning: (code: ComponentsManifestLintCode, path: string, message: string) => void,
): void {
  if (raw === undefined || raw === null) return;
  if (!Array.isArray(raw)) {
    warning('sketch-ignored-family-invalid', 'sketchIgnoredFamilies', 'sketchIgnoredFamilies must be an array of { family, reason }');
    return;
  }
  const seen = new Set<string>();
  raw.forEach((entry, index) => {
    const at = `sketchIgnoredFamilies[${index}]`;
    const record = entry && typeof entry === 'object' && !Array.isArray(entry) ? entry as { family?: unknown; reason?: unknown } : null;
    if (!record || typeof record.family !== 'string' || !record.family.trim() || typeof record.reason !== 'string' || !record.reason.trim()) {
      warning('sketch-ignored-family-invalid', at, 'an ignored Sketch family is { family: "<name prefix>", reason: "<why it is not a component>" }');
      return;
    }
    const family = normalizeSketchFamilyPrefix(record.family);
    if (seen.has(family)) warning('sketch-ignored-family-invalid', `${at}.family`, `Sketch family "${family}" is ignored twice`);
    seen.add(family);
    const owner = familyOwner.get(family);
    if (owner !== undefined) warning('sketch-ignored-family-conflict', `${at}.family`, `Sketch family "${family}" is ignored but components[${owner}] declares it; the component wins`);
    if (extractFamilies && !extractFamilies.has(family)) warning('sketch-ignored-family-missing', `${at}.family`, `ignored Sketch family "${family}" has no symbol in the supplied extraction; remove it`);
  });
}

/** Valid `sketchIgnoredFamilies[].family` prefixes of a manifest, normalised and deduplicated. */
export function sketchIgnoredFamilyPrefixes(manifest: unknown): string[] {
  const raw = manifest && typeof manifest === 'object' ? (manifest as { sketchIgnoredFamilies?: unknown }).sketchIgnoredFamilies : undefined;
  if (!Array.isArray(raw)) return [];
  const out = new Set<string>();
  for (const entry of raw) {
    const family = entry && typeof entry === 'object' ? (entry as { family?: unknown }).family : undefined;
    if (typeof family === 'string' && family.trim()) out.add(normalizeSketchFamilyPrefix(family));
  }
  return [...out].sort();
}

/** Whether a Sketch symbol name lies under a family prefix (`Button / 01_Big / x` under `Button` or `Button / 01_Big`). */
export function isUnderSketchFamily(name: string, family: string): boolean {
  const joined = normalizeSketchFamilyPrefix(name);
  return joined === family || joined.startsWith(`${family} / `);
}

/** `Form Elements/Radio ` → `Form Elements / Radio` (the form `link-sketch` writes). */
export function normalizeSketchFamilyPrefix(family: string): string {
  return family.split('/').map((segment) => segment.trim()).join(' / ');
}

/** Every name prefix (1..n segments) of the given Sketch symbol names. */
function sketchFamilyPrefixes(names: Iterable<string>): Set<string> {
  const prefixes = new Set<string>();
  for (const name of names) {
    const segments = name.split('/').map((segment) => segment.trim());
    for (let length = 1; length <= segments.length; length += 1) prefixes.add(segments.slice(0, length).join(' / '));
  }
  return prefixes;
}
