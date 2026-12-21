import { readWorkbenchPinAnchor, type WorkbenchPinDto } from '@open-design/contracts';
import type { LayerPinAnnotation, LocalizedText, PrototypeScreen, RequirementItem } from './types';

const both = (text: string): LocalizedText => ({ zh: text, en: text });

/** No file discovery. A board is usable only in the scope of its owning requirement. */
export function figProjectScreens(requirements: RequirementItem[], projectWide: boolean): PrototypeScreen[] {
  return requirements.flatMap((item): PrototypeScreen[] => {
    const fig = item.fig;
    if (!fig) return [];
    const current = fig.digest === item.confirmedDigest;
    const stale = !current && !!item.contentSha256 && item.contentSha256 !== fig.digest;
    const qualify = (id: string) => projectWide ? encodeURIComponent(item.id) + '/' + id : id;
    return fig.pages.map((board) => ({
      id: qualify(board.id),
      figBoard: {
        id: board.id,
        links: board.links.map(link => ({ ...link, target: qualify(link.target) })),
      },
      projectId: item.projectId, reqId: item.id,
      name: both(board.name), description: item.title,
      status: stale ? 'outdated' : 'aligned',
      kind: 'screen',
      dependencies: [{ reqId: item.id, appliedVersion: current ? item.currentVersion : null, sectionIds: [] }],
      dataSchema: { columns: [both(''), both(''), both('')], rows: [] },
    }));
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
