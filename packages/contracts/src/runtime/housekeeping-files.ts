// "Housekeeping" project files: files that exist in a project's work tree but
// are not something a person opens to look at — agent instruction files,
// dot-directories, vendored libraries (including a vendored design-system
// package and its preview pages), daemon-owned snapshot/cache trees and
// per-file sidecar metadata. An agent writing one of them must never open a
// workspace tab for it.
//
// One definition, shared by the web auto-open rule and anything else that
// needs to tell deliverables from upkeep. It does not decide what is listed or
// versioned — `project-ignored-dirs.ts` in the daemon owns that.

/** Instruction files agent CLIs read or write in the work tree (compared case-insensitively). */
export const AGENT_INSTRUCTION_FILE_NAMES: ReadonlySet<string> = new Set([
  'agents.md',
  'claude.md',
  'gemini.md',
]);

/**
 * Directory names whose whole subtree is upkeep, at any depth: vendored
 * libraries and design-system packages, installs, and the daemon's Flow,
 * requirement-spec and document-snapshot trees.
 */
export const HOUSEKEEPING_DIR_NAMES: ReadonlySet<string> = new Set([
  'vendor',
  'node_modules',
  'od-flow',
  'od-spec',
  'od-snapshots',
]);

/** Per-file sidecar metadata the daemon writes beside an artifact. */
const SIDECAR_SUFFIX = '.artifact.json';

/** True for a project-relative path that is housekeeping, not a deliverable. */
export function isHousekeepingProjectFile(rawPath: string | null | undefined): boolean {
  if (typeof rawPath !== 'string') return false;
  const normalized = rawPath.replace(/\\/g, '/').replace(/^\.\/+/, '');
  const segments = normalized.split('/').filter(Boolean);
  if (segments.length === 0) return false;
  for (const segment of segments) {
    if (segment.startsWith('.')) return true;
    if (HOUSEKEEPING_DIR_NAMES.has(segment.toLowerCase())) return true;
  }
  const base = segments[segments.length - 1]!.toLowerCase();
  if (AGENT_INSTRUCTION_FILE_NAMES.has(base)) return true;
  return base.endsWith(SIDECAR_SUFFIX);
}
