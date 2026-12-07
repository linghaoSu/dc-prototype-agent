import { classifyProjectFiles, readWorkbenchPinAnchor, type RequirementsProjectPagesResponse, type WorkbenchPinDto, type WorkspaceCollabContext } from '@open-design/contracts';
import { workspaceProjectHeaders } from '../collab/workspace-identity';
import { fetchProjectFiles } from '../providers/registry';
import type { LayerPinAnnotation, LocalizedText, PrototypeScreen } from './types';

const both = (text: string): LocalizedText => ({ zh: text, en: text });

export async function listLivePrototypeScreens(projectId: string, signal: AbortSignal, workspaceContext: WorkspaceCollabContext | null = null): Promise<PrototypeScreen[]> {
  const request = `/api/projects/${encodeURIComponent(projectId)}/requirements/pages`;
  const [files, pageLinks] = await Promise.all([
    fetchProjectFiles(projectId, { signal, workspaceContext, requireAuthoritative: true }),
    fetch(request, { cache: 'no-store', signal, ...(workspaceContext ? { headers: workspaceProjectHeaders(workspaceContext) } : {}) }).then(async (response) => response.ok
      ? (await response.json() as RequirementsProjectPagesResponse).pages
      : []),
  ]);
  const linksByFile = new Map(pageLinks.map((page) => [page.file, page]));
  const outline = classifyProjectFiles(files);
  return files.filter((file) => {
    const kind = outline.get(file.name)?.kind;
    return kind === 'page' || kind === 'variant';
  }).map((file) => {
    const page = linksByFile.get(file.name);
    const links = page?.links.filter((link) => !link.archived) ?? [];
    return {
      id: file.name,
      previewMtime: file.mtime,
      projectId,
      reqId: links[0]?.reqId ?? 'main',
      parentId: outline.get(file.name)?.parent ?? null,
      name: both(file.name),
      description: both(''),
      status: page?.state === 'stale' ? 'outdated' : page?.state === 'current' ? 'aligned' : 'pending',
      kind: 'screen',
      dependencies: links.map((link) => ({
        reqId: link.reqId,
        appliedVersion: link.designedFrom.docVersion ?? null,
        ...(link.appliedVersionAvailable !== undefined ? { appliedVersionAvailable: link.appliedVersionAvailable } : {}),
        sectionIds: Object.keys(link.designedFrom.sections),
      })),
      dataSchema: { columns: [both(''), both(''), both('')], rows: [] },
    };
  });
}

export function mapLivePin(pin: WorkbenchPinDto): LayerPinAnnotation {
  const ui = typeof pin.uiState === 'string' ? null : pin.uiState;
  const anchor = readWorkbenchPinAnchor(ui?.anchor);
  return {
    id: pin.id,
    pinNumber: pin.pinNumber,
    projectId: pin.projectId,
    reqId: pin.reqId,
    screenId: pin.screenId,
    groupName: pin.groupName ?? { zh: '原型', en: 'Prototype' },
    screenName: pin.screenName ?? both(pin.screenId),
    layerLabel: typeof pin.layerLabel === 'string' ? both(pin.layerLabel) : pin.layerLabel,
    uiState: {
      tab: ui?.tab ?? 'list', openRowIndex: ui?.openRowIndex ?? null, variantOpen: ui?.variantOpen === true,
      ...(anchor ? { anchor } : {}),
    },
    xPct: pin.xPct,
    yPct: pin.yPct,
    body: pin.body,
    author: pin.author,
    createdAt: pin.createdAt,
    resolved: pin.resolved,
    replies: pin.replies,
  };
}
