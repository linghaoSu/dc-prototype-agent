import type { WorkspaceMergePolicy } from '@open-design/contracts';
import { WORKSPACE_REQUIRED_APPROVALS_MAX, WORKSPACE_REQUIRED_APPROVALS_MIN } from '@open-design/contracts';

import { useI18n } from '../../../i18n';
import styles from './WorkspaceSection.module.css';

export interface MergePolicyValue {
  mergePolicy: WorkspaceMergePolicy;
  requiredApprovals: number;
}

export interface MergePolicyControlProps {
  value: MergePolicyValue;
  disabled: boolean;
  onChange: (next: MergePolicyValue) => void;
}

function clampApprovals(n: number): number {
  if (!Number.isFinite(n)) return WORKSPACE_REQUIRED_APPROVALS_MIN;
  return Math.min(WORKSPACE_REQUIRED_APPROVALS_MAX, Math.max(WORKSPACE_REQUIRED_APPROVALS_MIN, Math.round(n)));
}

/**
 * F14 §5.8 · `( ) Publishes directly  (•) Needs [n] approval(s)`. Pure
 * presentation: the section owns loading, saving and the `canEdit` truth.
 */
export function MergePolicyControl({ value, disabled, onChange }: MergePolicyControlProps) {
  const { t } = useI18n();
  const approvals = value.mergePolicy === 'requires_approval' ? clampApprovals(value.requiredApprovals) : WORKSPACE_REQUIRED_APPROVALS_MIN;
  const optionClass = `${styles.option}${disabled ? ` ${styles.optionDisabled}` : ''}`;
  return (
    <fieldset className={styles.options} disabled={disabled} data-testid="merge-policy-control">
      <label className={optionClass}>
        <input
          type="radio"
          name="merge-policy"
          value="direct_merge"
          checked={value.mergePolicy === 'direct_merge'}
          disabled={disabled}
          onChange={() => onChange({ mergePolicy: 'direct_merge', requiredApprovals: 0 })}
          data-testid="merge-policy-direct"
        />
        <span>{t('settings.mergePolicyDirect')}</span>
      </label>
      <label className={optionClass}>
        <input
          type="radio"
          name="merge-policy"
          value="requires_approval"
          checked={value.mergePolicy === 'requires_approval'}
          disabled={disabled}
          onChange={() => onChange({ mergePolicy: 'requires_approval', requiredApprovals: approvals })}
          data-testid="merge-policy-approval"
        />
        <span>{t('settings.mergePolicyApproval')}</span>
        <span className={styles.stepper}>
          <input
            type="number"
            className={styles.stepperInput}
            min={WORKSPACE_REQUIRED_APPROVALS_MIN}
            max={WORKSPACE_REQUIRED_APPROVALS_MAX}
            step={1}
            value={approvals}
            disabled={disabled || value.mergePolicy !== 'requires_approval'}
            aria-label={t('settings.mergePolicyApprovalsLabel')}
            onChange={(event) => onChange({ mergePolicy: 'requires_approval', requiredApprovals: clampApprovals(Number(event.target.value)) })}
            data-testid="merge-policy-approvals"
          />
        </span>
      </label>
    </fieldset>
  );
}
