/**
 * Home: the workspace overview (owner, 2026-11-13: "我一进去更关心我目前所属的
 * 项目与正在执行的生成的项目").
 *
 * Header with 新建项目, then what is generating right now (ONE
 * `GET /api/runs/active` read for the whole workspace), then the projects. The
 * creation composer (`HomeView`, handed in as `composer`) is folded under the
 * header and unfolds on 新建项目 — or by itself when the workspace has no
 * project yet, or when something hands it work. It stays mounted while folded
 * so drafts, seeds and hand-offs land exactly where they always did; Escape
 * folds it again.
 *
 * 全部项目 stays the full catalogue (tabs, sort, grid, share and move actions);
 * this page is the summary that links to it.
 */
import { setHomeRequirementsFirst, useHomeRequirementsFirst } from '../../runtime/home-requirements-intent';
import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from 'react';
import { Button, Input } from '@open-design/components';
import { isWorkspaceDefaultDesignSystemCandidate } from '@open-design/contracts';
import type {
  ActiveProjectRun,
  DesignSystemSummary,
  Project,
  ProjectDisplayStatus,
  WorkspaceCollabContext,
} from '@open-design/contracts';
import { useT } from '../../i18n';
import type { Dict } from '../../i18n/types';
import { Icon } from '../Icon';
import { RemixIcon } from '../RemixIcon';
import {
  hasCompletionNotice,
  hasRunStatusGlyph,
  ProjectCompletionDot,
  ProjectFolderGlyph,
  ProjectRunStatusIcon,
} from '../ProjectRunStatusIcon';
import { STATUS_LABEL_KEYS } from '../../state/projectRunStatus';
import { relativeTimeLong } from '../../utils/chatTime';
import { useActiveProjectRuns } from '../../hooks/useActiveProjectRuns';
import {
  acknowledgeProjectCompletion,
  useKnownProjectRunStatuses,
} from '../../hooks/useProjectRunStatuses';
import { myRecentProjectsScope, readMyRecentProjects } from '../../state/my-recent-projects';
import styles from './WorkspaceHome.module.css';

/** How many projects the overview lists before 查看全部 takes over. */
export const WORKSPACE_HOME_PROJECT_LIMIT = 12;

/**
 * A project's relation to the workspace it is listed in (team workspaces only):
 * - `team`  — the project lives in the group: it is backed by the group's GitLab
 *   (`metadata.gitlab.namespaceKind === 'group'`) or bound to the workspace as
 *   team-visible. Every member of the group sees it.
 * - `draft` — a project I saved to this workspace with 保存到「仅自己」: bound to
 *   the workspace as personal, so the daemon shows it to its creator only. It
 *   is not in the group's GitLab yet.
 */
export type WorkspaceProjectRelation = 'team' | 'draft';

/** Team workspaces only: 全部 / 团队项目 / 我的草稿. */
export type WorkspaceHomeScope = 'all' | 'team' | 'drafts';
const SCOPES: readonly WorkspaceHomeScope[] = ['all', 'team', 'drafts'];

type TranslateFn = (key: keyof Dict, vars?: Record<string, string | number>) => string;

export interface WorkspaceHomeProps {
  /** Whether home is the view on screen; nothing is read while it is not. */
  active: boolean;
  workspaceContext: WorkspaceCollabContext | null;
  /** The same catalogue 全部项目 lists: local drafts plus the workspace's team projects. */
  projects: Project[];
  projectsLoading: boolean;
  /** The team catalogue could not be read; show an error, not "no projects". */
  projectsFailed?: boolean;
  onRetryProjects?: () => void;
  designSystems?: DesignSystemSummary[];
  /** Opens the project; with a conversation id, that conversation. */
  onOpenProject: (projectId: string, conversationId?: string | null) => unknown;
  onViewAll: () => void;
  /** The creation composer (HomeView). Always mounted; folded until asked for. */
  composer: ReactNode;
  composerOpen: boolean;
  /** The workspace's default design system and whether the caller may set it. */
  workspaceDefaultDesignSystem?: { designSystemId: string | null; canEdit: boolean; loaded: boolean };
  onSetWorkspaceDefaultDesignSystem?: (designSystemId: string) => Promise<unknown> | unknown;
  onComposerOpenChange: (open: boolean) => void;
}

export function WorkspaceHome({
  active,
  workspaceContext,
  projects,
  projectsLoading,
  projectsFailed = false,
  onRetryProjects,
  designSystems,
  onOpenProject,
  onViewAll,
  composer,
  composerOpen,
  onComposerOpenChange,
  workspaceDefaultDesignSystem,
  onSetWorkspaceDefaultDesignSystem,
}: WorkspaceHomeProps) {
  const t = useT() as TranslateFn;
  const [query, setQuery] = useState('');
  const [scope, setScope] = useState<WorkspaceHomeScope>('all');
  const composerRef = useRef<HTMLDivElement | null>(null);
  const requirementsFirst = useHomeRequirementsFirst();
  const newProjectRef = useRef<HTMLButtonElement | null>(null);
  const scopeRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const activeFeed = useActiveProjectRuns({ enabled: active, workspaceContext });
  const now = useMinuteClock(active);

  const workspaceName = workspaceContext?.workspaceName?.trim()
    || workspaceContext?.teamName?.trim()
    || null;
  // A personal workspace is all mine: no relation tags, no scope switch.
  const teamWorkspace = workspaceContext?.workspaceType === 'team';
  const showScope = teamWorkspace;
  const workspaceId = workspaceContext?.workspaceId ?? null;

  const filteredProjects = useMemo(
    () => filterWorkspaceHomeProjects(projects, {
      query,
      scope: showScope ? scope : 'all',
      workspaceId,
      teamWorkspace,
    }),
    [projects, query, scope, showScope, workspaceId, teamWorkspace],
  );
  const visibleProjects = filteredProjects.slice(0, WORKSPACE_HOME_PROJECT_LIMIT);
  const visibleIds = useMemo(() => visibleProjects.map((project) => project.id), [visibleProjects]);
  // Live statuses come from the one active feed; the shared per-row store is
  // read passively (no request of its own) for what the feed does not carry:
  // the finished-unread dot and the interrupted mark.
  const liveStatusById = useMemo(() => {
    const map = new Map<string, ProjectDisplayStatus>();
    for (const run of activeFeed.runs) map.set(run.projectId, run.status);
    return map;
  }, [activeFeed.runs]);
  const knownStatusById = useKnownProjectRunStatuses(visibleIds);
  const designSystemNames = useMemo(() => {
    const map = new Map<string, string>();
    for (const system of designSystems ?? []) map.set(system.id, system.title);
    return map;
  }, [designSystems]);

  const workspaceProjectCount = useMemo(
    () => filterWorkspaceHomeProjects(projects, { query: '', scope: 'all', workspaceId, teamWorkspace }).length,
    [projects, workspaceId, teamWorkspace],
  );
  const catalogEmpty = !projectsLoading && !projectsFailed && workspaceProjectCount === 0;

  // Nothing to look at yet: the page's job is to start the first project.
  useEffect(() => {
    if (catalogEmpty && !composerOpen) onComposerOpenChange(true);
    // Only the transition into "empty" opens it; folding stays the user's call.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [catalogEmpty]);

  // Unfolding puts the caret in the composer.
  useEffect(() => {
    if (!composerOpen || !active) return;
    const frame = window.requestAnimationFrame(() => {
      const host = composerRef.current;
      host?.scrollIntoView?.({ block: 'nearest', behavior: 'smooth' });
      host?.querySelector<HTMLElement>('[contenteditable="true"], textarea')?.focus();
    });
    return () => window.cancelAnimationFrame(frame);
  }, [composerOpen, active]);

  const foldComposer = () => {
    onComposerOpenChange(false);
    newProjectRef.current?.focus();
  };

  // Escape folds the composer — unless one of its own menus or dialogs is
  // open, which Escape closes first.
  const onComposerKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key !== 'Escape' || event.defaultPrevented) return;
    const host = composerRef.current;
    if (host?.querySelector('[aria-expanded="true"], [role="menu"], [role="listbox"]')) return;
    if (document.querySelector('[role="dialog"][aria-modal="true"]')) return;
    event.preventDefault();
    foldComposer();
  };

  const onScopeKeyDown = (event: ReactKeyboardEvent<HTMLButtonElement>, index: number) => {
    const step = event.key === 'ArrowRight' || event.key === 'ArrowDown'
      ? 1
      : event.key === 'ArrowLeft' || event.key === 'ArrowUp'
        ? -1
        : 0;
    let next = index + step;
    if (event.key === 'Home') next = 0;
    else if (event.key === 'End') next = SCOPES.length - 1;
    else if (step === 0) return;
    event.preventDefault();
    next = (next + SCOPES.length) % SCOPES.length;
    setScope(SCOPES[next]!);
    scopeRefs.current[next]?.focus();
  };

  // Suggestions under the composer: only what this workspace really has.
  const suggestions = useMemo(
    () => workspaceComposerSuggestions({
      projects: filteredWorkspaceProjects(projects, workspaceId, teamWorkspace),
      activeRuns: activeFeed.runs,
      myRecentProjectIds: readMyRecentProjects(myRecentProjectsScope(workspaceContext)),
    }),
    // `active` re-reads the per-user record each time home comes back.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [projects, workspaceId, teamWorkspace, activeFeed.runs, active, workspaceContext?.workspaceMemberId],
  );
  // The one-click offer to set the workspace default: only when it is not set,
  // the caller may set it, and the workspace has exactly one team design
  // system — never assumed silently.
  const [defaultBusy, setDefaultBusy] = useState(false);
  const soleTeamDesignSystem = useMemo(() => {
    if (!workspaceContext) return null;
    // A team design system of THIS workspace that members can use (not a preset).
    const team = (designSystems ?? []).filter((system) =>
      system.source !== 'built-in'
      && system.source !== 'installed'
      && isWorkspaceDefaultDesignSystemCandidate(system, { ...workspaceContext, workspaceType: 'team' }));
    return team.length === 1 ? team[0]! : null;
  }, [designSystems, workspaceContext]);
  const offerDefault = Boolean(
    teamWorkspace
    && workspaceDefaultDesignSystem?.loaded
    && !workspaceDefaultDesignSystem.designSystemId
    && workspaceDefaultDesignSystem.canEdit
    && soleTeamDesignSystem
    && onSetWorkspaceDefaultDesignSystem,
  );

  const openProject = (projectId: string, conversationId?: string | null) => {
    acknowledgeProjectCompletion(projectId);
    void onOpenProject(projectId, conversationId ?? null);
  };

  return (
    <div className={styles.root} data-testid="workspace-home">
      <header className={styles.header}>
        <div className={styles.titleBlock}>
          <h1 className={styles.title}>{t('workspaceHome.title')}</h1>
          {workspaceName ? (
            <span className={styles.workspaceName} data-testid="workspace-home-workspace-name">
              {workspaceName}
            </span>
          ) : null}
        </div>
        <Button
          ref={newProjectRef}
          variant="primary"
          className={styles.newProject}
          aria-expanded={composerOpen}
          aria-controls="workspace-home-composer"
          data-testid="workspace-home-new-project"
          onClick={() => (composerOpen ? foldComposer() : onComposerOpenChange(true))}
        >
          <Icon name={composerOpen ? 'close' : 'plus'} size={14} />
          {composerOpen ? t('workspaceHome.closeComposer') : t('workspaceHome.newProject')}
        </Button>
      </header>

      <div
        id="workspace-home-composer"
        ref={composerRef}
        className={styles.composer}
        data-open={composerOpen ? 'true' : 'false'}
        data-testid="workspace-home-composer"
        // React 18 drops a boolean `inert`; an empty string renders the
        // attribute, which is what takes the folded composer out of the tab order.
        {...(composerOpen ? {} : { inert: '' as unknown as boolean })}
        aria-hidden={!composerOpen}
        onKeyDown={onComposerKeyDown}
      >
        <div className={styles.composerInner}>
          {/* Document-first: the first run of the new project writes the requirements document. */}
          <label className={styles.requirementsFirst} title={t('requirementsDoc.newProjectToggleHint')} data-testid="workspace-home-requirements-first">
            <input type="checkbox" checked={requirementsFirst} onChange={(event) => setHomeRequirementsFirst(event.target.checked)} />
            <span>{t('requirementsDoc.newProjectToggle')}</span>
            <span className={styles.requirementsFirstHint}>{t('requirementsDoc.newProjectToggleHint')}</span>
          </label>
          {composer}
          {suggestions.length > 0 ? (
            <div className={styles.suggestions} data-testid="workspace-home-suggestions">
              {suggestions.map((suggestion) => (
                <button
                  key={suggestion.id}
                  type="button"
                  className={styles.suggestion}
                  data-testid="workspace-home-suggestion"
                  data-kind={suggestion.kind}
                  onClick={() => openProject(suggestion.projectId, suggestion.conversationId)}
                >
                  <Icon name={suggestion.kind === 'answer' ? 'comment' : 'arrow-right'} size={12} />
                  {t(suggestion.kind === 'answer' ? 'workspaceHome.suggestAnswer' : 'workspaceHome.suggestContinue', {
                    name: suggestion.projectName,
                  })}
                </button>
              ))}
            </div>
          ) : null}
        </div>
      </div>

      {offerDefault && soleTeamDesignSystem ? (
        <div className={styles.banner} data-testid="workspace-home-default-ds-offer">
          <span>{t('workspaceHome.defaultDsOffer', { name: soleTeamDesignSystem.title })}</span>
          <Button
            size="sm"
            variant="secondary"
            disabled={defaultBusy}
            onClick={() => {
              setDefaultBusy(true);
              void Promise.resolve(onSetWorkspaceDefaultDesignSystem?.(soleTeamDesignSystem.id))
                .finally(() => setDefaultBusy(false));
            }}
          >
            {t('workspaceHome.defaultDsSet')}
          </Button>
        </div>
      ) : null}

      {activeFeed.failed ? (
        <div className={styles.banner} role="alert" data-testid="workspace-home-running-error">
          <span>{t('workspaceHome.runningFailed')}</span>
          <Button size="sm" variant="secondary" onClick={activeFeed.retry}>
            {t('workspaceHome.retry')}
          </Button>
        </div>
      ) : null}

      {activeFeed.runs.length > 0 ? (
        <section
          className={styles.section}
          aria-labelledby="workspace-home-running-title"
          data-testid="workspace-home-running"
        >
          <div className={styles.sectionHead}>
            <h2 id="workspace-home-running-title" className={styles.sectionTitle}>
              {t('workspaceHome.running')}
              <span className={styles.count}>{activeFeed.runs.length}</span>
            </h2>
          </div>
          <ul className={styles.list}>
            {activeFeed.runs.map((run) => (
              <li key={run.projectId}>
                <button
                  type="button"
                  className={styles.row}
                  data-testid="workspace-home-running-row"
                  data-project-id={run.projectId}
                  data-status={run.status}
                  data-mine={run.startedByMe ? 'true' : 'false'}
                  onClick={() => openProject(run.projectId, run.conversationId)}
                >
                  <span className={styles.glyph}>
                    <ProjectRunStatusIcon
                      status={run.status}
                      size={14}
                      label={t(runStatusLabelKey(run))}
                    />
                  </span>
                  <span className={styles.name}>
                    {run.projectName?.trim()
                      || projects.find((project) => project.id === run.projectId)?.name
                      || t('common.untitled')}
                  </span>
                  <span className={styles.meta}>
                    {runMetaLine(run, now, t).map((part, index) => (part ? (
                      <span
                        key={`${index}-${part}`}
                        className={run.status === 'awaiting_input' && index === 1 ? styles.awaiting : undefined}
                      >
                        {part}
                      </span>
                    ) : null))}
                  </span>
                  <Icon name="chevron-right" size={14} className={styles.chevron} />
                </button>
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      <section
        className={styles.section}
        aria-labelledby="workspace-home-projects-title"
        data-testid="workspace-home-projects"
      >
        <div className={styles.sectionHead}>
          <h2 id="workspace-home-projects-title" className={styles.sectionTitle}>
            {t(showScope ? SCOPE_TITLE_KEYS[scope] : 'workspaceHome.projects')}
          </h2>
          {catalogEmpty || projectsFailed ? null : (
            <div className={styles.controls}>
              {showScope ? (
                <div className={styles.scope} role="radiogroup" aria-label={t('workspaceHome.scopeLabel')}>
                  {SCOPES.map((value, index) => (
                    <button
                      key={value}
                      ref={(node) => {
                        scopeRefs.current[index] = node;
                      }}
                      type="button"
                      role="radio"
                      aria-checked={scope === value}
                      tabIndex={scope === value ? 0 : -1}
                      className={styles.scopeOption}
                      data-active={scope === value ? 'true' : 'false'}
                      data-testid={`workspace-home-scope-${value}`}
                      onClick={() => setScope(value)}
                      onKeyDown={(event) => onScopeKeyDown(event, index)}
                    >
                      {t(SCOPE_LABEL_KEYS[value])}
                    </button>
                  ))}
                </div>
              ) : null}
              <Input
                type="search"
                className={styles.search}
                value={query}
                placeholder={t('workspaceHome.searchPlaceholder')}
                aria-label={t('workspaceHome.searchPlaceholder')}
                data-testid="workspace-home-search"
                onChange={(event) => setQuery(event.target.value)}
              />
              <button
                type="button"
                className={styles.viewAll}
                data-testid="workspace-home-view-all"
                onClick={onViewAll}
              >
                {t('workspaceHome.viewAll')}
                <Icon name="chevron-right" size={12} />
              </button>
            </div>
          )}
        </div>

        {projectsFailed && projects.length === 0 ? (
          <div className={styles.banner} role="alert" data-testid="workspace-home-projects-error">
            <span>{t('workspaceHome.projectsFailed')}</span>
            {onRetryProjects ? (
              <Button size="sm" variant="secondary" onClick={onRetryProjects}>
                {t('workspaceHome.retry')}
              </Button>
            ) : null}
          </div>
        ) : projectsLoading && projects.length === 0 ? (
          <p className={styles.empty}>{t('common.loading')}</p>
        ) : catalogEmpty ? (
          <div className={styles.emptyState} data-testid="workspace-home-empty">
            <p className={styles.emptyTitle}>{t('workspaceHome.emptyTitle')}</p>
            <p className={styles.empty}>{t('workspaceHome.emptyBody')}</p>
          </div>
        ) : visibleProjects.length === 0 ? (
          <p className={styles.empty} data-testid="workspace-home-no-match">
            {query.trim() ? t('workspaceHome.noMatch') : t('workspaceHome.noneInScope')}
          </p>
        ) : (
          <ul className={styles.list}>
            {visibleProjects.map((project) => {
              const live = liveStatusById.get(project.id);
              const known = knownStatusById.get(project.id);
              const status = live ?? known;
              const relation = teamWorkspace ? workspaceProjectRelation(project) : null;
              const gitlab = gitLabBacking(project);
              const designSystemName = project.designSystemId
                ? designSystemNames.get(project.designSystemId) ?? null
                : null;
              return (
                <li key={project.id}>
                  <button
                    type="button"
                    className={styles.row}
                    data-testid="workspace-home-project-row"
                    data-project-id={project.id}
                    onClick={() => openProject(project.id)}
                  >
                    <span className={styles.glyph}>
                      {status && hasRunStatusGlyph(status) ? (
                        <ProjectRunStatusIcon
                          status={status}
                          size={14}
                          label={t(STATUS_LABEL_KEYS[status])}
                        />
                      ) : (
                        <ProjectFolderGlyph size={14} />
                      )}
                    </span>
                    <span className={styles.name}>{project.name?.trim() || t('common.untitled')}</span>
                    <span className={styles.meta}>
                      {relation ? (
                        <span
                          className={styles.tag}
                          data-relation={relation}
                          data-testid="workspace-home-relation"
                          title={t(relation === 'team' ? 'workspaceHome.tagTeamHint' : 'workspaceHome.tagDraftHint')}
                        >
                          {t(relation === 'team' ? 'workspaceHome.tagTeam' : 'workspaceHome.tagDraft')}
                        </span>
                      ) : null}
                      {gitlab ? (
                        <span
                          className={styles.gitlab}
                          data-testid="workspace-home-gitlab"
                          title={t('workspaceHome.gitlabHint', { path: gitlab })}
                          aria-label={t('workspaceHome.gitlabHint', { path: gitlab })}
                        >
                          <RemixIcon name="git-branch-line" size={12} />
                        </span>
                      ) : null}
                      {designSystemName ? <span>{designSystemName}</span> : null}
                      <span>{relativeTimeLong(project.updatedAt, t)}</span>
                    </span>
                    {!live && known && hasCompletionNotice(known) ? (
                      <ProjectCompletionDot
                        className={styles.unread ?? ''}
                        label={t(STATUS_LABEL_KEYS[known])}
                        testId="workspace-home-unread"
                      />
                    ) : (
                      <Icon name="chevron-right" size={14} className={styles.chevron} />
                    )}
                  </button>
                </li>
              );
            })}
          </ul>
        )}
        {filteredProjects.length > WORKSPACE_HOME_PROJECT_LIMIT ? (
          <button type="button" className={styles.more} onClick={onViewAll}>
            {t('workspaceHome.showAllCount', { n: filteredProjects.length })}
          </button>
        ) : null}
      </section>
    </div>
  );
}

const SCOPE_LABEL_KEYS = {
  all: 'workspaceHome.scopeAll',
  team: 'workspaceHome.scopeTeam',
  drafts: 'workspaceHome.scopeDrafts',
} as const satisfies Record<WorkspaceHomeScope, keyof Dict>;

const SCOPE_TITLE_KEYS = {
  all: 'workspaceHome.allProjects',
  team: 'workspaceHome.teamProjects',
  drafts: 'workspaceHome.myDrafts',
} as const satisfies Record<WorkspaceHomeScope, keyof Dict>;

/** See {@link WorkspaceProjectRelation}. Reads only the project's own binding. */
export function workspaceProjectRelation(project: Project): WorkspaceProjectRelation {
  // The binding decides who sees the project, so it decides the tag: a
  // creator-only binding is a draft even when its repository sits in the
  // group (it can be reached by a move back to 仅自己 or by connecting a
  // personal draft to a group repo before the binding follows). Only a
  // binding we were not told falls back to where the repository lives.
  if (project.workspaceVisibility === 'personal') return 'draft';
  if (project.workspaceVisibility === 'team') return 'team';
  return project.metadata?.gitlab?.namespaceKind === 'group' ? 'team' : 'draft';
}

/**
 * The rail's 最近项目 for this workspace: the same catalogue, minus anything
 * home would not list here (see {@link projectBelongsToWorkspaceView}).
 */
export function railRecentProjectsForWorkspace(
  projects: readonly Project[],
  workspace: { workspaceId: string; workspaceType: string } | null,
): Project[] {
  return projects.filter((project) => projectBelongsToWorkspaceView(project, workspace));
}

/** `<namespace>/<repo>` when the project is backed by a GitLab repository. */
export function gitLabBacking(project: Project): string | null {
  const gitlab = project.metadata?.gitlab;
  if (!gitlab || gitlab.provider !== 'gitlab') return null;
  return gitlab.pathWithNamespace || null;
}

/**
 * Whether a project is listed in this workspace: bound to it, or — only in a
 * personal workspace — bound to none (an unbound project belongs to its
 * owner's personal workspace, which adopts it on the next list read).
 */
export function projectBelongsToWorkspaceView(
  project: Project,
  workspace: { workspaceId: string; workspaceType: string } | null,
): boolean {
  if (!workspace) return true;
  const bound = project.workspaceId?.trim() || null;
  return bound ? bound === workspace.workspaceId : workspace.workspaceType !== 'team';
}

/**
 * The overview's project list: only projects bound to THIS workspace (a draft
 * saved to another workspace never shows here; one with no binding at all
 * belongs to the personal workspace), name search, the scope, most recently
 * updated first. Pure so the order and the filters are testable.
 */
export function filterWorkspaceHomeProjects(
  projects: readonly Project[],
  options: {
    query: string;
    scope: WorkspaceHomeScope;
    workspaceId?: string | null;
    teamWorkspace?: boolean;
  },
): Project[] {
  const needle = options.query.trim().toLocaleLowerCase();
  return projects
    .filter((project) => {
      if (
        options.workspaceId
        && !projectBelongsToWorkspaceView(project, {
          workspaceId: options.workspaceId,
          workspaceType: options.teamWorkspace ? 'team' : 'personal',
        })
      ) {
        return false;
      }
      if (needle && !(project.name ?? '').toLocaleLowerCase().includes(needle)) return false;
      if (options.scope === 'all' || !options.teamWorkspace) return true;
      const relation = workspaceProjectRelation(project);
      return options.scope === 'team' ? relation === 'team' : relation === 'draft';
    })
    .sort((a, b) => b.updatedAt - a.updatedAt);
}

function runStatusLabelKey(run: ActiveProjectRun): keyof Dict {
  return run.status === 'awaiting_input' ? 'workspaceHome.awaitingYou' : STATUS_LABEL_KEYS[run.status];
}

/** "我 · 生成中 · 3 分钟" — who, what, for how long (empty parts are skipped). */
export function runMetaLine(run: ActiveProjectRun, now: number, t: TranslateFn): string[] {
  const who = run.startedByMe
    ? t('workspaceHome.you')
    : run.startedBy?.displayName?.trim() || run.startedBy?.username?.trim() || '';
  return [
    who,
    t(runStatusLabelKey(run)),
    run.status === 'awaiting_input'
      ? relativeTimeLong(run.startedAt, t)
      : elapsedLabel(now - run.startedAt, t),
  ];
}

function elapsedLabel(ms: number, t: TranslateFn): string {
  const minutes = Math.floor(Math.max(0, ms) / 60_000);
  if (minutes < 1) return t('workspaceHome.elapsedJustStarted');
  if (minutes < 60) return t('workspaceHome.elapsedMinutes', { n: minutes });
  return t('workspaceHome.elapsedHours', { n: Math.floor(minutes / 60) });
}

/** Re-render every 30 s while on screen, so "3 分钟" keeps counting. */
function useMinuteClock(enabled: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!enabled) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => window.clearInterval(timer);
  }, [enabled]);
  return now;
}

/** This workspace's projects, unsorted-safe (see filterWorkspaceHomeProjects). */
function filteredWorkspaceProjects(
  projects: readonly Project[],
  workspaceId: string | null,
  teamWorkspace: boolean,
): Project[] {
  return filterWorkspaceHomeProjects(projects, { query: '', scope: 'all', workspaceId, teamWorkspace });
}

export interface WorkspaceComposerSuggestion {
  id: string;
  /** `answer`: my question waiting in a project; `continue`: my latest project. */
  kind: 'answer' | 'continue';
  projectId: string;
  projectName: string;
  conversationId: string | null;
}

/**
 * Suggestions under the home composer, built only from what the workspace
 * really holds — never invented prompt text:
 * 1. a question a run of mine asked and I have not answered (the active feed);
 * 2. the project I touched most recently here (the catalogue already loaded).
 * Nothing real → no suggestions at all. At most three; each opens a project.
 */
export function workspaceComposerSuggestions(input: {
  projects: readonly Project[];
  activeRuns: readonly ActiveProjectRun[];
  /** Project ids THIS user opened, newest first (`state/my-recent-projects`). */
  myRecentProjectIds?: readonly string[];
}): WorkspaceComposerSuggestion[] {
  const out: WorkspaceComposerSuggestion[] = [];
  const nameOf = (projectId: string, fallback: string | null) =>
    fallback?.trim() || input.projects.find((project) => project.id === projectId)?.name?.trim() || '';
  for (const run of input.activeRuns) {
    if (run.status !== 'awaiting_input' || !run.startedByMe) continue;
    const name = nameOf(run.projectId, run.projectName);
    if (!name) continue;
    out.push({ id: `answer-${run.projectId}`, kind: 'answer', projectId: run.projectId, projectName: name, conversationId: run.conversationId });
    if (out.length >= 2) break;
  }
  // Only work in flight makes a project busy; someone's unanswered question
  // in it does not hide it from 继续.
  const busy = new Set(
    input.activeRuns
      .filter((run) => run.status === 'running' || run.status === 'queued')
      .map((run) => run.projectId),
  );
  // 继续 names what I opened last here — a teammate's edit does not count.
  // A project I have no record of opening is never suggested.
  const byId = new Map(input.projects.map((project) => [project.id, project]));
  const latest = (input.myRecentProjectIds ?? [])
    .map((id) => byId.get(id))
    .find((project): project is Project =>
      Boolean(project && !busy.has(project.id) && project.name?.trim()));
  if (latest) {
    out.push({ id: `continue-${latest.id}`, kind: 'continue', projectId: latest.id, projectName: latest.name.trim(), conversationId: null });
  }
  return out.slice(0, 3);
}
