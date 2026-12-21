import { useEffect, useMemo, useRef, useState } from 'react';
import { WorkbenchDropdown } from '../components/WorkbenchDropdown';
import type {
  DepartmentInfo,
  PendingJobItem,
  ProjectSummary,
  WorkbenchLocale,
} from '../types';

export interface WorkbenchComposerAttachment {
  id: string;
  file: File;
}

export interface WorkbenchHomeViewProps {
  locale: WorkbenchLocale;
  projects: ProjectSummary[];
  departments: DepartmentInfo[];
  selectedDeptId: string;
  defaultProjectId?: string;
  pendingJobs: PendingJobItem[];
  showProjectMetrics?: boolean;
  onSubmitPrompt: (
    projectId: string,
    prompt: string,
    attachments: WorkbenchComposerAttachment[],
  ) => void | Promise<void>;
  onOpenProject: (projectId: string) => void;
  onCreateEmptyProject?: (name: string) => Promise<void>;
  onOpenJob: (job: PendingJobItem) => void;
}

export function WorkbenchHomeView({
  locale,
  projects,
  departments,
  selectedDeptId,
  defaultProjectId,
  pendingJobs,
  showProjectMetrics = true,
  onSubmitPrompt,
  onOpenProject,
  onCreateEmptyProject,
  onOpenJob,
}: WorkbenchHomeViewProps) {
  const isZh = locale === 'zh';
  const imageInputRef = useRef<HTMLInputElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const sketchInputRef = useRef<HTMLInputElement | null>(null);

  const visibleProjects = useMemo(() => {
    if (!selectedDeptId || selectedDeptId === 'all') {
      return projects;
    }
    return projects.filter((p) => p.deptId === selectedDeptId);
  }, [projects, selectedDeptId]);

  const deptById = useMemo(() => {
    const map = new Map<string, DepartmentInfo>();
    for (const dept of departments) {
      map.set(dept.id, dept);
    }
    return map;
  }, [departments]);

  const projectById = useMemo(() => {
    const map = new Map<string, ProjectSummary>();
    for (const project of projects) {
      map.set(project.id, project);
    }
    return map;
  }, [projects]);

  const [targetProjectId, setTargetProjectId] = useState<string>(() => {
    if (defaultProjectId && projects.some((p) => p.id === defaultProjectId)) {
      return defaultProjectId;
    }
    return projects[0]?.id ?? '';
  });

  useEffect(() => {
    if (targetProjectId !== '__new__' && !projects.some((project) => project.id === targetProjectId)) {
      setTargetProjectId(projects.find((project) => project.id === defaultProjectId)?.id ?? projects[0]?.id ?? '');
    }
  }, [defaultProjectId, projects, targetProjectId]);

  const [prompt, setPrompt] = useState('');
  const [attachments, setAttachments] = useState<WorkbenchComposerAttachment[]>([]);
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const pendingSubmit = useRef(false);
  const newProject = useRef<HTMLDialogElement>(null);
  const [name, setName] = useState('');
  const [createError, setCreateError] = useState('');
  async function createEmpty() {
    if (!onCreateEmptyProject || pendingSubmit.current || !name.trim()) return;
    pendingSubmit.current = true;
    setSubmitting(true);
    setCreateError('');
    try {
      await onCreateEmptyProject(name.trim());
      newProject.current?.close();
      setName('');
    } catch (error) {
      setCreateError(error instanceof Error ? error.message : String(error));
    } finally {
      pendingSubmit.current = false;
      setSubmitting(false);
    }
  }

  const handleAddAttachment = (file: File) => {
    const id = `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    setAttachments((prev) => [...prev, { id, file }]);
  };

  const handleRemoveAttachment = (id: string) => {
    setAttachments((prev) => prev.filter((item) => item.id !== id));
  };

  const handleSubmit = async () => {
    const trimmed = prompt.trim();
    if (pendingSubmit.current || !targetProjectId || (!trimmed && attachments.length === 0)) {
      return;
    }
    const finalPrompt =
      trimmed ||
      (isZh
        ? `基于附件 ${attachments.map(({ file }) => file.name).join('、')} 梳理需求`
        : `Draft a requirement from ${attachments.map(({ file }) => file.name).join(', ')}`);
    pendingSubmit.current = true;
    setSubmitting(true);
    setSubmitError(null);
    try {
      await onSubmitPrompt(targetProjectId, finalPrompt, attachments);
      setPrompt('');
      setAttachments([]);
    } catch (error) {
      setSubmitError(error instanceof Error ? error.message : String(error));
    } finally {
      pendingSubmit.current = false;
      setSubmitting(false);
    }
  };

  return (
    <div className="wb-home">
      <section className="wb-home-hero">
        <div>
          <div className="wb-section-head">
            <h1 className="wb-home-title">{isZh ? '需求工作台' : 'Requirement Workbench'}</h1>
            {onCreateEmptyProject && <button className="wb-btn" type="button" disabled={submitting}
              onClick={() => { setCreateError(''); newProject.current?.showModal(); }}>
              {isZh ? '新建空项目' : 'New empty project'}
            </button>}
          </div>
          {onCreateEmptyProject && (
            <dialog className="wb-modal wb-modal--share" ref={newProject} aria-labelledby="wb-empty-project-title"
              onCancel={event => { if (submitting) event.preventDefault(); }}>
              <form className="wb-empty-project-form" onSubmit={event => { event.preventDefault(); void createEmpty(); }}>
                <header className="wb-modal-header">
                  <h3 id="wb-empty-project-title" className="wb-modal-title">{isZh ? '新建空项目' : 'New empty project'}</h3>
                </header>
                <div className="wb-modal-body">
                  <label className="wb-modal-field">
                    <span>{isZh ? '项目名称' : 'Project name'}</span>
                    <input required autoFocus className="wb-input" type="text" maxLength={100} value={name}
                      onChange={event => setName(event.target.value)} disabled={submitting} />
                  </label>
                  <p className="wb-modal-hint">{isZh ? '创建后可在项目概览中选择飞书目录、关联研发仓库，再添加第一条需求。'
                    : 'Choose a Feishu folder and link repositories from the overview before adding the first requirement.'}</p>
                  {createError && <p role="alert">{createError}</p>}
                </div>
                <div className="wb-modal-footer">
                  <button type="button" className="wb-btn" disabled={submitting} onClick={() => newProject.current?.close()}>{isZh ? '取消' : 'Cancel'}</button>
                  <button type="submit" className="wb-btn wb-btn-primary" disabled={submitting || !name.trim()}>
                    {submitting ? (isZh ? '正在创建…' : 'Creating…') : (isZh ? '创建项目' : 'Create project')}
                  </button>
                </div>
              </form>
            </dialog>
          )}
          <p className="wb-home-subtitle">
            {isZh
              ? '描述需求以获得分组建议。可以附上文件，供后续生成原型时参考。'
              : 'Describe a requirement to get a placement suggestion. Attach files for prototype generation.'}
          </p>
        </div>

        <div className="wb-composer">
          <div className="wb-composer-top">
            <div
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 8,
                fontSize: 12,
                color: 'var(--text-muted)',
              }}
            >
              <span>{isZh ? '目标项目' : 'Target Project'}</span>
              <WorkbenchDropdown
                ariaLabel={isZh ? '目标项目' : 'Target Project'}
                size="sm"
                value={targetProjectId}
                disabled={submitting}
                options={[
                  { value: '', label: isZh ? '选择目标项目' : 'Select a project', disabled: true },
                  ...projects.map((project) => ({ value: project.id, label: project.name[locale] })),
                  { value: '__new__', label: isZh ? '新建项目' : 'Create New Project' },
                ]}
                onChange={setTargetProjectId}
              />
            </div>

            {targetProjectId && projectById.get(targetProjectId)?.feishuTarget ? (
              <span className="wb-badge">
                {isZh ? '飞书目录：' : 'Feishu: '}
                {projectById.get(targetProjectId)?.feishuTarget?.folderLabel}
              </span>
            ) : null}
          </div>

          <textarea
            className="wb-composer-textarea"
            value={prompt}
            disabled={submitting}
            onChange={(event) => setPrompt(event.target.value)}
            onKeyDown={(event) => {
              if (!event.nativeEvent.isComposing && (event.metaKey || event.ctrlKey) && event.key === 'Enter') {
                event.preventDefault();
                handleSubmit();
              }
            }}
            placeholder={
              isZh
                ? '描述你要新增或调整的需求（例如：给集群监控新增 GPU 显存阈值告警配置与静音抽屉）…'
                : 'Describe a requirement or prototype change (Cmd/Ctrl + Enter to submit)…'
            }
          />

          {attachments.length > 0 ? (
            <div className="wb-composer-attachments">
              {attachments.map((item) => (
                <span key={item.id} className="wb-attachment-chip">
                  <span>{item.file.name}</span>
                  <button
                    type="button"
                    className="wb-btn-ghost wb-btn-sm"
                    style={{ height: 18, padding: '0 4px' }}
                    aria-label={isZh ? '移除附件' : 'Remove attachment'}
                    disabled={submitting}
                    onClick={() => handleRemoveAttachment(item.id)}
                  >
                    ×
                  </button>
                </span>
              ))}
            </div>
          ) : null}

          <div className="wb-composer-actions">
            <div className="wb-composer-tools">
              <button
                type="button"
                className="wb-btn wb-btn-sm"
                disabled={submitting}
                onClick={() => sketchInputRef.current?.click()}
              >
                {isZh ? '附带草图' : 'Attach Sketch'}
              </button>
              <button
                type="button"
                className="wb-btn wb-btn-sm"
                disabled={submitting}
                onClick={() => imageInputRef.current?.click()}
              >
                {isZh ? '上传图片' : 'Attach Image'}
              </button>
              <button
                type="button"
                className="wb-btn wb-btn-sm"
                disabled={submitting}
                onClick={() => fileInputRef.current?.click()}
              >
                {isZh ? '附加文件' : 'Attach File'}
              </button>
              <input
                ref={imageInputRef}
                type="file"
                accept="image/*"
                hidden
                onChange={(event) => {
                  const file = event.target.files?.[0];
                  if (file) {
                    handleAddAttachment(file);
                  }
                  event.target.value = '';
                }}
              />
              <input
                ref={fileInputRef}
                type="file"
                hidden
                onChange={(event) => {
                  const file = event.target.files?.[0];
                  if (file) {
                    handleAddAttachment(file);
                  }
                  event.target.value = '';
                }}
              />
              <input
                ref={sketchInputRef}
                type="file"
                accept=".excalidraw,.svg,image/*"
                hidden
                onChange={(event) => {
                  const file = event.target.files?.[0];
                  if (file) handleAddAttachment(file);
                  event.target.value = '';
                }}
              />
            </div>

            <button
              type="button"
              className="wb-btn-primary"
              disabled={submitting || !targetProjectId || (!prompt.trim() && attachments.length === 0)}
              onClick={handleSubmit}
            >
              {isZh ? '开始梳理需求' : 'Start Intake'}
            </button>
          </div>
          {submitError && <p role="alert" className="wb-muted">{submitError}</p>}
        </div>
      </section>

      {pendingJobs.length > 0 ? (
        <section style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          <div className="wb-section-head">
            <h2 className="wb-section-title">
              {isZh ? '进行中 / 待处理任务' : 'Pending / Generating'}
            </h2>
            <span className="wb-badge">{pendingJobs.length}</span>
          </div>

          <div className="wb-list-card">
            {pendingJobs.map((job) => {
              const proj = projectById.get(job.projectId);
              return (
                <button
                  key={job.id}
                  type="button"
                  className="wb-row-item"
                  onClick={() => onOpenJob(job)}
                >
                  <div className="wb-row-main">
                    <div className="wb-row-title">
                      <span>{job.title[locale]}</span>
                      <span
                        className={`wb-badge ${
                          job.status === 'running' ? 'is-brand' : 'is-warning'
                        }`}
                      >
                        {job.status === 'running'
                          ? isZh
                            ? '生成中'
                            : 'Generating'
                          : isZh
                            ? '待处理'
                            : 'Needs Attention'}
                      </span>
                    </div>
                    <div className="wb-row-meta">
                      <span>{proj ? proj.name[locale] : job.projectId}</span>
                      <span>·</span>
                      <span>{job.updatedAt}</span>
                    </div>
                  </div>

                  <span className="wb-btn wb-btn-sm">
                    {isZh ? '进入工作区' : 'Open'}
                  </span>
                </button>
              );
            })}
          </div>
        </section>
      ) : null}

      <section style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
        <div className="wb-section-head">
          <h2 className="wb-section-title">
            {isZh ? '项目列表' : 'Projects'}
          </h2>
          <span className="wb-badge">{visibleProjects.length}</span>
        </div>

        <div className="wb-list-card">
          {visibleProjects.length === 0 ? (
            <div style={{ padding: 24, textAlign: 'center', fontSize: 13 }} className="wb-muted">
              {isZh ? '当前部门暂无项目' : 'No projects in this department'}
            </div>
          ) : (
            visibleProjects.map((project) => {
              const dept = deptById.get(project.deptId);
              return (
                <button
                  key={project.id}
                  type="button"
                  className="wb-row-item"
                  onClick={() => onOpenProject(project.id)}
                >
                  <div className="wb-row-main">
                    <div className="wb-row-title">
                      <span>{project.name[locale]}</span>
                      {dept ? (
                        <span className="wb-badge">{dept.name[locale]}</span>
                      ) : null}
                    </div>
                    <div className="wb-row-meta">
                      <span className="wb-mono">{project.repoSlug}</span>
                      {project.feishuTarget ? (
                        <>
                          <span>·</span>
                          <span>
                            {isZh ? '飞书：' : 'Feishu: '}
                            {project.feishuTarget.folderLabel}
                          </span>
                        </>
                      ) : null}
                      <span>·</span>
                      <span>{project.updatedAt}</span>
                    </div>
                  </div>

                  {showProjectMetrics && <div className="wb-row-metrics">
                    <span className="wb-badge is-brand">
                      {isZh
                        ? `评审中 ${project.reviewingCount}`
                        : `Reviewing ${project.reviewingCount}`}
                    </span>
                    <span
                      className={`wb-badge ${
                        project.outdatedScreensCount > 0 ? 'is-danger' : ''
                      }`}
                    >
                      {isZh
                        ? `原型过期 ${project.outdatedScreensCount}`
                        : `Outdated ${project.outdatedScreensCount}`}
                    </span>
                    {project.generatingCount > 0 ? (
                      <span className="wb-badge is-warning">
                        {isZh
                          ? `生成中 ${project.generatingCount}`
                          : `Generating ${project.generatingCount}`}
                      </span>
                    ) : null}
                  </div>}
                </button>
              );
            })
          )}
        </div>
      </section>
    </div>
  );
}
