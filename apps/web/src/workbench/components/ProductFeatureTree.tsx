import type { ReactElement } from 'react';
import { useMemo, useState } from 'react';
import type {
  FeatureGroup,
  LayerPinAnnotation,
  LinkedHighlightState,
  LocalizedText,
  PrototypeScreen,
  RequirementItem,
  VersionSelector,
  WorkbenchLocale,
} from '../types';

export type FeatureTreeFilter = 'all' | 'outdated';

export interface ProductFeatureTreeProps {
  locale?: WorkbenchLocale;
  groups: readonly FeatureGroup[];
  requirements: readonly RequirementItem[];
  screens: readonly PrototypeScreen[];
  annotations?: readonly LayerPinAnnotation[];
  selectedReqId: string | null;
  selectedVersion: VersionSelector;
  selectedScreenId?: string | null;
  linkedHighlight?: LinkedHighlightState | null;
  filter?: FeatureTreeFilter;
  onFilterChange?: (filter: FeatureTreeFilter) => void;
  onSelectRequirement: (reqId: string, version?: VersionSelector) => void;
  onSelectVersion?: (reqId: string, version: VersionSelector) => void;
  onSelectScreen: (reqId: string, screenId: string) => void;
  onJumpToDocument?: (highlight: LinkedHighlightState) => void;
  onClearLinkedHighlight?: () => void;
  className?: string;
}

function pickText(text: LocalizedText, locale: WorkbenchLocale): string {
  return locale === 'en' ? text.en : text.zh;
}

function formatVersionLabel(version: VersionSelector, locale: WorkbenchLocale): string {
  if (version === 'draft') {
    return locale === 'en' ? 'Draft' : '当前草稿';
  }
  return `v${version}`;
}

function formatReqStatusLabel(status: RequirementItem['status'], locale: WorkbenchLocale): string {
  switch (status) {
    case 'draft':
      return locale === 'en' ? 'Draft' : '草稿';
    case 'in_review':
      return locale === 'en' ? 'In Review' : '评审中';
    case 'confirmed':
      return locale === 'en' ? 'Locked' : '已锁定';
    case 'drifted':
      return locale === 'en' ? 'Drifted' : '待同步';
  }
}

function formatScreenKindLabel(kind: PrototypeScreen['kind'], locale: WorkbenchLocale): string {
  switch (kind) {
    case 'drawer':
      return locale === 'en' ? 'Drawer' : '抽屉';
    case 'dialog':
      return locale === 'en' ? 'Dialog' : '弹窗';
    case 'screen':
      return locale === 'en' ? 'Screen' : '页面';
  }
}

interface ScreenTreeNode {
  screen: PrototypeScreen;
  children: ScreenTreeNode[];
}

interface ProjectPrototypeInventoryProps {
  locale: WorkbenchLocale;
  groups: readonly FeatureGroup[];
  requirements: readonly RequirementItem[];
  screens: readonly PrototypeScreen[];
  selectedScreenId: string | null;
  onSelectScreen: (screenId: string) => void;
}

export function ProjectPrototypeInventory({
  locale,
  groups,
  requirements,
  screens,
  selectedScreenId,
  onSelectScreen,
}: ProjectPrototypeInventoryProps) {
  const groupByRequirement = new Map(requirements.map((item) => [item.id, item.groupId]));
  const knownGroups = new Set(groups.map((group) => group.id));
  const screensByGroup = new Map<string | undefined, PrototypeScreen[]>();
  for (const screen of screens) {
    const groupId = [screen.reqId, ...screen.dependencies.map((ref) => ref.reqId)]
      .map((reqId) => groupByRequirement.get(reqId))
      .find((id) => id !== undefined && knownGroups.has(id));
    const grouped = screensByGroup.get(groupId) ?? [];
    grouped.push(screen);
    screensByGroup.set(groupId, grouped);
  }

  const renderScreen = ({ screen, children }: ScreenTreeNode): ReactElement => (
    <li key={screen.id}>
      <button
        type="button"
        className="wb-project-inventory-page"
        aria-current={screen.id === selectedScreenId ? 'page' : undefined}
        onClick={() => onSelectScreen(screen.id)}
      >
        {screen.name[locale]}
      </button>
      {children.length > 0 && <ul>{children.map(renderScreen)}</ul>}
    </li>
  );
  const ungrouped = screensByGroup.get(undefined);
  const sections = groups.flatMap((group) => {
    const entries = screensByGroup.get(group.id);
    return entries ? [{ id: group.id, name: group.name[locale], entries }] : [];
  });

  return (
    <nav className="wb-tree-col wb-project-inventory" aria-label={locale === 'zh' ? '原型页面目录' : 'Prototype pages'}>
      {sections.map(({ id, name, entries }) => (
        <details key={id} open>
          <summary className="wb-tree-group-summary">{name}</summary>
          <ul>{buildScreenHierarchy(entries).map(renderScreen)}</ul>
        </details>
      ))}
      {ungrouped && (
        <details open>
          <summary className="wb-tree-group-summary">
            {sections.length === 0
              ? (locale === 'zh' ? '项目页面' : 'Project pages')
              : (locale === 'zh' ? '未分组页面' : 'Ungrouped pages')}
          </summary>
          <ul>{buildScreenHierarchy(ungrouped).map(renderScreen)}</ul>
        </details>
      )}
    </nav>
  );
}

function buildScreenHierarchy(reqScreens: readonly PrototypeScreen[]): ScreenTreeNode[] {
  const byId = new Map<string, PrototypeScreen>();
  for (const screen of reqScreens) {
    byId.set(screen.id, screen);
  }

  const childrenByParent = new Map<string, PrototypeScreen[]>();
  const roots: PrototypeScreen[] = [];

  for (const screen of reqScreens) {
    const parentId = screen.parentId ?? null;
    if (parentId && parentId !== screen.id && byId.has(parentId)) {
      const list = childrenByParent.get(parentId) ?? [];
      list.push(screen);
      childrenByParent.set(parentId, list);
    } else {
      roots.push(screen);
    }
  }

  const visited = new Set<string>();
  const toNode = (screen: PrototypeScreen): ScreenTreeNode => {
    visited.add(screen.id);
    const rawChildren = childrenByParent.get(screen.id) ?? [];
    const childNodes: ScreenTreeNode[] = [];
    for (const child of rawChildren) {
      if (!visited.has(child.id)) {
        childNodes.push(toNode(child));
      }
    }
    return { screen, children: childNodes };
  };

  const nodes = roots.map(toNode);
  for (const screen of reqScreens) {
    if (!visited.has(screen.id)) nodes.push(toNode(screen));
  }
  return nodes;
}

/**
 * Left-sidebar Product Feature Tree for the unified workbench.
 * Organizes requirements under collapsible FeatureGroups with nested
 * version baselines and linked prototype screens (plus child drawers/dialogs).
 */
export function ProductFeatureTree({
  locale = 'zh',
  groups,
  requirements,
  screens,
  annotations = [],
  selectedReqId,
  selectedVersion,
  selectedScreenId = null,
  linkedHighlight = null,
  filter,
  onFilterChange,
  onSelectRequirement,
  onSelectVersion,
  onSelectScreen,
  onJumpToDocument,
  onClearLinkedHighlight,
  className,
}: ProductFeatureTreeProps): ReactElement {
  const [internalFilter, setInternalFilter] = useState<FeatureTreeFilter>('all');
  const activeFilter = filter ?? internalFilter;

  const setActiveFilter = (next: FeatureTreeFilter) => {
    if (filter === undefined) {
      setInternalFilter(next);
    }
    onFilterChange?.(next);
  };

  const openAnnotationCountByScreen = useMemo(() => {
    const counts = new Map<string, number>();
    for (const ann of annotations) {
      if (!ann.resolved) {
        counts.set(ann.screenId, (counts.get(ann.screenId) ?? 0) + 1);
      }
    }
    return counts;
  }, [annotations]);

  const screensByReq = useMemo(() => {
    const map = new Map<string, PrototypeScreen[]>();
    for (const screen of screens) {
      const existing = map.get(screen.reqId) ?? [];
      existing.push(screen);
      map.set(screen.reqId, existing);
    }
    return map;
  }, [screens]);

  const reqById = useMemo(() => {
    const map = new Map<string, RequirementItem>();
    for (const req of requirements) {
      map.set(req.id, req);
    }
    return map;
  }, [requirements]);

  const outdatedReqIds = useMemo(() => {
    const ids = new Set<string>();
    for (const req of requirements) {
      const reqScreens = screensByReq.get(req.id) ?? [];
      if (req.status === 'drifted' || reqScreens.some((s) => s.status === 'outdated')) {
        ids.add(req.id);
      }
    }
    return ids;
  }, [requirements, screensByReq]);

  const filteredRequirements = useMemo(() => {
    if (activeFilter === 'all') {
      return requirements;
    }
    return requirements.filter((req) => outdatedReqIds.has(req.id));
  }, [activeFilter, outdatedReqIds, requirements]);

  const sortedGroups = useMemo(() => {
    return [...groups].sort((a, b) => a.order - b.order);
  }, [groups]);

  const groupedSections = useMemo(() => {
    const knownGroupIds = new Set(sortedGroups.map((g) => g.id));
    const reqsByGroup = new Map<string, RequirementItem[]>();
    const ungrouped: RequirementItem[] = [];

    for (const req of filteredRequirements) {
      if (knownGroupIds.has(req.groupId)) {
        const list = reqsByGroup.get(req.groupId) ?? [];
        list.push(req);
        reqsByGroup.set(req.groupId, list);
      } else {
        ungrouped.push(req);
      }
    }

    const sections: Array<{ group: FeatureGroup; items: RequirementItem[] }> = [];
    for (const group of sortedGroups) {
      const items = reqsByGroup.get(group.id) ?? [];
      if (items.length > 0 || activeFilter === 'all') {
        sections.push({ group, items });
      }
    }

    if (ungrouped.length > 0) {
      sections.push({
        group: {
          id: '__ungrouped__',
          projectId: ungrouped[0]?.projectId ?? '',
          name: { zh: '未分组需求', en: 'Ungrouped' },
          order: Number.MAX_SAFE_INTEGER,
        },
        items: ungrouped,
      });
    }

    return sections;
  }, [activeFilter, filteredRequirements, sortedGroups]);

  const highlightedReq = linkedHighlight ? reqById.get(linkedHighlight.reqId) : undefined;
  const highlightedVersion: VersionSelector =
    linkedHighlight && selectedReqId === linkedHighlight.reqId
      ? selectedVersion
      : highlightedReq?.currentVersion ?? 'draft';

  const renderScreenNode = (reqId: string, node: ScreenTreeNode, depth: number): ReactElement => {
    const { screen, children } = node;
    const isSelected = selectedReqId === reqId && selectedScreenId === screen.id;
    const isLinked = linkedHighlight?.reqId === reqId && linkedHighlight.screenId === screen.id;
    const openCount = openAnnotationCountByScreen.get(screen.id) ?? 0;

    const itemClasses = [
      'wb-tree-screen-item',
      depth > 0 ? 'wb-tree-screen-child' : '',
      isSelected ? 'is-selected' : '',
      isLinked ? 'is-linked-highlight' : '',
    ]
      .filter(Boolean)
      .join(' ');

    return (
      <div key={screen.id} className="wb-tree-screen-node" data-screen-id={screen.id}>
        <button
          type="button"
          className={itemClasses}
          aria-current={isSelected ? 'true' : undefined}
          onClick={() => onSelectScreen(reqId, screen.id)}
        >
          <span className="wb-tree-screen-main">
            {screen.kind !== 'screen' && (
              <span className="wb-tree-kind-tag">{formatScreenKindLabel(screen.kind, locale)}</span>
            )}
            <span className="wb-tree-screen-name">{pickText(screen.name, locale)}</span>
          </span>
          <span className="wb-tree-screen-meta">
            {screen.status === 'outdated' && (
              <span className="wb-status-pill is-outdated">
                {locale === 'en' ? 'outdated' : '待同步'}
              </span>
            )}
            {screen.status === 'generating' && (
              <span className="wb-status-pill is-generating">
                {locale === 'en' ? 'generating' : '生成中'}
              </span>
            )}
            {openCount > 0 && (
              <span
                className="wb-badge-count"
                title={locale === 'en' ? `${openCount} open annotations` : `${openCount} 条待处理批注`}
              >
                {openCount}
              </span>
            )}
            {isLinked && <span className="wb-link-dot" aria-hidden="true" />}
          </span>
        </button>
        {children.length > 0 && (
          <div className="wb-tree-screen-children">
            {children.map((child) => renderScreenNode(reqId, child, depth + 1))}
          </div>
        )}
      </div>
    );
  };

  return (
    <aside
      className={['wb-feature-tree', className].filter(Boolean).join(' ')}
      aria-label={locale === 'en' ? 'Product feature tree' : '产品功能树'}
    >
      <div className="wb-tree-filters" role="group" aria-label={locale === 'en' ? 'Filter requirements' : '筛选需求'}>
        <button
          type="button"
          className={['wb-filter-pill', activeFilter === 'all' ? 'is-active' : ''].filter(Boolean).join(' ')}
          aria-pressed={activeFilter === 'all'}
          onClick={() => setActiveFilter('all')}
        >
          {locale === 'en' ? 'All' : '全部'}
          <span className="wb-filter-count">{requirements.length}</span>
        </button>
        <button
          type="button"
          className={['wb-filter-pill', activeFilter === 'outdated' ? 'is-active' : ''].filter(Boolean).join(' ')}
          aria-pressed={activeFilter === 'outdated'}
          onClick={() => setActiveFilter('outdated')}
        >
          {locale === 'en' ? 'Outdated prototypes' : '原型待同步'}
          <span className="wb-filter-count">{outdatedReqIds.size}</span>
        </button>
      </div>

      {linkedHighlight && (
        <div
          className="wb-link-banner"
          role="status"
          title={linkedHighlight.sourceLabel}
        >
          <span className="wb-link-dot" aria-hidden="true" />
          <span className="wb-link-banner-text">
            {highlightedReq ? pickText(highlightedReq.title, locale) : linkedHighlight.reqId}
            {' · '}
            {formatVersionLabel(highlightedVersion, locale)}
          </span>
          {onJumpToDocument && (
            <button
              type="button"
              className="wb-link-banner-action"
              onClick={() => onJumpToDocument(linkedHighlight)}
            >
              {locale === 'en' ? 'Jump to doc' : '跳到文档'}
            </button>
          )}
          {onClearLinkedHighlight && (
            <button
              type="button"
              className="wb-link-banner-close"
              aria-label={locale === 'en' ? 'Clear highlight' : '清除定位'}
              onClick={onClearLinkedHighlight}
            >
              ×
            </button>
          )}
        </div>
      )}

      <div className="wb-tree-groups">
        {groupedSections.length === 0 ? (
          <div className="wb-tree-empty">
            {activeFilter === 'outdated'
              ? locale === 'en'
                ? 'All prototypes are aligned with requirements.'
                : '当前没有待同步的原型页面。'
              : locale === 'en'
                ? 'No requirements in this project yet.'
                : '当前项目暂无需求模块。'}
          </div>
        ) : (
          groupedSections.map(({ group, items }) => (
            <details key={group.id} className="wb-tree-group" open>
              <summary className="wb-tree-group-summary">
                <span className="wb-tree-group-title">{pickText(group.name, locale)}</span>
                <span className="wb-tree-group-count">{items.length}</span>
              </summary>
              <div className="wb-tree-group-items">
                {items.map((req) => {
                  const isReqSelected = selectedReqId === req.id;
                  const isReqLinked = linkedHighlight?.reqId === req.id;
                  const reqScreens = screensByReq.get(req.id) ?? [];
                  const screenHierarchy = buildScreenHierarchy(reqScreens);
                  const sortedVersions = [...req.versions].sort((a, b) => b.version - a.version);

                  const reqRowClasses = [
                    'wb-tree-req-row',
                    isReqSelected ? 'is-selected' : '',
                    isReqLinked ? 'is-linked-highlight' : '',
                  ]
                    .filter(Boolean)
                    .join(' ');

                  return (
                    <div key={req.id} className="wb-tree-req-block" data-req-id={req.id}>
                      <button
                        type="button"
                        className={reqRowClasses}
                        aria-current={isReqSelected ? 'true' : undefined}
                        onClick={() => onSelectRequirement(req.id)}
                      >
                        <span className="wb-tree-req-title">{pickText(req.title, locale)}</span>
                        <span className="wb-tree-req-meta">
                          <span className={`wb-status-pill is-${req.status}`}>
                            {formatReqStatusLabel(req.status, locale)}
                          </span>
                          {isReqLinked && <span className="wb-link-dot" aria-hidden="true" />}
                        </span>
                      </button>

                      <div className="wb-tree-req-nested">
                        <div className="wb-tree-sublist" aria-label={locale === 'en' ? 'Version baselines' : '版本基线'}>
                          <div className="wb-tree-sublist-label">
                            {locale === 'en' ? 'Version baselines' : '版本基线'}
                          </div>
                          <div className="wb-tree-version-list">
                            <button
                              type="button"
                              className={[
                                'wb-tree-version-item',
                                isReqSelected && selectedVersion === 'draft' ? 'is-selected' : '',
                              ]
                                .filter(Boolean)
                                .join(' ')}
                              onClick={() =>
                                (onSelectVersion ?? onSelectRequirement)(req.id, 'draft')
                              }
                            >
                              <span>{formatVersionLabel('draft', locale)}</span>
                            </button>
                            {sortedVersions.map((snap) => {
                              const isVerSelected =
                                isReqSelected && selectedVersion === snap.version;
                              return (
                                <button
                                  key={snap.version}
                                  type="button"
                                  className={[
                                    'wb-tree-version-item',
                                    isVerSelected ? 'is-selected' : '',
                                  ]
                                    .filter(Boolean)
                                    .join(' ')}
                                  onClick={() =>
                                    (onSelectVersion ?? onSelectRequirement)(req.id, snap.version)
                                  }
                                >
                                  <span>v{snap.version}</span>
                                  {snap.status === 'in_review' && (
                                    <span className="wb-status-pill is-in_review">
                                      {locale === 'en' ? 'review' : '评审'}
                                    </span>
                                  )}
                                </button>
                              );
                            })}
                          </div>
                        </div>

                        {screenHierarchy.length > 0 && (
                          <div
                            className="wb-tree-sublist"
                            aria-label={locale === 'en' ? 'Linked prototype screens' : '关联原型页面'}
                          >
                            <div className="wb-tree-sublist-label">
                              {locale === 'en' ? 'Prototype screens' : '关联原型'}
                            </div>
                            <div className="wb-tree-screen-list">
                              {screenHierarchy.map((node) => renderScreenNode(req.id, node, 0))}
                            </div>
                          </div>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            </details>
          ))
        )}
      </div>
    </aside>
  );
}
