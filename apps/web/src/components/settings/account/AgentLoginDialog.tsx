import { useEffect, useId, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { Terminal } from '@xterm/xterm';
import { Button, Dialog, DialogBody, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@open-design/components';
import type { AgentLoginAgent, AgentLoginView } from '@open-design/contracts';

import { useI18n } from '../../../i18n';
import { agentLoginStreamUrl, cancelAgentLogin, sendAgentLoginInput, startAgentLogin } from '../../../providers/user-account';
import { completeAgentLogin, refreshUserAccount } from '../../../runtime/account/use-user-account';
import { authSessionAuthorityGeneration } from '../../../runtime/auth/use-auth-session';
import { terminalThemeFromCss } from '../../workspace/TerminalViewer';
import { loginAgentLabel } from './LoginsTable';
import styles from './AgentLoginDialog.module.css';

export interface AgentLoginDialogProps {
  agent: AgentLoginAgent;
  onClose: () => void;
}

const ENDED = new Set(['succeeded', 'failed', 'cancelled', 'expired']);

/**
 * Interactive agent login: the daemon runs the agent's own login command in an
 * isolated Pod; this dialog shows its terminal (link + device code, or
 * opencode's provider menu) and sends keystrokes back. The resulting login is
 * stored on the user's hub account by the daemon — the browser never sees it.
 */
export function AgentLoginDialog({ agent, onClose }: AgentLoginDialogProps) {
  const { t } = useI18n();
  const titleId = useId();
  const descId = useId();
  const surfaceRef = useRef<HTMLDivElement>(null);
  const authorityRef = useRef(authSessionAuthorityGeneration());
  const [view, setView] = useState<AgentLoginView | null>(null);
  const [startError, setStartError] = useState<string | null>(null);
  const ended = view ? ENDED.has(view.status) : false;

  useEffect(() => {
    let disposed = false;
    const authority = authorityRef.current;
    let source: EventSource | null = null;
    let xterm: Terminal | null = null;
    void (async () => {
      // The terminal is created and fitted first so the daemon can size the
      // login pty to it (a TUI drawn into a 0-column pty wraps every character).
      const mods = await Promise.all([import('@xterm/xterm'), import('@xterm/addon-fit')]).catch(() => null);
      const container = surfaceRef.current;
      if (disposed || authSessionAuthorityGeneration() !== authority) return;
      let size: { cols: number; rows: number } | undefined;
      if (mods && container) {
        const [{ Terminal }, { FitAddon }] = mods;
        xterm = new Terminal({
          cursorBlink: true,
          fontSize: 13,
          fontFamily: 'ui-monospace, SFMono-Regular, "SF Mono", Menlo, Consolas, monospace',
          theme: terminalThemeFromCss(container),
          scrollback: 2000,
          // Codex prints through a pipe (bare \n); the pty TUI already sends \r\n.
          convertEol: true,
        });
        const fit = new FitAddon();
        xterm.loadAddon(fit);
        xterm.open(container);
        fit.fit();
        size = { cols: xterm.cols, rows: xterm.rows };
        xterm.onData((data) => {
          if (!disposed && authSessionAuthorityGeneration() === authority) void sendAgentLoginInput(agent, data).catch(() => {});
        });
      }
      try {
        const first = await startAgentLogin(agent, size);
        if (disposed || authSessionAuthorityGeneration() !== authority) return;
        setView(first);
      } catch (err) {
        if (!disposed && authSessionAuthorityGeneration() === authority) setStartError(err instanceof Error ? err.message : String(err));
        return;
      }
      if (!xterm) return;
      const es = new EventSource(agentLoginStreamUrl(agent));
      source = es;
      es.addEventListener('data', (evt) => {
        try {
          const payload = JSON.parse((evt as MessageEvent).data) as { data?: unknown };
          if (!disposed && authSessionAuthorityGeneration() === authority && typeof payload.data === 'string') xterm?.write(payload.data);
        } catch { /* more output follows */ }
      });
      es.addEventListener('status', (evt) => {
        try {
          const next = JSON.parse((evt as MessageEvent).data) as AgentLoginView | null;
          if (!next || disposed || authSessionAuthorityGeneration() !== authority) return;
          setView(next);
          if (ENDED.has(next.status)) {
            es.close();
            if (next.status === 'succeeded') {
              if (next.file) void completeAgentLogin(next.file, authority).catch(() => {});
              else void refreshUserAccount();
            }
          }
        } catch { /* ignore */ }
      });
    })();
    return () => {
      disposed = true;
      source?.close();
      xterm?.dispose();
    };
  }, [agent]);

  const cancel = async () => {
    if (authSessionAuthorityGeneration() !== authorityRef.current) return;
    if (!ended && view) await cancelAgentLogin(agent).catch(() => null);
    if (authSessionAuthorityGeneration() !== authorityRef.current) return;
    onClose();
  };

  const statusText = startError
    ? t('settings.agentLoginStartFailed', { message: startError })
    : !view ? t('settings.agentLoginStarting')
      : view.status === 'running' ? t('settings.agentLoginRunning')
        : view.status === 'saving' ? t('settings.agentLoginSaving')
          : view.status === 'succeeded' ? t('settings.agentLoginSucceeded')
            : view.status === 'expired' ? t('settings.agentLoginExpired')
              : view.status === 'cancelled' ? t('settings.agentLoginCancelled')
                : t('settings.agentLoginFailed', { message: view.failure?.message ?? '' });

  const dialog = (
    <Dialog className={styles.sheet} onClose={() => void cancel()} closeOnBackdrop={false} ariaLabelledBy={titleId} ariaDescribedBy={descId} data-testid="agent-login-dialog">
      <DialogHeader>
        <DialogTitle id={titleId}>{t('settings.agentLoginTitle', { agent: loginAgentLabel(agent) })}</DialogTitle>
        <DialogDescription id={descId}>{t('settings.agentLoginHint')}</DialogDescription>
      </DialogHeader>
      <DialogBody className={styles.body}>
        <div ref={surfaceRef} className={styles.terminal} data-testid="agent-login-terminal" />
        <p className={styles.status} data-status={startError ? 'failed' : view?.status ?? 'starting'} data-testid="agent-login-status" role="status">{statusText}</p>
      </DialogBody>
      <DialogFooter>
        {ended || startError ? (
          <Button variant="primary" onClick={onClose} data-testid="agent-login-close">{t('settings.agentLoginClose')}</Button>
        ) : (
          <Button variant="secondary" onClick={() => void cancel()} data-testid="agent-login-cancel">{t('settings.agentLoginCancel')}</Button>
        )}
      </DialogFooter>
    </Dialog>
  );
  return typeof document === 'undefined' ? dialog : createPortal(dialog, document.body);
}
