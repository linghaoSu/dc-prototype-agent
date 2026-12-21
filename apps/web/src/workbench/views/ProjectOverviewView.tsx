import { useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { GitBranch, LayoutGrid, Workflow } from 'lucide-react';
import { OverviewDagreFlow } from '../components/OverviewDagreFlow';
import { WorkbenchDropdown } from '../components/WorkbenchDropdown';
import {
  emptyProjectRepoMapping,
  loadProjectRepoMapping,
  saveProjectRepoMapping,
  resolveRepoForModule,
  searchGitLabRepos,
  type GitLabRepoSearchHit,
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
  liveRepoMapping?: ProjectRepoMapping | null | undefined;
  onRetryRepoMapping?: () => void;
  onSaveRepoMapping?: (mapping: ProjectRepoMapping) => Promise<boolean>;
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
  onObserveFlow?: () => Promise<void>;
  observingFlow?: boolean;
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
  const imgRef = useRef<HTMLImageElement | null>(null);
  const [status, setStatus] = useState<'loading' | 'loaded' | 'error'>('loading');

  useEffect(() => {
    const img = imgRef.current;
    if (img && img.complete && img.naturalWidth > 0) {
      setStatus('loaded');
    } else {
      setStatus('loading');
    }
  }, [thumbnailUrl]);

  return (
    <button
      type="button"
      className="wb-userflow-thumb"
      aria-label={isZh ? `预览 ${label}` : `Preview ${label}`}
      onClick={onOpen}
    >
      {status !== 'error' ? (
        <img
          ref={imgRef}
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
  liveRepoMapping,
  onRetryRepoMapping,
  onSaveRepoMapping,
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
  onObserveFlow,
  observingFlow = false,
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
  const autoObservedProjectRef = useRef<string | null>(null);

  useEffect(() => {
    if (flowViewMode !== 'flow' || !onObserveFlow || observingFlow) return;
    if (!userFlow || userFlow.nodes.length === 0 || userFlow.edges.length > 0) return;
    if (autoObservedProjectRef.current === project.id) return;
    autoObservedProjectRef.current = project.id;
    void onObserveFlow();
  }, [flowViewMode, onObserveFlow, observingFlow, project.id, userFlow]);
  const [editingRepos, setEditingRepos] = useState(false);
  const [localMapping, setLocalMapping] = useState(() => liveProjectId ? emptyProjectRepoMapping() : loadProjectRepoMapping(project.id));
  const repoMapping = liveProjectId ? liveRepoMapping ?? emptyProjectRepoMapping() : localMapping;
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
  const [repoSearchQuery, setRepoSearchQuery] = useState('');
  const [repoSearchTarget, setRepoSearchTarget] = useState<'frontend' | 'backend' | 'qa'>('frontend');
  const [repoSearchHits, setRepoSearchHits] = useState<GitLabRepoSearchHit[]>([]);
  const [searchingRepos, setSearchingRepos] = useState(false);

  const [repoSearchState, setRepoSearchState] = useState<'idle' | 'empty' | 'failed'>('idle');
  const searchId = useRef(0);
  const [savingRepos, setSavingRepos] = useState(false);
  const [saveError, setSaveError] = useState('');
  function resetSearch(query = '') {
    searchId.current++;
    setSearchingRepos(false);
    setRepoSearchQuery(query);
    setRepoSearchHits([]);
    setRepoSearchState('idle');
  }

  async function lookupRepos() {
    if (searchingRepos || savingRepos) return;
    const id = ++searchId.current;
    setSearchingRepos(true);
    setRepoSearchHits([]);
    setRepoSearchState('idle');
    try {
      const matches = await searchGitLabRepos(repoSearchQuery);
      if (id !== searchId.current) return;
      setRepoSearchHits(matches);
      if (!matches.length) setRepoSearchState('empty');
    } catch {
      if (id === searchId.current) setRepoSearchState('failed');
    } finally {
      if (id === searchId.current) setSearchingRepos(false);
    }
  }

  function toggleRepoEditing() {
    resetSearch();
    setSaveError('');
    const loaded = repoMapping;
    setFeIdInput(loaded.frontend ? String(loaded.frontend.projectId) : '');
    setFeLabelInput(loaded.frontend?.label ?? '');
    setBeIdInput(loaded.backend ? String(loaded.backend.projectId) : '');
    setBeLabelInput(loaded.backend?.label ?? '');
    setQaModeInput(loaded.qaMode);
    setQaIdInput(loaded.qa ? String(loaded.qa.projectId) : '');
    setQaLabelInput(loaded.qa?.label ?? '');
    setEditingRepos(prev => !prev);
  }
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

  const firstScreen = screens[0];
  const firstReq = requirements[0];
  const firstFig = requirements.find(item => item.fig?.count);
  const boardCount = requirements.reduce((sum, item) => sum + (item.fig?.count ?? 0), 0);
  const totalScreens = boardCount + screens.filter(screen => !requirements.some(item => item.fig && item.id === screen.reqId)).length;
  const reviewingCount = requirements.filter((item) => item.status === 'in_review').length;
  const outdatedCount = screens.filter((screen) => screen.status === 'outdated').length;
  const flowNodes = new Map(userFlow?.nodes.map((node) => [node.screenId, node]) ?? []);
  const screensById = useMemo(
    () => new Map(screens.map((screen) => [screen.id, screen])),
    [screens],
  );

  const thumbnailUrlFor = (screenId: string): string | null => {
    if (!liveProjectId || screensById.get(screenId)?.figBoard) return null;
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
                ? `共 ${requirements.length} 项需求 · ${totalScreens} 个${liveProjectId ? ' FIG 画板' : '原型画布'}`
                : `${requirements.length} requirements · ${totalScreens} ${liveProjectId ? 'FIG boards' : 'screens'}`}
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
          {firstReq && <button
            type="button"
            className="wb-btn"
            onClick={() =>
              onOpenPrototypeWorkspace(
                firstFig?.id ?? firstScreen?.reqId ?? firstReq?.id,
                firstFig?.fig?.firstScreen ?? firstScreen?.id,
              )
            }
          >
            {liveProjectId ? (firstFig ? (isZh ? '打开 FIG 原型' : 'Open FIG prototype')
              : (isZh ? '生成 FIG 原型' : 'Generate FIG prototype')) : (isZh ? '原型工作区' : 'Prototype Workspace')}
          </button>}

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
          {liveProjectId && liveRepoMapping === undefined ? (
            <span role="status">{isZh ? '读取仓库映射中…' : 'Loading repositories…'}</span>
          ) : liveProjectId && liveRepoMapping === null ? (
            <button type="button" className="wb-btn wb-btn-sm" onClick={onRetryRepoMapping}>
              {isZh ? '读取仓库映射失败，重试' : 'Could not load repositories. Retry'}
            </button>
          ) : repoMapping.frontend || repoMapping.backend || resolveRepoForModule(repoMapping, 'qa') ? (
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
          disabled={savingRepos || (!!liveProjectId && !liveRepoMapping)}
          onClick={toggleRepoEditing}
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
        <fieldset className="wb-panel-card" disabled={savingRepos}>
          <p className="wb-modal-hint">{isZh ? '用于关联研发任务，设计文件的存储位置保持不变。'
            : 'These repositories are for development tickets. The design files stay in their current location.'}</p>
          {liveProjectId && (
            <div style={{ display: 'flex', gap: 8, alignItems: 'center', marginBottom: 10, flexWrap: 'wrap' }}>
              <WorkbenchDropdown
                ariaLabel={isZh ? '填充目标槽位' : 'Fill target slot'}
                size="sm"
                value={repoSearchTarget}
                options={[
                  { value: 'frontend', label: isZh ? '搜仓填充：前端仓库' : 'Fill: Frontend' },
                  { value: 'backend', label: isZh ? '搜仓填充：后端仓库' : 'Fill: Backend' },
                  { value: 'qa', label: isZh ? '搜仓填充：QA 仓库' : 'Fill: QA' },
                ]}
                onChange={(val) => setRepoSearchTarget(val as 'frontend' | 'backend' | 'qa')}
              />
              <input
                className="wb-input"
                style={{ flex: 1, minWidth: 180 }}
                placeholder={isZh ? '输入仓库名称、完整路径、链接或编号…' : 'Name, full path, URL or repository ID…'}
                value={repoSearchQuery}
                onChange={(e) => resetSearch(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                    e.preventDefault();
                    void lookupRepos();
                  }
                }}
              />
              <button
                type="button"
                className="wb-btn wb-btn-sm"
                disabled={searchingRepos}
                onClick={() => void lookupRepos()}
              >
                {searchingRepos ? (isZh ? '搜索中…' : 'Searching…') : (isZh ? '搜索 GitLab 仓库' : 'Search GitLab')}
              </button>
            </div>
          )}
          {repoSearchState === 'empty' && <p role="status">{isZh ? '没有匹配的仓库，请尝试完整路径或编号。' : 'No matches. Try a full path or repository ID.'}</p>}
          {repoSearchState === 'failed' && <p role="alert">{isZh ? '仓库查询失败，请核对仓库地址和 GitLab 访问权限后重试。'
            : 'Repository lookup failed. Check the repository address and your GitLab access, then retry.'}</p>}
          {repoSearchHits.length > 0 && (
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginBottom: 10 }}>
              {repoSearchHits.map((hit) => (
                <button
                  key={hit.projectId}
                  type="button"
                  className="wb-btn wb-btn-sm"
                  onClick={() => {
                    if (repoSearchTarget === 'frontend') {
                      setFeIdInput(String(hit.projectId));
                      setFeLabelInput(hit.label);
                    } else if (repoSearchTarget === 'backend') {
                      setBeIdInput(String(hit.projectId));
                      setBeLabelInput(hit.label);
                    } else {
                      setQaModeInput('custom');
                      setQaIdInput(String(hit.projectId));
                      setQaLabelInput(hit.label);
                    }
                    resetSearch();
                  }}
                >
                  {hit.label} (#{hit.projectId})
                </button>
              ))}
            </div>
          )}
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
            {saveError && <span role="alert">{saveError}</span>}
            <button type="button" className="wb-btn wb-btn-sm" onClick={toggleRepoEditing}>
              {isZh ? '取消' : 'Cancel'}
            </button>
            <button
              type="button"
              className="wb-btn wb-btn-sm wb-btn-primary"
              onClick={async () => {
                const ids = [feIdInput, beIdInput, ...(qaModeInput === 'custom' ? [qaIdInput] : [])];
                if (ids.some(id => id.trim() && (!/^[1-9]\d*$/.test(id.trim()) || !Number.isSafeInteger(Number(id))))) {
                  setSaveError(isZh ? '仓库编号需要填写正整数。' : 'Use positive integers for repository IDs.');
                  return;
                }
                const parseEntry = (idStr: string, labelStr: string) => {
                  const id = Number(idStr.trim());
                  if (!Number.isFinite(id) || id <= 0) return null;
                  return { projectId: id, label: labelStr.trim() || `GitLab #${id}` };
                };
                const next: ProjectRepoMapping = {
                  frontend: parseEntry(feIdInput, feLabelInput),
                  backend: parseEntry(beIdInput, beLabelInput),
                  qaMode: qaModeInput,
                  qa: qaModeInput === 'custom' ? parseEntry(qaIdInput, qaLabelInput) : null,
                };
                setSaveError('');
                setSavingRepos(true);
                try {
                  if (liveProjectId) {
                    if (!await onSaveRepoMapping?.(next)) {
                      setSaveError(isZh ? '保存仓库映射失败，请重试。' : 'Could not save the mapping. Try again.');
                      return;
                    }
                  } else {
                    saveProjectRepoMapping(project.id, next);
                    setLocalMapping(next);
                  }
                  setEditingRepos(false);
                } finally {
                  setSavingRepos(false);
                }
              }}
            >
              {savingRepos ? (isZh ? '保存中…' : 'Saving…') : (isZh ? '保存仓库映射' : 'Save Repo Mapping')}
            </button>
          </div>
        </fieldset>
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
                <span>{isZh ? (liveProjectId ? '画板列表' : '网格缩略图') : (liveProjectId ? 'Boards' : 'Grid')}</span>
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
            <OverviewDagreFlow
              locale={locale}
              visibleNodes={visibleNodes}
              allEdges={userFlow.edges}
              flowNodesMap={flowNodes}
              screensById={screensById}
              requirements={requirements}
              reqById={reqById}
              selectedScreenId={activeFlowNode?.screenId ?? null}
              onSelectScreen={setSelectedFlowScreenId}
              resolvedReqIdForNode={resolvedReqIdForNode}
              thumbnailUrlFor={thumbnailUrlFor}
              aligningScreenKey={aligningScreenKey}
              {...(onAlignPageToRequirement ? { onBindRequirement: handleBindRequirement } : {})}
              onOpenPrototype={(reqId, screenId) => onOpenPrototypeWorkspace(reqId ?? undefined, screenId)}
              {...(onObserveFlow ? { onObserveFlow } : {})}
              observingFlow={observingFlow}
            />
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
                const showFileSubtitle = !screen?.figBoard && rawTitle !== node.screenId && rawTitle !== (node.screenId.split('/').at(-1) ?? node.screenId);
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
                    const snapshot = req.feishuSnapshot;
                    const feishuLabel = snapshot
                      ? (isZh ? '已锁定 v' : 'Locked v') + snapshot.version
                      : req.feishuTitle || (req.feishuDocToken ? (isZh ? '已关联' : 'Linked') : null);
                    const sourceUrl = snapshot?.url || req.feishuUrl;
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
                            {req.status === 'draft' && req.currentVersion !== null
                              ? (isZh ? '本地草稿有差异' : 'Local draft differs') : meta.label}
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
                          {feishuLabel ? (
                            sourceUrl && /^https?:\/\//i.test(sourceUrl)
                              ? <a className="wb-badge" href={sourceUrl} target="_blank" rel="noopener noreferrer"
                                  title={req.feishuTitle ?? feishuLabel} onClick={event => event.stopPropagation()}>{feishuLabel}</a>
                              : <span className="wb-badge">{feishuLabel}</span>
                          ) : (
                            <span className="wb-soft">
                              {isZh ? '待写入' : 'Pending'}
                            </span>
                          )}
                        </td>
                        <td>
                          {req.fig ? (
                            <button className="wb-btn wb-btn-sm" type="button" onClick={event => {
                              event.stopPropagation();
                              onOpenPrototypeWorkspace(req.id, req.fig?.firstScreen);
                            }}>
                              FIG v{req.fig.revision} · {req.fig.count} {isZh ? '个画板' : 'boards'}
                            </button>
                          ) : reqScreens.length === 0 ? (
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
