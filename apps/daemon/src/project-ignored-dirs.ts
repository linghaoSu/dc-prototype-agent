import path from 'node:path';

// Directory names that should not be listed or watched for folder-backed
// projects. These are generated, installed, or cache trees that add file
// descriptor pressure without adding useful design context.
export const IGNORED_PROJECT_DIR_NAMES = new Set([
  '.git',
  'od-flow',
  // H4: requirement-spec draft and outdated cache (daemon reserved, transient).
  'od-spec',
  'node_modules',
  'vendor',
  '.od',
  'debug',
  'dist',
  'build',
  '.build',
  'deriveddata',
  'target',
  '.next',
  '.nuxt',
  '.turbo',
  '.cache',
  '.output',
  'out',
  'coverage',
  '.gradle',
  '.swiftpm',
  '.tmp',
  '.venv',
  'venv',
  '__pycache__',
  '.mypy_cache',
  '.pytest_cache',
  '.tox',
  '.ruff_cache',
].map((name) => name.toLowerCase()));

/**
 * #70: names hidden and left out of version history only in an IMPORTED folder,
 * where they are the user's real third-party trees. In a managed or GitLab
 * project the agent writes the deliverable itself, and `vendor/<lib>/` is where
 * it puts the libraries the pages load — hiding it lost those files from the
 * own line, the team version and GitLab Pages without a word.
 */
export const IMPORTED_ONLY_IGNORED_DIR_NAMES = new Set(['vendor']);

/** {@link IGNORED_PROJECT_DIR_NAMES} minus the imported-only names: build output, installs and caches. */
export const MANAGED_IGNORED_PROJECT_DIR_NAMES = new Set(
  [...IGNORED_PROJECT_DIR_NAMES].filter((name) => !IMPORTED_ONLY_IGNORED_DIR_NAMES.has(name)),
);

/** Which ignore list a project follows: an imported folder (`metadata.baseDir`) keeps the full one. */
export type IgnoredDirScope = 'managed' | 'imported';

export function ignoredDirScopeFor(metadata?: { baseDir?: unknown } | null): IgnoredDirScope {
  const baseDir = metadata?.baseDir;
  return typeof baseDir === 'string' && baseDir.length > 0 && path.isAbsolute(path.normalize(baseDir)) ? 'imported' : 'managed';
}

/**
 * True for a directory name the file list, watchers and version history skip.
 * Callers that do not know the project keep the strict imported-folder list.
 */
export function isIgnoredProjectDirName(name: unknown, scope: IgnoredDirScope = 'imported'): boolean {
  const normalized = String(name).toLowerCase();
  const names = scope === 'managed' ? MANAGED_IGNORED_PROJECT_DIR_NAMES : IGNORED_PROJECT_DIR_NAMES;
  return (
    names.has(normalized) ||
    normalized.startsWith('deriveddata-')
  );
}

/**
 * Prefix of staging files the daemon writes beside a target and renames into
 * place (sidecar metadata patches). Hidden, so file listings skip them, and
 * the project watcher ignores them so they never surface as project events.
 */
export const DAEMON_STAGING_FILE_PREFIX = '.od-tmp-';

/**
 * Path segments the daemon owns inside a project (version history, live
 * artifacts, flow and spec caches): no file API, and no daemon-issued CLI,
 * may read or write under them.
 */
export const RESERVED_PROJECT_FILE_SEGMENTS = new Set(['.file-versions', '.live-artifacts', '.git', '.od-clone.json', 'od-flow', 'od-spec']);

/** True when a project-relative path enters a daemon-owned or ignored directory. */
export function isDaemonReservedProjectPath(relativePath: string, scope: IgnoredDirScope = 'imported'): boolean {
  const parts = relativePath.replace(/\\/g, '/').split('/').filter(Boolean);
  return parts.some((part) => RESERVED_PROJECT_FILE_SEGMENTS.has(part))
    || (parts.length > 0 && isIgnoredProjectDirName(parts[0], scope));
}
