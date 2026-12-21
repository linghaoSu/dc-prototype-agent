import type { ReactNode } from 'react';
import { DESIGN_LOOM_PRODUCT } from '@open-design/contracts';
import { WorkbenchDropdown } from './WorkbenchDropdown';
import type {
  DepartmentInfo,
  FeishuGateSummary,
  WorkbenchLocale,
  WorkbenchNotice,
  WorkbenchRoute,
  WorkbenchTheme,
} from '../types';

export interface WorkbenchBreadcrumb {
  label: string;
  route?: WorkbenchRoute;
}

export interface WorkbenchShellProps {
  locale: WorkbenchLocale;
  theme: WorkbenchTheme;
  route: WorkbenchRoute;
  departments: DepartmentInfo[];
  selectedDeptId: string;
  activeProjectId?: string;
  breadcrumbs: WorkbenchBreadcrumb[];
  feishuGate: FeishuGateSummary;
  connectedAgentsCount: number;
  totalAgentsCount?: number;
  unverifiedAgentsCount?: number;
  projectFeishuConfigured?: boolean;
  linkedRequirement?: boolean;
  pairedFeishu?: 'readonly' | 'failed' | undefined;
  legacyHref?: string;
  notices?: WorkbenchNotice[];
  onNavigate: (route: WorkbenchRoute) => void;
  onSelectDept: (deptId: string) => void;
  onToggleLocale: () => void;
  onToggleTheme: () => void;
  onOpenLegacy?: () => void;
  onDismissNotice?: (id: string) => void;
  children: ReactNode;
}

function RailHomeIcon() {
  return (
    <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M3 10.5L12 3l9 7.5" />
      <path d="M5 9.5V20a1 1 0 0 0 1 1h4v-6h4v6h4a1 1 0 0 0 1-1V9.5" />
    </svg>
  );
}

function RailProjectIcon() {
  return (
    <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7Z" />
    </svg>
  );
}

function RailMemoryIcon() {
  return (
    <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M12 4a4 4 0 0 0-4 4v1a3 3 0 0 0-2 5.2A3.5 3.5 0 0 0 8.5 20H12" />
      <path d="M12 4a4 4 0 0 1 4 4v1a3 3 0 0 1 2 5.2A3.5 3.5 0 0 1 15.5 20H12" />
      <path d="M12 4v16" />
    </svg>
  );
}

function RailAutomationIcon() {
  return (
    <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M13 2L4 14h7l-1 8 9-12h-7l1-8Z" />
    </svg>
  );
}

function RailSettingsIcon() {
  return (
    <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="12" cy="12" r="3" />
      <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1Z" />
    </svg>
  );
}

function SunMoonIcon({ theme }: { theme: WorkbenchTheme }) {
  if (theme === 'dark') {
    return (
      <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <circle cx="12" cy="12" r="4" />
        <path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M4.93 19.07l1.41-1.41M17.66 6.34l1.41-1.41" />
      </svg>
    );
  }
  return (
    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79Z" />
    </svg>
  );
}

export function WorkbenchShell({
  locale,
  theme,
  route,
  departments,
  selectedDeptId,
  activeProjectId,
  breadcrumbs,
  feishuGate,
  connectedAgentsCount,
  totalAgentsCount = 3,
  unverifiedAgentsCount = 0,
  projectFeishuConfigured,
  linkedRequirement,
  pairedFeishu,
  legacyHref = '?legacy=1',
  notices,
  onNavigate,
  onSelectDept,
  onToggleLocale,
  onToggleTheme,
  onOpenLegacy,
  onDismissNotice,
  children,
}: WorkbenchShellProps) {
  const isZh = locale === 'zh';
  const isProjectArea =
    route.page === 'project' || route.page === 'intake' || route.page === 'requirement';

  const resolvedProjectId =
    route.page === 'project' || route.page === 'intake' || route.page === 'requirement'
      ? route.projectId
      : activeProjectId;

  const feishuReady = feishuGate.configured && feishuGate.allowedWrite;
  const aiPlatformAvailable = connectedAgentsCount > 0 || unverifiedAgentsCount > 0;
  const readinessClass =
    pairedFeishu === 'readonly' && aiPlatformAvailable
      ? ''
      : !pairedFeishu && feishuReady && aiPlatformAvailable
      ? 'is-ready'
      : pairedFeishu === 'failed' || !feishuGate.configured || !aiPlatformAvailable
        ? 'is-warn'
        : '';

  const feishuLabel = pairedFeishu === 'failed'
    ? isZh ? '飞书读取失败 · 请重试' : 'Feishu read failed · Retry'
    : pairedFeishu === 'readonly'
    ? isZh ? '飞书只读 · 仅本地确认' : 'Feishu read-only · Local confirmation'
    : linkedRequirement && !feishuReady
    ? isZh ? '文档已关联 · 本机账号未授权' : 'Document linked · Local account not authorized'
    : feishuReady
    ? projectFeishuConfigured === false
      ? isZh ? '飞书待选目录' : 'Feishu folder needed'
      : isZh ? '飞书账号已授权' : 'Feishu account authorized'
    : feishuGate.step === 1
      ? isZh
        ? '飞书待授权文档'
        : 'Feishu Scope Pending'
      : isZh
        ? '飞书未绑定'
        : 'Feishu Unbound';

  const aiLabel = connectedAgentsCount > 0
    ? isZh
      ? `AI ${connectedAgentsCount}/${totalAgentsCount} 已就绪`
      : `AI ${connectedAgentsCount}/${totalAgentsCount} ready`
    : unverifiedAgentsCount > 0
      ? isZh
        ? 'AI 平台代理就绪'
        : 'AI proxy ready'
      : `AI 0/${totalAgentsCount}`;

  return (
    <div className="wb-shell" data-theme={theme}>
      <aside className="wb-rail" aria-label={isZh ? '工作台导航' : 'Workbench navigation'}>
        <div className="wb-rail-group">
          <div className="wb-rail-brand" title={DESIGN_LOOM_PRODUCT.name}>
            {DESIGN_LOOM_PRODUCT.name.split(' ').map((word) => word[0]).join('')}
          </div>

          <button
            type="button"
            className={`wb-rail-btn ${route.page === 'workbench' ? 'is-active' : ''}`}
            title={isZh ? '工作台首页 (/)' : 'Workbench Home (/)'}
            aria-label={isZh ? '工作台首页' : 'Workbench Home'}
            onClick={() => onNavigate({ page: 'workbench' })}
          >
            <RailHomeIcon />
          </button>

          <button
            type="button"
            className={`wb-rail-btn ${isProjectArea ? 'is-active' : ''}`}
            title={isZh ? '项目概览' : 'Projects'}
            aria-label={isZh ? '项目概览' : 'Projects'}
            onClick={() =>
              resolvedProjectId
                ? onNavigate({ page: 'project', projectId: resolvedProjectId })
                : onNavigate({ page: 'workbench' })
            }
          >
            <RailProjectIcon />
          </button>

          <button
            type="button"
            className={`wb-rail-btn ${route.page === 'memory' ? 'is-active' : ''}`}
            title={isZh ? '项目记忆 (/memory)' : 'Memory (/memory)'}
            aria-label={isZh ? '项目记忆' : 'Memory'}
            onClick={() => onNavigate({ page: 'memory', projectId: resolvedProjectId })}
          >
            <RailMemoryIcon />
          </button>

          <button
            type="button"
            className={`wb-rail-btn ${route.page === 'automation' ? 'is-active' : ''}`}
            title={isZh ? '自动化 (/automation)' : 'Automation (/automation)'}
            aria-label={isZh ? '自动化' : 'Automation'}
            onClick={() => onNavigate({ page: 'automation', projectId: resolvedProjectId })}
          >
            <RailAutomationIcon />
          </button>

          <button
            type="button"
            className={`wb-rail-btn ${route.page === 'settings' ? 'is-active' : ''}`}
            title={isZh ? '设置 (/settings)' : 'Settings (/settings)'}
            aria-label={isZh ? '设置' : 'Settings'}
            onClick={() => onNavigate({ page: 'settings' })}
          >
            <RailSettingsIcon />
          </button>
        </div>

        <div className="wb-rail-group">
          <div className="wb-rail-divider" />
          <button
            type="button"
            className="wb-rail-text-btn"
            title={isZh ? '切换语言 (中/EN)' : 'Switch language (中/EN)'}
            aria-label={isZh ? '切换语言' : 'Switch language'}
            onClick={onToggleLocale}
          >
            {isZh ? '中/EN' : 'EN/中'}
          </button>
          <button
            type="button"
            className="wb-rail-btn"
            title={
              theme === 'dark'
                ? isZh
                  ? '切换为浅色主题'
                  : 'Switch to Light theme'
                : isZh
                  ? '切换为深色主题'
                  : 'Switch to Dark theme'
            }
            aria-label={isZh ? '切换主题' : 'Toggle theme'}
            onClick={onToggleTheme}
          >
            <SunMoonIcon theme={theme} />
          </button>
        </div>
      </aside>

      <div className="wb-main">
        <header className="wb-topbar">
          <div className="wb-topbar-left">
            {route.page === 'workbench' && departments.length > 0 && <WorkbenchDropdown
              ariaLabel={isZh ? '部门筛选' : 'Department filter'}
              size="sm"
              value={selectedDeptId}
              options={[
                { value: 'all', label: isZh ? '全部部门' : 'All Depts' },
                ...departments.map((dept) => ({
                  value: dept.id,
                  label: dept.name[locale],
                })),
              ]}
              onChange={onSelectDept}
            />}

            <nav className="wb-breadcrumbs" aria-label={isZh ? '面包屑导航' : 'Breadcrumbs'}>
              {breadcrumbs.map((crumb, index) => {
                const isLast = index === breadcrumbs.length - 1;
                return (
                  <span key={`${crumb.label}-${index}`} style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                    {index > 0 ? <span className="wb-breadcrumb-sep">/</span> : null}
                    {crumb.route && !isLast ? (
                      <button
                        type="button"
                        className="wb-breadcrumb-btn"
                        onClick={() => crumb.route && onNavigate(crumb.route)}
                      >
                        {crumb.label}
                      </button>
                    ) : (
                      <span className="wb-breadcrumb-current">{crumb.label}</span>
                    )}
                  </span>
                );
              })}
            </nav>
          </div>

          <div className="wb-topbar-right">
            <button
              type="button"
              className="wb-readiness-pill"
              onClick={() =>
                onNavigate({
                  page: 'settings',
                  section: feishuReady && projectFeishuConfigured !== false ? 'agents' : 'feishu',
                  ...(resolvedProjectId ? { projectId: resolvedProjectId } : {}),
                })
              }
              title={isZh ? '查看飞书与 AI 代理就绪状态' : 'View Feishu & AI agent readiness'}
            >
              <span className={`wb-status-dot ${readinessClass}`} />
              <span>{feishuLabel}</span>
              <span className="wb-soft">·</span>
              <span>{aiLabel}</span>
            </button>

            {legacyHref ? (
              <a
                className="wb-legacy-link"
                href={legacyHref}
                onClick={(event) => {
                  if (onOpenLegacy) {
                    event.preventDefault();
                    onOpenLegacy();
                  }
                }}
              >
                {isZh ? '旧版入口' : 'Legacy'}
              </a>
            ) : null}
          </div>
        </header>

        <div className="wb-notice-stack" role="status" aria-live="polite" aria-relevant="additions text">
            {(notices ?? []).map((notice) => (
              <div key={notice.id} className={`wb-notice-bar is-${notice.tone}`}>
                <span>{notice.text}</span>
                {onDismissNotice ? (
                  <button
                    type="button"
                    className="wb-btn-ghost wb-btn-sm"
                    onClick={() => onDismissNotice(notice.id)}
                  >
                    {isZh ? '关闭' : 'Dismiss'}
                  </button>
                ) : null}
              </div>
            ))}
        </div>

        <main className="wb-body">{children}</main>
      </div>
    </div>
  );
}
