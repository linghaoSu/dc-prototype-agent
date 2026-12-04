import { useState, type MouseEvent } from 'react';
import { useT } from '../../i18n';
import { resolveGitLabReference } from '../../providers/gitlab-read';
import { RemixIcon } from '../RemixIcon';

/** `https://…` opens as written; `group/project` is resolved through the daemon's read-only GitLab seam. */
export function isAbsoluteHttpUrl(value: string): boolean {
  return /^https?:\/\//i.test(value.trim());
}

export interface LibRepoLinkProps {
  /** `PageComponentLib.gitlab`: a GitLab URL or `group/project`. */
  reference: string;
  className?: string;
  testId?: string;
  resolve?: (reference: string) => Promise<{ repository: { webUrl: string } }>;
  openUrl?: (url: string) => void;
}

/**
 * "Open in GitLab" for a component library the design-system owner named in
 * `components.manifest.json` `libs[]`. A path reference is turned into the
 * repository page with the signed-in user's own GitLab access (#27 `od gitlab
 * resolve` semantics: read-only, you see what GitLab lets you see); the tab is
 * opened first so the resolve round-trip is not blocked as a popup.
 */
export function LibRepoLink({ reference, className, testId = 'lib-repo-link', resolve = resolveGitLabReference, openUrl }: LibRepoLinkProps) {
  const t = useT();
  const [state, setState] = useState<'idle' | 'resolving' | 'failed'>('idle');
  if (isAbsoluteHttpUrl(reference)) {
    return (
      <a href={reference.trim()} target="_blank" rel="noreferrer" className={className} data-testid={testId}>
        <RemixIcon name="git-branch-line" size={13} />
        {t('componentMarks.openGitLab')}
      </a>
    );
  }
  const onClick = async (event: MouseEvent<HTMLAnchorElement>) => {
    event.preventDefault();
    if (state === 'resolving') return;
    setState('resolving');
    const tab = openUrl ? null : window.open('', '_blank');
    try {
      const resolved = await resolve(reference);
      const url = resolved.repository.webUrl;
      if (openUrl) openUrl(url);
      else if (tab) { tab.opener = null; tab.location.href = url; }
      setState('idle');
    } catch {
      tab?.close();
      setState('failed');
    }
  };
  return (
    <a
      href="#"
      role="button"
      className={className}
      data-testid={testId}
      data-state={state}
      aria-busy={state === 'resolving'}
      title={state === 'failed' ? t('componentMarks.openGitLabFailed', { reference }) : reference}
      onClick={(event) => { void onClick(event); }}
    >
      <RemixIcon name="git-branch-line" size={13} />
      {state === 'failed' ? t('componentMarks.openGitLabFailed', { reference }) : t('componentMarks.openGitLab')}
    </a>
  );
}
