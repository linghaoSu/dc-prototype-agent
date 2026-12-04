// GitLab Group "Invite members" flow for the active workspace.
//
// GitLab adds an existing account directly: the inviter enters a username and
// selects Reporter, Developer, or Maintainer. The daemon mirrors that operation
// at POST /api/workspace/members.

import { useEffect, useId, useLayoutEffect, useRef, useState, type CSSProperties } from 'react';
import { createPortal } from 'react-dom';
import {
  isGitLabUsername,
  normalizeGitLabUsername,
  parseWorkspaceMembersGrantResponse,
  WORKSPACE_MEMBER_ACCESS_ROLES,
  type WorkspaceCollabContext,
  type WorkspaceMemberAccessRole,
} from '@open-design/contracts';
import { Icon } from './Icon';
import { useI18n } from '../i18n';
import { workspaceMemberErrorMessageKey } from '../collab/workspace-member-error-copy';
import { workspaceProjectHeaders } from '../collab/workspace-identity';
import { useAnalytics } from '../analytics/provider';
import {
  trackWorkspaceInviteClick,
  trackWorkspaceInviteResult,
  trackWorkspaceSurfaceView,
} from '../analytics/events';
import {
  countBucket,
  stableAnalyticsErrorCode,
  workspaceAnalyticsDimensions,
} from '../analytics/workspace';

const ACCESS_ROLE_OPTIONS = WORKSPACE_MEMBER_ACCESS_ROLES;
const DEFAULT_ACCESS_ROLE: WorkspaceMemberAccessRole = 'developer';
const ROLE_MENU_GAP = 6;

function accessRoleLabel(
  role: WorkspaceMemberAccessRole,
  t: ReturnType<typeof useI18n>['t'],
) {
  switch (role) {
    case 'reporter':
      return t('workspaceInvite.accessRoleReporter');
    case 'maintainer':
      return t('workspaceInvite.accessRoleMaintainer');
    default:
      return t('workspaceInvite.accessRoleDeveloper');
  }
}

export interface InviteRow {
  username: string;
  accessRole: WorkspaceMemberAccessRole;
}

interface FailedMember {
  username: string;
  error: string;
}

interface SuccessfulMember {
  username: string;
}

interface Props {
  open: boolean;
  onClose: () => void;
  /** Identity the host already resolved for this membership mutation. */
  workspaceContext: WorkspaceCollabContext | null;
  /** The entry point that opened the dialog, used for the invite funnel. */
  entryFrom?: 'workspace_switcher' | 'all_projects';
}

function usernameKey(value: string): string {
  return normalizeGitLabUsername(value).toLocaleLowerCase('en-US');
}

export function InviteDialog({
  open,
  onClose,
  workspaceContext,
  entryFrom = 'workspace_switcher',
}: Props) {
  const { t } = useI18n();
  const analytics = useAnalytics();
  const analyticsPage = entryFrom === 'all_projects' ? 'all_projects' : 'home';
  const workspaceDimensions = workspaceAnalyticsDimensions(workspaceContext);
  const [rows, setRows] = useState<InviteRow[]>([
    { username: '', accessRole: DEFAULT_ACCESS_ROLE },
  ]);
  const [visibilityOpen, setVisibilityOpen] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [success, setSuccess] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [failedMembers, setFailedMembers] = useState<FailedMember[]>([]);
  const [successfulMembers, setSuccessfulMembers] = useState<SuccessfulMember[]>([]);
  const [openRoleIndex, setOpenRoleIndex] = useState<number | null>(null);
  const rowsRef = useRef<HTMLDivElement | null>(null);
  const roleTriggerRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const roleMenuRef = useRef<HTMLDivElement | null>(null);
  const autoCloseTimerRef = useRef<number | null>(null);
  const [roleMenuPos, setRoleMenuPos] = useState<CSSProperties | null>(null);
  const roleListboxId = useId();

  // The rows list is a scroll container, so the role menu must be portaled to
  // escape clipping while staying anchored to its trigger.
  useLayoutEffect(() => {
    if (openRoleIndex === null) {
      setRoleMenuPos(null);
      return;
    }
    const update = () => {
      const rect = roleTriggerRefs.current[openRoleIndex]?.getBoundingClientRect();
      if (!rect) return;
      setRoleMenuPos({ left: rect.left, top: rect.bottom + ROLE_MENU_GAP, width: rect.width });
    };
    update();
    window.addEventListener('resize', update);
    window.addEventListener('scroll', update, true);
    return () => {
      window.removeEventListener('resize', update);
      window.removeEventListener('scroll', update, true);
    };
  }, [openRoleIndex]);

  useEffect(() => {
    if (openRoleIndex === null) return;
    function onDown(event: MouseEvent) {
      const target = event.target as Node;
      if (rowsRef.current?.contains(target)) return;
      if (roleMenuRef.current?.contains(target)) return;
      setOpenRoleIndex(null);
    }
    window.addEventListener('mousedown', onDown);
    return () => window.removeEventListener('mousedown', onDown);
  }, [openRoleIndex]);

  useEffect(() => {
    if (!open) setOpenRoleIndex(null);
  }, [open]);

  useEffect(() => () => {
    if (autoCloseTimerRef.current === null) return;
    window.clearTimeout(autoCloseTimerRef.current);
    autoCloseTimerRef.current = null;
  }, [open]);

  useEffect(() => {
    if (!open) return;
    setRows([{ username: '', accessRole: DEFAULT_ACCESS_ROLE }]);
    setSubmitting(false);
    setSuccess(false);
    setError(null);
    setFailedMembers([]);
    setSuccessfulMembers([]);
  }, [open]);

  useEffect(() => {
    if (!open) return;
    trackWorkspaceSurfaceView(analytics.track, {
      page_name: analyticsPage,
      area: 'workspace_invite_dialog',
      entry_from: entryFrom,
      ...workspaceDimensions,
    });
  }, [open, analytics.track, analyticsPage, entryFrom, workspaceDimensions.workspace_key]);

  if (!open) return null;

  function updateRow(index: number, patch: Partial<InviteRow>) {
    setRows((current) => current.map((row, rowIndex) => (
      rowIndex === index ? { ...row, ...patch } : row
    )));
  }

  function addRow() {
    trackWorkspaceInviteClick(analytics.track, {
      page_name: analyticsPage,
      area: 'workspace_invite_dialog',
      element: 'add_recipient_row',
      entry_from: entryFrom,
      ...workspaceDimensions,
    });
    setRows((current) => [
      ...current,
      { username: '', accessRole: DEFAULT_ACCESS_ROLE },
    ]);
  }

  function removeRow(index: number) {
    trackWorkspaceInviteClick(analytics.track, {
      page_name: analyticsPage,
      area: 'workspace_invite_dialog',
      element: 'remove_recipient_row',
      entry_from: entryFrom,
      ...workspaceDimensions,
    });
    setRows((current) => (
      current.length > 1 ? current.filter((_, rowIndex) => rowIndex !== index) : current
    ));
  }

  function closeDialog() {
    trackWorkspaceInviteClick(analytics.track, {
      page_name: analyticsPage,
      area: 'workspace_invite_dialog',
      element: 'close',
      entry_from: entryFrom,
      ...workspaceDimensions,
    });
    onClose();
  }

  const hasValidUsername = rows.some((row) => isGitLabUsername(row.username));

  async function handleConfirm() {
    const uniqueByUsername = new Map<string, InviteRow>();
    for (const row of rows) {
      if (!isGitLabUsername(row.username)) continue;
      const username = normalizeGitLabUsername(row.username);
      const key = usernameKey(username);
      if (!uniqueByUsername.has(key)) {
        uniqueByUsername.set(key, { ...row, username });
      }
    }
    const valid = [...uniqueByUsername.values()];
    if (valid.length === 0 || submitting || success) return;
    if (!workspaceContext) {
      setError(t('workspaceInvite.submitFailed'));
      return;
    }

    const requestContext = workspaceContext;
    const startedAt = performance.now();
    const requestId = analytics.newRequestId();
    trackWorkspaceInviteClick(analytics.track, {
      page_name: analyticsPage,
      area: 'workspace_invite_dialog',
      element: 'submit',
      entry_from: entryFrom,
      invite_count_bucket: countBucket(valid.length),
      ...workspaceDimensions,
    }, { requestId });
    setSubmitting(true);
    setError(null);
    setFailedMembers([]);
    setSuccessfulMembers([]);

    try {
      const response = await fetch('/api/workspace/members', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...workspaceProjectHeaders(requestContext),
        },
        body: JSON.stringify({
          members: valid.map((row) => ({
            target: { kind: 'username', username: row.username },
            accessRole: row.accessRole,
          })),
        }),
      });
      if (!response.ok) {
        trackWorkspaceInviteResult(analytics.track, {
          page_name: analyticsPage,
          area: 'workspace_invite_dialog',
          entry_from: entryFrom,
          result: 'failed',
          requested_count: valid.length,
          succeeded_count: 0,
          failed_count: valid.length,
          duration_ms: Math.round(performance.now() - startedAt),
          error_code: stableAnalyticsErrorCode(response.status),
          ...workspaceDimensions,
        }, { requestId });
        throw new Error('request_failed');
      }

      const body = parseWorkspaceMembersGrantResponse(
        await response.json().catch(() => null),
      );
      if (!body || body.results.length !== valid.length) {
        throw new Error('invalid_response');
      }

      const requestedByUsername = new Map(
        valid.map((row) => [usernameKey(row.username), row]),
      );
      const seenUsernames = new Set<string>();
      const failed: FailedMember[] = [];
      const succeeded: SuccessfulMember[] = [];
      for (const result of body.results) {
        const key = usernameKey(result.target.username);
        if (!requestedByUsername.has(key) || seenUsernames.has(key)) {
          throw new Error('invalid_response');
        }
        seenUsernames.add(key);
        if (!result.ok) {
          failed.push({
            username: requestedByUsername.get(key)!.username,
            error: result.error,
          });
        } else {
          succeeded.push({ username: requestedByUsername.get(key)!.username });
        }
      }
      if (seenUsernames.size !== requestedByUsername.size) {
        throw new Error('invalid_response');
      }

      if (failed.length > 0) {
        const failedKeys = new Set(failed.map((item) => usernameKey(item.username)));
        const failedRows = valid.filter((row) => failedKeys.has(usernameKey(row.username)));
        const succeededCount = valid.length - failed.length;
        trackWorkspaceInviteResult(analytics.track, {
          page_name: analyticsPage,
          area: 'workspace_invite_dialog',
          entry_from: entryFrom,
          result: succeededCount > 0 ? 'partial_success' : 'failed',
          requested_count: valid.length,
          succeeded_count: succeededCount,
          failed_count: failed.length,
          duration_ms: Math.round(performance.now() - startedAt),
          error_code: failed[0]?.error ?? 'member_grant_rejected',
          ...workspaceDimensions,
        }, { requestId });
        setFailedMembers(failed);
        setSuccessfulMembers(succeeded);
        setRows(failedRows);
        setSubmitting(false);
        return;
      }

      trackWorkspaceInviteResult(analytics.track, {
        page_name: analyticsPage,
        area: 'workspace_invite_dialog',
        entry_from: entryFrom,
        result: 'success',
        requested_count: valid.length,
        succeeded_count: valid.length,
        failed_count: 0,
        duration_ms: Math.round(performance.now() - startedAt),
        ...workspaceDimensions,
      }, { requestId });
      setSuccess(true);
      autoCloseTimerRef.current = window.setTimeout(() => {
        autoCloseTimerRef.current = null;
        onClose();
        setSubmitting(false);
      }, 1000);
    } catch (caught) {
      if (caught instanceof TypeError) {
        trackWorkspaceInviteResult(analytics.track, {
          page_name: analyticsPage,
          area: 'workspace_invite_dialog',
          entry_from: entryFrom,
          result: 'failed',
          requested_count: valid.length,
          succeeded_count: 0,
          failed_count: valid.length,
          duration_ms: Math.round(performance.now() - startedAt),
          error_code: 'network_error',
          ...workspaceDimensions,
        }, { requestId });
      }
      setError(t('workspaceInvite.submitFailed'));
      setSubmitting(false);
    }
  }

  return (
    <div
      className="entry-invite"
      role="dialog"
      aria-modal="true"
      aria-label={t('workspaceInvite.dialogAria')}
    >
      <div className="entry-invite__backdrop" onClick={closeDialog} />
      <div className="entry-invite__panel entry-invite__panel--split">
        <button
          type="button"
          className="entry-invite__close"
          onClick={closeDialog}
          aria-label={t('common.close')}
        >
          <Icon name="close" size={16} />
        </button>

        <div className="entry-invite__form">
          <h2 className="entry-invite__title">{t('workspaceInvite.title')}</h2>
          <p className="entry-invite__teamsize">{t('workspaceInvite.teamPlanBody')}</p>

          <div className="entry-invite__field-labels">
            <span className="entry-invite__label">
              {t('workspaceInvite.gitlabUsernameLabel')}
            </span>
            <span className="entry-invite__label entry-invite__label--role">
              {t('workspaceInvite.accessRoleLabel')}
            </span>
          </div>
          <div className="entry-invite__rows" ref={rowsRef}>
            {rows.map((row, index) => (
              <div className="entry-invite__fields" key={index}>
                <input
                  className="entry-invite__input"
                  type="text"
                  inputMode="text"
                  autoCapitalize="none"
                  autoCorrect="off"
                  spellCheck={false}
                  placeholder={t('workspaceInvite.gitlabUsernamePlaceholder')}
                  aria-label={t('workspaceInvite.gitlabUsernameLabel')}
                  value={row.username}
                  onChange={(event) => updateRow(index, { username: event.target.value })}
                />
                <div className="entry-invite__role-picker">
                  <button
                    type="button"
                    ref={(element) => {
                      roleTriggerRefs.current[index] = element;
                    }}
                    className="entry-invite__role"
                    onClick={() => {
                      trackWorkspaceInviteClick(analytics.track, {
                        page_name: analyticsPage,
                        area: 'workspace_invite_dialog',
                        element: 'role_select',
                        entry_from: entryFrom,
                        ...workspaceDimensions,
                      });
                      setOpenRoleIndex((current) => current === index ? null : index);
                    }}
                    aria-label={t('workspaceInvite.accessRoleLabel')}
                    aria-haspopup="listbox"
                    aria-expanded={openRoleIndex === index}
                    aria-controls={`${roleListboxId}-${index}`}
                  >
                    <span>{accessRoleLabel(row.accessRole, t)}</span>
                    <Icon name="chevron-down" size={16} />
                  </button>
                  {openRoleIndex === index && roleMenuPos && typeof document !== 'undefined'
                    ? createPortal(
                        <div
                          ref={roleMenuRef}
                          className="entry-invite__role-menu"
                          id={`${roleListboxId}-${index}`}
                          role="listbox"
                          style={roleMenuPos}
                        >
                          {ACCESS_ROLE_OPTIONS.map((accessRole) => (
                            <button
                              type="button"
                              key={accessRole}
                              className={`entry-invite__role-option${row.accessRole === accessRole ? ' is-selected' : ''}`}
                              role="option"
                              aria-selected={row.accessRole === accessRole}
                              onClick={() => {
                                updateRow(index, { accessRole });
                                setOpenRoleIndex(null);
                              }}
                            >
                              <span>{accessRoleLabel(accessRole, t)}</span>
                              {row.accessRole === accessRole ? <Icon name="check" size={16} /> : null}
                            </button>
                          ))}
                        </div>,
                        document.body,
                      )
                    : null}
                </div>
                {rows.length > 1 ? (
                  <button
                    type="button"
                    className="entry-invite__row-remove"
                    onClick={() => removeRow(index)}
                    aria-label={t('workspaceInvite.removeRow')}
                  >
                    <Icon name="close" size={15} />
                  </button>
                ) : null}
              </div>
            ))}
          </div>
          <button type="button" className="entry-invite__add-row" onClick={addRow}>
            <Icon name="plus" size={14} /> {t('workspaceInvite.addMember')}
          </button>

          <button
            type="button"
            className="entry-invite__collapse"
            onClick={() => setVisibilityOpen((current) => !current)}
            aria-expanded={visibilityOpen}
          >
            {t('workspaceInvite.visibilityQuestion')}
            <Icon
              name="chevron-down"
              size={16}
              style={visibilityOpen ? { transform: 'rotate(180deg)' } : undefined}
            />
          </button>
          {visibilityOpen ? (
            <p className="entry-invite__collapse-body">
              {t('workspaceInvite.visibilityAnswer')}
            </p>
          ) : null}

          {error || successfulMembers.length > 0 || failedMembers.length > 0 ? (
            <div role="alert">
              {error ? <p className="entry-invite__collapse-body">{error}</p> : null}
              {successfulMembers.map((member) => (
                <p className="entry-invite__collapse-body" key={`success:${usernameKey(member.username)}`}>
                  <strong>@{member.username}</strong>: {t('workspaceInvite.added')}
                </p>
              ))}
              {failedMembers.map((member) => (
                <p className="entry-invite__collapse-body" key={`failure:${usernameKey(member.username)}`}>
                  <strong>@{member.username}</strong>: {t(workspaceMemberErrorMessageKey(member.error))}
                </p>
              ))}
            </div>
          ) : null}

          <button
            type="button"
            className="entry-invite__submit"
            onClick={handleConfirm}
            disabled={!hasValidUsername || submitting || success}
          >
            {success
              ? t('workspaceInvite.added')
              : submitting
                ? t('workspaceInvite.adding')
                : t('workspaceInvite.confirmAdd')}
          </button>
        </div>

        <div className="entry-invite__art" aria-hidden>
          <span className="entry-invite__art-glow" />
          <div className="entry-invite__art-cluster">
            <span className="entry-invite__art-avatar">
              <img src="/team-avatars/a2.png" alt="" />
            </span>
            <span className="entry-invite__art-avatar">
              <img src="/team-avatars/a1.png" alt="" />
            </span>
            <span className="entry-invite__art-avatar">
              <img src="/team-avatars/a4.png" alt="" />
            </span>
            <span className="entry-invite__art-avatar">
              <img src="/team-avatars/a6.png" alt="" />
            </span>
            <span className="entry-invite__art-avatar entry-invite__art-avatar--invite">
              <Icon name="plus" size={26} />
            </span>
          </div>
        </div>
      </div>
    </div>
  );
}
