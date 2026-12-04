import { useI18n } from '../i18n';
import { useGitLabAccess } from '../runtime/account/use-gitlab-access';
import type { GitLabNamespaceChoice } from './new-project/GitLabNamespacePicker';
import styles from './GitLabDestinationPreview.module.css';

export function gitLabProjectSlugPreview(name: string): string {
  return name.normalize('NFKD').toLowerCase().replace(/[^a-z0-9._-]+/gu, '-').replace(/^[-._]+|[-._]+$/gu, '').slice(0, 63).replace(/[-._]+$/u, '') || 'project';
}

export function GitLabLocationPreview({ label, segments }: { label: string; segments: string[] }) {
  const access = useGitLabAccess(true);
  const base = access.status === 'ready' ? access.data?.url.replace(/\/$/u, '') : 'GitLab';
  return (
    <div className={styles.preview} data-testid="gitlab-destination-preview">
      <span className={styles.label}>{label}</span>
      <span className={styles.path}>{[base, ...segments.filter(Boolean)].join('/')}</span>
    </div>
  );
}

/** The slug the daemon will use: the user's repo name when given, else one derived from the project name. */
export function effectiveGitLabSlug(repoName: string | null | undefined, projectName: string): string {
  return gitLabProjectSlugPreview(repoName?.trim() ? repoName : projectName);
}

export function GitLabRepoNameField({ value, placeholder, onChange }: { value: string; placeholder: string; onChange: (value: string) => void }) {
  const { locale } = useI18n();
  const zh = locale.startsWith('zh');
  return (
    <label className={styles.field}>
      <span className={styles.fieldLabel}>{zh ? 'Repo 名称' : 'Repo name'}</span>
      <input
        className={styles.input}
        data-testid="gitlab-repo-name"
        value={value}
        placeholder={placeholder}
        spellCheck={false}
        autoComplete="off"
        onChange={(e) => onChange(e.target.value)}
      />
    </label>
  );
}

export function GitLabProjectDestinationPreview({ namespace, projectName, repoName }: { namespace: GitLabNamespaceChoice; projectName: string; repoName?: string | null }) {
  const access = useGitLabAccess(true);
  const { locale } = useI18n();
  if (namespace.kind === 'managed') return null;
  const owner = namespace.kind === 'group' ? namespace.fullPath : access.data?.username ?? 'personal';
  return (
    <GitLabLocationPreview
      label={locale.startsWith('zh') ? '将创建 GitLab Repo' : 'GitLab repo will be created at'}
      segments={[owner, effectiveGitLabSlug(repoName, projectName)]}
    />
  );
}
