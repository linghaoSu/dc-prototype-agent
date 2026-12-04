import { useWorkspaceContext } from '../../collab/useWorkspaceContext';
import { WorkspaceDefaultDesignSystemSection } from '../../components/settings/workspace/WorkspaceDefaultDesignSystemSection';
import type { WorkbenchLocale } from '../types';

export function LiveWorkbenchDesignSystems({ locale }: { locale: WorkbenchLocale }) {
  const { context, identityChangePending } = useWorkspaceContext();
  const isZh = locale === 'zh';

  return (
    <section className="wb-settings-grid">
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
