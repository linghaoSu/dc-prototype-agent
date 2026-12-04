import { PROJECT_DOCUMENT_PATH, PROJECT_FLOW_SUMMARY_PATH, PROJECT_SPEC_PATH, type ChatMessage } from '@open-design/contracts';
import { applicableProjectDocumentDelivery } from '../runtime/project-document-delivery';
import { useT } from '../i18n';
import styles from './ProjectDocumentDeliveryCard.module.css';

export function ProjectDocumentDeliveryCard({ message }: { message: ChatMessage }) {
  const t = useT();
  const result = applicableProjectDocumentDelivery(message);
  if (!result) return null;
  const rejected = (result.sections ?? []).filter(section => section.outcome === 'rejected');
  const label = result.status === 'delivered' ? t('projectDocument.delivered')
    : result.status === 'partial' ? t('projectDocument.partial', { count: rejected.length })
      : t('projectDocument.incomplete');
  // Files the merge actually wrote, or the two canonical outputs when the verdict predates the per-file list.
  const files = result.written && result.written.length > 0 ? result.written : [PROJECT_SPEC_PATH, PROJECT_DOCUMENT_PATH, PROJECT_FLOW_SUMMARY_PATH];
  return <section className={styles.card} data-testid="project-document-delivery" data-status={result.status}>
    <div className={styles.heading}><strong>{t('projectDocument.deliveryTitle')}</strong><span>{label}</span></div>
    {result.status === 'incomplete' ? <p>{t('projectDocument.incompleteHint')}</p> : null}
    {result.status === 'partial' ? <p>{t('projectDocument.partialHint')}</p> : null}
    {rejected.length > 0 ? <div data-testid="project-document-rejected-sections">
      <strong>{t('projectDocument.rejectedSections')}</strong>
      <ul>{rejected.map(section => <li key={section.id}><code>{section.id}</code>{section.issue ? <> — {section.issue}</> : null}</li>)}</ul>
    </div> : null}
    <ul>{files.map(file => <li key={file}><code>{file}</code></li>)}</ul>
  </section>;
}
