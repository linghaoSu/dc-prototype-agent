import type { Request } from 'express';
import { requestPrincipal } from '../auth/principal.js';
import type {
  ProjectPreviewScopeHolder,
  ProjectPreviewScopeRegistry,
  ProjectPreviewWorkspace,
} from '../services/project-preview-scopes.js';

/**
 * Design-system preview scopes — the B1/B2 project-preview capability applied
 * to package pages. A template page or component preview page is shown in a
 * sandboxed frame (opaque origin, no cookie) or opened in a new tab, and its
 * `<link>`/`<img>` loads carry no app headers either, so the authenticated
 * `/static/` route refuses them on a multi-user daemon. Instead the
 * authenticated listing routes mint a scope for the requesting holder and
 * hand out `/api/design-systems/:id/preview/<scope>/<path>`; the served HTML's
 * `<base>` points inside that scope so every relative asset rides it.
 *
 * The registry is the project one keyed by design-system id: same TTL, same
 * holder binding, same `validate(id, scope)` so a scope never opens another
 * package. `/static/` stays authenticated — a design system may be team-private.
 */

export const DESIGN_SYSTEM_PREVIEW_ASSET_PATH_RE = /^\/design-systems\/([^/]+)\/preview\/([^/]+)\/.+$/u;

export function parseDesignSystemPreviewAssetPath(pathname: string): { designSystemId: string; scope: string } | null {
  const match = DESIGN_SYSTEM_PREVIEW_ASSET_PATH_RE.exec(String(pathname || ''));
  if (!match) return null;
  try {
    return { designSystemId: decodeURIComponent(match[1]!), scope: match[2]! };
  } catch {
    return null;
  }
}

export function previewHolderForRequest(req: Request): ProjectPreviewScopeHolder {
  const principal = requestPrincipal(req as never);
  return principal.kind === 'user'
    ? { kind: 'user', hubUserId: principal.hubUserId, principal }
    : { kind: 'local' };
}

export function designSystemPreviewScopeRoot(designSystemId: string, scope: string): string {
  return `/api/design-systems/${encodeURIComponent(designSystemId)}/preview/${encodeURIComponent(scope)}/`;
}

export function designSystemPreviewScopedUrl(designSystemId: string, scope: string, page: string): string {
  const encodedPath = page.replace(/\\/g, '/').split('/').map(encodeURIComponent).join('/');
  return `${designSystemPreviewScopeRoot(designSystemId, scope)}${encodedPath}`;
}

/**
 * The URL builder a listing route hands to its DTO mapper: reuses the live
 * scope for this (design system, workspace, holder) or mints one. Workspace
 * scoping of the URL itself is no longer the browser's job — the scope
 * remembers the workspace the holder listed with.
 */
export function designSystemPreviewUrlFor(
  registry: ProjectPreviewScopeRegistry,
  req: Request,
  designSystemId: string,
  workspace: ProjectPreviewWorkspace | null,
): (page: string) => string {
  const scope = registry.acquire(designSystemId, workspace, { holder: previewHolderForRequest(req) });
  return (page) => designSystemPreviewScopedUrl(designSystemId, scope, page);
}
