import {
  classifyProjectFiles,
  decodeRequirementsVersionFile,
  normalizeRequirementsText,
  requirementTitleFromDraft,
  requirementsContentSha,
  type RequirementsStatusResponse,
  type ShareLinkAccess,
} from '@open-design/contracts';
import { load } from 'cheerio';
import { isGitLabBacked, mimeFor } from '../projects.js';
import type { ProjectHistoryService, SavedProjectRevision } from './project-history/index.js';
import type { RequirementsDocContext } from './requirements-doc/index.js';
import { mapPrototypeCssUrls, MAX_PROTOTYPE_DEPENDENCY_BYTES, prototypeResources, resolvePrototypeResource } from './prototype-dependencies.js';

export interface WorkbenchShareSnapshot {
  version: number | null;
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
export async function captureWorkbenchShareSnapshot(input: {
  history: Pick<ProjectHistoryService, 'list' | 'files' | 'blob' | 'openSavedOwnRevision'>;
  project: { id: string; metadata?: Record<string, unknown> | null };
  context: RequirementsDocContext;
  status: RequirementsStatusResponse | null;
  access: ShareLinkAccess;
  page?: string;
  documentOnly?: boolean;
  lockedVersion?: number | null;
  openWorkingRevision?: () => Promise<SavedProjectRevision>;
}): Promise<WorkbenchShareSnapshot> {
  const { history, project, context, status, access, page, lockedVersion } = input;
  const currentConfirmed = status?.versions.find((version) => version.state === 'current' && version.version === status.current);
  const requestedConfirmed = typeof lockedVersion === 'number'
    ? status?.versions.find((version) => version.version === lockedVersion && (version.state === 'current' || version.state === 'superseded'))
    : undefined;
  if (typeof lockedVersion === 'number' && (!status || !requestedConfirmed)) {
    throw new PublicWorkbenchSnapshotError(409, 'CONFLICT', `Requirement version v${lockedVersion} is unavailable to lock.`);
  }
  const confirmed = requestedConfirmed ?? currentConfirmed;
  if (access === 'public' && !confirmed) {
    throw new PublicWorkbenchSnapshotError(409, 'CONFLICT', 'Confirm a requirement version before publishing a preview.');
  }

  let revision: SavedProjectRevision;
  if (access === 'team' && isGitLabBacked(project.metadata)) {
    const saved = await history.openSavedOwnRevision(project, context.actor);
    if (!saved) {
      throw new PublicWorkbenchSnapshotError(409, 'CONFLICT', 'The creator’s saved work line is unavailable. Open the project and retry.');
    }
    revision = saved;
  } else if (access === 'team' && !isGitLabBacked(project.metadata) && input.openWorkingRevision) {
    revision = await input.openWorkingRevision();
  } else {
    // Public links select the published team ref and can only expose confirmed content.
    const gitlab = project.metadata?.gitlab as { defaultBranch?: string } | undefined;
    const ref = status?.team ? gitlab?.defaultBranch || 'main' : null;
    const readOptions = { actor: context.actor };
    const { current } = await history.list(project, { ...readOptions, limit: 1, ...(ref ? { ref } : {}) });
    if (current) {
      const { files } = await history.files(project, current, readOptions);
      revision = { files, blob: (name) => history.blob(project, current, name, readOptions) };
    } else if (input.openWorkingRevision && (access === 'team' || (!isGitLabBacked(project.metadata) && Boolean(confirmed)))) {
      revision = await input.openWorkingRevision();
    } else {
      throw new PublicWorkbenchSnapshotError(409, 'CONFLICT', 'Save a project version before creating a preview link.');
    }
  }
  const entries = new Map(revision.files.map((file) => [file.name, file]));
  const outline = classifyProjectFiles(revision.files);
  let markdown = '';
  let version: number | null = null;
  let totalBytes = 0;
  if (status) {
    const useDraft = access === 'team' && requestedConfirmed === undefined && status.contentSha256 !== null;
    const documentPath = useDraft ? status.path : confirmed?.path;
    const versionFile = documentPath ? entries.get(documentPath) : undefined;
    if (!versionFile || versionFile.size > MAX_SOURCE_BYTES) {
      throw new PublicWorkbenchSnapshotError(409, 'CONFLICT', 'The requirement is unavailable in the saved project version.');
    }
    const versionBlob = await revision.blob(versionFile.name);
    totalBytes = versionBlob.size;
    const source = versionBlob.buffer.toString('utf8');
    markdown = useDraft ? normalizeRequirementsText(source)
      : confirmed ? decodeRequirementsVersionFile(source, confirmed.version, status.reqId)?.content ?? '' : '';
    const contentSha = requirementsContentSha(markdown);
    if (useDraft && contentSha !== status.contentSha256) {
      throw new PublicWorkbenchSnapshotError(409, 'CONFLICT', 'The current draft does not match the saved work line. Save the project version and retry.');
    }
    if (!useDraft && (!confirmed?.confirmed || contentSha !== confirmed.contentSha256)) {
      throw new PublicWorkbenchSnapshotError(409, 'CONFLICT', 'The saved requirement differs from the confirmed version.');
    }
    version = confirmed && contentSha === confirmed.contentSha256 ? confirmed.version : null;
    if (!markdown || (access === 'public' && version === null)) {
      throw new PublicWorkbenchSnapshotError(409, 'CONFLICT', 'The saved requirement content is unavailable for this preview link.');
    }
  }

  if (input.documentOnly) {
    if (!status || page !== undefined || access !== 'public' || !version) {
      throw new PublicWorkbenchSnapshotError(409, 'CONFLICT', 'Choose a confirmed requirement without a page.');
    }
    return { version, title: requirementTitleFromDraft(status.reqId, markdown), markdown, pages: [], files: [] };
  }
  const pages = [...entries.keys()].filter((name) => {
    const kind = outline.get(name)?.kind;
    return (kind === 'page' || kind === 'variant') && PAGE_EXT.test(name) && (page === undefined || name === page)
      && resolvePrototypeResource('index.html', '/' + name) === name;
  }).sort();
  if (pages.length === 0 && (!status || page !== undefined || access === 'public')) {
    throw new PublicWorkbenchSnapshotError(409, 'CONFLICT', 'The selected preview is unavailable in the saved project version.');
  }
  const pageSet = new Set(pages);
  const pending = [...pages];
  const files = new Map<string, WorkbenchShareSnapshot['files'][number]>();

  for (const name of pending) {
    if (files.has(name) || resolvePrototypeResource('index.html', '/' + name) !== name) continue;
    if (!pageSet.has(name) && !PUBLIC_ASSET_EXT.test(name)) continue;
    const entry = entries.get(name);
    if (!entry) continue;
    const text = TEXT_ASSET_EXT.test(name);
    if (files.size >= MAX_FILES || totalBytes + entry.size > MAX_PROTOTYPE_DEPENDENCY_BYTES || (text && entry.size > MAX_SOURCE_BYTES)) {
      throw new PublicWorkbenchSnapshotError(413, 'PAYLOAD_TOO_LARGE', 'The published preview exceeds the share size limit.');
    }
    const { buffer } = await revision.blob(name);
    if (totalBytes + buffer.length > MAX_PROTOTYPE_DEPENDENCY_BYTES || (text && buffer.length > MAX_SOURCE_BYTES)) {
      throw new PublicWorkbenchSnapshotError(413, 'PAYLOAD_TOO_LARGE', 'The published preview exceeds the share size limit.');
    }
    totalBytes += buffer.length;
    files.set(name, { name, mime: /\.[cm]?js$/iu.test(name) ? 'text/javascript; charset=utf-8' : mimeFor(name), bytes: buffer });
    if (text) pending.push(...prototypeResources(name, buffer.toString('utf8')));
  }

  return {
    version,
    title: status ? requirementTitleFromDraft(status.reqId, markdown) : '',
    markdown,
    pages,
    files: [...files.values()],
  };
}

function scopedSnapshotResource(sourceFile: string, rootPath: string, value: string): string {
  const name = resolvePrototypeResource(sourceFile, value);
  const suffix = /[?#].*$/u.exec(value.trim())?.[0] ?? '';
  return name ? rootPath + name.split('/').map(encodeURIComponent).join('/') + suffix : value;
}

export function rewriteWorkbenchSnapshotCss(css: string, file: string, rootPath: string): string {
  return mapPrototypeCssUrls(css, (value) => scopedSnapshotResource(file, rootPath, value));
}

export function rewritePublicWorkbenchHtml(html: string, file: string, rootPath: string): string {
  const document = load(html);
  const baseHref = document('base[href]').first().attr('href');
  const base = baseHref ? resolvePrototypeResource(file, baseHref.endsWith('/') ? `${baseHref}index.html` : baseHref) : file;
  document('base').remove();
  if (!base) return document.html();
  const scoped = (value: string) => scopedSnapshotResource(base, rootPath, value);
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
  document('style').each((_index, element) => {
    const style = document(element);
    style.text(mapPrototypeCssUrls(style.text(), scoped));
  });
  document('[style]').each((_index, element) => {
    const item = document(element);
    const style = item.attr('style') ?? '';
    item.attr('style', mapPrototypeCssUrls('a{' + style + '}', scoped).slice(2, -1));
  });
  return document.html();
}
