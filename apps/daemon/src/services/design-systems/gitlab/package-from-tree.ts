// F14h §2.2 / H3 — `packageFromTree`: the frozen `DesignSystemPackage` of a
// design-system repository at one commit, read from the git object store (the
// F13e plumbing path: `ls-tree` + `cat-file`, never a checkout).
// `selectDesignSystemPackageFiles` (`design-systems/package-files.ts`, the
// same selector the agent pull allowlist uses) decides which paths are the
// package's source bundle; `manifest.json` names the identity and version;
// `tokens.css` is converted into the token registry by the legacy token
// migration (the same converter projects use). `createDesignSystemVersion`
// over the result is the digest every dependent's lock is verified against.

import { DESIGN_SYSTEM_VERSION_RE, type DesignSystemPackage, type DesignSystemSourceFile } from '@open-design/contracts';

import { ProjectHistoryError, type GitTool } from '../../project-history/git.js';
import { listTreeEntries, readBlob } from '../../project-history/read.js';
import type { RepoHandle } from '../../project-history/repo.js';
import { migrateLegacyDesignTokens } from '../../design-runtime/legacy-token-migration.js';
import { createDesignSystemVersion, DesignSystemVersionError } from '../../design-runtime/design-system-version.js';
import { selectDesignSystemPackageFiles } from '../../../design-systems/package-files.js';

const TEXT_RE = /\.(?:css|scss|sass|less|ts|tsx|js|jsx|mjs|cjs|vue|svelte|html?|json|md|txt|yaml|yml|svg|xml)$/iu;
const MAX_FILE_BYTES = 4 * 1024 * 1024;
const MAX_TOTAL_BYTES = 24 * 1024 * 1024;
const MAX_FILES = 256;

export class DesignSystemPackageError extends ProjectHistoryError {
  constructor(message: string, details?: Record<string, unknown>) {
    super('DS_PACKAGE_INVALID', 400, message, details);
    this.name = 'DesignSystemPackageError';
  }
}

export interface TreePackage {
  pkg: DesignSystemPackage;
  /** `manifest.json.version` as written in the tree. */
  version: string;
  /** Paths read from the tree, sorted. */
  files: string[];
}

function policy(severity: 'warning' | 'error') {
  return { unknownComponents: severity, unknownProps: severity, invalidVariants: severity, invalidSlots: severity, tokens: { undeclared: severity }, rawCss: { colors: severity, radius: severity, spacing: severity }, interactiveHtml: { customControlsWhenBoundComponentExists: severity } } as const;
}

const MiB = 1024 * 1024;

function mib(bytes: number): string {
  return `${(bytes / MiB).toFixed(1)} MiB`;
}

/**
 * Reads the package files (`selectDesignSystemPackageFiles` over the tree) from
 * `commit` and builds the package. Throws `DS_PACKAGE_INVALID` when
 * `manifest.json` is missing/unparseable or names no exact semver, when a
 * package file breaks the budget (the message names the path and its size —
 * the UI shows only the message), or when the package does not validate.
 *
 * F16: `opts.version` is the canonical version a version TAG names (`v3` →
 * `3.0.0`). A tag created directly in GitLab need not have bumped
 * `manifest.json.version`, so the package takes the tag's version; for tags the
 * in-product flow creates the two are equal and the digest is unchanged.
 */
export async function packageFromTree(git: GitTool, repo: RepoHandle, commit: string, opts: { designSystemId: string; name?: string; version?: string }): Promise<TreePackage> {
  const entries = await listTreeEntries(git, repo, commit);
  const blobs = [...entries.values()].filter((e) => e.type === 'blob' && (e.mode === '100644' || e.mode === '100755'));
  const blobPaths = new Set(blobs.map((e) => e.path));
  if (!blobPaths.has('manifest.json')) throw new DesignSystemPackageError('the design system has no manifest.json', { commit });
  const readText = async (p: string): Promise<string | undefined> => {
    if (!blobPaths.has(p) || entries.get(p)!.size > MAX_FILE_BYTES) return undefined;
    return (await readBlob(git, repo, commit, p)).buffer.toString('utf8');
  };
  let parsed: unknown;
  try {
    parsed = JSON.parse((await readText('manifest.json')) ?? '') as unknown;
  } catch {
    throw new DesignSystemPackageError('manifest.json is not valid JSON', { commit });
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new DesignSystemPackageError('manifest.json must be a JSON object', { commit });
  const manifest = parsed as Record<string, unknown>;
  const paths = await selectDesignSystemPackageFiles({ manifest, paths: blobPaths, readText });
  if (paths.length > MAX_FILES) throw new DesignSystemPackageError(`the design system has ${paths.length} package files, over its ${MAX_FILES}-file budget`, { count: paths.length });
  // Budgets are checked on the tree's recorded sizes before any blob is read.
  let total = 0;
  for (const p of paths) {
    const size = entries.get(p)!.size;
    if (size > MAX_FILE_BYTES) throw new DesignSystemPackageError(`the design system file ${p} is ${mib(size)}, over the 4 MiB per-file budget`, { path: p, size });
    total += size;
    if (total > MAX_TOTAL_BYTES) throw new DesignSystemPackageError(`the design system package reaches ${mib(total)} at ${p} (${mib(size)}), over its 24 MiB total budget`, { path: p, size, total });
  }
  const files: DesignSystemSourceFile[] = [];
  for (const p of paths) {
    const { buffer } = await readBlob(git, repo, commit, p);
    files.push(TEXT_RE.test(p) ? { path: p, encoding: 'utf8', content: buffer.toString('utf8') } : { path: p, encoding: 'base64', content: buffer.toString('base64') });
  }
  const manifestVersion = typeof manifest.version === 'string' ? manifest.version : '';
  const version = opts.version ?? manifestVersion;
  if (!DESIGN_SYSTEM_VERSION_RE.test(version)) throw new DesignSystemPackageError('manifest.json.version must be <major>.<minor>.<patch>', { version });
  const id = opts.designSystemId;
  const name = (opts.name ?? (typeof manifest.name === 'string' ? manifest.name : typeof manifest.displayName === 'string' ? manifest.displayName : id)).trim() || id;
  const tokensFile = files.find((f) => f.path === 'tokens.css');
  const tokens = tokensFile && tokensFile.encoding === 'utf8'
    ? migrateLegacyDesignTokens({ designSystemId: id, sourcePath: 'tokens.css', sourceText: tokensFile.content }).registry
    : { schemaVersion: 1 as const, id, tokens: [] };
  const pkg: DesignSystemPackage = {
    schemaVersion: 1,
    id,
    name,
    version,
    registry: { schemaVersion: 1, id, components: [] },
    codeIndex: { schemaVersion: 1, id, components: [] },
    bindings: { schemaVersion: 1, id, bindings: [] },
    tokens,
    patterns: { schemaVersion: 1, id, patterns: [] },
    constraints: { schemaVersion: 1, explore: policy('warning'), guided: policy('error'), strict: policy('error') },
    codeCompatibility: [],
    source: { schemaVersion: 1, files },
  };
  try {
    createDesignSystemVersion(pkg);
  } catch (err) {
    if (err instanceof DesignSystemVersionError) throw new DesignSystemPackageError('the design system package does not validate', { issues: err.diagnostics.map((d) => ({ code: d.code, message: d.message })) });
    throw err;
  }
  return { pkg, version, files: paths };
}
