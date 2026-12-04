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
  kind: 'sketch' | 'image' | 'file';
  name: string;
}

export interface WorkbenchHomeViewProps {
  locale: WorkbenchLocale;
  projects: ProjectSummary[];
  departments: DepartmentInfo[];
  selectedDeptId: string;
  defaultProjectId?: string;
  pendingJobs: PendingJobItem[];
  onSubmitPrompt: (
    projectId: string,
    prompt: string,
    attachments: WorkbenchComposerAttachment[],
  ) => void;
  onOpenProject: (projectId: string) => void;
  onOpenJob: (job: PendingJobItem) => void;
}

export function WorkbenchHomeView({
  locale,
  projects,
  departments,
  selectedDeptId,
  defaultProjectId,
  pendingJobs,
  onSubmitPrompt,
  onOpenProject,
  onOpenJob,
}: WorkbenchHomeViewProps) {
  const isZh = locale === 'zh';
  const imageInputRef = useRef<HTMLInputElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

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
    return visibleProjects[0]?.id ?? projects[0]?.id ?? '';
  });

  useEffect(() => {
    const isTargetVisible = visibleProjects.some((p) => p.id === targetProjectId);
    if (!isTargetVisible) {
      const nextDefault =
        defaultProjectId && visibleProjects.some((p) => p.id === defaultProjectId)
          ? defaultProjectId
          : visibleProjects[0]?.id ?? projects[0]?.id ?? '';
      setTargetProjectId(nextDefault);
    }
  }, [defaultProjectId, projects, targetProjectId, visibleProjects]);

  const [prompt, setPrompt] = useState('');
  const [attachments, setAttachments] = useState<WorkbenchComposerAttachment[]>([]);

  const handleAddAttachment = (kind: WorkbenchComposerAttachment['kind'], name: string) => {
    const nextItem: WorkbenchComposerAttachment = {
      id: `${kind}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      kind,
      name,
    };
    setAttachments((prev) => [...prev, nextItem]);
  };

  const handleRemoveAttachment = (id: string) => {
    setAttachments((prev) => prev.filter((item) => item.id !== id));
  };

  const handleSubmit = () => {
    const trimmed = prompt.trim();
    const resolvedProjectId =
      targetProjectId || visibleProjects[0]?.id || projects[0]?.id || '__new__';
    if (!trimmed && attachments.length === 0) {
      return;
    }
    const finalPrompt =
      trimmed ||
      (isZh
        ? `基于附件 ${attachments.map((a) => a.name).join('、')} 梳理需求并生成原型`
        : `Draft requirement and prototype from ${attachments.map((a) => a.name).join(', ')}`);
    onSubmitPrompt(resolvedProjectId, finalPrompt, attachments);
    setPrompt('');
    setAttachments([]);
  };

  return (
    <div className="wb-home">
      <section className="wb-home-hero">
        <div>
          <h1 className="wb-home-title">
            {isZh ? '需求工作台' : 'Requirement Workbench'}
          </h1>
          <p className="wb-home-subtitle">
            {isZh
              ? '输入想法、草图或文档，AI 自动定位功能分组、写入飞书并同步可交互原型。'
              : 'Describe an idea or attach a sketch — AI places it, writes to Feishu, and syncs prototypes.'}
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
                value={targetProjectId || '__new__'}
                options={
                  (visibleProjects.length > 0 ? visibleProjects : projects).length > 0
                    ? (visibleProjects.length > 0 ? visibleProjects : projects).map((proj) => ({
                        value: proj.id,
                        label: proj.name[locale],
                      }))
                    : [
                        {
                          value: '__new__',
                          label: isZh ? '新建项目（自动创建）' : 'Create New Project',
                        },
                      ]
                }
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
            onChange={(event) => setPrompt(event.target.value)}
            onKeyDown={(event) => {
              if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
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
                  <span>
                    {item.kind === 'sketch'
                      ? isZh
                        ? '草图'
                        : 'Sketch'
                      : item.kind === 'image'
                        ? isZh
                          ? '图片'
                          : 'Image'
                        : isZh
                          ? '文件'
                          : 'File'}
                    : {item.name}
                  </span>
                  <button
                    type="button"
                    className="wb-btn-ghost wb-btn-sm"
                    style={{ height: 18, padding: '0 4px' }}
                    aria-label={isZh ? '移除附件' : 'Remove attachment'}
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
                onClick={() =>
                  handleAddAttachment(
                    'sketch',
                    isZh
                      ? `手绘线框-${attachments.length + 1}.excalidraw`
                      : `wireframe-${attachments.length + 1}.excalidraw`,
                  )
                }
              >
                {isZh ? '附带草图' : 'Attach Sketch'}
              </button>
              <button
                type="button"
                className="wb-btn wb-btn-sm"
                onClick={() => imageInputRef.current?.click()}
              >
                {isZh ? '上传图片' : 'Attach Image'}
              </button>
              <button
                type="button"
                className="wb-btn wb-btn-sm"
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
                    handleAddAttachment('image', file.name);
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
                    handleAddAttachment('file', file.name);
                  }
                  event.target.value = '';
                }}
              />
            </div>

            <button
              type="button"
              className="wb-btn-primary"
              disabled={!targetProjectId || (!prompt.trim() && attachments.length === 0)}
              onClick={handleSubmit}
            >
              {isZh ? '开始梳理需求' : 'Start Intake'}
            </button>
          </div>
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

                  <div className="wb-row-metrics">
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
                  </div>
                </button>
              );
            })
          )}
        </div>
      </section>
    </div>
  );
}
