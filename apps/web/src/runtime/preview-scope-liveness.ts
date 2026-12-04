// A preview scope is an in-memory capability on the daemon: a daemon restart
// (a deploy, a crash) forgets every scope at once, while the documents already
// on screen keep their `<base href=".../preview/<scope>/">`. The host renews a
// scope only near its expiry, so without a faster signal a page rebuilt on the
// dead scope (for example after the agent rewrites it) loads none of its
// stylesheets, scripts or images for up to the rest of the hour.
//
// The preview bridge already reports every failed subresource
// (`resource_error`). A failure under the document's own preview scope is the
// signal that the scope may be gone: the host checks it right away and, when
// it was, rebuilds the document on a fresh scope.

/**
 * True when `resourceUrl` was requested through the preview scope `scopeHref`
 * belongs to (`/api/projects/<projectId>/preview/<scope>/…`). Any other failed
 * URL (an external CDN, a raw read, another scope) says nothing about this
 * scope's liveness.
 */
export function resourceFailedUnderPreviewScope(
  resourceUrl: string | undefined,
  scopeHref: string,
  projectId: string,
): boolean {
  if (!resourceUrl) return false;
  try {
    const scope = new URL(scopeHref, 'http://preview.invalid');
    const resource = new URL(resourceUrl, scope);
    const prefix = `/api/projects/${encodeURIComponent(projectId)}/preview/`;
    if (!scope.pathname.startsWith(prefix) || !resource.pathname.startsWith(prefix)) return false;
    const scopeId = scope.pathname.slice(prefix.length).split('/')[0];
    const resourceScopeId = resource.pathname.slice(prefix.length).split('/')[0];
    return Boolean(scopeId) && scopeId === resourceScopeId;
  } catch {
    return false;
  }
}

/**
 * #68/#72: how a failed preview-scope renewal reads, for project and
 * design-system previews alike. `null` — the daemon no longer knows the scope
 * (404: a restart forgot it, or it is past any grace), so the host may mint a
 * fresh one and rebuild what used it. `'refused'` — anything else (403, 5xx, a
 * network failure, a malformed answer): the scope may still be alive, so
 * nothing is reminted or rebuilt.
 */
export type PreviewScopeRenewalFailure = null | 'refused';

/** `status` of the failed renewal response; `null` when there was no response. */
export function previewScopeRenewalFailure(status: number | null): PreviewScopeRenewalFailure {
  return status === 404 ? null : 'refused';
}

/** After a failure-triggered remint/rebuild, the same viewer or keeper waits this long before another. */
export const PREVIEW_SCOPE_RECOVERY_MIN_INTERVAL_MS = 30 * 1000;

