import { lazy, Suspense, useState } from 'react';
import { workspaceProjectHeaders } from '../../collab/workspace-identity';
import type { ProjectSummary } from '../types';
import { useWorkspaceContext } from '../../collab/useWorkspaceContext';
import { WorkspaceDefaultDesignSystemSection } from '../../components/settings/workspace/WorkspaceDefaultDesignSystemSection';
import type { WorkbenchLocale } from '../types';

const FigLibrary = lazy(() => import('../views/FigLibrary'));

export function LiveWorkbenchDesignSystems({ locale, projects = [] }: { locale: WorkbenchLocale; projects?: ProjectSummary[] }) {
  const [library, showLibrary] = useState(false);
  const { context, identityChangePending } = useWorkspaceContext();
  const isZh = locale === 'zh';

  return (
    <section className="wb-settings-grid">
      <div className="wb-panel-card">
        <div className="wb-section-head">
          <span className="wb-section-title">{isZh ? 'DCE6 共享组件库' : 'DCE6 shared components'}</span>
          <button type="button" className="wb-btn wb-btn--primary" disabled={identityChangePending} onClick={() => showLibrary(true)}>{isZh ? '管理母版与同步' : 'Manage masters and sync'}</button>
        </div>
        <p>{isZh ? '在 OpenPencil 编辑原始母版，检查受影响的画板并同步项目样式。' : 'Edit original masters in OpenPencil, review affected frames and sync styles to projects.'}</p>
        {library && !identityChangePending && <Suspense fallback={<p>{isZh ? '正在载入…' : 'Loading…'}</p>}>
          <FigLibrary projects={projects.map(p => ({ id:p.id, name:p.name[locale] }))} headers={context ? workspaceProjectHeaders(context) : {}} onClose={() => showLibrary(false)} />
        </Suspense>}
      </div>
      <div className="wb-panel-card">
        <div className="wb-section-head">
          <span className="wb-section-title">{isZh ? '设计体系库' : 'Design system library'}</span>
          <a className="wb-btn" href="/design-systems?legacy=1">{isZh ? '管理与导入' : 'Manage and import'}</a>
        </div>
      </div>
      {context && !identityChangePending && (
        <div className="wb-panel-card">
          <WorkspaceDefaultDesignSystemSection key={context.workspaceId} context={context} />
        </div>
      )}
    </section>
  );
}
