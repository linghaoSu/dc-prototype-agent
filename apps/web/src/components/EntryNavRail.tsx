// Team-edition entry navigation rail (Lovart/Manus-style labeled column).
//
// Structure — faithfully ported from the design demo
// (origin/demo/workspace-team-features) but wired to the REAL workspace context
// (`GET /api/workspace/context`, shared via `useWorkspaceContext`), never the
// demo's hardcoded 琼羽 / Refly / 800 placeholders:
//
//   • Account section (top) — real `context.displayName` + an account menu
//     (settings / GitHub help / feature request / socials / sign out — theme and
//     language live in 设置·通用 only, matching #5517).
//     No header block when there is no Native Hub identity (context === null) —
//     the rail starts at the search box; expand/collapse lives in the
//     workspace tabs bar's pinned Home toggle.
//   • No search box: the ⌘K search button and the rail toggle live in the
//     chrome row (WorkspaceTabsBar) and reach EntryShell through
//     entryRailBridge events. `onOpenSearch` stays on the props as the
//     shell-owned opener for callers that still hand it down.
//   • 最近 (Recents) → home, Community → community.
//   • Team block (only when `context.workspaceType === 'team'`): an inline team
//     switcher + the team destinations. In-client views: drafts / all projects /
//     design systems / 扩展 (plugins). Inviting a member is a native GitLab
//     Group membership flow.
//
// The gate is `workspaceType` + permissions.

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  type Ref,
} from 'react';
import { createPortal } from 'react-dom';
import { coalescedGet, evictCoalescedGet } from '../lib/coalesced-get';
import {
  type WorkspaceActiveResponse,
  type WorkspaceCollabContext,
  type WorkspaceDirectoryItem,
  type WorkspaceDirectoryResponse,
  type WorkspaceProjectSummary,
  workspaceContextHasTeamIdentity,
} from '@open-design/contracts';
import { authLogout } from '../providers/daemon';
import { SignOutConfirmDialog } from './SignOutConfirmDialog';
import { AccountHeadBadges } from './account/AccountHeadBadges';
import { loginRedirectUrl } from '../runtime/auth/principal-gate';
import { invalidateAuthSession, principalUser, useAuthSession } from '../runtime/auth/use-auth-session';
import { Icon } from './Icon';
import { MarqueeLabel } from './MarqueeLabel';
import { RemixIcon } from './RemixIcon';
import { InviteDialog } from './InviteDialog';
import {
  closeRailRecentRowMenu,
  openRailRecentRowMenu,
  RailRecentRow,
} from './entry-nav-rail/RailRecentRow';
import { MoveToTeamConfirmDialog, moveConfirmSkipped } from './MoveToTeamConfirmDialog';
import { ProjectDeleteConfirmDialog } from './project-actions/ProjectDeleteConfirmDialog';
import { projectOwnedBySelf } from './project-actions/ownership';
import { useProjectDeleteFlow } from './project-actions/useProjectDeleteFlow';
import { useProjectDuplicateFlow } from './project-actions/useProjectDuplicateFlow';
import { useWorkspaceProjectMove } from './project-actions/useWorkspaceProjectMove';
import type { SharedProjectPredicate } from '../collab/all-projects-list';
import { acknowledgeProjectCompletion, useProjectRunStatuses } from '../hooks/useProjectRunStatuses';
import { CreateWorkspaceDialog } from './CreateWorkspaceDialog';
import { MessageCenter } from './MessageCenter';
import { fetchDesignSystemUpdates } from '../providers/design-system-gitlab';
import { designSystemUpdateMessages } from '../runtime/design-systems/message-center-source';
import type { EntrySettingsSection } from './EntrySettingsMenu';
import type { Project } from '../types';
import { useI18n } from '../i18n';
import { useDismissOnOutsideInteraction } from '../hooks/useDismissOnOutsideInteraction';
import {
  beginWorkspaceScopedRead,
  notifyTeamProjectsChanged,
  notifyWorkspaceContextRefresh,
  useWorkspaceContext,
  workspaceIdentityCacheKey,
} from '../collab/useWorkspaceContext';
import { useWorkspaceInvalidation } from '../collab/workspace-events';
import type { EntryHomeView } from '../router';
import type {
  AccountMenuClickProps,
  TrackingProjectCollectionPage,
  TrackingWorkspacePage,
} from '@open-design/contracts/analytics';
import { useAnalytics } from '../analytics/provider';
import {
  trackAccountMenuClick,
  trackEntryNavigationClick,
  trackWorkspaceSurfaceView,
  trackWorkspaceSwitcherClick,
  trackWorkspaceSwitchResult,
} from '../analytics/events';
import {
  entryViewToTracking,
  stableAnalyticsErrorCode,
  workspaceAnalyticsDimensions,
} from '../analytics/workspace';
import { DESIGN_LOOM_PRODUCT } from '@open-design/contracts';
import { workspaceChromeAccountActionsHost } from './workspaceChromeActions';

/** Gap the account menu keeps from the rail card's top edge — the same inset
 *  its left/right edges already hold (10px card padding + the card's 1px
 *  stroke). */
const ACCOUNT_MENU_CARD_INSET = 11;
/** Never squeeze the menu below this; a shorter rail scrolls the page chrome
 *  instead of collapsing the menu into a sliver. */
const ACCOUNT_MENU_MIN_HEIGHT = 200;

const REPO_URL = DESIGN_LOOM_PRODUCT.repositoryUrl;
const GITHUB_HELP_URL = `${REPO_URL}/issues/new`;
const GITHUB_FEATURE_URL = `${REPO_URL}/issues/new`;
const externalLinkProps = { target: '_blank', rel: 'noreferrer noopener' } as const;

// Last directory this shell successfully read. `coalescedGet` only collapses
// CONCURRENT reads, so without this every open of the switcher started from an
// empty list and showed a loading row before the same names reappeared. Kept at
// module scope so it survives the rail unmounting (returning from a project).
//
// Read it through `attributableWorkspaceDirectory` — never directly. The cache is
// deliberately long-lived, which is also what made it outlive the ACCOUNT it was
// filled under.
let cachedWorkspaceDirectory: WorkspaceDirectoryItem[] | null = null;

/** Test seam: clear the module-level directory cache between tests. */
export function resetWorkspaceDirectoryCache(): void {
  cachedWorkspaceDirectory = null;
}

/**
 * Whether a directory list may be shown to `context`.
 *
 * `GET /api/workspace/directory` answers "which workspaces can the SIGNED-IN
 * ACCOUNT see", so it is exactly the read `workspaceIdentityCacheKey` warns
 * about: a cache kept across an identity change answers the next identity with
 * the previous one's data. Nothing invalidated this one — the only caller of
 * `resetWorkspaceDirectoryCache` has ever been tests — so signing in as a
 * different account kept the previous account's workspace names on screen, and
 * kept them CONFIDENTLY, because a non-empty cache also suppresses the loading
 * row.
 *
 * The context carries no account id to key on. What every directory item DOES
 * carry is the `workspaceMemberId` of the membership that produced it, and a
 * membership id names exactly one (account, workspace) pair. So a list is
 * attributable to `context` precisely when it contains the caller's OWN
 * membership:
 *
 *   • A different account — even one sharing the same team workspace — holds a
 *     different member id for it, so this returns false. The switcher then falls
 *     back to the single entry it can still attribute — the active workspace,
 *     named from the caller's OWN context — until its own read lands. (Not the
 *     `role="status"` loading row: that only renders when there is no entry at
 *     all, which cannot happen while a context exists.)
 *   • The same account moving between its own workspaces still returns true:
 *     the membership it switched into was already in the list. That is the
 *     flash-free reopen the cache exists for, and it survives this fix.
 *
 * A false positive would require the list to already contain this caller's own
 * membership — that is, to have been read by this very account.
 */
function workspaceDirectoryBelongsTo(
  items: ReadonlyArray<{
    workspaceId: string;
    workspaceMemberId?: string | null;
  }> | null,
  context: WorkspaceCollabContext | null,
): boolean {
  if (!items || items.length === 0 || !context) return false;
  const memberId = context.workspaceMemberId?.trim();
  if (!memberId) return false;
  return items.some(
    (item) =>
      item.workspaceId === context.workspaceId && item.workspaceMemberId?.trim() === memberId,
  );
}

/**
 * Return only directory state attributable to the identity being rendered.
 *
 * This check must happen during render. Clearing stale component state from an
 * identity-change effect is one commit too late: when two accounts share a
 * workspace id, the incoming account otherwise paints the outgoing account's
 * cached workspace name for one frame before the effect runs.
 */
export function workspaceDirectoryForIdentity<
  T extends {
    workspaceId: string;
    workspaceMemberId?: string | null;
  },
>(
  items: readonly T[],
  context: WorkspaceCollabContext | null,
): readonly T[] {
  return workspaceDirectoryBelongsTo(items, context) ? items : [];
}

/** The cached switcher list, or null when it cannot be attributed to `context`. */
function attributableWorkspaceDirectory(
  context: WorkspaceCollabContext | null,
): WorkspaceDirectoryItem[] | null {
  return workspaceDirectoryBelongsTo(cachedWorkspaceDirectory, context)
    ? cachedWorkspaceDirectory
    : null;
}

// The rail's destination ids are the entry-shell home views (kept in sync with
// the router so `navigate({ kind: 'home', view })` type-checks for every item).
export type EntryView = EntryHomeView;

interface Props {
  view: EntryView;
  onViewChange: (view: EntryView) => void;
  onNewProject: () => void;
  /** Opens the project search palette (blurred modal over all projects). */
  onOpenSearch?: () => void;
  newProjectDisabled?: boolean;
  /** When false the rail is collapsed (hidden off-canvas) on the entry view. */
  open: boolean;
  /** Extra content for the top-right chrome cluster. */
  topRightSlot?: ReactNode;
  /** The one shared workspace context; null → local (no Native Hub identity) state. */
  context: WorkspaceCollabContext | null;
  /** Open the app settings dialog (optionally on a specific section). */
  onOpenSettings?: (section?: EntrySettingsSection) => void;
  /** Open the native Design Loom member-invite dialog. */
  onInvite?: () => void;
  /** Optional notice shown above the footer controls. */
  footerNotice?: ReactNode;
  /** Projects for the rail's 最近浏览过 section (per product: 在插件下边新增一个
   *  类型). The SAME catalog and the SAME order 全部项目's 最近浏览过 tab shows —
   *  EntryShell hands over the one it already feeds that grid, so the two can
   *  never drift; this list only takes the head of it. Without a cloud
   *  identity it is the local project list (OPEND-3140), so the local shell
   *  lists its projects here too. Empty (or absent) hides the section
   *  entirely. */
  recentProjects?: Project[];
  /** Row actions for the 最近项目 list's ⋮ menu (重命名 / 复制 / 转入团队空间 /
   *  删除 — OPEND-2686, OPEND-2794). Omit one to drop its item. They are the
   *  SAME handlers the project cards drive their menu with, so an action from
   *  the rail lands in exactly one place. */
  onRenameRecentProject?: (id: string, name: string) => void;
  onDeleteRecentProject?: (id: string) => Promise<boolean | void> | boolean | void;
  onDuplicateRecentProject?: (id: string) => Promise<void> | void;
  /** The one shared-state answer for a row (see `createSharedProjectPredicate`)
   *  and the hub's projectId → sharing member map; together they decide which
   *  rows the member may mutate and which are already in the team space. */
  isSharedRecentProject?: SharedProjectPredicate;
  recentProjectOwnerMemberIds?: ReadonlyMap<string, string>;
  /** Optimistic shared-state markers for a 转入团队空间 from the rail — the
   *  same callbacks EntryShell hands the project cards. */
  onRecentProjectShared?: (project: WorkspaceProjectSummary) => void;
  onRecentProjectShareFailed?: (projectId: string) => void;
  /** Native Hub/GitLab owns team lifecycle whenever this handler is present. */
  onMoveRecentProjectViaSheet?: (projectId: string) => void;
  /** Opens one of those projects — the pull-first opener, so a shared project
   *  that is not local yet still lands. */
  onOpenRecentProject?: (id: string) => void | Promise<unknown>;
}

interface NavButtonProps {
  active?: boolean;
  ariaLabel: string;
  label: string;
  onClick: () => void;
  disabled?: boolean;
  testId?: string;
  /** Rail items that own a popup surface expose the button so the surface can
   *  return focus here on close, and advertise the popup's kind + open state. */
  buttonRef?: Ref<HTMLButtonElement>;
  ariaHasPopup?: 'dialog' | 'menu';
  ariaExpanded?: boolean;
  children: ReactNode;
}

// No `data-tooltip` here: every nav item renders its label inline, so the
// rail's hover bubble (entry-layout.css) would only duplicate visible text.
// That bubble stays reserved for the rail's icon-only controls (avatar,
// icon-only sign-out).
function NavButton({
  active,
  ariaLabel,
  label,
  onClick,
  disabled,
  testId,
  buttonRef,
  ariaHasPopup,
  ariaExpanded,
  children,
}: NavButtonProps) {
  return (
    <button
      ref={buttonRef}
      type="button"
      className={`entry-nav-rail__btn${active ? ' is-active' : ''}`}
      onClick={onClick}
      disabled={disabled}
      aria-label={ariaLabel}
      aria-current={active ? 'page' : undefined}
      aria-haspopup={ariaHasPopup}
      aria-expanded={ariaHasPopup ? Boolean(ariaExpanded) : undefined}
      {...(testId ? { 'data-testid': testId } : {})}
    >
      <span className="entry-nav-rail__btn-icon" aria-hidden>{children}</span>
      <span className="entry-nav-rail__btn-label">{label}</span>
    </button>
  );
}

/** Remembers the section's open/closed state across launches, next to the
 *  rail's own `od.entry.railOpen`. A disclosure the user closed should stay
 *  closed — re-opening it on every boot is the whole reason to have the
 *  control. */
const RECENT_SECTION_STORAGE_KEY = 'od.entry.railRecentOpen';

/**
 * How many rows the 最近项目 list shows before it scrolls — 11 × 38px rows on a
 * desktop window (see `.entry-nav-rail__recent-list`). The head of the list
 * whose status is asked for before the scroll observer has reported.
 */
const RECENT_STATUS_HEAD_ROWS = 11;

function readStoredRecentOpen(): boolean {
  if (typeof window === 'undefined') return true;
  try {
    // Default OPEN: the section is new and a collapsed-by-default disclosure
    // reads as a missing feature.
    return window.localStorage.getItem(RECENT_SECTION_STORAGE_KEY) !== 'false';
  } catch {
    return true;
  }
}

/**
 * 最近浏览过 — a collapsible list of the projects the 全部项目 view's own
 * 最近浏览过 tab would show, sitting under 插件 in the rail (per product).
 *
 * It takes the catalog EntryShell already feeds that grid and shows the head of
 * it in the same order (most recently touched first), so the rail and the grid
 * can never disagree about what "recent" means. Rows open the project through
 * the same pull-first opener the grid uses.
 */
function RailRecentSection({
  projects,
  onOpen,
  onRename,
  onDelete,
  onDuplicate,
  isShared,
  ownerMemberIds,
  onProjectShared,
  onProjectShareFailed,
  onMoveProjectViaSheet,
  workspaceContext,
  analyticsPage,
  label,
}: {
  projects: Project[];
  onOpen?: (id: string) => void | Promise<unknown>;
  onRename?: (id: string, name: string) => void;
  onDelete?: (id: string) => Promise<boolean | void> | boolean | void;
  onDuplicate?: (id: string) => Promise<void> | void;
  isShared?: SharedProjectPredicate;
  ownerMemberIds?: ReadonlyMap<string, string>;
  onProjectShared?: (project: WorkspaceProjectSummary) => void;
  onProjectShareFailed?: (projectId: string) => void;
  onMoveProjectViaSheet?: (projectId: string) => void;
  workspaceContext?: WorkspaceCollabContext | null;
  analyticsPage: TrackingWorkspacePage;
  label: string;
}) {
  const { t } = useI18n();
  const [open, setOpen] = useState(readStoredRecentOpen);
  // The row actions report under the project-collection page the rail is
  // standing on; every other entry view files under Home, where the rail's
  // list is the recent-projects surface.
  const collectionPage: TrackingProjectCollectionPage =
    analyticsPage === 'drafts' || analyticsPage === 'all_projects' ? analyticsPage : 'home';
  // The same gates the project cards apply (RecentProjectsStrip): a move needs
  // a team plane to move into AND the right to share, and only the member's
  // own projects can be changed at all.
  const moveToTeamAvailable =
    Boolean(onMoveProjectViaSheet)
    || (workspaceContextHasTeamIdentity(workspaceContext)
      && workspaceContext?.permissions.canShareProjects === true);
  const isSharedProject: SharedProjectPredicate = isShared ?? (() => false);
  const ownedBySelf = (projectId: string) => projectOwnedBySelf({
    projectId,
    ownerMemberIds,
    selfMemberId: workspaceContext?.workspaceMemberId,
    isShared: isSharedProject,
  });
  // 删除 confirms through the shared project delete dialog (OPEND-2797) — one
  // component for the rail and the project cards.
  const deleteFlow = useProjectDeleteFlow({
    onDelete,
    analyticsPage: collectionPage,
    workspaceContext,
  });
  const duplicateFlow = useProjectDuplicateFlow({
    onDuplicate,
    analyticsPage: collectionPage,
    workspaceContext,
  });
  // 转入团队空间 runs the flow the project cards run, confirmation dialog
  // included. Its progress and failure show in the row's ⋮ menu — the card
  // menu is where the cards report theirs — so the section re-opens that menu
  // once the request is on its way and closes it again on success.
  const moveFlow = useWorkspaceProjectMove({
    workspaceContext,
    analyticsPage: collectionPage,
    onProjectShared,
    onProjectShareFailed,
    onMoveStart: (project) => openRailRecentRowMenu(project.id),
    onMoveSettled: (project, _action, ok) => {
      if (ok) closeRailRecentRowMenu(project.id);
    },
  });
  const [moveTarget, setMoveTarget] = useState<Project | null>(null);
  function requestMoveToTeam(project: Project) {
    if (onMoveProjectViaSheet) {
      onMoveProjectViaSheet(project.id);
      return;
    }
    if (moveConfirmSkipped()) {
      void moveFlow.shareToTeam(project);
      return;
    }
    setMoveTarget(project);
  }
  // Every recent project, newest first (OPEND-2757: the old 8-row cap hid the
  // rest from the rail entirely). The LIST scrolls past ~11 rows, not the rail
  // — see `.entry-nav-rail__recent-list` in entry-layout.css.
  const items = useMemo(
    () => [...projects].sort((a, b) => b.updatedAt - a.updatedAt),
    [projects],
  );
  // Run status for the rows' leading glyph. `Project.status` cannot serve it —
  // it only arrives on the UNSCOPED project list, so it is absent for every
  // workspace-bound project (see the hook's own note) — and this is the same
  // feed, with the same display mapping (✓-spending included), that the
  // workspace tab dropdown reads, which is what keeps the two glyph columns
  // telling one story about a project (OPEND-2795).
  const recentListRef = useRef<HTMLUListElement>(null);
  // Keep the full catalog navigable, but poll only rows intersecting its
  // scrollport. The list's existing height cap bounds the status request set.
  // Visibility belongs to a particular identity and catalog. An empty catalog
  // removes the list DOM without unmounting this component, so an observer
  // callback cannot be relied on to retire the previous catalog's IDs.
  const visibilityScope = JSON.stringify([
    workspaceIdentityCacheKey(workspaceContext ?? null),
    items.map((project) => project.id).sort(),
  ]);
  const [visibleProjects, setVisibleProjects] = useState<{
    scope: string;
    ids: string[];
  } | null>(null);
  useEffect(() => {
    const list = recentListRef.current;
    if (!open || !list || typeof IntersectionObserver === 'undefined') return;
    let active = true;
    const visible = new Set<string>();
    const observer = new IntersectionObserver((entries) => {
      if (!active) return;
      for (const entry of entries) {
        const id = (entry.target as HTMLElement).dataset.projectId;
        if (!id) continue;
        if (entry.isIntersecting) visible.add(id);
        else visible.delete(id);
      }
      const next = [...visible].sort();
      setVisibleProjects((prev) =>
        prev?.scope === visibilityScope
          && prev.ids.length === next.length
          && prev.ids.every((id, index) => id === next[index])
          ? prev
          : { scope: visibilityScope, ids: next });
    }, { root: list });
    for (const row of list.children) observer.observe(row);
    return () => {
      active = false;
      observer.disconnect();
    };
  }, [items, open, visibilityScope]);
  // Until the observer has spoken, ask for the head of the list — the rows the
  // cap shows on a desktop window — in the same commit that paints them
  // (OPEND-2762). The observer's first report lands a frame later, and waiting
  // for it is what left the rows a round trip ahead of their glyphs.
  const runStatusProjectIds = useMemo(
    () => visibleProjects?.scope === visibilityScope
      ? visibleProjects.ids
      : items.slice(0, RECENT_STATUS_HEAD_ROWS).map((project) => project.id),
    [visibleProjects, visibilityScope, items],
  );
  const runStatusByProjectId = useProjectRunStatuses(runStatusProjectIds, {
    enabled: open,
    workspaceContext,
  });

  // Opening a project is what spends its ✓ (per product): the finished run on
  // screen is recorded as seen — in the shared feed, so the tab switcher drops
  // the mark in the same moment.
  const openProject = useCallback(
    (id: string) => {
      acknowledgeProjectCompletion(id);
      return onOpen?.(id);
    },
    [onOpen],
  );

  function toggle() {
    setOpen((wasOpen) => {
      const next = !wasOpen;
      try {
        window.localStorage.setItem(RECENT_SECTION_STORAGE_KEY, String(next));
      } catch {
        // Private mode / storage disabled: the section still toggles, it just
        // forgets. Never let a storage failure swallow the interaction.
      }
      return next;
    });
  }

  // Nothing to list is not an empty state worth a row: a workspace with no
  // projects yet should see the rail it had before this section existed.
  if (items.length === 0) return null;

  return (
    <div className="entry-nav-rail__recent">
      <button
        type="button"
        className="entry-nav-rail__recent-head"
        onClick={toggle}
        aria-expanded={open}
        data-testid="entry-nav-recent-toggle"
      >
        {/* Title first, chevron trailing (per product: 展开和收起的按钮在最右侧).
            DOM order follows the visual one rather than an `order` swap, so the
            reading order matches too. */}
        <span className="entry-nav-rail__recent-title">{label}</span>
        <span className="entry-nav-rail__recent-chevron" aria-hidden>
          <Icon name={open ? 'chevron-down' : 'chevron-right'} size={14} />
        </span>
      </button>
      {/* The canonical disclosure pair (index.css / composio.css): the outer
          grid animates 0fr → 1fr, the inner box carries the clip. `hidden` on
          the wrapper would skip the transition entirely. */}
      <div className={`accordion-collapsible${open ? ' open' : ''}`}>
        <div className="accordion-collapsible-inner">
          <ul ref={recentListRef} className="entry-nav-rail__recent-list">
            {items.map((project) => {
              return (
                <li key={project.id} data-project-id={project.id}>
                  <RailRecentRow
                    project={project}
                    workspaceContext={workspaceContext}
                    runStatus={runStatusByProjectId.get(project.id)}
                    ownedBySelf={ownedBySelf(project.id)}
                    shared={isSharedProject(project.id)}
                    // Q-A: without the connect sheet only a GitLab project moves.
                    moveToTeamAvailable={moveToTeamAvailable
                      && Boolean(onMoveProjectViaSheet || project.metadata?.gitlab)}
                    sharing={moveFlow.sharingId === project.id}
                    shareError={moveFlow.error?.projectId === project.id ? moveFlow.error.kind : null}
                    runId={project.status?.runId}
                    onOpen={openProject}
                    onRename={onRename}
                    onDuplicate={onDuplicate ? (target) => { void duplicateFlow.duplicate(target); } : undefined}
                    onMoveToTeam={requestMoveToTeam}
                    moveLifecycleLabel={onMoveProjectViaSheet
                      ? project.metadata?.gitlab
                        ? t('gitlabRepository.relocateMenu')
                        : t('teamWork.connectMenu')
                      : undefined}
                    onDelete={onDelete ? deleteFlow.request : undefined}
                  />
                </li>
              );
            })}
          </ul>
        </div>
      </div>
      {deleteFlow.target ? (
        <ProjectDeleteConfirmDialog
          projectName={deleteFlow.target.name}
          pending={deleteFlow.pending}
          failed={deleteFlow.failed}
          onCancel={deleteFlow.cancel}
          onConfirm={() => void deleteFlow.commit()}
        />
      ) : null}
      {moveTarget ? (
        <MoveToTeamConfirmDialog
          action="to-team"
          onCancel={() => setMoveTarget(null)}
          onConfirm={() => {
            const project = moveTarget;
            setMoveTarget(null);
            void moveFlow.shareToTeam(project);
          }}
        />
      ) : null}
    </div>
  );
}

function handleWorkspaceMenuKeyDown(event: ReactKeyboardEvent<HTMLDivElement>): void {
  if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
  const items = Array.from(
    event.currentTarget.querySelectorAll<HTMLElement>('[role="menuitem"]:not(:disabled)'),
  );
  if (items.length === 0) return;

  const currentIndex = items.indexOf(document.activeElement as HTMLElement);
  let nextIndex: number;
  if (event.key === 'Home') {
    nextIndex = 0;
  } else if (event.key === 'End') {
    nextIndex = items.length - 1;
  } else if (event.key === 'ArrowUp') {
    nextIndex = currentIndex <= 0 ? items.length - 1 : currentIndex - 1;
  } else {
    nextIndex = currentIndex < 0 || currentIndex >= items.length - 1 ? 0 : currentIndex + 1;
  }

  event.preventDefault();
  items[nextIndex]?.focus();
}

export type WorkspaceInviteTarget =
  | { kind: 'local' }
  | { kind: 'unavailable' };

/**
 * Whether this member should discover the invite flow.
 *
 * Direct GitLab Group membership changes are governed by the native Hub
 * permission. Only an active team owner or admin can discover this control;
 * GitLab remains authoritative for the selected Reporter/Developer/Maintainer
 * access level.
 */
export function canAccessWorkspaceInviteFlow(
  context: WorkspaceCollabContext | null | undefined,
): boolean {
  if (
    !context ||
    context.workspaceType !== 'team' ||
    context.memberStatus !== 'active' ||
    context.lifecycleState !== 'active' ||
    (context.role !== 'owner' && context.role !== 'admin')
  ) {
    return false;
  }

  return context.permissions?.canInviteMembers === true;

}

/** Use the native form whenever the current member can manage the GitLab Group. */
export function resolveWorkspaceInviteTarget(
  context: WorkspaceCollabContext | null | undefined,
): WorkspaceInviteTarget {
  if (!context || !canAccessWorkspaceInviteFlow(context)) {
    return { kind: 'unavailable' };
  }
  return { kind: 'local' };

}

interface EntryTopRightClusterProps {
  /** Analytics page the cluster reports from: the entry views map through
   *  `entryViewToTracking`, the workspace mount reports 'project'. */
  page: TrackingWorkspacePage;
  context: WorkspaceCollabContext | null;
  /** Extra content rendered in the top-right cluster. */
  leadingSlot?: ReactNode;
  /**
   * Where the account module (avatar + hover menu, message-centre bell)
   * renders. The rail passes a node at the foot of its nav
   * column so the identity sits under the nav items rather than in the
   * top-right corner (per product). Omit it and the account module is
   * dropped — the project route has no rail and gives the menu no second home.
   */
  accountHost?: HTMLElement | null;
  onOpenSettings?: (section?: EntrySettingsSection) => void;
}

/**
 * Top-right chrome cluster: an optional leading slot.
 *
 * It still OWNS the account module (menu state, hover timers, message centre,
 * sign-out) but renders it into `accountHost` — the foot of the rail's nav
 * column — instead of the corner (per product: 账户移到左栏底部). Extracted
 * from `EntryNavRail` so the WORKSPACE view (an open project tab) can mount
 * the same account controls even though the entry shell and rail are unmounted.
 * Exactly one instance is on screen at a
 * time: `EntryNavRail` renders it on the entry views, `App.tsx` (via
 * `WorkspaceTopRightAccountCluster`) on the project route — those routes are
 * mutually exclusive.
 */
export function EntryTopRightCluster({
  page,
  context,
  leadingSlot,
  accountHost,
  onOpenSettings,
}: EntryTopRightClusterProps) {
  const { t } = useI18n();
  const analytics = useAnalytics();
  const workspaceDimensions = workspaceAnalyticsDimensions(context);
  const [chromeActionsHost, setChromeActionsHost] = useState<HTMLElement | null>(
    workspaceChromeAccountActionsHost,
  );

  // On the initial App render the tabs chrome and this cluster are committed
  // in the same pass, so the host does not exist while this component renders.
  // A layout effect finds it after the DOM commit and moves the controls before
  // paint. Electron can then build its first draggable-region hit map with the
  // no-drag controls as real descendants of the drag header.
  useLayoutEffect(() => {
    // Isolated component harnesses do not mount the application chrome. Keep
    // those public component tests usable without re-creating the whole App;
    // the real shell always supplies the dedicated host above.
    setChromeActionsHost(workspaceChromeAccountActionsHost() ?? document.body);
  }, []);


  // Account identity (real). No email field on the context → the head shows the
  // avatar + name only.
  // F12b · on a hub-backed daemon the principal wins over the workspace
  // context (which may be null on a fresh multi-user boot).
  const authSession = useAuthSession();
  const authMe = authSession.me;
  const hubUser = principalUser(authMe);
  const isMultiUserDaemon = authMe?.mode === 'multi-user';
  // F12b · P4: the avatar cluster (menu, Account & keys, Sign out) exists for
  // any signed-in hub principal, even when the workspace directory has no
  // context for it yet (fresh boot, verification failure, directory outage).
  const showAccountCluster = context !== null || hubUser !== null;
  // F14h §4.4 — design-system updates as a local message-center source (multi-user team workspaces only).
  const designSystemUpdateSource = useMemo(() => {
    if (!isMultiUserDaemon || !context || context.workspaceType !== 'team') return undefined;
    const ctx = context;
    return async () => designSystemUpdateMessages((await fetchDesignSystemUpdates(ctx)).designSystems, {
      title: (input) => `${input.title} · ${t('dsUpgrade.updateAvailable', { version: input.version })}`,
      body: (input) => t('dsPublish.toast', { version: input.version, count: input.count }),
      cta: t('dsUpgrade.apply'),
    });
  }, [context, isMultiUserDaemon, t]);
  const displayName = hubUser?.name?.trim() || hubUser?.email?.trim() || context?.displayName?.trim() || '';
  const accountName = displayName || t('app.brand');
  const accountInitial = accountName.charAt(0).toUpperCase() || '·';
  const accountImage = hubUser?.image?.trim() || null;

  const [accountMenuMode, setAccountMenuMode] = useState<'closed' | 'hover' | 'pinned'>(
    'closed',
  );
  const accountOpen = accountMenuMode !== 'closed';
  const closeAccountMenu = () => setAccountMenuMode('closed');
  useEffect(() => {
    if (!accountOpen) return;
    trackWorkspaceSurfaceView(analytics.track, {
      page_name: page,
      area: 'account_menu',
      ...workspaceDimensions,
    });
  }, [accountOpen, analytics.track, page, workspaceDimensions.workspace_key]);
  // Message-center panel (opened from the bell beside the identity row) and
  // its unread count, which drives the red dot on that bell.
  const [messageCenterOpen, setMessageCenterOpen] = useState(false);
  const [messageUnreadCount, setMessageUnreadCount] = useState(0);
  const messageCenterBellRef = useRef<HTMLButtonElement | null>(null);
  // Sign-out confirm gate (recvqgMWpJZqhL): the menu item only ARMS the
  // confirmation dialog; the real logout chain runs on explicit confirm.
  const [confirmSignOut, setConfirmSignOut] = useState(false);
  const [signOutHubNotice, setSignOutHubNotice] = useState(false);
  const effectiveLeadingSlot = isMultiUserDaemon ? null : leadingSlot;
  // Native Hub identity comes only from the daemon principal.
  const accountEmail = hubUser?.email?.trim() || null;
  // Hover-open for the account menu (#5517 interaction). The popover floats
  // above the trigger, so closing is delayed just long enough for the pointer
  // to cross the gap; re-entering the container (menu included — it's a DOM
  // child even though it renders beside) cancels the pending close.
  const accountCloseTimer = useRef<number | null>(null);
  const cancelAccountClose = () => {
    if (accountCloseTimer.current !== null) {
      window.clearTimeout(accountCloseTimer.current);
      accountCloseTimer.current = null;
    }
  };
  const openAccountMenu = () => {
    cancelAccountClose();
    setAccountMenuMode((mode) => (mode === 'closed' ? 'hover' : mode));
  };
  const scheduleAccountClose = () => {
    cancelAccountClose();
    accountCloseTimer.current = window.setTimeout(() => {
      setAccountMenuMode((mode) => (mode === 'hover' ? 'closed' : mode));
    }, 220);
  };
  useEffect(() => cancelAccountClose, []);
  // While open, track the pointer at the document level: anywhere outside the
  // account container arms the close timer, back inside disarms it. This is
  // deliberately NOT React onMouseLeave — leaving from inside the floating
  // menu does not reliably produce a synthetic leave on the container.
  const accountContainerRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (!accountOpen) return;
    const onDocPointerOver = (ev: PointerEvent) => {
      const container = accountContainerRef.current;
      if (!container) return;
      if (container.contains(ev.target as Node)) cancelAccountClose();
      else scheduleAccountClose();
    };
    document.addEventListener('pointerover', onDocPointerOver, true);
    return () => document.removeEventListener('pointerover', onDocPointerOver, true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [accountOpen]);
  // The menu grows with the account (identity card, rows), and it is anchored
  // to the rail card's BOTTOM — so on a short window a tall menu ran flush
  // past the card's top edge instead of keeping the 11px inset it holds on its
  // left and right. Bound it to the card with that same inset and let the
  // overflow scroll. Measured, not guessed: the card's height is the rail
  // column's, which no CSS length here can name.
  const accountMenuRef = useRef<HTMLDivElement | null>(null);
  const [accountMenuMaxHeight, setAccountMenuMaxHeight] = useState<number | null>(null);
  useLayoutEffect(() => {
    if (!accountOpen) {
      setAccountMenuMaxHeight(null);
      return;
    }
    const measure = () => {
      const menu = accountMenuRef.current;
      const card = menu?.closest('.entry-nav-rail__panel');
      if (!menu || !card) return;
      // The menu's bottom edge is pinned to the trigger, so it stays put while
      // the height changes — measuring it once per layout is stable.
      const available =
        menu.getBoundingClientRect().bottom - card.getBoundingClientRect().top - ACCOUNT_MENU_CARD_INSET;
      setAccountMenuMaxHeight(Math.max(ACCOUNT_MENU_MIN_HEIGHT, Math.round(available)));
    };
    measure();
    window.addEventListener('resize', measure);
    return () => window.removeEventListener('resize', measure);
  }, [accountOpen]);
  // Hover-out does not cover anyone who never hovers: a touch user, or a click
  // that lands somewhere else without the pointer crossing this container.
  // Press-outside closes it immediately, and
  // Escape gives the keyboard the same exit. Still a listener, not a backdrop,
  // so the pointerover tracking above keeps receiving its events.
  useDismissOnOutsideInteraction(accountOpen, accountContainerRef, () => {
    cancelAccountClose();
    closeAccountMenu();
  });

  function trackAccountAction(element: AccountMenuClickProps['element']) {
    trackAccountMenuClick(analytics.track, {
      page_name: page,
      area: 'account_menu',
      element,
      ...workspaceDimensions,
    });
  }

  if (typeof document === 'undefined' || !chromeActionsHost) return null;
  if (!effectiveLeadingSlot && !showAccountCluster) return null;

  // With a rail host the account module renders at the foot of the rail.
  // Without one (signed-out, or the project route) it is dropped rather than
  // relocated: the menu has no second home.
  const accountInRail = Boolean(showAccountCluster && accountHost);
  const clusterVisible = Boolean(effectiveLeadingSlot);

  return (
    <>
      {createPortal(
        <div className={clusterVisible ? 'entry-top-right-cluster' : undefined}>
          {effectiveLeadingSlot}
        </div>,
        chromeActionsHost,
      )}
      {/* The account module renders into the rail's foot, not the top-right
          corner — see `accountHost`. Discord / X / mail sit ABOVE the identity
          row rather than inside the menu: they are outbound links to the
          project, not account actions, and behind a hover menu nobody found
          them. */}
      {accountInRail
        ? createPortal(
            <div className="entry-nav-rail__account-dock">
              <div
                ref={accountContainerRef}
                className={`entry-nav-rail__account${accountOpen ? ' is-menu-open' : ''}`}
                onMouseEnter={cancelAccountClose}
                onMouseLeave={scheduleAccountClose}
              >
                <button
                  type="button"
                  className="entry-nav-rail__account-trigger"
                  onClick={() => {
                    trackEntryNavigationClick(analytics.track, {
                      page_name: page,
                      area: 'entry_nav',
                      element: 'account_menu_trigger',
                      target: 'account_menu',
                      entry_from: 'sidebar',
                      ...workspaceDimensions,
                    });
                    cancelAccountClose();
                    setAccountMenuMode((mode) => (mode === 'pinned' ? 'closed' : 'pinned'));
                  }}
                  onMouseEnter={openAccountMenu}
                  aria-haspopup="menu"
                  aria-expanded={accountOpen}
                  aria-label={accountName}
                  data-testid="entry-nav-account"
                >
                  {/* No unread dot here: the message-centre bell in this same
                      row owns that signal, and duplicating it on the avatar
                      pointed at two different things with one mark. */}
                  <span className="entry-nav-rail__account-avatar" aria-hidden>
                    {accountImage ? <img src={accountImage} alt="" referrerPolicy="no-referrer" style={{ width: '100%', height: '100%', borderRadius: 'inherit', objectFit: 'cover' }} /> : accountInitial}
                  </span>
                  {/* The rail is wide enough to name the identity, so the
                      avatar no longer has to carry it alone. Truncates rather
                      than widening the row — the two controls after it hold
                      fixed slots. */}
                  <span className="entry-nav-rail__account-name">{accountName}</span>
                </button>
                {/* Message centre is a peer of the identity here, not a menu
                    row: it is checked far more often than anything the menu
                    holds, and a row hidden behind a hover menu made the unread
                    dot on the avatar point at something two interactions
                    away. */}
                <button
                  type="button"
                  ref={messageCenterBellRef}
                  className="entry-nav-rail__account-bell"
                  aria-haspopup="dialog"
                  aria-expanded={messageCenterOpen}
                  aria-label={t('messageCenter.title')}
                  title={t('messageCenter.title')}
                  data-testid="entry-nav-account-message-center"
                  onClick={() => {
                    trackAccountAction('message_center');
                    closeAccountMenu();
                    setMessageCenterOpen(true);
                  }}
                >
                  <Icon name="bell" size={15} />
                  {messageUnreadCount > 0 ? (
                    <span className="entry-nav-rail__menu-item-dot" aria-hidden />
                  ) : null}
                </button>
                {accountOpen ? (
                  <>
                    {/* No backdrop here (unlike the team menu): hover-open
                        relies on document-level pointerover to close, and a
                        full-screen backdrop would swallow those events and
                        insta-close. */}
                    <div
                      ref={accountMenuRef}
                      className="entry-nav-rail__account-menu"
                      role="menu"
                      style={
                        accountMenuMaxHeight === null
                          ? undefined
                          : { maxHeight: `${accountMenuMaxHeight}px` }
                      }
                    >
                      <div className="entry-nav-rail__account-head">
                        <span className="entry-nav-rail__account-head-avatar" aria-hidden>{accountImage ? <img src={accountImage} alt="" referrerPolicy="no-referrer" style={{ width: '100%', height: '100%', borderRadius: 'inherit', objectFit: 'cover' }} /> : accountInitial}</span>
                        <span className="entry-nav-rail__account-head-name">{accountName}</span>
                        {authMe ? <AccountHeadBadges mode={authMe.mode} isolation={authMe.isolation} /> : null}
                        {accountEmail ? (
                          <span className="entry-nav-rail__account-head-email">{accountEmail}</span>
                        ) : null}
                      </div>
                      <button
                        type="button"
                        className="entry-nav-rail__menu-item"
                        role="menuitem"
                        data-testid="account-menu-account-keys"
                        onClick={() => { trackAccountAction('settings'); closeAccountMenu(); onOpenSettings?.('account'); }}
                      >
                        <Icon name="key" size={15} /> {t('entry.accountKeys')}
                      </button>
                      {/* #5517's account menu went 设置 → GitHub 帮助 → 功能建议 →
                          社交行, with no theme row, no language submenu, and no
                          divider in between. Both of those controls still have
                          a home in 设置·通用 (theme segmented control + language
                          picker), so dropping the duplicates here costs no
                          capability. 设置 itself left too: it is a rail item
                          under 插件 on this branch, and repeating it here would
                          be the same dialog twice in one column. */}
                      <a
                        className="entry-nav-rail__menu-item"
                        role="menuitem"
                        href={GITHUB_HELP_URL}
                        {...externalLinkProps}
                        onClick={() => {
                          trackAccountAction('github_help');
                          closeAccountMenu();
                        }}
                      >
                        <Icon name="comment" size={15} /> {t('entry.accountGithubHelp')}
                      </a>
                      <a
                        className="entry-nav-rail__menu-item"
                        role="menuitem"
                        href={GITHUB_FEATURE_URL}
                        {...externalLinkProps}
                        onClick={() => {
                          trackAccountAction('feature_request');
                          closeAccountMenu();
                        }}
                      >
                        <Icon name="sparkles" size={15} /> {t('entry.accountFeatureRequest')}
                      </a>
                      <div className="entry-nav-rail__menu-divider" />
                      {isMultiUserDaemon ? (
                        <button
                          type="button"
                          className="entry-nav-rail__menu-item"
                          role="menuitem"
                          onClick={() => {
                            trackAccountAction('logout');
                            closeAccountMenu();
                            // recvqgMWpJZqhL: never sign out on this click alone —
                            // arm the confirmation dialog and let it run the logout.
                            setConfirmSignOut(true);
                          }}
                        >
                          <Icon name="log-out" size={15} /> {t('entry.accountSignOut')}
                        </button>
                      ) : null}
                    </div>
                  </>
                ) : null}
                {signOutHubNotice ? <div role="status" data-testid="sign-out-hub-unavailable">{t('entry.signOutHubUnavailable')}</div> : null}
                {confirmSignOut ? (
                  <SignOutConfirmDialog
                    onCancel={() => setConfirmSignOut(false)}
                    onConfirm={() => {
                      setConfirmSignOut(false);
                      // F12b · hub session: revoke the cookie + hub keys on the
                      // daemon, then land on the login route. A hub that could
                      // not be reached is reported, never blocks the sign-out.
                      void invalidateAuthSession();
                      void authLogout()
                        .then((result) => {
                          if (result.revoked.hub === 'unavailable') {
                            setSignOutHubNotice(true);
                            return new Promise<void>((resolve) => { window.setTimeout(resolve, 2000); });
                          }
                          return undefined;
                        })
                        .catch(() => undefined)
                        .then(() => {
                          window.location.assign(loginRedirectUrl(window.location));
                        });
                    }}
                  />
                ) : null}
              </div>
            </div>,
            accountHost as HTMLElement,
          )
        : null}
      {/* Panel + unread polling live here (outside the hover menu, which
          unmounts when closed); the bell beside the identity row just opens
          it. Signed-out shells have no account module — `EntryNavRail` mounts
          its own MessageCenter for that branch, so this one is context-gated
          to keep exactly one instance (and one unread poller) alive. */}
      {showAccountCluster ? (
        <MessageCenter
          hideTrigger
          returnFocusRef={messageCenterBellRef}
          open={messageCenterOpen}
          onOpenChange={setMessageCenterOpen}
          onUnreadCountChange={setMessageUnreadCount}
          localMessages={designSystemUpdateSource}
          onOpenNotificationSettings={onOpenSettings ? () => onOpenSettings('notifications') : undefined}
        />
      ) : null}
    </>
  );
}

/** Project-view variant. Bound projects pass their route-owned Workspace
 * authority explicitly; an unbound local project deliberately falls back to
 * the shell's ambient account context. */
export function WorkspaceTopRightAccountCluster({
  onOpenSettings,
  workspaceContextOverride,
}: {
  onOpenSettings?: (section?: EntrySettingsSection) => void;
  workspaceContextOverride?: WorkspaceCollabContext | null;
}) {
  const ambient = useWorkspaceContext();
  const hasExplicitWorkspaceContext = workspaceContextOverride !== undefined;
  const context = hasExplicitWorkspaceContext
    ? workspaceContextOverride
    : ambient.context;
  return (
    <EntryTopRightCluster
      page="project"
      context={context}
      onOpenSettings={onOpenSettings}
    />
  );
}

/**
 * Community/contact links pinned to the bottom of the nav rail.
 *
 * The row's first slot is the Discord invite for every locale (the Chinese
 * Feishu group entry was retired so there is one community to point at).
 * All three labels are translated and surface through the shared
 * `.od-tooltip` layer. Analytics keeps reporting these
 * under `area: 'account_menu'` so the existing funnel stays comparable across
 * the move out of that menu.
 */
/** X's own mark (inline SVG — it is not in the Remix set the Icon component
 *  draws from). Sized like its Discord / mail neighbours; the colour rides
 *  the link so hover moves all three together. */
export function EntryNavRail({
  view,
  onViewChange,
  onNewProject,
  onOpenSearch,
  newProjectDisabled,
  open,
  topRightSlot,
  context,
  onOpenSettings,
  footerNotice,
  recentProjects,
  onOpenRecentProject,
  onRenameRecentProject,
  onDeleteRecentProject,
  onDuplicateRecentProject,
  isSharedRecentProject,
  recentProjectOwnerMemberIds,
  onRecentProjectShared,
  onRecentProjectShareFailed,
  onMoveRecentProjectViaSheet,
}: Props) {
  const { t } = useI18n();
  const analytics = useAnalytics();
  const analyticsPage = entryViewToTracking(view);
  const workspaceDimensions = workspaceAnalyticsDimensions(context);
  // Portal target for the account module, which `EntryTopRightCluster` owns
  // but renders down here. State, not a ref: the cluster has to re-render once
  // the node exists or the portal would have nowhere to land on first paint.
  const [accountHost, setAccountHost] = useState<HTMLDivElement | null>(null);
  const communityLabel = t('pluginsHome.title');
  // #5517 renamed the rail's first item from 最近 (Recents) to 首页 (Home) —
  // the key keeps its historical name, the VALUE now reads Home in every
  // locale (polish round 2, ref 1db2d00c2).
  const homeLabel = t('entry.navRecents');
  const isHome = view === 'home';

  const isTeam = Boolean(context) && context!.workspaceType === 'team';
  const permissions = context?.permissions;
  const canAccessInviteFlow = canAccessWorkspaceInviteFlow(context);
  // Message-center panel for the SIGNED-OUT shell only (the bell on the local
  // account dock in the footer is the one opener there). The signed-in panel —
  // plus the unread badge on its dock bell — lives inside
  // `EntryTopRightCluster` with the account menu.
  // Message-center panel for the SIGNED-OUT shell only (its rail item under
  // 设置 is the one opener there). The signed-in panel — plus the unread badge
  // on the avatar — lives inside `EntryTopRightCluster` with the account menu.
  // "Signed in" here mirrors the cluster's own rule: a workspace context OR a
  // hub principal (F12b · P4), so exactly one panel is ever mounted.
  const railAuthMe = useAuthSession().me;
  const railHubUser = principalUser(railAuthMe);
  const isSelfHosted = railAuthMe?.mode === 'multi-user';
  const hasAccountCluster = context !== null || railHubUser !== null;
  const [messageCenterOpen, setMessageCenterOpen] = useState(false);
  const [messageUnreadCount, setMessageUnreadCount] = useState(0);
  const messageCenterRailRef = useRef<HTMLButtonElement | null>(null);
  const [teamOpen, setTeamOpen] = useState(false);
  useEffect(() => {
    if (!teamOpen) return;
    trackWorkspaceSurfaceView(analytics.track, {
      page_name: analyticsPage,
      area: 'workspace_switcher',
      ...workspaceDimensions,
    });
  }, [teamOpen, analytics.track, analyticsPage, workspaceDimensions.workspace_key]);
  // The LATEST context, for async work to compare against. `loadWorkspaceDirectory`
  // closes over the render's `context` prop, which is the identity its read was
  // issued for — so only a ref can answer "has the identity moved since?".
  const contextRef = useRef(context);
  contextRef.current = context;
  const [workspaceItems, setWorkspaceItems] = useState<WorkspaceDirectoryItem[]>(
    () => attributableWorkspaceDirectory(context) ?? [],
  );
  const railIdentity = workspaceIdentityCacheKey(context);
  const [workspaceDirectoryLoading, setWorkspaceDirectoryLoading] = useState(false);
  const [workspaceSwitchingId, setWorkspaceSwitchingId] = useState<string | null>(null);
  const [inviteOpen, setInviteOpen] = useState(false);
  const [createWorkspaceOpen, setCreateWorkspaceOpen] = useState(false);
  const inviteTarget = resolveWorkspaceInviteTarget(context);
  const identityWorkspaceItems = workspaceDirectoryForIdentity(workspaceItems, context);
  const currentWorkspaceItem = context
    ? identityWorkspaceItems.find((item) => item.workspaceId === context.workspaceId) ?? null
    : null;
  // Name the CURRENT workspace from whatever real source has already answered,
  // never from a read of our own. `context` is the startup context the shell
  // already holds, and B populates its `workspaceName` for personal workspaces
  // too — so a personal workspace is labelled correctly on first paint instead
  // of sitting on the hardcoded fallback until the user opens this dropdown and
  // the directory read lands (recvpkuLOujgAm). The directory item stays first:
  // when it is warm it is the same value, revalidated.
  const workspaceName =
    currentWorkspaceItem?.workspaceName?.trim() ||
    context?.workspaceName?.trim() ||
    context?.teamName?.trim() ||
    context?.teamId ||
    (context?.workspaceType === 'personal' ? 'Personal workspace' : '') ||
    context?.workspaceId ||
    '';
  const workspaceInitial = workspaceName.charAt(0).toUpperCase() || 'W';
  const visibleWorkspaceItems =
    identityWorkspaceItems.length > 0
      ? identityWorkspaceItems
      : context
        && (
          context.gitlabAccessLevel === 20
          || context.gitlabAccessLevel === 30
          || context.gitlabAccessLevel === 40
          || context.gitlabAccessLevel === 50
        )
        ? [{
            workspaceId: context.workspaceId,
            workspaceName,
            workspaceType: context.workspaceType,
            workspaceMemberId: context.workspaceMemberId,
            role: context.role,
            gitlabAccessLevel: context.gitlabAccessLevel,
            memberStatus: context.memberStatus,
            lifecycleState: context.lifecycleState,
          } satisfies WorkspaceDirectoryItem]
        : [];

  async function loadWorkspaceDirectory(options: { force?: boolean } = {}) {
    // Capture the identity this read is FOR, and compare against `contextRef`
    // (not the closed-over `context`, which is by definition the identity we are
    // reading for) before committing anything — see `beginWorkspaceScopedRead`.
    const read = beginWorkspaceScopedRead(contextRef.current);
    // Only show the loading row when there is nothing to show yet. With a warm
    // cache the list is already on screen and this read just revalidates it —
    // but a cache belonging to another account counts as nothing to show.
    if (attributableWorkspaceDirectory(read.context) === null) {
      setWorkspaceDirectoryLoading(true);
    }
    try {
      // The coalescing key carries the caller's identity for the same reason the
      // module cache does: `coalescedGet` shares a settled result for a second,
      // and this read's answer depends on WHO asked.
      const cacheKey = `workspace-directory:${workspaceIdentityCacheKey(read.context)}`;
      if (options.force) evictCoalescedGet(cacheKey);
      const readDirectory = async () => {
        const response = await fetch('/api/workspace/directory', { cache: 'no-store' });
        if (!response.ok) throw new Error(`directory ${response.status}`);
        const body = (await response.json()) as WorkspaceDirectoryResponse;
        return body.items ?? [];
      };
      const items = await coalescedGet(cacheKey, readDirectory);
      // The account may have changed while this was in flight. Writing here
      // would repopulate BOTH the module cache and the visible list with the
      // previous account's names, after the identity-change effect below had
      // already cleared them — so an abandoned read must leave no trace.
      if (!read.isStillCurrent(contextRef.current)) return;
      cachedWorkspaceDirectory = items;
      setWorkspaceItems(items);
    } catch {
      // A failed revalidation must not blank a list the user is looking at —
      // keep the last known names and let the next open try again. A list this
      // caller has no claim to is not "a list the user is looking at".
      if (!read.isStillCurrent(contextRef.current)) return;
      if (attributableWorkspaceDirectory(read.context) === null) setWorkspaceItems([]);
    } finally {
      // A request for identity A can finish after identity B has started its
      // own load. It must not mark B as complete.
      if (read.isStillCurrent(contextRef.current)) {
        setWorkspaceDirectoryLoading(false);
      }
    }
  }

  async function activateWorkspace(selected: WorkspaceDirectoryItem) {
    const workspaceId = selected.workspaceId;
    if (workspaceId === context?.workspaceId || workspaceSwitchingId) return;
    const startedAt = performance.now();
    const requestId = analytics.newRequestId();
    trackWorkspaceSwitcherClick(analytics.track, {
      page_name: analyticsPage,
      area: 'workspace_switcher',
      element: 'workspace_option',
      target_workspace_type: selected.workspaceType,
      is_current_workspace: false,
      ...workspaceDimensions,
    });
    setWorkspaceSwitchingId(workspaceId);
    try {
      const response = await fetch('/api/workspace/active', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          workspaceId,
          workspaceMemberId: selected.workspaceMemberId,
        }),
      });
      if (!response.ok) {
        trackWorkspaceSwitchResult(analytics.track, {
          page_name: analyticsPage,
          area: 'workspace_switcher',
          result: 'failed',
          target_workspace_type: selected.workspaceType,
          duration_ms: Math.round(performance.now() - startedAt),
          error_code: stableAnalyticsErrorCode(response.status),
          ...workspaceDimensions,
        }, { requestId });
        return;
      }
      const body = (await response.json()) as WorkspaceActiveResponse;
      trackWorkspaceSwitchResult(analytics.track, {
        page_name: analyticsPage,
        area: 'workspace_switcher',
        result: 'success',
        target_workspace_type: selected.workspaceType,
        duration_ms: Math.round(performance.now() - startedAt),
        ...workspaceAnalyticsDimensions(body.context),
      }, { requestId });
      setTeamOpen(false);
      // Seed this tab from the authoritatively verified switch response. The
      // selected identity is kept in sessionStorage by the context provider, so
      // another tab remains on its own Workspace.
      notifyWorkspaceContextRefresh(
        body?.context ? { context: body.context } : null,
      );
      notifyTeamProjectsChanged();
      selectView('home');
    } catch {
      trackWorkspaceSwitchResult(analytics.track, {
        page_name: analyticsPage,
        area: 'workspace_switcher',
        result: 'failed',
        target_workspace_type: selected.workspaceType,
        duration_ms: Math.round(performance.now() - startedAt),
        error_code: 'network_error',
        ...workspaceDimensions,
      }, { requestId });
      // Keep the menu open; the next open/focus refresh can retry the directory.
    } finally {
      setWorkspaceSwitchingId(null);
    }
  }

  async function switchWorkspace(workspaceId: string) {
    const selected = visibleWorkspaceItems.find((item) => item.workspaceId === workspaceId);
    if (selected) await activateWorkspace(selected);
  }

  const selectView = (next: EntryView) => {
    trackEntryNavigationClick(analytics.track, {
      page_name: analyticsPage,
      area: 'entry_nav',
      element: 'nav_item',
      target: entryViewToTracking(next),
      entry_from: 'sidebar',
      ...workspaceDimensions,
    });
    onViewChange(next);
  };

  // While collapsed the rail is visually hidden but its controls stay mounted;
  // mark it `inert` so they leave the tab order and pointer flow entirely.
  const railRef = useRef<HTMLElement | null>(null);
  useEffect(() => {
    const node = railRef.current;
    if (!node) return;
    if (open) {
      node.removeAttribute('inert');
    } else {
      node.setAttribute('inert', '');
    }
  }, [open]);

  useEffect(() => {
    if (!teamOpen) return;
    void loadWorkspaceDirectory();
  }, [teamOpen, railIdentity]);

  // The account-directory event is delivered through the already-shared local
  // Workspace EventSource. It stays mounted while the switcher is closed, so a
  // remote create/join/rename/removal updates the cached list immediately. A
  // reconnect/foreground edge also re-reads once to close a missed-event gap;
  // this is event-driven catch-up, not a timer.
  useWorkspaceInvalidation(
    {
      'workspace-directory-changed': () => {
        void loadWorkspaceDirectory({ force: true });
      },
    },
    {
      workspaceContext: context,
      onActive: () => {
        void loadWorkspaceDirectory({ force: true });
      },
    },
  );

  // This rail can outlive the identity that filled its list: an account swap
  // (sign out, sign in as someone else) does not necessarily unmount it, and
  // then component state would keep the previous account's names even though the
  // module cache is re-attributed on every read.
  //
  // So on each identity change, re-derive the list from the cache UNDER THE
  // INCOMING IDENTITY. A list the new identity can claim survives (the common
  // case: the same account moving between its own workspaces); one it cannot is
  // dropped, and the next open refetches. Re-deriving on the identity edge — not
  // on every render where attribution happens to fail — is what keeps a freshly
  // read list stable afterwards instead of being cleared again on the next pass.
  const lastRailIdentityRef = useRef(railIdentity);
  useEffect(() => {
    if (lastRailIdentityRef.current === railIdentity) return;
    lastRailIdentityRef.current = railIdentity;
    setWorkspaceItems(attributableWorkspaceDirectory(context) ?? []);
    // `context` is read only to re-attribute the cache for `railIdentity`, which
    // is its digest — depending on the object would re-run this on every poll.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [railIdentity]);

  return (
    <nav
      ref={railRef}
      className={`entry-nav-rail${open ? ' is-open' : ''}`}
      aria-label={t('entry.primaryNavAria')}
      aria-hidden={open ? undefined : true}
    >
      <div className="entry-nav-rail__panel">
      <div className="entry-nav-rail__group">

        {context ? (
          <div className="entry-nav-rail__team-wrap">
            <button
              type="button"
              className="entry-nav-rail__team"
              onClick={() => {
                trackEntryNavigationClick(analytics.track, {
                  page_name: analyticsPage,
                  area: 'entry_nav',
                  element: 'workspace_switcher_trigger',
                  target: 'workspace_switcher',
                  entry_from: 'sidebar',
                  ...workspaceDimensions,
                });
                setTeamOpen((v) => !v);
              }}
              aria-expanded={teamOpen}
              data-testid="workspace-switcher"
            >
              <span className="entry-nav-rail__team-avatar" aria-hidden>{workspaceInitial}</span>
              {/* Long names slide their tail into view while the row is hovered
                  (OPEND-3112) instead of staying behind the ellipsis; the slot
                  keeps the layout class, the motion lives in `.od-marquee`. */}
              <MarqueeLabel className="entry-nav-rail__team-name" text={workspaceName} />
              {/* The 最近浏览过 head's disclosure, exactly (per product: 展开和
                  收起和最近浏览过的一样): the glyph SWAPS rather than rotating —
                  › closed, ⌄ open — at the same 14px, in a fixed 14px slot so a
                  narrower caret cannot pull the workspace name along with it. */}
              <span className="entry-nav-rail__team-chevron" aria-hidden>
                <Icon name={teamOpen ? 'chevron-down' : 'chevron-right'} size={14} />
              </span>
            </button>
            {teamOpen ? (
              <>
                <div className="entry-nav-rail__menu-backdrop" onClick={() => setTeamOpen(false)} />
                <div
                  className="entry-nav-rail__team-menu"
                  role="menu"
                  onKeyDown={handleWorkspaceMenuKeyDown}
                >
                  <div
                    className="entry-nav-rail__workspace-list"
                    data-testid="workspace-switcher-list"
                  >
                    {visibleWorkspaceItems.map((item) => {
                      const active = item.workspaceId === context.workspaceId;
                      // Older daemon directory payloads can omit workspaceName.
                      // Keep those rows identifiable and actionable by falling
                      // back to the stable workspace id instead of crashing.
                      const itemName = item.workspaceName?.trim() || item.workspaceId;
                      const initial = itemName.charAt(0).toUpperCase() || 'W';
                      return (
                        <button
                          key={item.workspaceId}
                          type="button"
                          className={`entry-nav-rail__menu-item${active ? ' is-current' : ''}`}
                          role="menuitem"
                          aria-current={active ? 'true' : undefined}
                          // Only the in-flight switch disables a row. Disabling the
                          // CURRENT one made the UA grey it out, so the selected
                          // workspace read as the inactive one and vice versa;
                          // `.is-current` (bold + accent ✓) is the selected signal.
                          disabled={workspaceSwitchingId === item.workspaceId}
                          onClick={() => {
                            void switchWorkspace(item.workspaceId);
                          }}
                        >
                          <span className="entry-nav-rail__team-avatar" aria-hidden>{initial}</span>
                          {/* #5517's switcher rows are avatar + full name + ✓ only.
                              The raw role word ate the name's width and truncated
                              it; the role is already on 设置·工作区. */}
                          <MarqueeLabel
                            className="entry-nav-rail__workspace-menu-name"
                            text={itemName}
                          />
                          {active ? <Icon name="check" size={14} /> : null}
                        </button>
                      );
                    })}
                    {workspaceDirectoryLoading && visibleWorkspaceItems.length === 0 ? (
                      <div className="entry-nav-rail__menu-item is-muted" role="status">
                        {t('common.loading')}
                      </div>
                    ) : null}
                  </div>
                  <div
                    className="entry-nav-rail__workspace-actions"
                    data-testid="workspace-switcher-actions"
                  >
                    <div className="entry-nav-rail__menu-divider" />
                    {canAccessInviteFlow && inviteTarget.kind !== 'unavailable' ? (
                      <button
                        type="button"
                        className="entry-nav-rail__menu-item"
                        role="menuitem"
                        onClick={() => {
                          trackWorkspaceSwitcherClick(analytics.track, {
                            page_name: analyticsPage,
                            area: 'workspace_switcher',
                            element: 'invite_teammates',
                            ...workspaceDimensions,
                          });
                          setTeamOpen(false);
                          if (inviteTarget.kind === 'local') {
                            setInviteOpen(true);
                          }
                        }}
                      >
                        <Icon name="share" size={15} /> {t('workspaceSwitcher.invite')}
                      </button>
                    ) : null}
                    {isSelfHosted ? (
                      <button
                        type="button"
                        className="entry-nav-rail__menu-item"
                        role="menuitem"
                        data-testid="entry-nav-create-team"
                        onClick={() => {
                          trackWorkspaceSwitcherClick(analytics.track, {
                            page_name: analyticsPage,
                            area: 'workspace_switcher',
                            element: 'create_team',
                            ...workspaceDimensions,
                          });
                          setTeamOpen(false);
                          setCreateWorkspaceOpen(true);
                        }}
                      >
                        <Icon name="plus" size={15} /> {t('workspaceSwitcher.createTeam')}
                      </button>
                    ) : null}
                  </div>
                </div>
              </>
            ) : null}
          </div>
        ) : null}

        {/* No search row here any more (per product: 搜索和收起跟 home icon 一起
            放在顶部): the search button and the rail toggle sit in the chrome
            row above (WorkspaceTabsBar's `.workspace-tabs-rail-actions`), and
            reach EntryShell through window events (entryRailBridge). The rail
            column starts at the workspace switcher. */}
        <NavButton
          active={isHome}
          ariaLabel={homeLabel}
          label={homeLabel}
          onClick={() => selectView('home')}
          testId="entry-nav-home"
        >
          <Icon name="home" size={16} />
        </NavButton>
        <NavButton
          active={false}
          ariaLabel={t('entry.navRequirementsWorkbench')}
          label={t('entry.navRequirementsWorkbench')}
          onClick={() => window.location.assign('/')}
          testId="entry-nav-requirements-workbench"
        >
          <Icon name="arrow-left" size={16} />
        </NavButton>
        <NavButton
          active={view === 'community'}
          ariaLabel={communityLabel}
          label={communityLabel}
          onClick={() => selectView('community')}
          testId="entry-nav-community"
        >
          <Icon name="globe" size={16} />
        </NavButton>

        {context ? (
          <div className="entry-nav-rail__team-section">
            {/* 全部项目 is the ONE project destination (OPEND-3108): the page
                splits into 最近浏览过 / 个人项目 / 团队项目 tabs, so a team
                workspace no longer gets a second 团队项目 entry here. The
                legacy `all-projects` view (the `/all-projects` deep link)
                opens that page on its 团队项目 tab, so it lights this item. */}
            <NavButton
              active={view === 'drafts' || view === 'all-projects'}
              ariaLabel={t('entry.navDrafts')}
              label={t('entry.navDrafts')}
              onClick={() => selectView('drafts')}
              testId="entry-nav-drafts"
            >
              <Icon name="file" size={16} />
            </NavButton>
            <NavButton
              active={view === 'design-systems'}
              ariaLabel={t('entry.navDesignSystems')}
              label={t('entry.navDesignSystems')}
              onClick={() => selectView('design-systems')}
              testId="entry-nav-design-systems"
            >
              <Icon name="palette" size={16} />
            </NavButton>
            <NavButton
              active={view === 'plugins'}
              ariaLabel={t('entry.navPlugins')}
              label={t('entry.navPlugins')}
              onClick={() => selectView('plugins')}
              testId="entry-nav-plugins"
            >
              <Icon name="puzzle" size={16} />
            </NavButton>
            {/* 设置 is a rail destination on BOTH branches (product: 设置的按钮
                在插件下边). Signed-in used to keep it only in the account hover
                menu — two interactions deep, and invisible until you found the
                avatar. It sits directly under 插件 so the destination list ends
                the same way in either state, above 最近项目 (content, not a
                place to go). `entry-settings-button` stays UNIQUE: this branch
                and the signed-out one below are mutually exclusive. */}
            <NavButton
              ariaLabel={t('entry.accountSettings')}
              label={t('entry.accountSettings')}
              onClick={() => {
                trackAccountMenuClick(analytics.track, {
                  page_name: analyticsPage,
                  area: 'account_menu',
                  element: 'settings',
                });
                onOpenSettings?.();
              }}
              testId="entry-settings-button"
            >
              <Icon name="settings" size={16} />
            </NavButton>
            {/* 最近项目 sits under 设置 (per product) — the last thing in the
                destination list, because it is a list of CONTENT rather than a
                place to go. */}
            <RailRecentSection
              projects={recentProjects ?? []}
              onOpen={onOpenRecentProject}
              onRename={onRenameRecentProject}
              onDelete={onDeleteRecentProject}
              onDuplicate={onDuplicateRecentProject}
              isShared={isSharedRecentProject}
              ownerMemberIds={recentProjectOwnerMemberIds}
              onProjectShared={onRecentProjectShared}
              onProjectShareFailed={onRecentProjectShareFailed}
              onMoveProjectViaSheet={onMoveRecentProjectViaSheet}
              workspaceContext={context}
              analyticsPage={analyticsPage}
              label={t('recentProjects.title')}
            />
            {/* No Workspace 设置 entry here (OPEND-3257, 2026-09-16): the
                2026-07-20 decision that kept it below the recent list is
                withdrawn for both spaces. */}
          </div>
        ) : (
          /* Same section wrapper as the signed-in branch (OPEND-3140): it
             draws the divider under 社区 and carries the collapse stagger, so
             the two destination lists read the same. The name is historical —
             nothing in it is team-specific. */
          <div className="entry-nav-rail__team-section">
            {/* 项目 is a destination on BOTH branches (OPEND-3140): the local
                shell's project list is the same page the signed-in 项目 item
                opens — 草稿 folds to the whole local catalog without a
                workspace — so the destination list reads the same either way.
                No 团队项目 here: that grid is team-scoped. */}
            <NavButton
              active={view === 'drafts'}
              ariaLabel={t('entry.navDrafts')}
              label={t('entry.navDrafts')}
              onClick={() => selectView('drafts')}
              testId="entry-nav-drafts"
            >
              <Icon name="file" size={16} />
            </NavButton>
            <NavButton
              active={view === 'design-systems'}
              ariaLabel={t('entry.navDesignSystems')}
              label={t('entry.navDesignSystems')}
              onClick={() => selectView('design-systems')}
              testId="entry-nav-design-systems"
            >
              <Icon name="palette" size={16} />
            </NavButton>
            <NavButton
              active={view === 'plugins'}
              ariaLabel={t('entry.navPlugins')}
              label={t('entry.navPlugins')}
              onClick={() => selectView('plugins')}
              testId="entry-nav-plugins"
            >
              <Icon name="puzzle" size={16} />
            </NavButton>
            {/* recvq4hGF7BJkI removed this entry while the rail footer still
                carried EntryShell's `entry-settings-chip` for the signed-out
                case. #5517 then dropped that chip, and a signed-out rail has no account menu
                either — leaving no settings entry at all. This item is the
                signed-out half of the pair (testId `entry-settings-button` is
                the e2e contract); the signed-in branch above renders the same
                item in the same slot under 插件, and the two never coexist. */}
            <NavButton
              ariaLabel={t('entry.accountSettings')}
              label={t('entry.accountSettings')}
              onClick={() => {
                trackAccountMenuClick(analytics.track, {
                  page_name: analyticsPage,
                  area: 'account_menu',
                  element: 'settings',
                });
                onOpenSettings?.();
              }}
              testId="entry-settings-button"
            >
              <Icon name="settings" size={16} />
            </NavButton>
            {/* 最近项目 under 设置, exactly as on the signed-in branch
                (OPEND-3140). Without a Native Hub identity the catalog EntryShell
                hands over IS the local project list, so the local shell gets
                the same rows, the same run-status feed (the daemon answers a
                headerless read for an unbound project) and the same ✓-spending
                — and Home no longer needs a grid of its own. No team plane
                here: the row menu's 转入团队空间 gates itself off a null
                context, leaving 重命名 / 复制 / 删除. */}
            <RailRecentSection
              projects={recentProjects ?? []}
              onOpen={onOpenRecentProject}
              onRename={onRenameRecentProject}
              onDelete={onDeleteRecentProject}
              onDuplicate={onDuplicateRecentProject}
              workspaceContext={null}
              analyticsPage={analyticsPage}
              label={t('recentProjects.title')}
            />
            {/* No message-centre item here any more: signed out, the bell
                rides the local account dock in the footer below (OPEND-3140),
                the same slot the signed-in dock gives it. */}
          </div>
        )}
        {/* Bottom of the nav column: the host `EntryTopRightCluster` portals
            the account module into. `display: contents` keeps the account
            dock itself a flex child of this group, so its own `order: 99` +
            `margin-top: auto` still push it below the nav items. */}
        {hasAccountCluster ? <div ref={setAccountHost} className="entry-nav-rail__account-host" /> : null}
      </div>
      {/* Signed in, the social links ride the account dock above the identity
          row (see `EntryTopRightCluster`), so the footer only renders when it
          has a notice to show — an empty shell here read as a dead white
          strip under the account row. Signed out renders the local twin of
          that dock down here, under the sign-in card. */}
      {hasAccountCluster ? (
        footerNotice ? <div className="entry-nav-rail__footer">{footerNotice}</div> : null
      ) : (
        <div className="entry-nav-rail__footer">
          {footerNotice}
          {/* Local account dock (OPEND-3140): the signed-out twin of the dock
              `EntryTopRightCluster` portals into the rail foot when signed in
              — social links above an identity row whose trailing slot is the
              message-centre bell. The identity here is the local mode itself
              (there is no account to name), and opening it lands in Settings,
              where the local CLI / BYOK configuration lives. It sits UNDER the
              sign-in card so the identity row stays the rail's last line on
              both branches, and the card keeps its own slot as the one
              sign-in entry. */}
          <div
            className="entry-nav-rail__account-dock entry-nav-rail__account-dock--local"
            data-testid="entry-nav-local-account-dock"
          >
            <div className="entry-nav-rail__account">
              <button
                type="button"
                className="entry-nav-rail__account-trigger"
                aria-label={t('entry.accountSettings')}
                title={t('entry.accountSettings')}
                data-testid="entry-nav-local-account"
                onClick={() => {
                  trackAccountMenuClick(analytics.track, {
                    page_name: analyticsPage,
                    area: 'account_menu',
                    element: 'settings',
                  });
                  onOpenSettings?.();
                }}
              >
                <span
                  className="entry-nav-rail__account-avatar entry-nav-rail__account-avatar--local"
                  aria-hidden
                >
                  <Icon name="terminal" size={14} />
                </span>
                <span className="entry-nav-rail__account-name">{t('entry.localAccountName')}</span>
              </button>
              <button
                type="button"
                ref={messageCenterRailRef}
                className="entry-nav-rail__account-bell"
                aria-haspopup="dialog"
                aria-expanded={messageCenterOpen}
                aria-label={t('messageCenter.title')}
                title={t('messageCenter.title')}
                data-testid="entry-nav-message-center"
                onClick={() => {
                  trackAccountMenuClick(analytics.track, {
                    page_name: analyticsPage,
                    area: 'account_menu',
                    element: 'message_center',
                  });
                  setMessageCenterOpen(true);
                }}
              >
                <Icon name="bell" size={15} />
                {messageUnreadCount > 0 ? (
                  <span className="entry-nav-rail__menu-item-dot" aria-hidden />
                ) : null}
              </button>
            </div>
          </div>
        </div>
      )}
      </div>

      {/* Signed-out message-center panel + unread polling (the local dock's
          bell above is its opener). Signed-in mounts move into
          `EntryTopRightCluster` — context-gating both sides is what keeps
          exactly one panel (and one unread poller) alive. */}
      {hasAccountCluster ? null : (
        <MessageCenter
          hideTrigger
          returnFocusRef={messageCenterRailRef}
          open={messageCenterOpen}
          onOpenChange={setMessageCenterOpen}
          onUnreadCountChange={setMessageUnreadCount}
          onOpenNotificationSettings={onOpenSettings ? () => onOpenSettings('notifications') : undefined}
        />
      )}

      <InviteDialog
        open={inviteOpen}
        onClose={() => setInviteOpen(false)}
        workspaceContext={context}
        entryFrom="workspace_switcher"
      />
      <CreateWorkspaceDialog
        open={createWorkspaceOpen}
        onClose={() => setCreateWorkspaceOpen(false)}
        onCreated={(result) => {
          setCreateWorkspaceOpen(false);
          const next = [...visibleWorkspaceItems.filter((item) => item.workspaceId !== result.workspace.workspaceId), result.workspace];
          cachedWorkspaceDirectory = next;
          setWorkspaceItems(next);
          void activateWorkspace(result.workspace);
        }}
      />
      {/* Top-right chrome cluster,
          mounted into the tabs chrome's no-drag actions host so Electron
          includes it in the first native hit map; the account module it owns
          portals into `accountHost` at the foot of this rail. Extracted so the
          project route can mount the same cluster without the rail (see
          `EntryTopRightCluster`). */}
      <EntryTopRightCluster
        page={analyticsPage}
        context={context}
        leadingSlot={topRightSlot}
        accountHost={accountHost}
        onOpenSettings={onOpenSettings}
      />
    </nav>
  );
}
