// #65 — repair binary package files a design system's first Git tree damaged.
//
// The bootstrap commit of a `ds-<id>` repository used to write every file
// through a UTF-8 string, so fonts and images went into Git with every byte
// outside UTF-8 replaced by U+FFFD (`EF BF BD`); the repaired bootstrap
// (`bootstrap-files.ts`) writes bytes, but a repository created before it
// keeps the damaged blobs on its team version and in every `v*` tag, and the
// first catalogue refresh overwrote the daemon's own (correct) copy with them.
// Nothing in the product could write a binary back to an existing team
// repository; this is that path.
//
// Detection is the review's heuristic, narrowed to formats that are binary by
// definition (fonts, raster images, PDFs, archives, media): a blob that either decodes as UTF-8 without a single error (a real
// woff2 / PNG never does) or carries replacement characters.
//
// The original bytes come from (a) the daemon's catalogue copy when it still
// differs from the damaged blob (never refreshed), or (b) any local design
// system holding a same-path file whose UTF-8 round trip IS the damaged blob —
// which proves it is the file the copy was made from; a caller may name that
// design system when the match is ambiguous. A file with no source is listed
// for a manual upload and left untouched.
//
// Writing goes through the own-line editor (`applyEdit`: clone, commit on the
// requester's line, push) and then `publish.publish` — the same merge path
// every design-system change takes to the team version. The default branch is
// never pushed directly.

import { promises as fs } from 'node:fs';
import path from 'node:path';

import type { DesignSystemDamagedFile, DesignSystemDamagedFileReason, DesignSystemRepairCheckResponse, DesignSystemRepairResponse } from '@open-design/contracts';

import type { RunActor } from '../../../auth/principal.js';
import { isTextDesignSystemPullFile, readUserDesignSystemFileBytes } from '../../../design-systems/index.js';
import { isSafeId } from '../../../projects.js';
import type { CloneService } from '../../gitlab/clone.js';
import type { PublishContext, PublishService } from '../../gitlab/publish.js';
import { remoteTrackingRef } from '../../gitlab/refs.js';
import { ProjectHistoryError, type GitTool } from '../../project-history/git.js';
import { listTreeEntries, readBlob } from '../../project-history/read.js';
import { readHead, type RepoHandle } from '../../project-history/repo.js';
import type { DesignSystemGitLabRecord } from './layout.js';
import type { DesignSystemOwnLineSync } from './own-line-sync.js';

/** Blobs past this size are not scanned: the files this bug damaged are fonts and icons. */
const MAX_SCAN_BYTES = 16 * 1024 * 1024;

/**
 * Only formats that are binary by definition are judged. "Not a text
 * extension" is too wide: a repository also carries extensionless text
 * (`.gitattributes`, `LICENSE`) that decodes as UTF-8 because it is UTF-8.
 */
const BINARY_ASSET_EXT = new Set([
  '.woff', '.woff2', '.ttf', '.otf', '.eot',
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.avif', '.ico', '.bmp', '.tif', '.tiff',
  '.pdf', '.zip', '.mp3', '.mp4', '.wav', '.webm',
]);

export function isBinaryAssetPath(relPath: string): boolean {
  return !isTextDesignSystemPullFile(relPath) && BINARY_ASSET_EXT.has(path.extname(relPath).toLowerCase());
}

/** Is `bytes` valid UTF-8 end to end? (`TextDecoder` with `fatal` throws on the first invalid sequence.) */
function decodesAsUtf8(bytes: Buffer): boolean {
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    return true;
  } catch {
    return false;
  }
}

/**
 * Why a binary asset looks damaged, or null when it looks like real binary.
 * The bootstrap's string round trip can only ever produce valid UTF-8, so a
 * blob that decodes without a single error is this bug's signature; a blob
 * that does not decode cannot have come from it, whatever else it contains.
 * Detection only lists: what may be written back is decided by the round-trip
 * proof in `resolve`, never by this guess.
 */
export function damagedBinaryReason(relPath: string, bytes: Buffer): DesignSystemDamagedFileReason | null {
  if (!isBinaryAssetPath(relPath) || bytes.length === 0) return null;
  return decodesAsUtf8(bytes) ? 'decodes-as-utf8' : null;
}

/**
 * Is `candidate` the file the bootstrap damaged into `damagedBlob`? Only a
 * file whose UTF-8 round trip is exactly the blob proves it, so a stale or
 * unrelated copy can never overwrite a file of the team version.
 */
export function isOriginalOf(candidate: Buffer, damagedBlob: Buffer): boolean {
  return !candidate.equals(damagedBlob) && utf8RoundTrip(candidate).equals(damagedBlob);
}

/** The bytes the bootstrap would have written for `original`: its UTF-8 string round trip. */
export function utf8RoundTrip(original: Buffer): Buffer {
  return Buffer.from(original.toString('utf8'), 'utf8');
}

export interface DesignSystemRepairDeps {
  git: GitTool;
  clones: Pick<CloneService, 'fetchUserClone' | 'ensureUserClone'>;
  ownLineSync: DesignSystemOwnLineSync;
  publish: Pick<PublishService, 'preflight' | 'publish'>;
  /** The daemon's catalogue directory of this design system (where the refresh writes). */
  catalogueDir: (ds: DesignSystemGitLabRecord) => string;
  /** Root of the local user design systems, each a `<id>/` directory. */
  userDesignSystemsRoot: string;
  /** Realign the catalogue to the team version after the repair merged (forced). */
  refreshCatalogue: (actor: RunActor, ds: DesignSystemGitLabRecord) => Promise<unknown>;
  log?: (message: string) => void;
}

export interface DesignSystemRepairOptions {
  sourceDesignSystemId?: string;
  /**
   * May the requester read this other design system? Candidates it may not
   * read are never taken and never named in a report. Absent = every local
   * design system is a candidate (tests, single-user tooling).
   */
  canReadSource?: (designSystemId: string) => Promise<boolean>;
}

interface Scan {
  base: string;
  damaged: Array<{ path: string; size: number; reason: DesignSystemDamagedFileReason; blob: Buffer }>;
}

interface Resolved extends Omit<DesignSystemRepairCheckResponse, 'canRepair'> {
  sources: Map<string, Buffer>;
}

export class DesignSystemRepairError extends ProjectHistoryError {
  constructor(code: 'DS_NOTHING_TO_REPAIR' | 'DS_REPAIR_HAS_UNPUBLISHED_WORK' | 'DS_PACKAGE_INVALID' | 'WORKSPACE_ACCESS_DENIED', status: number, message: string, details?: Record<string, unknown>) {
    super(code, status, message, details);
    this.name = 'DesignSystemRepairError';
  }
}

export function createDesignSystemRepairService(deps: DesignSystemRepairDeps) {
  const log = deps.log ?? ((m: string) => console.warn(m));

  async function teamHead(repo: RepoHandle, ds: DesignSystemGitLabRecord): Promise<string> {
    const head = await readHead(deps.git, { ...repo, ref: remoteTrackingRef(ds.metadata.gitlab.defaultBranch) });
    if (!head) throw new DesignSystemRepairError('DS_NOTHING_TO_REPAIR', 409, 'this design system has no team version yet');
    return head;
  }

  /** Scans the team version in the requester's (freshly fetched) clone. */
  async function scan(actor: RunActor, ds: DesignSystemGitLabRecord): Promise<Scan> {
    await deps.clones.fetchUserClone(actor, ds, { force: true });
    const { repo } = await deps.clones.ensureUserClone(actor, ds);
    const base = await teamHead(repo, ds);
    const entries = await listTreeEntries(deps.git, repo, base);
    const damaged: Scan['damaged'] = [];
    for (const [name, entry] of entries) {
      if (entry.type !== 'blob' || !['100644', '100755'].includes(entry.mode)) continue;
      if (!isBinaryAssetPath(name) || entry.size > MAX_SCAN_BYTES) continue;
      const { buffer } = await readBlob(deps.git, repo, base, name);
      const reason = damagedBinaryReason(name, buffer);
      if (reason) damaged.push({ path: name, size: buffer.length, reason, blob: buffer });
    }
    return { base, damaged };
  }

  async function fileBytesIn(dir: string, rel: string): Promise<Buffer | null> {
    const parts = rel.split('/');
    if (parts.some((part) => !part || part === '.' || part === '..')) return null;
    try {
      const st = await fs.lstat(path.join(dir, ...parts));
      if (!st.isFile()) return null;
      return await fs.readFile(path.join(dir, ...parts));
    } catch {
      return null;
    }
  }

  async function localDesignSystemIds(): Promise<string[]> {
    try {
      const entries = await fs.readdir(deps.userDesignSystemsRoot, { withFileTypes: true });
      return entries.filter((e) => e.isDirectory() && isSafeId(e.name)).map((e) => e.name);
    } catch {
      return [];
    }
  }

  /**
   * Where each damaged file's original bytes are. Every source — the
   * catalogue copy or another design system — must pass the same proof
   * (`isOriginalOf`): its UTF-8 round trip IS the damaged blob. A catalogue
   * that drifted from the team version, a same-name file of an unrelated
   * design system, or a healthy file the heuristic misjudged therefore never
   * yields bytes to write. Other design systems the requester may not read
   * are skipped and never named; a named one they may not read is refused.
   */
  async function resolve(ds: DesignSystemGitLabRecord, found: Scan, options: DesignSystemRepairOptions): Promise<Resolved> {
    const sources = new Map<string, Buffer>();
    const rows: DesignSystemDamagedFile[] = [];
    const named = options.sourceDesignSystemId?.replace(/^user:/, '');
    if (named !== undefined && !isSafeId(named)) throw new DesignSystemRepairError('DS_PACKAGE_INVALID', 400, 'invalid source design system id');
    const readable = new Map<string, Promise<boolean>>();
    const mayRead = (id: string): Promise<boolean> => {
      if (!options.canReadSource) return Promise.resolve(true);
      if (!readable.has(id)) readable.set(id, options.canReadSource(id).catch(() => false));
      return readable.get(id)!;
    };
    if (named && named !== ds.designSystemId && !(await mayRead(named))) {
      throw new DesignSystemRepairError('WORKSPACE_ACCESS_DENIED', 403, 'you cannot read the design system named as the source');
    }
    const others = [...(named && named !== ds.designSystemId ? [named] : []), ...(await localDesignSystemIds()).filter((id) => id !== ds.designSystemId && id !== named)];
    const catalogue = deps.catalogueDir(ds);
    for (const file of found.damaged) {
      let source: DesignSystemDamagedFile['source'] = null;
      const own = await fileBytesIn(catalogue, file.path);
      if (own && isOriginalOf(own, file.blob)) {
        source = { kind: 'catalogue', designSystemId: ds.designSystemId, size: own.length };
        sources.set(file.path, own);
      } else {
        for (const id of others) {
          const detail = await readUserDesignSystemFileBytes(deps.userDesignSystemsRoot, `user:${id}`, file.path).catch(() => null);
          const candidate = detail?.bytes ?? null;
          if (!candidate || !isOriginalOf(candidate, file.blob)) continue;
          if (!(await mayRead(id))) continue;
          source = { kind: 'design-system', designSystemId: id, size: candidate.length };
          sources.set(file.path, candidate);
          break;
        }
      }
      rows.push({ path: file.path, size: file.size, reason: file.reason, source });
    }
    return {
      designSystemId: ds.designSystemId,
      base: found.base,
      damaged: rows,
      repairable: rows.filter((row) => row.source).map((row) => row.path),
      manual: rows.filter((row) => !row.source).map((row) => row.path),
      sources,
    };
  }

  async function check(actor: RunActor, ds: DesignSystemGitLabRecord, options: DesignSystemRepairOptions = {}): Promise<Omit<DesignSystemRepairCheckResponse, 'canRepair'>> {
    const { sources: _sources, ...out } = await resolve(ds, await scan(actor, ds), options);
    return out;
  }

  async function repair(actor: RunActor, ds: DesignSystemGitLabRecord, ctx: PublishContext, options: DesignSystemRepairOptions = {}): Promise<Omit<DesignSystemRepairResponse, 'canRepair'>> {
    const resolved = await resolve(ds, await scan(actor, ds), options);
    const { sources, ...report } = resolved;
    if (report.damaged.length === 0) throw new DesignSystemRepairError('DS_NOTHING_TO_REPAIR', 409, 'the team version of this design system has no damaged binary file');
    if (report.repairable.length === 0) throw new DesignSystemRepairError('DS_NOTHING_TO_REPAIR', 409, 'none of the damaged files has a known original; upload them by hand', { manual: report.manual });
    // The repair is published as the requester's whole line. A line that
    // already carries work of theirs (an edit, or a review still open) would
    // ship that work under the repair's title, so it is refused up front.
    const before = await deps.publish.preflight(actor, ds, ctx);
    if (before.aheadOfTeam > 0) {
      throw new DesignSystemRepairError('DS_REPAIR_HAS_UNPUBLISHED_WORK', 409, 'your copy of this design system has changes that are not in the team version yet; publish or discard them, then repair', { ahead: before.aheadOfTeam, ...(before.review ? { review: before.review.iid } : {}) });
    }
    const outcome = await deps.ownLineSync.applyEdit(actor, ds, {
      title: `Repair ${report.repairable.length} binary file${report.repairable.length === 1 ? '' : 's'}`,
      plan: async () => report.repairable.map((rel) => ({ path: rel, op: 'write' as const, content: sources.get(rel)! })),
    });
    const repaired = [...outcome.files.entries()].filter(([, bytes]) => bytes !== null).map(([rel]) => rel);
    // The line was clean before the edit, so what it now carries ahead of the team is the repair.
    const pre = await deps.publish.preflight(actor, ds, ctx);
    const publish = pre.aheadOfTeam === 0
      ? { kind: 'nothing_to_publish' as const }
      : await deps.publish.publish(actor, ds, ctx, { title: 'Repair damaged binary files', note: `Writes the original bytes of ${repaired.join(', ')} back; the first team version held them damaged.`, expectedOwnHead: pre.ownHead });
    let catalogueRefreshed = false;
    if (publish.kind === 'merged') {
      try {
        await deps.refreshCatalogue(actor, ds);
        catalogueRefreshed = true;
      } catch (err) {
        log(`[ds-gitlab] ${ds.designSystemId}: catalogue refresh after repair failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    return { ...report, repaired, publish, catalogueRefreshed };
  }

  return { check, repair };
}

export type DesignSystemRepairService = ReturnType<typeof createDesignSystemRepairService>;
