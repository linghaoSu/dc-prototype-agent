import { useEffect, useMemo, useState, type FormEvent, type ReactNode } from 'react';
import { GitBranch, LayoutGrid, Workflow } from 'lucide-react';
import { WorkbenchDropdown } from '../components/WorkbenchDropdown';
import {
  loadProjectRepoMapping,
  resolveRepoForModule,
  saveProjectRepoMapping,
  type ProjectRepoMapping,
  type QaRepoMode,
} from '../components/project-repo-mapping';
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
  onAlignPageToRequirement?: (reqId: string, screenId: string) => Promise<void> | void;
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

function PrototypeCardThumbnail({
  thumbnailUrl,
  label,
  isZh,
  onOpen,
}: {
  thumbnailUrl: string;
  label: string;
  isZh: boolean;
  onOpen: () => void;
}) {
  const [status, setStatus] = useState<'loading' | 'loaded' | 'error'>('loading');

  return (
    <button
      type="button"
      className="wb-userflow-thumb"
      aria-label={isZh ? `预览 ${label}` : `Preview ${label}`}
      onClick={onOpen}
    >
      {status !== 'error' ? (
        <img
          className={`wb-userflow-thumb-img${status === 'loaded' ? ' is-loaded' : ''}`}
          src={thumbnailUrl}
          alt={label}
          loading="lazy"
          decoding="async"
          onLoad={() => setStatus('loaded')}
          onError={() => setStatus('error')}
        />
      ) : null}
      {status !== 'loaded' ? (
        <span className="wb-userflow-thumb-placeholder" aria-hidden="true">
          {status === 'loading' ? (isZh ? '生成预览图…' : 'Rendering preview…') : label}
        </span>
      ) : null}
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
  onAlignPageToRequirement,
  onUpdateFeishuTarget,
  renderFeishuTargetPicker,
  onOpenFeishuSettings,
}: ProjectOverviewViewProps) {
  const isZh = locale === 'zh';
  const [editingGroup, setEditingGroup] = useState<{ id: string | null } | null>(null);
  const [editingTarget, setEditingTarget] = useState(false);
  const [flowViewMode, setFlowViewMode] = useState<'grid' | 'flow'>('grid');
  const [flowReqFilter, setFlowReqFilter] = useState<string>('all');
  const [selectedFlowScreenId, setSelectedFlowScreenId] = useState<string | null>(null);
  const [aligningScreenKey, setAligningScreenKey] = useState<string | null>(null);
  const [editingRepos, setEditingRepos] = useState(false);
  const [repoMapping, setRepoMapping] = useState<ProjectRepoMapping>(() =>
    loadProjectRepoMapping(project.id),
  );
  const [feIdInput, setFeIdInput] = useState(() =>
    repoMapping.frontend ? String(repoMapping.frontend.projectId) : '',
  );
  const [feLabelInput, setFeLabelInput] = useState(() => repoMapping.frontend?.label ?? '');
  const [beIdInput, setBeIdInput] = useState(() =>
    repoMapping.backend ? String(repoMapping.backend.projectId) : '',
  );
  const [beLabelInput, setBeLabelInput] = useState(() => repoMapping.backend?.label ?? '');
  const [qaModeInput, setQaModeInput] = useState<QaRepoMode>(() => repoMapping.qaMode);
  const [qaIdInput, setQaIdInput] = useState(() =>
    repoMapping.qa ? String(repoMapping.qa.projectId) : '',
  );
  const [qaLabelInput, setQaLabelInput] = useState(() => repoMapping.qa?.label ?? '');
  useEffect(() => {
    const loaded = loadProjectRepoMapping(project.id);
    setRepoMapping(loaded);
    setFeIdInput(loaded.frontend ? String(loaded.frontend.projectId) : '');
    setFeLabelInput(loaded.frontend?.label ?? '');
    setBeIdInput(loaded.backend ? String(loaded.backend.projectId) : '');
    setBeLabelInput(loaded.backend?.label ?? '');
    setQaModeInput(loaded.qaMode);
    setQaIdInput(loaded.qa ? String(loaded.qa.projectId) : '');
    setQaLabelInput(loaded.qa?.label ?? '');
  }, [project.id]);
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

  const thumbnailUrlFor = (screenId: string): string | null => {
    if (!liveProjectId) return null;
    const params = new URLSearchParams({ file: screenId });
    const mtime = screensById.get(screenId)?.previewMtime;
    if (mtime !== undefined) params.set('v', String(mtime));
    return `/api/projects/${encodeURIComponent(liveProjectId)}/prototype-thumbnail?${params.toString()}`;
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

      <div className="wb-feishu-bar">
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          <span className="wb-badge">
            <GitBranch size={12} aria-hidden="true" />
            <span>{isZh ? '关联研发仓库' : 'R&D GitLab Repos'}</span>
          </span>
          {repoMapping.frontend || repoMapping.backend || resolveRepoForModule(repoMapping, 'qa') ? (
            <span style={{ color: 'var(--text-strong)', fontSize: 12 }}>
              {isZh ? '前端' : 'FE'}:{' '}
              <code>{repoMapping.frontend ? `${repoMapping.frontend.label} (#${repoMapping.frontend.projectId})` : '-'}</code>
              {' · '}
              {isZh ? '后端' : 'BE'}:{' '}
              <code>{repoMapping.backend ? `${repoMapping.backend.label} (#${repoMapping.backend.projectId})` : '-'}</code>
              {' · '}
              QA:{' '}
              <code>
                {(() => {
                  const qa = resolveRepoForModule(repoMapping, 'qa');
                  if (!qa) return '-';
                  const suffix =
                    repoMapping.qaMode === 'reuse_frontend'
                      ? isZh
                        ? '（复用前端）'
                        : ' (FE)'
                      : repoMapping.qaMode === 'reuse_backend'
                        ? isZh
                          ? '（复用后端）'
                          : ' (BE)'
                        : '';
                  return `${qa.label} (#${qa.projectId})${suffix}`;
                })()}
              </code>
            </span>
          ) : (
            <span className="wb-muted">
              {isZh
                ? '尚未配置前后端/QA GitLab 仓库（评审页生成研发任务单前可在此绑定）'
                : 'No FE/BE/QA GitLab repos bound yet'}
            </span>
          )}
        </div>
        <button
          type="button"
          className="wb-btn wb-btn-sm"
          onClick={() => setEditingRepos((prev) => !prev)}
        >
          {editingRepos
            ? isZh
              ? '取消编辑'
              : 'Cancel'
            : isZh
              ? '配置研发仓库'
              : 'Configure Repos'}
        </button>
      </div>

      {editingRepos && (
        <div className="wb-panel-card">
          <div className="wb-repo-mapping-grid">
            <div className="wb-repo-mapping-col">
              <span className="wb-field-label">{isZh ? 'FRONTEND 前端仓库' : 'Frontend Repo'}</span>
              <input
                className="wb-input"
                type="number"
                min={1}
                placeholder={isZh ? 'GitLab Project ID（如 4120）' : 'GitLab Project ID'}
                value={feIdInput}
                onChange={(e) => setFeIdInput(e.target.value)}
              />
              <input
                className="wb-input"
                placeholder={isZh ? '仓库路径备注（如 ndx/frontend-ui）' : 'Repo path label'}
                value={feLabelInput}
                onChange={(e) => setFeLabelInput(e.target.value)}
              />
            </div>
            <div className="wb-repo-mapping-col">
              <span className="wb-field-label">{isZh ? 'BACKEND 后端仓库' : 'Backend Repo'}</span>
              <input
                className="wb-input"
                type="number"
                min={1}
                placeholder={isZh ? 'GitLab Project ID（如 4121）' : 'GitLab Project ID'}
                value={beIdInput}
                onChange={(e) => setBeIdInput(e.target.value)}
              />
              <input
                className="wb-input"
                placeholder={isZh ? '仓库路径备注（如 ndx/infery-server）' : 'Repo path label'}
                value={beLabelInput}
                onChange={(e) => setBeLabelInput(e.target.value)}
              />
            </div>
            <div className="wb-repo-mapping-col">
              <span className="wb-field-label">{isZh ? 'QA 测试仓库' : 'QA Repo'}</span>
              <WorkbenchDropdown
                ariaLabel={isZh ? 'QA 仓库模式' : 'QA Repo Mode'}
                size="sm"
                value={qaModeInput}
                options={[
                  {
                    value: 'reuse_frontend',
                    label: isZh ? '复用前端仓库（跟随 FRONTEND）' : 'Reuse Frontend Repo',
                  },
                  {
                    value: 'reuse_backend',
                    label: isZh ? '复用后端仓库（跟随 BACKEND）' : 'Reuse Backend Repo',
                  },
                  {
                    value: 'custom',
                    label: isZh ? '指定独立 QA 仓库' : 'Custom QA Repo',
                  },
                ]}
                onChange={(val) => setQaModeInput(val as QaRepoMode)}
              />
              {qaModeInput === 'custom' && (
                <>
                  <input
                    className="wb-input"
                    type="number"
                    min={1}
                    placeholder={isZh ? 'QA GitLab Project ID' : 'QA Project ID'}
                    value={qaIdInput}
                    onChange={(e) => setQaIdInput(e.target.value)}
                  />
                  <input
                    className="wb-input"
                    placeholder={isZh ? 'QA 仓库路径备注' : 'QA Repo path label'}
                    value={qaLabelInput}
                    onChange={(e) => setQaLabelInput(e.target.value)}
                  />
                </>
              )}
            </div>
          </div>
          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 10 }}>
            <button type="button" className="wb-btn wb-btn-sm" onClick={() => setEditingRepos(false)}>
              {isZh ? '取消' : 'Cancel'}
            </button>
            <button
              type="button"
              className="wb-btn wb-btn-sm wb-btn-primary"
              onClick={() => {
                const parseEntry = (idStr: string, labelStr: string) => {
                  const id = Number.parseInt(idStr.trim(), 10);
                  if (!Number.isFinite(id) || id <= 0) return null;
                  return { projectId: id, label: labelStr.trim() || `GitLab #${id}` };
                };
                const next: ProjectRepoMapping = {
                  frontend: parseEntry(feIdInput, feLabelInput),
                  backend: parseEntry(beIdInput, beLabelInput),
                  qaMode: qaModeInput,
                  qa: qaModeInput === 'custom' ? parseEntry(qaIdInput, qaLabelInput) : null,
                };
                saveProjectRepoMapping(project.id, next);
                setRepoMapping(next);
                setEditingRepos(false);
              }}
            >
              {isZh ? '保存仓库映射' : 'Save Repo Mapping'}
            </button>
          </div>
        </div>
      )}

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

      {userFlow && userFlow.nodes.length > 0 ? (() => {
        const reqById = new Map(requirements.map((r) => [r.id, r]));
        const resolvedReqIdForNode = (node: UserFlowGraph['nodes'][number]): string | null => {
          const screen = screensById.get(node.screenId);
          const depReq = screen?.dependencies[0]?.reqId;
          if (depReq && reqById.has(depReq)) return depReq;
          if (node.reqId && reqById.has(node.reqId)) return node.reqId;
          return null;
        };
        const visibleNodes = userFlow.nodes.filter((node) => {
          if (flowReqFilter === 'all') return true;
          const rid = resolvedReqIdForNode(node);
          if (flowReqFilter === 'unbound') return rid === null;
          return rid === flowReqFilter;
        });
        const activeFlowNode =
          visibleNodes.find((n) => n.screenId === selectedFlowScreenId) ?? visibleNodes[0] ?? null;
        const boundCount = userFlow.nodes.filter((n) => resolvedReqIdForNode(n) !== null).length;

        const handleBindRequirement = async (screenId: string, reqId: string) => {
          if (!onAlignPageToRequirement || !reqId) return;
          setAligningScreenKey(screenId);
          try {
            await onAlignPageToRequirement(reqId, screenId);
          } finally {
            setAligningScreenKey((curr) => (curr === screenId ? null : curr));
          }
        };

        return (
        <section className="wb-group-block" data-testid="wb-userflow-canvas">
          <div className="wb-section-head">
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              <h2 className="wb-section-title">
                {isZh ? '原型页面与流转' : 'Prototype pages and navigation'}
              </h2>
              <span className="wb-badge">
                {isZh
                  ? `${userFlow.nodes.length} 页面 · ${userFlow.edges.length} 流转`
                  : `${userFlow.nodes.length} nodes · ${userFlow.edges.length} edges`}
              </span>
              {requirements.length > 0 && (
                <span className="wb-badge is-brand">
                  {isZh
                    ? `${boundCount}/${userFlow.nodes.length} 已关联需求`
                    : `${boundCount}/${userFlow.nodes.length} linked`}
                </span>
              )}
            </div>
            <div className="wb-header-actions">
              <button
                type="button"
                className={`wb-btn wb-btn-sm ${flowViewMode === 'grid' ? 'wb-btn-primary' : ''}`}
                aria-pressed={flowViewMode === 'grid'}
                onClick={() => setFlowViewMode('grid')}
              >
                <LayoutGrid size={13} aria-hidden="true" />
                <span>{isZh ? '网格缩略图' : 'Grid'}</span>
              </button>
              <button
                type="button"
                className={`wb-btn wb-btn-sm ${flowViewMode === 'flow' ? 'wb-btn-primary' : ''}`}
                aria-pressed={flowViewMode === 'flow'}
                onClick={() => setFlowViewMode('flow')}
              >
                <Workflow size={13} aria-hidden="true" />
                <span>{isZh ? 'Flow 流程视图' : 'Flow View'}</span>
              </button>
            </div>
          </div>

          {requirements.length > 0 && (
            <div className="wb-flow-filter-bar" role="group" aria-label={isZh ? '按需求筛选原型页面' : 'Filter pages by requirement'}>
              <button
                type="button"
                className={`wb-btn wb-btn-sm ${flowReqFilter === 'all' ? 'wb-btn-primary' : ''}`}
                onClick={() => setFlowReqFilter('all')}
              >
                {isZh ? '全部页面' : 'All'}
              </button>
              {requirements.map((req) => (
                <button
                  key={req.id}
                  type="button"
                  className={`wb-btn wb-btn-sm ${flowReqFilter === req.id ? 'wb-btn-primary' : ''}`}
                  onClick={() => setFlowReqFilter(req.id)}
                >
                  {req.title[locale]}
                </button>
              ))}
              <button
                type="button"
                className={`wb-btn wb-btn-sm ${flowReqFilter === 'unbound' ? 'wb-btn-primary' : ''}`}
                onClick={() => setFlowReqFilter('unbound')}
              >
                {isZh ? '未关联需求' : 'Unlinked'}
              </button>
            </div>
          )}

          {flowViewMode === 'flow' ? (
            <div className="wb-flow-split">
              <div className="wb-flow-node-list">
                {visibleNodes.map((node) => {
                  const incoming = userFlow.edges.filter((edge) => edge.toScreenId === node.screenId);
                  const outgoing = userFlow.edges.filter((edge) => edge.fromScreenId === node.screenId);
                  const screen = screensById.get(node.screenId);
                  const screenName = screen?.name[locale];
                  const rawTitle = node.title[locale] !== node.screenId
                    ? node.title[locale]
                    : (screenName && screenName !== node.screenId
                      ? screenName
                      : (node.screenId.split('/').at(-1) ?? node.screenId));
                  const boundReqId = resolvedReqIdForNode(node);
                  const boundReq = boundReqId ? reqById.get(boundReqId) : null;
                  const isSelected = activeFlowNode?.screenId === node.screenId;
                  return (
                    <div
                      key={node.id}
                      role="button"
                      tabIndex={0}
                      className={`wb-flow-card${isSelected ? ' is-selected' : ''}`}
                      onClick={() => setSelectedFlowScreenId(node.screenId)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault();
                          setSelectedFlowScreenId(node.screenId);
                        }
                      }}
                    >
                      <div className="wb-flow-card-head">
                        <strong>{rawTitle}</strong>
                        <span className={`wb-badge ${boundReq ? 'is-brand' : ''}`}>
                          {boundReq ? boundReq.title[locale] : isZh ? '未关联需求' : 'Unlinked'}
                        </span>
                      </div>
                      <div className="wb-flow-card-io">
                        <span className="wb-muted">
                          {incoming.length > 0
                            ? `${isZh ? '来自' : 'From'}: ${incoming.map((e) => flowNodes.get(e.fromScreenId)?.title[locale] ?? e.fromScreenId).join(' / ')}`
                            : isZh
                              ? '入口页（无上游跳转）'
                              : 'Entry page'}
                        </span>
                        {outgoing.length > 0 && (
                          <span className="wb-muted">
                            {`→ ${outgoing.map((e) => flowNodes.get(e.toScreenId)?.title[locale] ?? e.toScreenId).join(' / ')}`}
                          </span>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>

              {activeFlowNode && (() => {
                const incoming = userFlow.edges.filter((edge) => edge.toScreenId === activeFlowNode.screenId);
                const outgoing = userFlow.edges.filter((edge) => edge.fromScreenId === activeFlowNode.screenId);
                const thumb = thumbnailUrlFor(activeFlowNode.screenId);
                const boundReqId = resolvedReqIdForNode(activeFlowNode);
                return (
                  <aside className="wb-flow-inspector">
                    <div className="wb-flow-ins-head">
                      <strong>{activeFlowNode.title[locale]}</strong>
                      <button
                        type="button"
                        className="wb-btn wb-btn-sm wb-btn-primary"
                        onClick={() => onOpenPrototypeWorkspace(boundReqId ?? activeFlowNode.reqId, activeFlowNode.screenId)}
                      >
                        {isZh ? '打开原型' : 'Open'}
                      </button>
                    </div>
                    {thumb && (
                      <PrototypeCardThumbnail
                        key={thumb}
                        thumbnailUrl={thumb}
                        label={activeFlowNode.title[locale]}
                        isZh={isZh}
                        onOpen={() => onOpenPrototypeWorkspace(boundReqId ?? activeFlowNode.reqId, activeFlowNode.screenId)}
                      />
                    )}
                    {onAlignPageToRequirement && requirements.length > 0 && (
                      <div className="wb-flow-ins-section">
                        <span className="wb-field-label">{isZh ? '关联到需求文档' : 'Link to Requirement'}</span>
                        <WorkbenchDropdown
                          ariaLabel={isZh ? '关联需求文档' : 'Link requirement'}
                          size="sm"
                          value={boundReqId ?? ''}
                          disabled={aligningScreenKey === activeFlowNode.screenId}
                          options={[
                            { value: '', label: isZh ? '— 选择要关联的需求 —' : '— Select requirement —' },
                            ...requirements.map((r) => ({ value: r.id, label: r.title[locale] })),
                          ]}
                          onChange={(val) => {
                            if (val) void handleBindRequirement(activeFlowNode.screenId, val);
                          }}
                        />
                      </div>
                    )}
                    <div className="wb-flow-ins-section">
                      <span className="wb-field-label">{isZh ? '从哪一步过来的（上游入口）' : 'Incoming from'}</span>
                      {incoming.length === 0 ? (
                        <span className="wb-muted" style={{ fontSize: 12 }}>
                          {isZh ? '暂无上游跳转记录（入口页或静态导入页）' : 'No upstream transitions'}
                        </span>
                      ) : (
                        <ul className="wb-userflow-edges">
                          {incoming.map((edge) => {
                            const src = flowNodes.get(edge.fromScreenId);
                            return (
                              <li key={edge.id}>
                                <button
                                  type="button"
                                  className="wb-btn-ghost wb-userflow-open"
                                  onClick={() => setSelectedFlowScreenId(edge.fromScreenId)}
                                >
                                  ← {src?.title[locale] ?? edge.fromScreenId}
                                </button>
                                {edge.label[locale] ? <span className="wb-muted"> ({edge.label[locale]})</span> : null}
                              </li>
                            );
                          })}
                        </ul>
                      )}
                    </div>
                    <div className="wb-flow-ins-section">
                      <span className="wb-field-label">{isZh ? '可以跳去哪一步（下游去向）' : 'Outgoing to'}</span>
                      {outgoing.length === 0 ? (
                        <span className="wb-muted" style={{ fontSize: 12 }}>
                          {isZh ? '暂无下游页面跳转' : 'No outgoing transitions'}
                        </span>
                      ) : (
                        <ul className="wb-userflow-edges">
                          {outgoing.map((edge) => {
                            const dst = flowNodes.get(edge.toScreenId);
                            return (
                              <li key={edge.id}>
                                <button
                                  type="button"
                                  className="wb-btn-ghost wb-userflow-open"
                                  onClick={() => setSelectedFlowScreenId(edge.toScreenId)}
                                >
                                  → {dst?.title[locale] ?? edge.toScreenId}
                                </button>
                                {edge.label[locale] ? <span className="wb-muted"> ({edge.label[locale]})</span> : null}
                              </li>
                            );
                          })}
                        </ul>
                      )}
                    </div>
                  </aside>
                );
              })()}
            </div>
          ) : (
          <div className="wb-userflow-canvas">
            <div className="wb-userflow-nodes">
              {visibleNodes.map((node) => {
                const incoming = userFlow.edges.filter((edge) => edge.toScreenId === node.screenId);
                const outgoing = userFlow.edges.filter((edge) => edge.fromScreenId === node.screenId);
                const screen = screensById.get(node.screenId);
                const screenName = screen?.name[locale];
                const rawTitle = node.title[locale] !== node.screenId
                  ? node.title[locale]
                  : (screenName && screenName !== node.screenId
                    ? screenName
                    : (node.screenId.split('/').at(-1) ?? node.screenId));
                const showFileSubtitle = rawTitle !== node.screenId && rawTitle !== (node.screenId.split('/').at(-1) ?? node.screenId);
                const thumbnailUrl = thumbnailUrlFor(node.screenId);
                const boundReqId = resolvedReqIdForNode(node);
                const boundReq = boundReqId ? reqById.get(boundReqId) : null;
                return (
                  <article key={node.id} className="wb-userflow-node">
                    {thumbnailUrl ? (
                      <PrototypeCardThumbnail
                        key={thumbnailUrl}
                        thumbnailUrl={thumbnailUrl}
                        label={rawTitle}
                        isZh={isZh}
                        onOpen={() => onOpenPrototypeWorkspace(boundReqId ?? node.reqId, node.screenId)}
                      />
                    ) : null}
                    <div className="wb-userflow-node-meta">
                      <button type="button" className="wb-btn-ghost wb-userflow-open" title={node.screenId}
                        onClick={() => onOpenPrototypeWorkspace(boundReqId ?? node.reqId, node.screenId)}>
                        {rawTitle}
                      </button>
                      {showFileSubtitle ? (
                        <span className="wb-muted wb-mono wb-userflow-filename" title={node.screenId}>
                          {node.screenId.split('/').at(-1) ?? node.screenId}
                        </span>
                      ) : null}
                      {node.status === 'outdated' && <span className="wb-badge is-danger">{isZh ? '待更新' : 'Outdated'}</span>}
                    </div>
                    {onAlignPageToRequirement && requirements.length > 0 ? (
                      <div className="wb-userflow-node-bind">
                        <WorkbenchDropdown
                          ariaLabel={`${rawTitle} ${isZh ? '关联需求' : 'Link requirement'}`}
                          size="sm"
                          value={boundReqId ?? ''}
                          disabled={aligningScreenKey === node.screenId}
                          options={[
                            { value: '', label: isZh ? '关联需求…' : 'Link req…' },
                            ...requirements.map((r) => ({ value: r.id, label: r.title[locale] })),
                          ]}
                          onChange={(val) => {
                            if (val) void handleBindRequirement(node.screenId, val);
                          }}
                        />
                      </div>
                    ) : boundReq ? (
                      <span className="wb-badge is-brand">{boundReq.title[locale]}</span>
                    ) : null}
                    {incoming.length > 0 && (
                      <div className="wb-muted" style={{ fontSize: 11 }}>
                        {isZh ? '来自：' : 'From: '}
                        {incoming.map((e) => flowNodes.get(e.fromScreenId)?.title[locale] ?? e.fromScreenId).join('、')}
                      </div>
                    )}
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
          )}
        </section>
        );
      })() : null}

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
