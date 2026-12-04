import { useId } from 'react';
import { createPortal } from 'react-dom';
import { Button, Dialog, DialogDescription, DialogFooter, DialogTitle } from '@open-design/components';

import { useI18n } from '../../../i18n';

export interface ConfirmDangerDialogProps {
  title: string;
  body?: string;
  confirmLabel: string;
  busy?: boolean;
  onCancel: () => void;
  onConfirm: () => void;
  'data-testid'?: string;
}

/**
 * F12b §4.3 · thin destructive confirm (delete secret / revoke key), same
 * `modal-confirm` alertdialog shape as `SignOutConfirmDialog`.
 */
export function ConfirmDangerDialog({ title, body, confirmLabel, busy = false, onCancel, onConfirm, ...rest }: ConfirmDangerDialogProps) {
  const { t } = useI18n();
  const titleId = useId();
  const dialog = (
    <Dialog
      className="modal-confirm"
      role="alertdialog"
      onClose={busy ? undefined : onCancel}
      closeOnEscape
      ariaLabelledBy={titleId}
      data-testid={rest['data-testid'] ?? 'confirm-danger-dialog'}
    >
      <DialogTitle id={titleId}>{title}</DialogTitle>
      {body ? <DialogDescription>{body}</DialogDescription> : null}
      <DialogFooter className="row">
        <Button onClick={onCancel} disabled={busy} data-testid="confirm-danger-cancel">
          {t('common.cancel')}
        </Button>
        <Button variant="primary" onClick={onConfirm} disabled={busy} data-testid="confirm-danger-accept">
          {confirmLabel}
        </Button>
      </DialogFooter>
    </Dialog>
  );
  if (typeof document === 'undefined') return dialog;
  return createPortal(dialog, document.body);
}
