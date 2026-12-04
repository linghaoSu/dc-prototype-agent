import type {
  DesignSystemPreviewScopeRenewResponse,
  DesignTemplatePage,
  DesignTemplatePagesResponse,
  PageBasedOnResponse,
  WorkspaceCollabContext,
} from '@open-design/contracts';
import { previewScopeRenewalFailure, type PreviewScopeRenewalFailure } from '../runtime/preview-scope-liveness';
import { workspaceProjectHeaders, workspaceResourceUrl } from '../collab/workspace-identity';

/**
 * H3 template pages (样板页) — the same routes `od ds templates` and
 * `od page based-on` call, so the picker, the viewer chip and the CLI never
 * disagree about which template a design system offers or a page follows.
 */

export type DesignTemplatePageWithPreview = DesignTemplatePage & { previewUrl: string };

function encodeFilePath(file: string): string {
  return file.replace(/^\/+/, '').split('/').map(encodeURIComponent).join('/');
}

export async function fetchDesignTemplatePages(
  designSystemId: string,
  workspaceContext?: WorkspaceCollabContext | null,
  signal?: AbortSignal,
): Promise<DesignTemplatePagesResponse | null> {
  try {
    const resp = await fetch(
      workspaceResourceUrl(`/api/design-systems/${encodeURIComponent(designSystemId)}/templates`, workspaceContext ?? null),
      {
        headers: { accept: 'application/json', ...(workspaceContext ? workspaceProjectHeaders(workspaceContext) : {}) },
        ...(signal ? { signal } : {}),
      },
    );
    if (!resp.ok) return null;
    return (await resp.json()) as DesignTemplatePagesResponse;
  } catch {
    return null;
  }
}

export async function fetchPageBasedOn(
  projectId: string,
  file: string,
  workspaceContext?: WorkspaceCollabContext | null,
  signal?: AbortSignal,
): Promise<PageBasedOnResponse | null> {
  try {
    const resp = await fetch(
      workspaceResourceUrl(`/api/projects/${encodeURIComponent(projectId)}/files/${encodeFilePath(file)}/based-on`, workspaceContext ?? null),
      {
        headers: { accept: 'application/json', ...(workspaceContext ? workspaceProjectHeaders(workspaceContext) : {}) },
        ...(signal ? { signal } : {}),
      },
    );
    if (!resp.ok) return null;
    return (await resp.json()) as PageBasedOnResponse;
  } catch {
    return null;
  }
}

/** Absolute daemon URL for a template page, scoped to the workspace when one is in play. */
export function templatePreviewUrl(previewUrl: string | undefined, workspaceContext?: WorkspaceCollabContext | null): string | null {
  if (!previewUrl) return null;
  return workspaceResourceUrl(previewUrl, workspaceContext ?? null);
}

/**
 * #39 — renew a design-system preview scope (`POST …/preview/<scope>/renew`).
 * Host-only: the custom header is what a sandboxed frame cannot send. Returns
 * the scope to use from now on (the same, or a replacement when the old one
 * had expired into its grace) and when it expires; null when the scope is
 * gone or the holder may no longer read the package.
 */
export async function renewDesignSystemPreviewScope(
  designSystemId: string,
  scope: string,
  workspace: { workspaceId: string; workspaceMemberId: string } | null = null,
): Promise<DesignSystemPreviewScopeRenewResponse | PreviewScopeRenewalFailure> {
  try {
    // The daemon re-checks the holder's read access in the scope's own workspace
    // through this request's headers (the selector rewrites them from the
    // holder's current directory), so the pair the URL was scoped with rides along.
    const resp = await fetch(`/api/design-systems/${encodeURIComponent(designSystemId)}/preview/${encodeURIComponent(scope)}/renew`, {
      method: 'POST',
      cache: 'no-store',
      headers: {
        accept: 'application/json',
        'x-od-preview-scope-renewal': '1',
        ...(workspace ? { 'x-od-workspace-id': workspace.workspaceId, 'x-od-workspace-member-id': workspace.workspaceMemberId } : {}),
      },
    });
    // #72: the same reading as project previews (`previewScopeRenewalFailure`):
    // null = lost (404, the caller may mint), 'refused' = anything else.
    if (!resp.ok) return previewScopeRenewalFailure(resp.status);
    const body = (await resp.json()) as DesignSystemPreviewScopeRenewResponse;
    return typeof body.scope === 'string' && typeof body.expiresAt === 'number' && Number.isFinite(body.expiresAt) ? body : 'refused';
  } catch {
    return previewScopeRenewalFailure(null);
  }
}

/** #72: a fresh preview scope for this design system, holder and workspace pair; null when refused. */
export async function mintDesignSystemPreviewScope(
  designSystemId: string,
  workspace: { workspaceId: string; workspaceMemberId: string } | null = null,
): Promise<DesignSystemPreviewScopeRenewResponse | null> {
  try {
    const resp = await fetch(`/api/design-systems/${encodeURIComponent(designSystemId)}/preview-scope`, {
      method: 'POST',
      cache: 'no-store',
      headers: {
        accept: 'application/json',
        'x-od-preview-scope-renewal': '1',
        ...(workspace ? { 'x-od-workspace-id': workspace.workspaceId, 'x-od-workspace-member-id': workspace.workspaceMemberId } : {}),
      },
    });
    if (!resp.ok) return null;
    const body = (await resp.json()) as DesignSystemPreviewScopeRenewResponse;
    return typeof body.scope === 'string' && typeof body.expiresAt === 'number' && Number.isFinite(body.expiresAt) ? body : null;
  } catch {
    return null;
  }
}
