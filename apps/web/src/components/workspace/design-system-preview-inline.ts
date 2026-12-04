import type { WorkspaceCollabContext } from '@open-design/contracts';

import { appendResourceQuery } from '../../collab/workspace-identity';
import { fetchProjectFileText, projectRawUrl } from '../../providers/registry';

/**
 * How the Design System tab's inline page preview (a sandboxed srcDoc frame
 * with an opaque origin, so no cookie) turns a page's relative stylesheet,
 * script, image and font references into URLs that frame can load.
 */
export interface DesignSystemPreviewInlineOptions {
  /**
   * The URL a project file is reachable at from inside the frame. On a
   * multi-user daemon or a team workspace the raw route needs a principal the
   * frame cannot send, so the caller passes URLs under a minted preview scope
   * (`/api/projects/<id>/preview/<scope>/…`); the default is the raw route.
   */
  assetUrlFor?: (filePath: string) => string;
  /** Text of a project file to inline (stylesheets and scripts). */
  fetchText?: (filePath: string) => Promise<string | null>;
}

export async function inlineDesignSystemPreviewRelativeAssets(
  html: string,
  projectId: string,
  ownerFileName: string,
  workspaceContext?: WorkspaceCollabContext | null,
  options: DesignSystemPreviewInlineOptions = {},
): Promise<string> {
  const assetUrlFor = options.assetUrlFor ?? ((filePath: string) => projectRawUrl(projectId, filePath, workspaceContext));
  const fetchText = options.fetchText ?? ((filePath: string) => fetchProjectFileText(projectId, filePath, { cache: 'no-store', workspaceContext }));
  const replacements: Array<Promise<{ from: string; to: string } | null>> = [];
  const links = html.match(/<link\b[^>]*>/gi) ?? [];
  for (const tag of links) {
    const rel = readDesignSystemPreviewHtmlAttr(tag, 'rel');
    const href = readDesignSystemPreviewHtmlAttr(tag, 'href');
    if (!rel || !/\bstylesheet\b/i.test(rel) || !href) continue;
    const stylesheetPath = resolveDesignSystemPreviewRelativePath(ownerFileName, href);
    if (!stylesheetPath) continue;
    replacements.push(fetchText(stylesheetPath).then((css) => {
      if (css == null) return null;
      const safeCss = rewriteDesignSystemPreviewCssUrls(
        css,
        stylesheetPath,
        assetUrlFor,
      )
        .replace(/<\/style/gi, '<\\/style');
      return {
        from: tag,
        to: [
          `<style data-od-inline-asset="${escapeDesignSystemPreviewAttr(href)}">`,
          safeCss,
          '</style>',
        ].join('\n'),
      };
    }));
  }

  const scripts = html.match(/<script\b[^>]*\bsrc\s*=\s*["'][^"']+["'][^>]*>\s*<\/script>/gi) ?? [];
  for (const tag of scripts) {
    const src = readDesignSystemPreviewHtmlAttr(tag, 'src');
    if (!src) continue;
    const scriptPath = resolveDesignSystemPreviewRelativePath(ownerFileName, src);
    if (!scriptPath) continue;
    replacements.push(fetchText(scriptPath).then((js) => {
      if (js == null) return null;
      const open = tag.match(/^<script\b[^>]*>/i)?.[0] ?? '<script>';
      const attrs = open
        .replace(/^<script/i, '')
        .replace(/>$/i, '')
        .replace(/\ssrc\s*=\s*(['"])[\s\S]*?\1/i, '');
      return {
        from: tag,
        to: [
          `<script${attrs} data-od-inline-asset="${escapeDesignSystemPreviewAttr(src)}">`,
          js.replace(/<\/script/gi, '<\\/script'),
          '</script>',
        ].join('\n'),
      };
    }));
  }

  const resolved = (await Promise.all(replacements)).filter(
    (replacement): replacement is { from: string; to: string } => replacement !== null,
  );
  const withInlineAssets = resolved.reduce(
    (next, replacement) => next.replace(replacement.from, () => replacement.to),
    html,
  );
  const withInlineCssAssets = rewriteDesignSystemPreviewInlineCssAssetUrls(withInlineAssets, ownerFileName, assetUrlFor);
  return rewriteDesignSystemPreviewHtmlAssetUrls(withInlineCssAssets, ownerFileName, assetUrlFor);
}

type DesignSystemPreviewAssetPath = {
  filePath: string;
  suffix: string;
};

function resolveDesignSystemPreviewRelativePath(ownerFileName: string, assetRef: string): string | null {
  return resolveDesignSystemPreviewAssetPath(ownerFileName, assetRef)?.filePath ?? null;
}

function resolveDesignSystemPreviewAssetPath(ownerFileName: string, assetRef: string): DesignSystemPreviewAssetPath | null {
  const ref = assetRef.trim();
  if (/^(?:https?:|data:|blob:|mailto:|tel:|#)/i.test(ref)) return null;
  if (isDesignSystemPreviewAppRootRef(ref)) return null;
  try {
    const url = new URL(ref, `https://od.local/${baseDirForDesignSystemPreviewFile(ownerFileName)}`);
    if (url.origin !== 'https://od.local') return null;
    return {
      filePath: decodeURIComponent(url.pathname.replace(/^\/+/, '')),
      suffix: `${url.search}${url.hash}`,
    };
  } catch {
    return null;
  }
}

function isDesignSystemPreviewAppRootRef(ref: string): boolean {
  if (!ref.startsWith('/') || ref.startsWith('//')) return false;
  const pathOnly = ref.split(/[?#]/, 1)[0]?.toLowerCase() ?? '';
  return pathOnly === '/api'
    || pathOnly.startsWith('/api/')
    || pathOnly === '/artifacts'
    || pathOnly.startsWith('/artifacts/')
    || pathOnly === '/frames'
    || pathOnly.startsWith('/frames/');
}

function designSystemPreviewAssetUrl(
  assetPath: DesignSystemPreviewAssetPath,
  assetUrlFor: (filePath: string) => string,
): string {
  const baseUrl = assetUrlFor(assetPath.filePath);
  const hashIndex = assetPath.suffix.indexOf('#');
  const query = (hashIndex >= 0 ? assetPath.suffix.slice(0, hashIndex) : assetPath.suffix)
    .replace(/^\?/, '');
  const hash = hashIndex >= 0 ? assetPath.suffix.slice(hashIndex) : '';
  return `${query ? appendResourceQuery(baseUrl, query) : baseUrl}${hash}`;
}

function rewriteDesignSystemPreviewCssUrls(
  css: string,
  stylesheetFileName: string,
  assetUrlFor: (filePath: string) => string,
): string {
  return css.replace(/url\(\s*(['"]?)([^'")]+)\1\s*\)/gi, (match, _quote: string, rawRef: string) => {
    const ref = rawRef.trim();
    const assetPath = resolveDesignSystemPreviewAssetPath(stylesheetFileName, ref);
    if (!assetPath) return match;
    return `url("${escapeDesignSystemPreviewCssUrl(designSystemPreviewAssetUrl(assetPath, assetUrlFor))}")`;
  });
}

function rewriteDesignSystemPreviewHtmlAssetUrls(
  html: string,
  ownerFileName: string,
  assetUrlFor: (filePath: string) => string,
): string {
  const directAssetTags = new RegExp(
    '(<(?:img|source|video|audio|track|embed|object|image|use)\\b[^>]*?\\s' +
      '(?:src|poster|data|href|xlink:href)\\s*=\\s*)([\'"])([\\s\\S]*?)\\2',
    'gi',
  );
  const withDirectAssets = html.replace(directAssetTags, (match, prefix: string, quote: string, rawRef: string) => {
    const rewritten = rewriteDesignSystemPreviewHtmlAssetRef(rawRef, ownerFileName, assetUrlFor);
    if (rewritten === rawRef) return match;
    return `${prefix}${quote}${escapeDesignSystemPreviewAttr(rewritten)}${quote}`;
  });
  const srcsetAssetTags = new RegExp(
    '(<(?:img|source)\\b[^>]*?\\ssrcset\\s*=\\s*)([\'"])([\\s\\S]*?)\\2',
    'gi',
  );
  return withDirectAssets.replace(srcsetAssetTags, (match, prefix: string, quote: string, rawSrcset: string) => {
    const rewritten = rewriteDesignSystemPreviewSrcset(rawSrcset, ownerFileName, assetUrlFor);
    if (rewritten === rawSrcset) return match;
    return `${prefix}${quote}${escapeDesignSystemPreviewAttr(rewritten)}${quote}`;
  });
}

function rewriteDesignSystemPreviewInlineCssAssetUrls(
  html: string,
  ownerFileName: string,
  assetUrlFor: (filePath: string) => string,
): string {
  const withStyleBlocks = html.replace(/<style\b([^>]*)>([\s\S]*?)<\/style>/gi, (
    match,
    attrs: string,
    css: string,
  ) => {
    const rewritten = rewriteDesignSystemPreviewCssUrls(css, ownerFileName, assetUrlFor);
    if (rewritten === css) return match;
    return `<style${attrs}>${rewritten}</style>`;
  });
  return withStyleBlocks.replace(/(\sstyle\s*=\s*)(['"])([\s\S]*?)\2/gi, (
    match,
    prefix: string,
    quote: string,
    css: string,
  ) => {
    const rewritten = rewriteDesignSystemPreviewCssUrls(css, ownerFileName, assetUrlFor);
    if (rewritten === css) return match;
    return `${prefix}${quote}${escapeDesignSystemPreviewAttr(rewritten)}${quote}`;
  });
}

function rewriteDesignSystemPreviewHtmlAssetRef(
  ref: string,
  ownerFileName: string,
  assetUrlFor: (filePath: string) => string,
): string {
  const assetPath = resolveDesignSystemPreviewAssetPath(ownerFileName, ref.trim());
  return assetPath ? designSystemPreviewAssetUrl(assetPath, assetUrlFor) : ref;
}

function rewriteDesignSystemPreviewSrcset(
  srcset: string,
  ownerFileName: string,
  assetUrlFor: (filePath: string) => string,
): string {
  if (/\bdata:/i.test(srcset)) return srcset;
  return srcset
    .split(',')
    .map((candidate) => {
      const match = candidate.trim().match(/^(\S+)(\s+.+)?$/);
      if (!match) return candidate;
      const rewritten = rewriteDesignSystemPreviewHtmlAssetRef(match[1] ?? '', ownerFileName, assetUrlFor);
      return `${rewritten}${match[2] ?? ''}`;
    })
    .join(', ');
}

/**
 * A project file's URL under a minted preview scope (`…/preview/<scope>/`):
 * each path segment encoded on its own so a slash stays a separator.
 */
export function designSystemPreviewScopedAssetUrl(scopeHref: string, filePath: string): string {
  const base = scopeHref.endsWith('/') ? scopeHref : `${scopeHref}/`;
  return base + filePath.split('/').map((segment) => encodeURIComponent(segment)).join('/');
}

export function baseDirForDesignSystemPreviewFile(name: string): string {
  const index = name.lastIndexOf('/');
  return index >= 0 ? name.slice(0, index + 1) : '';
}

function readDesignSystemPreviewHtmlAttr(tag: string, name: string): string | null {
  const match = tag.match(new RegExp(`\\s${name}\\s*=\\s*(['"])([\\s\\S]*?)\\1`, 'i'));
  return match?.[2] ?? null;
}

function escapeDesignSystemPreviewAttr(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function escapeDesignSystemPreviewCssUrl(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\a ');
}

