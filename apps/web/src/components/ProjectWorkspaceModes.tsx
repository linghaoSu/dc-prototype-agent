import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Button } from '@open-design/components';
import type { ProjectFile } from '../types';
import { useT } from '../i18n';
import { SpecOutdatedCountBadge } from './spec/SpecSectionBadge';
import styles from './ProjectWorkspaceModes.module.css';

export type ProjectWorkspaceMode = 'document' | 'interactive' | 'flow';

export function ProjectWorkspaceModes({ mode, documentFiles, interactiveFiles, activeFileName, disabled,
  onModeChange, onOpenFile, onGenerateDocument, specOutdatedCount = 0, trailing }: {
  mode: ProjectWorkspaceMode | null; documentFiles: readonly ProjectFile[]; interactiveFiles: readonly ProjectFile[];
  activeFileName: string | null; disabled: boolean; onModeChange: (mode: ProjectWorkspaceMode) => void;
  onOpenFile: (name: string) => void; onGenerateDocument?: () => Promise<boolean>;
  /** H4: outdated requirement-spec sections, shown on the document entry. */
  specOutdatedCount?: number;
  /** Document-first: the persistent requirements entry, at the end of the toolbar. */
  trailing?: ReactNode;
}) {
  const t = useT();
  const mounted = useRef(true), submitting = useRef(false);
  const [generating, setGenerating] = useState(false);
  const [generationResult, setGenerationResult] = useState<'submitted' | 'failed' | null>(null);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const candidates = mode === 'document' ? documentFiles : mode === 'interactive' ? interactiveFiles : [];
  return <div className={styles.toolbar} data-testid="project-workspace-modes">
    <div className={styles.modes} role="group" aria-label={t('flow.projectViews')}>
      {(['document', 'interactive', 'flow'] as const).map(value => <button type="button" key={value}
        className={styles.mode} disabled={disabled} aria-pressed={mode === value}
        data-testid={`workspace-mode-${value}`} onClick={() => onModeChange(value)}>
        {t(value === 'document' ? 'flow.modeDocument' : value === 'interactive' ? 'flow.modeInteractive' : 'flow.modeFlow')}
        {value === 'document' ? <SpecOutdatedCountBadge count={specOutdatedCount} className={styles.badge} /> : null}
      </button>)}
    </div>
    {candidates.length ? <select className={styles.select} data-testid="workspace-mode-file" disabled={disabled}
      aria-label={t(mode === 'document' ? 'flow.chooseDocument' : 'flow.choosePrototype')}
      value={candidates.some(file => file.name === activeFileName) ? activeFileName! : ''}
      onChange={event => onOpenFile(event.target.value)}>
      {candidates.map(file => <option key={file.name} value={file.name}>{file.name}</option>)}
    </select> : null}
    {mode === 'document' && onGenerateDocument ? <Button variant="ghost" disabled={disabled || generating}
      onClick={async () => {
        if (submitting.current) return;
        submitting.current = true; setGenerating(true); setGenerationResult(null);
        try {
          const accepted = await onGenerateDocument();
          if (mounted.current) setGenerationResult(accepted ? 'submitted' : 'failed');
        } catch { if (mounted.current) setGenerationResult('failed'); }
        finally { submitting.current = false; if (mounted.current) setGenerating(false); }
      }}>{t('projectShare.generateDocument')}</Button> : null}
    {mode === 'document' && generationResult ? <p className={styles.generation}
      role={generationResult === 'submitted' ? 'status' : 'alert'}>
      {t(generationResult === 'submitted' ? 'flow.documentGenerationSubmitted' : 'flow.documentGenerationFailed')}
    </p> : null}
    {trailing}
  </div>;
}

export function ProjectWorkspaceModeEmpty({ mode, onOpenFiles, lead }: {
  mode: 'document' | 'interactive'; onOpenFiles: () => void;
  /** Document-first: "先写需求文档" leads an empty view while no requirements document exists. */
  lead?: ReactNode;
}) {
  const t = useT();
  return <div className={styles.empty} data-testid="workspace-mode-empty">
    {lead}
    <p>{t(mode === 'document' ? 'flow.documentEmpty' : 'flow.interactiveEmpty')}</p>
    <Button variant="ghost" onClick={onOpenFiles}>{t('workspace.designFiles')}</Button>
  </div>;
}
