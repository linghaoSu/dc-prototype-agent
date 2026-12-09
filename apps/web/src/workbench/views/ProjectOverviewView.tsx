import { useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { fetchProjectPreviewBaseHref } from '../../providers/registry';
import type {
  DepartmentInfo,
  FeatureGroup,
  FeishuGateSummary,
  LocalizedText,
  ProjectSummary,
  PrototypeScreen,
  RequirementItem,
  RequirementLifecycleStatus,
  UserFlowGraph,
  WorkbenchLocale,
} from '../types';

export interface ProjectOverviewViewProps {
  locale: WorkbenchLocale;
  project: ProjectSummary;
  liveProjectId?: string;
  department?: DepartmentInfo;
  featureGroups: FeatureGroup[];
  requirements: RequirementItem[];
  screens: PrototypeScreen[];
  userFlow?: UserFlowGraph;
  userFlowStatus?: 'loading' | 'error';
  feishuGate?: FeishuGateSummary;
  onNewRequirement: () => void;
  onSaveFeatureGroup?: (name: LocalizedText, groupId?: string) => Promise<void>;
  onOpenRequirement: (reqId: string) => void;
  onOpenPrototypeWorkspace: (reqId?: string, screenId?: string) => void;
  onUpdateFeishuTarget?: (target: NonNullable<ProjectSummary['feishuTarget']>) => void;
  renderFeishuTargetPicker?: (onClose: () => void) => ReactNode;
  onOpenFeishuSettings?: () => void;
}

function FeatureGroupEditor({ locale, group, onSave, onClose }: {
  locale: WorkbenchLocale;
  group: FeatureGroup | null;
  onSave: NonNullable<ProjectOverviewViewProps['onSaveFeatureGroup']>;
  onClose: () => void;
}) {
  const isZh = locale === 'zh';
  const [name, setName] = useState<LocalizedText>(group?.name ?? { zh: '', en: '' });
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const zh = name.zh.trim();
  const en = name.en.trim();

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (saving || !(zh || en)) return;
    setSaving(true);
    setError('');
    try {
      await onSave({ zh: zh || en, en: en || zh }, group?.id);
      onClose();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : isZh ? '保存分组失败' : 'Could not save the group');
    } finally {
      setSaving(false);
    }
  }

  return (
    <form
      className="wb-panel-card"
      aria-label={group ? (isZh ? '重命名分组' : 'Rename Group') : (isZh ? '新建分组' : 'New Group')}
      aria-describedby="wb-feature-group-instructions"
      onSubmit={submit}
    >
      <p id="wb-feature-group-instructions" className="wb-muted">{isZh
        ? '分组用于整理需求。填写任一名称即可，留空的语言会沿用已填写的名称。'
        : 'Groups organize requirements. Enter a name in either language. The other language uses the same name if left blank.'}</p>
      <label className="wb-field">
        <span className="wb-field-label">{isZh ? '中文名称' : 'Chinese Name'}</span>
        <input
          className="wb-input" value={name.zh} disabled={saving} autoFocus
          onChange={(event) => setName({ ...name, zh: event.target.value })}
        />
      </label>
      <label className="wb-field">
        <span className="wb-field-label">{isZh ? '英文名称' : 'English Name'}</span>
        <input
          className="wb-input" value={name.en} disabled={saving}
          onChange={(event) => setName({ ...name, en: event.target.value })}
        />
      </label>
      {error ? <p className="wb-muted" role="alert">{error}</p> : null}
      <div className="wb-header-actions">
        <button type="button" className="wb-btn wb-btn-sm" onClick={onClose} disabled={saving}>
          {isZh ? '取消' : 'Cancel'}
        </button>
        <button type="submit" className="wb-btn-primary wb-btn-sm" disabled={saving || !(zh || en)}>
          {saving ? (isZh ? '保存中…' : 'Saving…') : (isZh ? '保存分组' : 'Save Group')}
        </button>
      </div>
    </form>
  );
}

function statusBadgeMeta(
  status: RequirementLifecycleStatus,
  isZh: boolean,
): { label: string; className: string } {
  switch (status) {
    case 'confirmed':
      return {
        label: isZh ? '已确认' : 'Confirmed',
        className: 'is-success',
      };
    case 'in_review':
      return {
        label: isZh ? '评审中' : 'In Review',
        className: 'is-brand',
      };
    case 'drifted':
      return {
        label: isZh ? '原型已漂移' : 'Drifted',
        className: 'is-danger',
      };
    case 'draft':
    default:
      return {
        label: isZh ? '草稿' : 'Draft',
        className: 'is-warning',
      };
  }
}

const THUMB_VIEWPORT_WIDTH = 1280;

function PrototypeCardThumbnail({
  previewUrl,
  label,
  isZh,
  onOpen,
}: {
  previewUrl: string | null;
  label: string;
  isZh: boolean;
  onOpen: () => void;
}) {
  const containerRef = useRef<HTMLButtonElement>(null);
  const [width, setWidth] = useState(240);
  const [visible, setVisible] = useState(typeof IntersectionObserver === 'undefined');

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const measure = () => {
      if (el.clientWidth > 0) setWidth(el.clientWidth);
    };
    measure();
    let resizeObserver: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined') {
      resizeObserver = new ResizeObserver(([entry]) => {
        if (entry && entry.contentRect.width > 0) setWidth(entry.contentRect.width);
      });
      resizeObserver.observe(el);
    }
    let intersectionObserver: IntersectionObserver | null = null;
    if (!visible && typeof IntersectionObserver !== 'undefined') {
      intersectionObserver = new IntersectionObserver(
        (entries) => {
          if (entries.some((entry) => entry.isIntersecting)) {
            setVisible(true);
            intersectionObserver?.disconnect();
          }
        },
        { rootMargin: '160px' },
      );
      intersectionObserver.observe(el);
    }
    return () => {
      resizeObserver?.disconnect();
      intersectionObserver?.disconnect();
    };
  }, [visible]);

  const scale = width / THUMB_VIEWPORT_WIDTH;

  return (
    <button
      ref={containerRef}
      type="button"
      className="wb-userflow-thumb"
      aria-label={isZh ? `预览 ${label}` : `Preview ${label}`}
      onClick={onOpen}
    >
      {previewUrl && visible ? (
        <iframe
          className="wb-userflow-thumb-frame"
          title={label}
          src={previewUrl}
          sandbox="allow-scripts"
          referrerPolicy="no-referrer"
          loading="lazy"
          tabIndex={-1}
          aria-hidden="true"
          style={{ transform: `scale(${scale})` }}
        />
      ) : (
        <span className="wb-userflow-thumb-placeholder" aria-hidden="true">
          {previewUrl ? (isZh ? '加载预览…' : 'Loading preview…') : label}
        </span>
      )}
    </button>
  );
}

export function ProjectOverviewView({
  locale,
  project,
  liveProjectId,
  department,
  featureGroups,
  requirements,
  screens,
  userFlow,
  userFlowStatus,
  feishuGate,
  onNewRequirement,
  onSaveFeatureGroup,
  onOpenRequirement,
  onOpenPrototypeWorkspace,
  onUpdateFeishuTarget,
  renderFeishuTargetPicker,
  onOpenFeishuSettings,
}: ProjectOverviewViewProps) {
  const isZh = locale === 'zh';
  const [editingGroup, setEditingGroup] = useState<{ id: string | null } | null>(null);
  const [editingTarget, setEditingTarget] = useState(false);
  const [spaceNameInput, setSpaceNameInput] = useState(
    project.feishuTarget?.spaceName ?? (isZh ? '产研知识库' : 'Product Space'),
  );
  const [folderLabelInput, setFolderLabelInput] = useState(
    project.feishuTarget?.folderLabel ?? '/Requirements',
  );

  const sortedGroups = useMemo(
    () => [...featureGroups].sort((a, b) => a.order - b.order),
    [featureGroups],
  );
  const groupEditor = editingGroup?.id === null
    ? 'new'
    : featureGroups.find((group) => group.id === editingGroup?.id) ?? null;

  const screensByReqId = useMemo(() => {
    const map = new Map<string, PrototypeScreen[]>();
    for (const screen of screens) {
      const list = map.get(screen.reqId) ?? [];
      list.push(screen);
      map.set(screen.reqId, list);
    }
    return map;
  }, [screens]);

  const groupedSections = useMemo(() => {
    const knownGroupIds = new Set(sortedGroups.map((g) => g.id));
    const sections = sortedGroups.map((group) => ({
      id: group.id,
      name: group.name[locale] || group.name[isZh ? 'en' : 'zh'],
      items: requirements.filter((r) => r.groupId === group.id),
      editable: true,
    }));
    const ungrouped = requirements.filter((r) => !knownGroupIds.has(r.groupId));
    if (ungrouped.length > 0) {
      sections.push({
        id: '__ungrouped__',
        name: isZh ? '未分组需求' : 'Ungrouped',
        items: ungrouped,
        editable: false,
      });
    }
    return sections;
  }, [isZh, locale, requirements, sortedGroups]);

  const firstScreen = screens.find(({ id }) => id === 'index.html') ?? screens[0];
  const firstReq = requirements[0];
  const reviewingCount = requirements.filter((item) => item.status === 'in_review').length;
  const outdatedCount = screens.filter((screen) => screen.status === 'outdated').length;
  const flowNodes = new Map(userFlow?.nodes.map((node) => [node.screenId, node]) ?? []);
  const screensById = useMemo(
    () => new Map(screens.map((screen) => [screen.id, screen])),
    [screens],
  );
  const [previewState, setPreviewState] = useState<{ projectId: string; bases: Record<string, string> } | null>(null);

  const dirSampleFiles = useMemo(() => {
    const dirs = new Map<string, string>();
    for (const node of userFlow?.nodes ?? []) {
      const slash = node.screenId.lastIndexOf('/');
      const dir = slash >= 0 ? node.screenId.slice(0, slash) : '';
      if (!dirs.has(dir)) dirs.set(dir, node.screenId);
    }
    return [...dirs.entries()];
  }, [userFlow]);

  useEffect(() => {
    if (!liveProjectId || dirSampleFiles.length === 0) return;
    let active = true;
    void Promise.all(
      dirSampleFiles.map(async ([dir, sampleFile]) => {
        const scope = await fetchProjectPreviewBaseHref(liveProjectId, sampleFile);
        return [dir, scope?.href ?? null] as const;
      }),
    ).then((entries) => {
      if (!active) return;
      const bases: Record<string, string> = {};
      for (const [dir, href] of entries) {
        if (href) bases[dir] = href;
      }
      setPreviewState({ projectId: liveProjectId, bases });
    });
    return () => { active = false; };
  }, [liveProjectId, dirSampleFiles]);

  const previewBaseByDir = liveProjectId && previewState?.projectId === liveProjectId ? previewState.bases : {};

  const previewUrlFor = (screenId: string): string | null => {
    const slash = screenId.lastIndexOf('/');
    const dir = slash >= 0 ? screenId.slice(0, slash) : '';
    const baseHref = previewBaseByDir[dir];
    if (!baseHref) return null;
    const filename = slash >= 0 ? screenId.slice(slash + 1) : screenId;
    try {
      const url = new URL(encodeURIComponent(filename), baseHref);
      const mtime = screensById.get(screenId)?.previewMtime;
      if (mtime !== undefined) url.searchParams.set('v', String(mtime));
      return url.href;
    } catch {
      return null;
    }
  };

  const handleSaveFeishuTarget = () => {
    const trimmedSpace = spaceNameInput.trim();
    const trimmedFolder = folderLabelInput.trim();
    if (!trimmedSpace || !trimmedFolder) {
      return;
    }
    onUpdateFeishuTarget?.({
      spaceId: project.feishuTarget?.spaceId ?? 'space-default',
      spaceName: trimmedSpace,
      parentNodeToken: project.feishuTarget?.parentNodeToken ?? 'node-root',
      folderLabel: trimmedFolder,
    });
    setEditingTarget(false);
  };

  return (
    <div className="wb-page">
      <header className="wb-page-header">
        <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            <h1 className="wb-page-title">{project.name[locale]}</h1>
            {department ? (
              <span className="wb-badge">{department.name[locale]}</span>
            ) : null}
            <span className="wb-badge wb-mono">{project.repoSlug}</span>
            {project.designSystemId ? (
              <span className="wb-badge wb-mono" title={project.designSystemId}>
                {project.designSystemId.replace(/^user:/u, '')}
              </span>
            ) : null}
          </div>

          <div className="wb-row-meta">
            <span>
              {isZh
                ? `共 ${requirements.length} 项需求 · ${screens.length} 个原型画布`
                : `${requirements.length} requirements · ${screens.length} screens`}
            </span>
            <span>·</span>
            <span>
              {isZh
                ? `评审中 ${reviewingCount}`
                : `Reviewing ${reviewingCount}`}
            </span>
            {outdatedCount > 0 ? (
              <>
                <span>·</span>
                <span style={{ color: 'var(--red)' }}>
                  {isZh
                    ? `${outdatedCount} 个原型待同步`
                    : `${outdatedCount} outdated screens`}
                </span>
              </>
            ) : null}
          </div>
        </div>

        <div className="wb-header-actions">
          <button
            type="button"
            className="wb-btn"
            onClick={() =>
              onOpenPrototypeWorkspace(
                firstScreen?.reqId ?? firstReq?.id,
                firstScreen?.id,
              )
            }
          >
            {isZh ? '原型工作区' : 'Prototype Workspace'}
          </button>

          {onSaveFeatureGroup ? (
            <button type="button" className="wb-btn" onClick={() => setEditingGroup({ id: null })} disabled={groupEditor !== null}>
              {isZh ? '新建分组' : 'New Group'}
            </button>
          ) : null}

          <button
            type="button"
            className="wb-btn-primary"
            onClick={onNewRequirement}
          >
            {isZh ? '+ 新建需求' : '+ New Requirement'}
          </button>
        </div>
      </header>

      {groupEditor === 'new' && onSaveFeatureGroup ? (
        <FeatureGroupEditor locale={locale} group={null} onSave={onSaveFeatureGroup} onClose={() => setEditingGroup(null)} />
      ) : null}

      <div className="wb-feishu-bar">
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          <span className="wb-badge is-brand">
            {isZh ? '飞书同步目录' : 'Feishu Target'}
          </span>
          {project.feishuTarget ? (
            <span style={{ color: 'var(--text-strong)', fontWeight: 600 }}>
              {project.feishuTarget.spaceName} · {project.feishuTarget.folderLabel}
            </span>
          ) : (
            <span className="wb-muted">
              {isZh ? '尚未配置默认写入目录' : 'No default Feishu folder configured'}
            </span>
          )}
          {feishuGate && !feishuGate.allowedWrite ? (
            <button
              type="button"
              className="wb-badge is-danger"
              style={{ cursor: onOpenFeishuSettings ? 'pointer' : 'default' }}
              onClick={() => onOpenFeishuSettings?.()}
            >
              {isZh ? '需完成飞书授权' : 'Feishu Auth Needed'}
            </button>
          ) : null}
        </div>

        <button
          type="button"
          className="wb-btn wb-btn-sm"
          onClick={() => {
            setSpaceNameInput(
              project.feishuTarget?.spaceName ?? (isZh ? '产研知识库' : 'Product Space'),
            );
            setFolderLabelInput(project.feishuTarget?.folderLabel ?? '/Requirements');
            setEditingTarget((prev) => !prev);
          }}
        >
          {editingTarget
            ? isZh
              ? '取消编辑'
              : 'Cancel'
            : isZh
              ? '修改写入目录'
              : 'Edit Target'}
        </button>
      </div>

      {editingTarget && (renderFeishuTargetPicker ? renderFeishuTargetPicker(() => setEditingTarget(false)) : (
        <div className="wb-panel-card">
          <div className="wb-agent-fields">
            <label className="wb-field">
              <span className="wb-field-label">
                {isZh ? '飞书知识空间' : 'Feishu Space'}
              </span>
              <input
                className="wb-input"
                value={spaceNameInput}
                onChange={(event) => setSpaceNameInput(event.target.value)}
              />
            </label>
            <label className="wb-field">
              <span className="wb-field-label">
                {isZh ? '目标目录路径' : 'Folder Path'}
              </span>
              <input
                className="wb-input"
                value={folderLabelInput}
                onChange={(event) => setFolderLabelInput(event.target.value)}
              />
            </label>
          </div>
          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
            <button
              type="button"
              className="wb-btn wb-btn-sm"
              onClick={() => setEditingTarget(false)}
            >
              {isZh ? '取消' : 'Cancel'}
            </button>
            <button
              type="button"
              className="wb-btn-primary wb-btn-sm"
              onClick={handleSaveFeishuTarget}
            >
              {isZh ? '保存飞书目录' : 'Save Feishu Target'}
            </button>
          </div>
        </div>
      ))}

      {screens.length > 0 && userFlowStatus ? (
        <p className="wb-muted" role="status">{userFlowStatus === 'loading'
          ? (isZh ? '正在读取原型流程…' : 'Loading prototype flow…')
          : (isZh ? '暂时无法读取原型流程。' : 'The prototype flow is currently unavailable.')}</p>
      ) : null}

      {userFlow && userFlow.nodes.length > 0 ? (
        <section className="wb-group-block" data-testid="wb-userflow-canvas">
          <div className="wb-section-head">
            <h2 className="wb-section-title">
              {isZh ? '原型页面与流转' : 'Prototype pages and navigation'}
            </h2>
            <span className="wb-badge">
              {isZh
                ? `${userFlow.nodes.length} 页面 · ${userFlow.edges.length} 流转`
                : `${userFlow.nodes.length} nodes · ${userFlow.edges.length} edges`}
            </span>
          </div>
          <div className="wb-userflow-canvas">
            <div className="wb-userflow-nodes">
              {userFlow.nodes.map((node) => {
                const outgoing = userFlow.edges.filter((edge) => edge.fromScreenId === node.screenId);
                const screen = screensById.get(node.screenId);
                const screenName = screen?.name[locale];
                const rawTitle = node.title[locale] !== node.screenId
                  ? node.title[locale]
                  : (screenName && screenName !== node.screenId
                    ? screenName
                    : (node.screenId.split('/').at(-1) ?? node.screenId));
                const showFileSubtitle = rawTitle !== node.screenId && rawTitle !== (node.screenId.split('/').at(-1) ?? node.screenId);
                const previewUrl = liveProjectId ? previewUrlFor(node.screenId) : null;
                return (
                  <article key={node.id} className="wb-userflow-node">
                    {liveProjectId ? (
                      <PrototypeCardThumbnail
                        previewUrl={previewUrl}
                        label={rawTitle}
                        isZh={isZh}
                        onOpen={() => onOpenPrototypeWorkspace(node.reqId, node.screenId)}
                      />
                    ) : null}
                    <div className="wb-userflow-node-meta">
                      <button type="button" className="wb-btn-ghost wb-userflow-open" title={node.screenId}
                        onClick={() => onOpenPrototypeWorkspace(node.reqId, node.screenId)}>
                        {rawTitle}
                      </button>
                      {showFileSubtitle ? (
                        <span className="wb-muted wb-mono wb-userflow-filename" title={node.screenId}>
                          {node.screenId.split('/').at(-1) ?? node.screenId}
                        </span>
                      ) : null}
                      {node.status === 'outdated' && <span className="wb-badge is-danger">{isZh ? '待更新' : 'Outdated'}</span>}
                    </div>
                    {outgoing.length > 0 && <ul className="wb-userflow-edges" aria-label={isZh ? '可前往的页面' : 'Available destinations'}>
                      {outgoing.map((edge) => {
                        const target = flowNodes.get(edge.toScreenId);
                        const destination = target?.title[locale] ?? edge.toScreenId;
                        return <li key={edge.id}>
                          {edge.label[locale] && <span>{edge.label[locale]} </span>}<span aria-hidden="true">→ </span>
                          {target ? <button type="button" className="wb-btn-ghost wb-userflow-open"
                            onClick={() => onOpenPrototypeWorkspace(target.reqId, target.screenId)}>{destination}</button>
                            : <span>{destination}</span>}
                        </li>;
                      })}
                    </ul>}
                  </article>
                );
              })}
            </div>
          </div>
        </section>
      ) : null}

      {groupedSections.map((group) => (
        <section key={group.id} className="wb-group-block">
          <div className="wb-section-head">
            <h2 className="wb-section-title">{group.name}</h2>
            <div className="wb-header-actions">
              <span className="wb-badge">{group.items.length}</span>
              {onSaveFeatureGroup && group.editable ? (
                <button
                  type="button"
                  className="wb-btn wb-btn-sm"
                  aria-label={isZh ? `重命名 ${group.name}` : `Rename ${group.name}`}
                  onClick={() => setEditingGroup({ id: group.id })}
                  disabled={groupEditor !== null}
                >
                  {isZh ? '重命名' : 'Rename'}
                </button>
              ) : null}
            </div>
          </div>

          {onSaveFeatureGroup && groupEditor && groupEditor !== 'new' && groupEditor.id === group.id ? (
            <FeatureGroupEditor locale={locale} group={groupEditor} onSave={onSaveFeatureGroup} onClose={() => setEditingGroup(null)} />
          ) : null}

          <div className="wb-table-wrap">
            <table className="wb-table">
              <thead>
                <tr>
                  <th>{isZh ? '需求标题' : 'Requirement'}</th>
                  <th>{isZh ? '状态' : 'Status'}</th>
                  <th>{isZh ? '版本' : 'Version'}</th>
                  <th>{isZh ? '飞书文档' : 'Feishu Doc'}</th>
                  <th>{isZh ? '关联原型' : 'Prototypes'}</th>
                  <th>{isZh ? '更新时间' : 'Updated'}</th>
                </tr>
              </thead>
              <tbody>
                {group.items.length === 0 ? (
                  <tr>
                    <td colSpan={6} className="wb-muted" style={{ textAlign: 'center', padding: 18 }}>
                      {isZh ? '该功能分组暂无需求' : 'No requirements in this group yet'}
                    </td>
                  </tr>
                ) : (
                  group.items.map((req) => {
                    const meta = statusBadgeMeta(req.status, isZh);
                    const reqScreens = screensByReqId.get(req.id) ?? [];
                    const outdatedCount = reqScreens.filter((s) => s.status === 'outdated').length;
                    return (
                      <tr
                        key={req.id}
                        className="wb-table-row"
                        onClick={() => onOpenRequirement(req.id)}
                      >
                        <td style={{ fontWeight: 600, color: 'var(--text-strong)' }}>
                          {req.title[locale]}
                        </td>
                        <td>
                          <span className={`wb-badge ${meta.className}`}>
                            {meta.label}
                          </span>
                        </td>
                        <td className="wb-mono">
                          {req.currentVersion !== null
                            ? `v${req.currentVersion}`
                            : isZh
                              ? '草稿'
                              : 'Draft'}
                        </td>
                        <td>
                          {req.feishuTitle ? (
                            <span className="wb-badge">
                              {req.feishuTitle}
                            </span>
                          ) : (
                            <span className="wb-soft">
                              {isZh ? '待写入' : 'Pending'}
                            </span>
                          )}
                        </td>
                        <td>
                          {reqScreens.length === 0 ? (
                            <span className="wb-soft">-</span>
                          ) : (
                            <div style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                              <span className="wb-badge">
                                {isZh
                                  ? `${reqScreens.length} 个页面`
                                  : `${reqScreens.length} screens`}
                              </span>
                              {outdatedCount > 0 ? (
                                <span className="wb-badge is-danger">
                                  {isZh
                                    ? `${outdatedCount} 过期`
                                    : `${outdatedCount} outdated`}
                                </span>
                              ) : null}
                            </div>
                          )}
                        </td>
                        <td className="wb-muted">{req.updatedAt}</td>
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>
        </section>
      ))}
    </div>
  );
}
