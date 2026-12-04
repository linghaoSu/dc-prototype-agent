import type {
  AnnotatePageComponentsResponse,
  PageComponentsResponse,
} from '@open-design/contracts';
import type { WorkspaceCollabContext } from '@open-design/contracts';
import { workspaceProjectHeaders, workspaceResourceUrl } from '../collab/workspace-identity';

/**
 * H2 component annotations — the same two routes `od page components|annotate`
 * call, so the sidebar list and the CLI can never disagree.
 */

function encodeFilePath(file: string): string {
  return file.replace(/^\/+/, '').split('/').map(encodeURIComponent).join('/');
}

export function pageComponentsUrl(projectId: string, file: string, workspaceContext?: WorkspaceCollabContext | null): string {
  return workspaceResourceUrl(
    `/api/projects/${encodeURIComponent(projectId)}/files/${encodeFilePath(file)}/components`,
    workspaceContext ?? null,
  );
}

export async function fetchPageComponents(
  projectId: string,
  file: string,
  workspaceContext?: WorkspaceCollabContext | null,
  signal?: AbortSignal,
): Promise<PageComponentsResponse | null> {
  try {
    const resp = await fetch(pageComponentsUrl(projectId, file, workspaceContext), {
      headers: { accept: 'application/json', ...(workspaceContext ? workspaceProjectHeaders(workspaceContext) : {}) },
      ...(signal ? { signal } : {}),
    });
    if (!resp.ok) return null;
    return (await resp.json()) as PageComponentsResponse;
  } catch {
    return null;
  }
}

export type AnnotatePageComponentsOutcome =
  | { ok: true; result: AnnotatePageComponentsResponse }
  | { ok: false; code: 'no-design-system' | 'failed' };

export async function annotatePageComponents(
  projectId: string,
  file: string,
  workspaceContext?: WorkspaceCollabContext | null,
): Promise<AnnotatePageComponentsOutcome> {
  try {
    const resp = await fetch(
      workspaceResourceUrl(
        `/api/projects/${encodeURIComponent(projectId)}/files/${encodeFilePath(file)}/components/annotate`,
        workspaceContext ?? null,
      ),
      {
        method: 'POST',
        headers: { accept: 'application/json', ...(workspaceContext ? workspaceProjectHeaders(workspaceContext) : {}) },
      },
    );
    if (resp.status === 409) return { ok: false, code: 'no-design-system' };
    if (!resp.ok) return { ok: false, code: 'failed' };
    return { ok: true, result: (await resp.json()) as AnnotatePageComponentsResponse };
  } catch {
    return { ok: false, code: 'failed' };
  }
}

/** Absolute daemon URL for a component's preview page, scoped to the workspace when one is in play. */
export function componentPreviewUrl(previewUrl: string | undefined, workspaceContext?: WorkspaceCollabContext | null): string | null {
  if (!previewUrl) return null;
  return workspaceResourceUrl(previewUrl, workspaceContext ?? null);
}
