import { lstat, readFile, realpath, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { DesignComponentCatalog } from '@open-design/contracts';
import { resolveDesignSystemAssets } from '../../design-systems/index.js';
import { teamResourceWorkspaceRoot } from '../../collab/team-resource-materialization.js';
import { recognizeDesignComponents } from './recognize.js';

/**
 * Resolves the component catalog of a project's active design system through
 * the same cached asset seam the prompt composer uses, so what the viewer
 * annotates is exactly what the model was asked to mark.
 */
export async function loadDesignComponentCatalog(options: {
  designSystemId: string | null | undefined;
  designSystemsRoot: string;
  userDesignSystemsRoot: string;
  /** Team-scoped user root is tried first when a workspace is in play. */
  workspaceId?: string | null;
}): Promise<DesignComponentCatalog | null> {
  const id = typeof options.designSystemId === 'string' ? options.designSystemId.trim() : '';
  if (!id) return null;
  const roots = [
    ...(options.workspaceId ? [teamResourceWorkspaceRoot(options.userDesignSystemsRoot, options.workspaceId)] : []),
    options.userDesignSystemsRoot,
  ];
  for (const userRoot of roots) {
    try {
      const assets = await resolveDesignSystemAssets(id, options.designSystemsRoot, userRoot);
      if (assets.componentCatalog && assets.componentCatalog.entries.length > 0) return assets.componentCatalog;
    } catch {
      // A missing or unreadable package is "no catalog", not an error.
    }
  }
  return null;
}

export type AnnotateProjectFilesResult = {
  /** Files that were rewritten, project-relative. */
  written: string[];
  added: number;
};

const HTML_FILE = /\.html?$/i;

/**
 * Run-end fallback: add `data-od-component` to the component roots the model
 * left unmarked in the HTML files a run touched, using only what the manifest
 * declares (`strictness: 'declared'`). Best effort — a file that fails to
 * parse or write is skipped and reported, never thrown. Symlinks are never
 * followed: an agent-created link must not route a rewrite outside the project.
 */
export async function annotateProjectHtmlFiles(options: {
  projectRoot: string;
  relPaths: readonly string[];
  catalog: DesignComponentCatalog | null;
  onError?: (relPath: string, error: unknown) => void;
}): Promise<AnnotateProjectFilesResult> {
  const result: AnnotateProjectFilesResult = { written: [], added: 0 };
  if (!options.catalog || options.catalog.entries.length === 0) return result;
  const seen = new Set<string>();
  for (const relPath of options.relPaths) {
    if (!HTML_FILE.test(relPath) || seen.has(relPath)) continue;
    seen.add(relPath);
    if (relPath.split(/[\\/]/).some((segment) => segment.startsWith('.'))) continue;
    const root = path.resolve(options.projectRoot);
    const absolute = path.resolve(root, relPath);
    if (absolute !== root && !absolute.startsWith(`${root}${path.sep}`)) continue;
    try {
      const stats = await lstat(absolute);
      if (!stats.isFile()) continue;
      const rootReal = await realpath(root);
      const real = await realpath(absolute);
      if (real !== rootReal && !real.startsWith(`${rootReal}${path.sep}`)) continue;
      const html = await readFile(absolute, 'utf8');
      if (!/<(?:html|body)\b/i.test(html)) continue;
      const recognized = recognizeDesignComponents(html, options.catalog, { strictness: 'declared' });
      if (recognized.added === 0) continue;
      await writeFile(absolute, recognized.annotatedHtml, 'utf8');
      result.written.push(relPath);
      result.added += recognized.added;
    } catch (error) {
      options.onError?.(relPath, error);
    }
  }
  return result;
}
