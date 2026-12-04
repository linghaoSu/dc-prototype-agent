import { useMemo, useState, type FormEvent, type ReactNode } from 'react';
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
      onSubmit={submit}
    >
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

export function ProjectOverviewView({
  locale,
  project,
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
                ? `评审中 ${project.reviewingCount}`
                : `Reviewing ${project.reviewingCount}`}
            </span>
            {project.outdatedScreensCount > 0 ? (
              <>
                <span>·</span>
                <span style={{ color: 'var(--red)' }}>
                  {isZh
                    ? `${project.outdatedScreensCount} 个原型待同步`
                    : `${project.outdatedScreensCount} outdated screens`}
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
              {isZh ? '全局交互流程图 (User Flow)' : 'Project User Flow Canvas'}
            </h2>
            <span className="wb-badge">
              {isZh
                ? `${userFlow.nodes.length} 页面 · ${userFlow.edges.length} 流转`
                : `${userFlow.nodes.length} nodes · ${userFlow.edges.length} edges`}
            </span>
          </div>
          <div className="wb-userflow-canvas">
            <div className="wb-userflow-nodes">
              {userFlow.nodes.map((node) => (
                <button
                  key={node.id}
                  type="button"
                  className="wb-userflow-node"
                  onClick={() => onOpenPrototypeWorkspace(node.reqId, node.screenId)}
                >
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6, width: '100%' }}>
                    <span className="wb-soft" style={{ fontSize: 11 }}>{node.groupName[locale]}</span>
                    <span className={`wb-badge ${node.status === 'outdated' ? 'is-danger' : 'is-success'}`}>
                      {node.kind}
                    </span>
                  </div>
                  <strong style={{ fontSize: 13, color: 'var(--text-strong)' }}>{node.title[locale]}</strong>
                </button>
              ))}
            </div>
            {userFlow.edges.length > 0 ? (
              <div className="wb-userflow-edges">
                {userFlow.edges.map((edge) => {
                  const fromNode = userFlow.nodes.find((n) => n.screenId === edge.fromScreenId);
                  const toNode = userFlow.nodes.find((n) => n.screenId === edge.toScreenId);
                  return (
                    <span key={edge.id} className="wb-badge">
                      {fromNode?.title[locale] ?? edge.fromScreenId} → {toNode?.title[locale] ?? edge.toScreenId}
                      {edge.label[locale] ? `（${edge.label[locale]}）` : ''}
                    </span>
                  );
                })}
              </div>
            ) : null}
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
