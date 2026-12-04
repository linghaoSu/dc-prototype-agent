// F14h §7 — the Propose version sheet for a design system that lives in GitLab.
// Reuses the F14d Publish sheet layout. One `POST /publish { version, notes }`
// per confirm; the CTA reads "Publish version" under direct merge and
// "Send for review" under approvals. Vocabulary: version / team version /
// review / publish. GitLab appears only as "Open in GitLab ↗".

import { useEffect, useMemo, useState } from 'react';
import { DESIGN_SYSTEM_VERSION_RE, compareDesignSystemVersions, designSystemVersionLabel, parseDesignSystemVersionTag, type DesignSystemPublishResult, type DesignSystemVersionScheme, type WorkspaceCollabContext } from '@open-design/contracts';
import { Button, Dialog, DialogBody, DialogFooter, DialogHeader, DialogTitle, Input, Textarea } from '@open-design/components';

import { useI18n } from '../i18n';
import { fetchDesignSystemDependents, proposeDesignSystemVersion } from '../providers/design-system-gitlab';
import { ProjectGitLabRequestError } from '../providers/project-gitlab';
import { countUsing, toUpgradeRows } from '../runtime/design-systems/upgrade-rows';
import styles from './PublishSheet.module.css';

export interface DesignSystemProposeVersionSheetProps {
  designSystemId: string;
  title: string;
  /** The team version's latest published version, or null before the first one. */
  latestVersion: string | null;
  /** F16: the latest version's tag (`v3` or `v1.2.0`); a `v<n>` design system keeps whole numbers. */
  latestTag?: string | null;
  /** Workspace policy: `null` when unknown (the sentence stays generic). */
  requiredApprovals: number | null;
  workspaceContext?: WorkspaceCollabContext | null;
  onClose: () => void;
  onPublished?: (result: DesignSystemPublishResult) => void;
  /** After "Send for review": open the in-app review page of the version's review. */
  onViewReview?: (iid: number) => void;
  /** Test seams. */
  propose?: typeof proposeDesignSystemVersion;
  loadDependents?: typeof fetchDesignSystemDependents;
}

type Phase =
  | { kind: 'ready' }
  | { kind: 'publishing' }
  | { kind: 'done'; result: DesignSystemPublishResult }
  | { kind: 'error'; code: string; message: string; clashes: string[] };

const WHOLE_NUMBER_RE = /^[1-9]\d*$/u;

export function suggestNextVersion(latest: string | null, scheme: DesignSystemVersionScheme = 'semver'): string {
  if (!latest || !DESIGN_SYSTEM_VERSION_RE.test(latest)) return scheme === 'integer' ? '1' : '1.0.0';
  const [major, minor] = latest.split('.').map(Number) as [number, number, number];
  return scheme === 'integer' ? `${major + 1}` : `${major}.${minor + 1}.0`;
}

/** F16: `scheme: 'integer'` (a design system numbered 1, 2, 3…) takes whole numbers; ordering treats `3` as `3.0.0`. */
export function versionProblem(version: string, latest: string | null, scheme: DesignSystemVersionScheme = 'semver'): 'invalid' | 'not-increasing' | null {
  if (scheme === 'integer' ? !WHOLE_NUMBER_RE.test(version) : !DESIGN_SYSTEM_VERSION_RE.test(version)) return 'invalid';
  if (latest && compareDesignSystemVersions(version, latest) <= 0) return 'not-increasing';
  return null;
}

export function DesignSystemProposeVersionSheet(props: DesignSystemProposeVersionSheetProps) {
  const { designSystemId, title, latestVersion, requiredApprovals, workspaceContext, onClose, onPublished, onViewReview } = props;
  const scheme: DesignSystemVersionScheme = (props.latestTag ? parseDesignSystemVersionTag(props.latestTag)?.scheme : null) ?? 'semver';
  const latestLabel = props.latestTag ? designSystemVersionLabel(props.latestTag) : latestVersion;
  const propose = props.propose ?? proposeDesignSystemVersion;
  const loadDependents = props.loadDependents ?? fetchDesignSystemDependents;
  const { t } = useI18n();
  // The projects using it, counted from the same dependents read as the card's
  // "N project(s) use it" line (local copies excluded); '…' until it answers.
  const [dependents, setDependents] = useState<number | null>(null);
  useEffect(() => {
    let current = true;
    void loadDependents(designSystemId, {}, workspaceContext)
      .then((response) => { if (current) setDependents(countUsing(toUpgradeRows(response))); })
      .catch(() => undefined);
    return () => { current = false; };
  }, [designSystemId, loadDependents, workspaceContext]);
  const dependentsLabel = dependents ?? '…';
  const [version, setVersion] = useState(() => suggestNextVersion(latestVersion, scheme));
  const [notes, setNotes] = useState('');
  const [phase, setPhase] = useState<Phase>({ kind: 'ready' });

  const problem = useMemo(() => versionProblem(version.trim(), latestVersion, scheme), [version, latestVersion, scheme]);
  const direct = requiredApprovals === 0;
  const done = phase.kind === 'done' ? phase.result : null;

  const onConfirm = async () => {
    if (phase.kind !== 'ready' || problem) return;
    setPhase({ kind: 'publishing' });
    try {
      const result = await propose(designSystemId, { version: version.trim(), ...(notes.trim() ? { notes: notes.trim() } : {}) }, workspaceContext);
      setPhase({ kind: 'done', result });
      onPublished?.(result);
    } catch (err) {
      const e = err instanceof ProjectGitLabRequestError ? err : null;
      const clashes = Array.isArray(e?.details?.clashes) ? (e!.details!.clashes as string[]) : [];
      setPhase({ kind: 'error', code: e?.code ?? 'GITLAB_UNAVAILABLE', message: err instanceof Error ? err.message : String(err), clashes });
    }
  };

  const mode = done ? (done.kind === 'published' ? 'published' : done.kind === 'nothing_to_publish' ? 'nothing' : 'sent-for-review') : phase.kind === 'error' ? (phase.code === 'PUBLISH_HAS_CLASHES' ? 'clashes' : 'error') : phase.kind === 'publishing' ? 'publishing' : direct ? 'clean-direct' : 'clean-approval';

  const sentence = (() => {
    switch (mode) {
      case 'clean-direct': return t('dsPublish.sentence.direct', { version: version.trim() || '…', count: dependentsLabel });
      case 'clean-approval': return t('dsPublish.sentence.approval', { approvals: requiredApprovals ?? 1, version: version.trim() || '…', count: dependentsLabel });
      case 'publishing': return t('dsPublish.sentence.publishing');
      case 'published': return t('dsPublish.sentence.published', { version: done!.version, count: done!.kind === 'published' ? done!.dependents : dependentsLabel });
      case 'sent-for-review': return done && done.kind !== 'published' && done.kind !== 'nothing_to_publish' ? t('dsPublish.sentence.inReview', { version: done.version, current: done.approvals.current, required: done.approvals.required }) : '';
      case 'nothing': return t('dsPublish.sentence.nothing');
      case 'clashes': return phase.kind === 'error' && phase.clashes.length > 0 ? t('dsPublish.sentence.clashes', { count: phase.clashes.length }) : t('dsPublish.sentence.clashes', { count: 0 });
      default: return phase.kind === 'error' ? t('publish.sentence.error', { message: phase.message }) : '';
    }
  })();

  const showForm = mode === 'clean-direct' || mode === 'clean-approval' || mode === 'error' || mode === 'clashes';
  const webUrl = done && done.kind !== 'published' && done.kind !== 'nothing_to_publish' ? done.webUrl : null;
  const reviewIid = done && done.kind !== 'published' && done.kind !== 'nothing_to_publish' ? done.iid : null;

  return (
    <Dialog onClose={onClose} ariaLabelledBy="ds-propose-title">
      <DialogHeader>
        <DialogTitle id="ds-propose-title">{t('dsPublish.title', { name: title })}</DialogTitle>
      </DialogHeader>
      <DialogBody>
        <div className={styles.body} data-testid="ds-propose-sheet" data-mode={mode}>
          {showForm ? (
            <div className={styles.form}>
              <label className={styles.field}>
                <span>{t('dsPublish.versionLabel')} <em className={styles.muted}>{latestLabel ? t('dsPublish.latestIs', { version: latestLabel }) : t('dsPublish.noVersionYet')}</em></span>
                <Input value={version} onChange={(e) => setVersion(e.target.value)} data-testid="ds-propose-version" aria-invalid={problem ? true : undefined} />
                {problem ? <span className={styles.muted} role="alert" data-testid="ds-propose-version-problem">{problem === 'invalid' ? t(scheme === 'integer' ? 'dsPublish.versionInvalidWhole' : 'dsPublish.versionInvalid') : t('dsPublish.versionNotIncreasing', { version: latestLabel ?? '' })}</span> : null}
              </label>
              <label className={styles.field}>
                <span>{t('dsPublish.notesLabel')} <em className={styles.muted}>({t('publish.optional')})</em></span>
                <Textarea value={notes} onChange={(e) => setNotes(e.target.value)} rows={3} data-testid="ds-propose-notes" />
              </label>
            </div>
          ) : null}
          <p className={styles.sentence} data-testid="ds-propose-sentence" role={mode === 'error' || mode === 'clashes' ? 'alert' : undefined}>
            <span aria-hidden="true">{mode === 'error' || mode === 'clashes' ? '⚠ ' : mode === 'sent-for-review' ? '● ' : 'ⓘ '}</span>
            {sentence}
          </p>
          {reviewIid !== null && onViewReview ? <Button variant="ghost" size="sm" data-testid="ds-propose-view-review" onClick={() => onViewReview(reviewIid)}>{t('review.viewReview')}</Button> : null}
          {webUrl ? <a className={styles.link} href={webUrl} target="_blank" rel="noopener noreferrer" data-testid="ds-propose-open-gitlab">{t('teamWork.openInGitLab')}</a> : null}
        </div>
      </DialogBody>
      <DialogFooter>
        <Button variant="ghost" onClick={onClose}>{showForm ? t('publish.cancel') : t('publish.close')}</Button>
        {showForm ? (
          <Button variant="primary" disabled={Boolean(problem) || phase.kind === 'publishing'} onClick={() => { void onConfirm(); }} data-testid="ds-propose-cta">
            {direct ? t('dsPublish.cta.publish') : t('publish.cta.sendForReview')}
          </Button>
        ) : null}
      </DialogFooter>
    </Dialog>
  );
}
