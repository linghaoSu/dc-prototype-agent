import {
  decodeRequirementsVersionFile,
  requirementTitleFromDraft,
  requirementsContentSha,
  type RequirementsStatusResponse,
} from '@open-design/contracts';
import { load } from 'cheerio';
import { mimeFor } from '../projects.js';
import type { ProjectHistoryService } from './project-history/index.js';
import type { RequirementsDocContext } from './requirements-doc/index.js';
import { MAX_PROTOTYPE_DEPENDENCY_BYTES, prototypeResources, resolvePrototypeResource } from './prototype-dependencies.js';

export interface PublicWorkbenchSnapshot {
  version: number;
  title: string;
  markdown: string;
  pages: string[];
  files: Array<{ name: string; mime: string; bytes: Buffer }>;
}

const PAGE_EXT = /\.html?$/iu;
const PUBLIC_ASSET_EXT = /\.(?:css|[cm]?js|json|png|jpe?g|gif|webp|svg|avif|ico|woff2?|ttf|otf|mp[34]|webm|ogg|wav)$/iu;
const TEXT_ASSET_EXT = /\.(?:html?|css|[cm]?js)$/iu;
const MAX_FILES = 256;
const MAX_SOURCE_BYTES = 2 * 1024 * 1024;

export class PublicWorkbenchSnapshotError extends Error {
  constructor(readonly status: 409 | 413, readonly code: 'CONFLICT' | 'PAYLOAD_TOO_LARGE', message: string) {
    super(message);
  }
}

/** Capture from one immutable project version while the author is authorized. */
export async function capturePublicWorkbenchSnapshot(input: {
  history: Pick<ProjectHistoryService, 'list' | 'files' | 'blob'>;
  project: { id: string; metadata?: Record<string, unknown> | null };
  context: RequirementsDocContext;
  status: RequirementsStatusResponse;
  page?: string;
}): Promise<PublicWorkbenchSnapshot> {
  const { history, project, context, status, page } = input;
  const confirmed = status.versions.find((version) => version.state === 'current' && version.version === status.current);
  if (!confirmed) throw new PublicWorkbenchSnapshotError(409, 'CONFLICT', 'Confirm a requirement version before publishing a preview.');

  // The history service resolves the GitLab default branch to the published
  // remote-tracking ref. The requester's own work line is never the source.
  const gitlab = project.metadata?.gitlab as { defaultBranch?: string } | undefined;
  const ref = status.team ? gitlab?.defaultBranch || 'main' : null;
  const readOptions = { actor: context.actor };
  const head = (await history.list(project, { ...readOptions, limit: 1, ...(ref ? { ref } : {}) })).current;
  if (!head) throw new PublicWorkbenchSnapshotError(409, 'CONFLICT', 'There is no published project version to share.');
  const revision = await history.files(project, head, readOptions);
  const entries = new Map(revision.files.map((file) => [file.name, file]));
  const versionFile = entries.get(confirmed.path);
  if (!versionFile || versionFile.size > MAX_SOURCE_BYTES) {
    throw new PublicWorkbenchSnapshotError(409, 'CONFLICT', 'The confirmed requirement is unavailable in the published project version.');
  }
  const versionBlob = await history.blob(project, head, confirmed.path, readOptions);
  const document = decodeRequirementsVersionFile(versionBlob.buffer.toString('utf8'), confirmed.version, status.reqId);
  if (!document || requirementsContentSha(document.content) !== confirmed.contentSha256) {
    throw new PublicWorkbenchSnapshotError(409, 'CONFLICT', 'The published requirement does not match the confirmed version.');
  }

  const pages = [...entries.keys()].filter((name) => PAGE_EXT.test(name) && (page === undefined || name === page)
    && resolvePrototypeResource('index.html', '/' + name) === name).sort();
  if (pages.length === 0) throw new PublicWorkbenchSnapshotError(409, 'CONFLICT', 'The selected preview is unavailable in the published project version.');
  const pageSet = new Set(pages);
  const pending = [...pages];
  const files = new Map<string, PublicWorkbenchSnapshot['files'][number]>();
  let totalBytes = versionBlob.size;

  for (const name of pending) {
    if (files.has(name) || resolvePrototypeResource('index.html', '/' + name) !== name) continue;
    if (!pageSet.has(name) && !PUBLIC_ASSET_EXT.test(name)) continue;
    const entry = entries.get(name);
    if (!entry) continue;
    const text = TEXT_ASSET_EXT.test(name);
    if (files.size >= MAX_FILES || totalBytes + entry.size > MAX_PROTOTYPE_DEPENDENCY_BYTES || (text && entry.size > MAX_SOURCE_BYTES)) {
      throw new PublicWorkbenchSnapshotError(413, 'PAYLOAD_TOO_LARGE', 'The published preview exceeds the share size limit.');
    }
    const { buffer } = await history.blob(project, head, name, readOptions);
    totalBytes += buffer.length;
    files.set(name, { name, mime: /\.[cm]?js$/iu.test(name) ? 'text/javascript; charset=utf-8' : mimeFor(name), bytes: buffer });
    if (text) pending.push(...prototypeResources(name, buffer.toString('utf8')));
  }

  return {
    version: confirmed.version,
    title: requirementTitleFromDraft(status.reqId, document.content),
    markdown: document.content,
    pages,
    files: [...files.values()],
  };
}

export function rewritePublicWorkbenchHtml(html: string, file: string, rootPath: string): string {
  const document = load(html);
  const baseHref = document('base[href]').first().attr('href');
  const base = baseHref ? resolvePrototypeResource(file, baseHref.endsWith('/') ? `${baseHref}index.html` : baseHref) : file;
  document('base').remove();
  if (!base) return document.html();
  const sourceFile = base;

  function scoped(value: string): string {
    const name = resolvePrototypeResource(sourceFile, value);
    const suffix = /[?#].*$/u.exec(value.trim())?.[0] ?? '';
    return name ? rootPath + name.split('/').map(encodeURIComponent).join('/') + suffix : value;
  }
  document('[src], [href], [poster], object[data]').each((_index, element) => {
    const item = document(element);
    for (const attribute of ['src', 'href', 'poster', 'data']) {
      const value = item.attr(attribute);
      if (value) item.attr(attribute, scoped(value));
    }
  });
  document('[srcset]').each((_index, element) => {
    const item = document(element);
    const current = item.attr('srcset');
    if (!current || /\bdata:/iu.test(current)) return;
    item.attr('srcset', current.split(',').map((entry) => {
      const [url, ...qualifiers] = entry.trim().split(/\s+/u);
      return [url ? scoped(url) : '', ...qualifiers].join(' ');
    }).join(', '));
  });
  return document.html();
}
