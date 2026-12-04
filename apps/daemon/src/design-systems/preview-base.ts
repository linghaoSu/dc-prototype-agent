import { HTML_TAG_PATTERNS, endOfTag, findRealElementRange, findRealTagOffset } from '@open-design/contracts';

/**
 * Package HTML (template pages, component preview pages) references its
 * stylesheets, icons and logos relatively — `../tokens.css`,
 * `./app-shell.css`, `../assets/logo/cube.svg` — and some packages ship a
 * `<base href>` aimed at the F14h hidden-project route, which a locally
 * installed package does not have. Served through the static route, every
 * one of those must resolve back INTO the package, so the route rewrites
 * (or inserts) the document's `<base>` to its own directory on that route.
 *
 * Pure string work. Only the document's real `<base>` is touched: one inside
 * a comment, `<style>` or `<script>` is text, not markup.
 */
export function rewriteDesignSystemPreviewBase(html: string, baseHref: string): string {
  const tag = `<base href="${escapeAttribute(baseHref)}">`;
  // `<base>` is a void element: it ends at its own `>`, there is no close tag.
  const existingStart = findRealTagOffset(html, HTML_TAG_PATTERNS.baseOpen);
  if (existingStart >= 0) {
    const existingEnd = endOfTag(html, existingStart);
    if (existingEnd >= 0) return html.slice(0, existingStart) + tag + html.slice(existingEnd + 1);
  }
  const head = findRealElementRange(html, HTML_TAG_PATTERNS.headOpen, 'head');
  if (head) return html.slice(0, head.contentStart) + tag + html.slice(head.contentStart);
  const htmlOpen = findRealElementRange(html, HTML_TAG_PATTERNS.htmlOpen, 'html');
  if (htmlOpen) return html.slice(0, htmlOpen.contentStart) + `<head>${tag}</head>` + html.slice(htmlOpen.contentStart);
  return `<head>${tag}</head>${html}`;
}

/** The static-route directory a package file lives in, as a `<base href>`: `/api/design-systems/<id>/static/preview/`. */
export function designSystemStaticBaseHref(designSystemId: string, relativePath: string): string {
  const dir = relativePath.replace(/\\/g, '/').split('/').slice(0, -1);
  const encoded = dir.map((segment) => encodeURIComponent(segment)).join('/');
  return `/api/design-systems/${encodeURIComponent(designSystemId)}/static/${encoded ? `${encoded}/` : ''}`;
}

function escapeAttribute(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}
