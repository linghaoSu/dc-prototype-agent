import { Button } from '@open-design/components';
import { useCallback, useEffect, useId, useRef, useState, type RefObject } from 'react';
import { createPortal } from 'react-dom';

import { useI18n, type Locale } from '../i18n';
import {
  clearAnonymousState,
  isHubUserSignedIn,
  markAccountMessageRead,
  pullMessageCenter,
  readAnonymousMessages,
  readAnonymousReadIds,
  readArchivedIds,
  type MessageCenterMessage,
  writeAnonymousState,
  writeArchivedIds,
  MESSAGE_CENTER_SYNC_EVENT,
} from '../message-center-client';
import { navigate, parseRoute } from '../router';
import { reviewNotificationSentence } from '../runtime/review/review-notification';
import { Icon } from './Icon';
import styles from './MessageCenter.module.css';

const REVIEW_SYNC_DEBOUNCE_MS = 1_500;

function unreadBadgeLabel(count: number): string {
  return count > 9 ? '9+' : String(count);
}

function formatPublishedDate(value: string, locale: Locale): string | null {
  const publishedAt = new Date(value);
  if (Number.isNaN(publishedAt.getTime())) return null;
  return new Intl.DateTimeFormat(locale, { dateStyle: 'medium' }).format(publishedAt);
}

interface Props {
  /** No longer rendered: the footer that carried the desktop-notification
   *  settings link is gone (per product — the panel is the inbox and nothing
   *  else; the setting itself still lives in Settings → Notifications). Kept
   *  in the contract so the rail's two mounts (EntryNavRail.tsx) type-check
   *  unchanged; drop it there and here together whenever that file is next
   *  touched. */
  onOpenNotificationSettings?: () => void;
  /** Hide the built-in bell trigger — the host renders its own entry point
   *  (e.g. an account-menu row) and drives the panel via `open`/`onOpenChange`. */
  hideTrigger?: boolean;
  /** The still-mounted host control focus returns to when the panel closes.
   *  Required alongside `hideTrigger`: the built-in bell is what focus would
   *  otherwise return to, and a host that hides it owns that duty instead. */
  returnFocusRef?: RefObject<HTMLElement | null>;
  /** Controlled open state; pair with `onOpenChange` when `hideTrigger` is set. */
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  /** Streams the unread count so hosts can render their own badge (e.g. the
   *  rail avatar's red dot). */
  onUnreadCountChange?: (count: number) => void;
  /**
   * F14h §4.4 — a local source merged into the inbox (design-system updates).
   * Read state for these ids lives in the local read-ids store only; they are
   * never POSTed to the account read-receipt route.
   */
  localMessages?: () => Promise<MessageCenterMessage[]>;
}

/** Ids of local-source messages (F14h): read receipts stay local. */
export const LOCAL_MESSAGE_ID_PREFIX = 'ds-update:';
const LOCAL_READ_KEY = 'open-design.message-center.local-read-ids.v1';
function readLocalReadIds(): Set<string> {
  try { const raw = window.localStorage.getItem(LOCAL_READ_KEY); const parsed = raw ? JSON.parse(raw) as unknown : []; return new Set(Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === 'string') : []); } catch { return new Set(); }
}
function writeLocalReadIds(ids: ReadonlySet<string>): void {
  try { window.localStorage.setItem(LOCAL_READ_KEY, JSON.stringify([...ids].filter((id) => id.startsWith(LOCAL_MESSAGE_ID_PREFIX)))); } catch { /* storage unavailable */ }
}

type SyncState = 'loading' | 'ready' | 'error';

export function MessageCenter({
  hideTrigger = false,
  returnFocusRef,
  open: controlledOpen,
  onOpenChange,
  onUnreadCountChange,
  localMessages,
}: Props) {
  const { locale, t } = useI18n();
  const titleId = useId();
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const panelRef = useRef<HTMLElement | null>(null);
  const [openInternal, setOpenInternal] = useState(false);
  const open = controlledOpen ?? openInternal;
  const setOpen = useCallback(
    (next: boolean) => {
      setOpenInternal(next);
      onOpenChange?.(next);
    },
    [onOpenChange],
  );
  const [messages, setMessages] = useState<MessageCenterMessage[]>([]);
  const [readIds, setReadIds] = useState<Set<string>>(new Set());
  /** Archived ids + which shelf the list is showing. Archiving is a third
   *  per-message state on top of unread → read: it takes the message out of
   *  the inbox without deleting it, and the header toggle is the way back. */
  const [archivedIds, setArchivedIds] = useState<Set<string>>(new Set());
  const [shelf, setShelf] = useState<'inbox' | 'archived'>('inbox');
  const archivedIdsRef = useRef<Set<string>>(new Set());
  const [loggedIn, setLoggedIn] = useState(false);
  const [syncState, setSyncState] = useState<SyncState>('loading');
  const loggedInRef = useRef(false);
  const messagesRef = useRef<MessageCenterMessage[]>([]);
  const readIdsRef = useRef<Set<string>>(new Set());
  const pendingReadIdsRef = useRef<Set<string>>(new Set());
  const syncRequestIdRef = useRef(0);

  const commitState = useCallback(
    (nextMessages: MessageCenterMessage[], nextReadIds: Set<string>, options?: { persistAnonymous?: boolean }) => {
      messagesRef.current = nextMessages;
      readIdsRef.current = nextReadIds;
      setMessages(nextMessages);
      setReadIds(nextReadIds);
      if (options?.persistAnonymous) writeAnonymousState(window.localStorage, nextMessages, nextReadIds);
    },
    [],
  );

  const commitArchived = useCallback((next: Set<string>) => {
    archivedIdsRef.current = next;
    setArchivedIds(next);
    writeArchivedIds(window.localStorage, next);
  }, []);

  const sync = useCallback(async () => {
    const requestId = syncRequestIdRef.current + 1;
    syncRequestIdRef.current = requestId;
    if (messagesRef.current.length === 0) setSyncState('loading');
    const account = await isHubUserSignedIn();
    const wasAccount = loggedInRef.current;
    loggedInRef.current = account;
    setLoggedIn(account);
    if (wasAccount && !account) {
      readIdsRef.current = new Set();
      pendingReadIdsRef.current = new Set();
    }
    const remote = await pullMessageCenter({ locale, loggedIn: account });
    // F14h: the local source is best-effort; a failure never hides the account inbox.
    const local = localMessages ? await localMessages().catch(() => [] as MessageCenterMessage[]) : [];
    const pulled = [...local, ...remote];
    if (requestId !== syncRequestIdRef.current) return;
    const serverReadIds = new Set(pulled.filter((message) => Boolean(message.readAt)).map((message) => message.id));
    if (account) {
      pendingReadIdsRef.current = new Set(
        [...pendingReadIdsRef.current].filter((messageId) => !serverReadIds.has(messageId)),
      );
    }
    const overlayReadIds = new Set([
      ...serverReadIds,
      ...(account ? pendingReadIdsRef.current : []),
      ...(!account ? readIdsRef.current : []),
      // Local-source read state survives an account sync (it has no server copy).
      ...readLocalReadIds(),
    ]);
    const merged = pulled.map((message) => ({
      ...message,
      readAt: message.readAt ?? (overlayReadIds.has(message.id) ? new Date().toISOString() : null),
    }));
    if (account) clearAnonymousState(window.localStorage);
    commitState(merged, overlayReadIds, { persistAnonymous: !account });
    // Drop archive entries whose message the server no longer returns, so the
    // local set can't grow forever behind a feed that rolls over.
    if (archivedIdsRef.current.size > 0) {
      const live = new Set(merged.map((message) => message.id));
      const kept = new Set([...archivedIdsRef.current].filter((id) => live.has(id)));
      if (kept.size !== archivedIdsRef.current.size) commitArchived(kept);
    }
    setSyncState('ready');
  }, [commitArchived, commitState, locale, localMessages]);

  const resolveLoggedInForWrite = useCallback(async () => {
    const account = await isHubUserSignedIn();
    loggedInRef.current = account;
    setLoggedIn(account);
    return account;
  }, []);

  const retrySync = useCallback(() => {
    void sync().catch(() => setSyncState('error'));
  }, [sync]);

  const invalidateSyncResponses = useCallback(() => {
    syncRequestIdRef.current += 1;
  }, []);

  useEffect(() => {
    const stored = readArchivedIds(window.localStorage);
    archivedIdsRef.current = stored;
    setArchivedIds(stored);
    commitState(
      readAnonymousMessages(window.localStorage),
      readAnonymousReadIds(window.localStorage),
    );
  }, [commitState]);

  useEffect(() => {
    retrySync();
    const interval = window.setInterval(retrySync, 60_000);
    const onVisibility = () => {
      if (document.visibilityState === 'visible') retrySync();
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      window.clearInterval(interval);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [retrySync]);

  useEffect(() => {
    if (open) retrySync();
  }, [open, retrySync]);

  // Review notices: a `review-changed` in an open project asks for a re-read. Debounced so the
  // daemon's own event and the hub-relayed one (which lands after the hub wrote the rows) cost one read.
  useEffect(() => {
    let timer: number | null = null;
    const onSyncRequest = () => {
      if (timer !== null) window.clearTimeout(timer);
      timer = window.setTimeout(() => { timer = null; retrySync(); }, REVIEW_SYNC_DEBOUNCE_MS);
    };
    window.addEventListener(MESSAGE_CENTER_SYNC_EVENT, onSyncRequest);
    return () => {
      window.removeEventListener(MESSAGE_CENTER_SYNC_EVENT, onSyncRequest);
      if (timer !== null) window.clearTimeout(timer);
    };
  }, [retrySync]);

  const inboxMessages = messages.filter((message) => !archivedIds.has(message.id));
  const archivedMessages = messages.filter((message) => archivedIds.has(message.id));
  const visibleMessages = shelf === 'archived' ? archivedMessages : inboxMessages;
  /* Archived messages are put away, so an unread one must not keep the bell
     badged — otherwise archiving would read as "hidden but still nagging". */
  const unreadCount = inboxMessages.filter((message) => !message.readAt).length;

  const toggleArchived = (messageId: string) => {
    const next = new Set(archivedIdsRef.current);
    if (next.has(messageId)) next.delete(messageId);
    else next.add(messageId);
    commitArchived(next);
  };

  useEffect(() => {
    onUnreadCountChange?.(unreadCount);
  }, [unreadCount, onUnreadCountChange]);

  /** The control keyboard focus must land on after the panel closes. Opening
   *  focuses the portaled dialog, so closing always unmounts the focused node —
   *  without a target here focus falls to the document and the user loses their
   *  place in the rail. The built-in bell owns it by default; under
   *  `hideTrigger` that button does not exist and the host's opener does. */
  const returnFocusTarget = (): HTMLElement | null =>
    triggerRef.current ?? returnFocusRef?.current ?? null;

  const closePanel = () => {
    setOpen(false);
    returnFocusTarget()?.focus();
  };

  useEffect(() => {
    if (!open) return;
    panelRef.current?.focus();
    const onPointerDown = (event: MouseEvent) => {
      const target = event.target as Node;
      if (!panelRef.current?.contains(target) && !triggerRef.current?.contains(target)) closePanel();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') closePanel();
    };
    document.addEventListener('mousedown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [open]);

  const markRead = async (messageId: string) => {
    const message = messagesRef.current.find((item) => item.id === messageId);
    if (!message) {
      return;
    }
    if (message.readAt) {
      return;
    }
    const account = await resolveLoggedInForWrite();
    const readAt = new Date().toISOString();
    const localOnly = messageId.startsWith(LOCAL_MESSAGE_ID_PREFIX);
    if (account && !localOnly) await markAccountMessageRead(messageId);
    const nextIds = new Set(readIdsRef.current).add(messageId);
    const nextMessages = messagesRef.current.map((item) => (item.id === messageId ? { ...item, readAt } : item));
    if (account && !localOnly) {
      pendingReadIdsRef.current = new Set(pendingReadIdsRef.current).add(messageId);
      clearAnonymousState(window.localStorage);
    }
    if (localOnly) writeLocalReadIds(nextIds);
    invalidateSyncResponses();
    commitState(nextMessages, nextIds, { persistAnonymous: !account });
  };

  const openLabel = unreadCount > 0 ? `${t('messageCenter.openAria')} (${t('messageCenter.unreadCount', { count: unreadCount })})` : t('messageCenter.openAria');

  return <div className={styles.root}>
    {hideTrigger ? null : <button ref={triggerRef} type="button" className={`settings-icon-btn od-tooltip ${styles.trigger}`} onClick={() => setOpen(!open)} title={t('messageCenter.openAria')} data-tooltip={t('messageCenter.openAria')} data-tooltip-placement="bottom" aria-label={openLabel} aria-haspopup="dialog" aria-expanded={open} data-testid="message-center-trigger">
      <Icon name="bell" size={17} />{unreadCount > 0 ? <span className={styles.badge} aria-hidden>{unreadBadgeLabel(unreadCount)}</span> : null}
    </button>}
    {open ? createPortal(<div className={styles.backdrop} data-testid="message-center-backdrop"><aside ref={panelRef} className={styles.panel} role="dialog" aria-modal="true" aria-labelledby={titleId} tabIndex={-1} data-testid="message-center-dialog">
      <header className={styles.header}>
        <div className={styles.headerCopy}>
          <h2 id={titleId}>
            {shelf === 'archived' ? t('messageCenter.archivedTitle') : t('messageCenter.title')}
          </h2>
        </div>
        <div className={styles.headerActions}>
          {/* The way back out of the archive — without it an archived message
              is indistinguishable from a deleted one. Hidden while the inbox
              is showing and nothing has been archived yet, so the header stays
              quiet until the state exists. */}
          {shelf === 'archived' || archivedMessages.length > 0 ? (
            <button
              type="button"
              className={styles.shelfToggle}
              onClick={() => setShelf(shelf === 'archived' ? 'inbox' : 'archived')}
              data-testid="message-center-shelf-toggle"
            >
              {shelf === 'archived' ? t('messageCenter.filterAll') : t('messageCenter.archivedTitle')}
            </button>
          ) : null}
          <Button size="icon" className={styles.close} onClick={closePanel} aria-label={t('messageCenter.close')}><Icon name="close" size={18} strokeWidth={2}/></Button>
        </div>
      </header>
      <div className={styles.list} aria-live="polite">
        {syncState === 'error' && messages.length > 0 ? (
          <div className={styles.syncStatus} role="status">
            <span>{t('settings.updateStatusFailed')}</span>
            <button type="button" onClick={retrySync}>
              {t('settings.updateRetry')}
            </button>
          </div>
        ) : null}
        {syncState === 'loading' && messages.length === 0 ? (
          <div className={styles.empty} role="status">
            <Icon name="spinner" size={20} className="icon-spin" />
            <strong>{t('settings.updateStatusChecking')}</strong>
          </div>
        ) : syncState === 'error' && messages.length === 0 ? (
          <div className={styles.empty}>
            <Icon name="bell" size={20}/>
            <div className={styles.emptyError} role="status">
              <span>{t('settings.updateStatusFailed')}</span>
              <button type="button" onClick={retrySync}>
                {t('settings.updateRetry')}
              </button>
            </div>
          </div>
        ) : visibleMessages.length === 0 ? (
          <div className={styles.empty}>
            <Icon name="bell" size={20}/>
            <strong>
              {shelf === 'archived'
                ? t('messageCenter.emptyArchivedTitle')
                : t('messageCenter.emptyAllTitle')}
            </strong>
            {shelf === 'archived' ? null : <p>{t('messageCenter.emptyBody')}</p>}
          </div>
        ) : visibleMessages.map((message) => <MessageItem key={message.id} locale={locale} message={message} archived={archivedIds.has(message.id)} onRead={markRead} onToggleArchived={toggleArchived} onError={() => setSyncState('error')}/>)}
      </div>
    </aside></div>, document.body) : null}
  </div>;
}

function MessageItem({
  locale,
  message,
  archived,
  onRead,
  onToggleArchived,
  onError,
}: {
  locale: Locale;
  message: MessageCenterMessage;
  archived: boolean;
  onRead: (id: string) => Promise<void>;
  onToggleArchived: (id: string) => void;
  onError: () => void;
}) {
  const { t } = useI18n();
  const [expanded, setExpanded] = useState(false);
  const formatted = formatPublishedDate(message.publishedAt, locale);
  // F14f: review rows render their sentence client-side from `payload` and
  // their CTA is an in-app route (never a new window).
  const review = message.typeName === 'review' ? reviewNotificationSentence(message.payload ?? null, t as never) : null;
  const inAppRoute = message.ctaUrl && message.ctaUrl.startsWith('/') && !message.ctaUrl.startsWith('//') ? parseRoute(message.ctaUrl) : null;
  const ctaUrl = inAppRoute ? message.ctaUrl : safeExternalUrl(message.ctaUrl);
  const title = review?.title ?? message.title;
  const body = review ? review.body : message.body;
  const ctaLabel = review?.ctaLabel ?? message.ctaLabel;
  // Only what the payload actually carries: the media slot stays empty until a
  // message ships its own image.
  const imageUrl = safeExternalUrl(message.imageUrl ?? null);
  return <article className={`${styles.item}${message.readAt ? '' : ` ${styles.itemUnread}`}${expanded ? ` ${styles.itemExpanded}` : ''}`} data-testid={`message-center-item-${message.id}`}>
    <button type="button" className={styles.itemSummary} aria-expanded={expanded} onClick={() => { setExpanded((value) => !value); void onRead(message.id).catch(onError); }}>
      <span className={styles.itemTitle}>
        <strong>{title}</strong>
        <Icon name="chevron-up" size={16} className={styles.expandIcon} />
      </span>
      <span className={styles.bodyPreview}>{body}</span>
      {expanded && imageUrl ? <span className={styles.itemMedia}><img src={imageUrl} alt="" loading="lazy" /></span> : null}
      <span className={styles.itemMeta}>
        <span>{review ? t('review.viewReview') : message.typeName}</span>
        {formatted ? <time dateTime={message.publishedAt}>{formatted}</time> : null}
      </span>
    </button>
    {/* Outside the summary button: a button inside a button is invalid markup,
        and clicking the summary expands + marks read, which archiving must
        not do. */}
    <button
      type="button"
      className={`${styles.archiveAction} od-tooltip`}
      onClick={() => onToggleArchived(message.id)}
      aria-label={archived ? t('messageCenter.unarchive') : t('messageCenter.archive')}
      title={archived ? t('messageCenter.unarchive') : t('messageCenter.archive')}
      data-tooltip={archived ? t('messageCenter.unarchive') : t('messageCenter.archive')}
      data-testid="message-center-archive"
    >
      <Icon name={archived ? 'inbox-unarchive' : 'inbox-archive'} size={15} />
    </button>
    {expanded && ctaLabel && ctaUrl ? <div className={styles.itemActions}><button type="button" className={styles.primaryAction} data-testid={`message-center-cta-${message.id}`} onClick={() => { if (inAppRoute) navigate(inAppRoute); else window.open(ctaUrl, '_blank', 'noopener,noreferrer'); }}>{ctaLabel}</button></div> : null}
  </article>;
}

function safeExternalUrl(value: string | null): string | null {
  if (!value) return null;
  try {
    const parsed = new URL(value, window.location.href);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed.toString() : null;
  } catch {
    return null;
  }
}
