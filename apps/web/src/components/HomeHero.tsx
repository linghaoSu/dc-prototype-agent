// Lovart-style centered hero for the entry Home view.
//
// The prompt textarea is the canonical creation surface: the user
// either types freely or selects a type below to reveal matching
// starters, then presses Run / Enter to spawn a project. The hero is
// kept dependency-free (no plugin list / project list) so it can be
// composed with the recent-projects strip and plugins section
// without owning their data lifecycles.

import {
  forwardRef,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
} from 'react';
import { createPortal } from 'react-dom';
import type {
  CSSProperties,
  DragEvent as ReactDragEvent,
  PointerEvent as ReactPointerEvent,
  ReactNode,
  RefObject,
} from 'react';
import type {
  ChatSessionMode,
  DesignSystemSummary,
  InputFieldSpec,
  InstalledPluginRecord,
  WorkspaceCollabContext,
  WorkspaceContextItem,
} from '@open-design/contracts';
import { DesignSystemPicker } from './DesignSystemPicker';
import type { SkillSummary } from '../types';
import { Icon, type IconName } from './Icon';
import {
  FileTypeIcon,
  fileTypePreviewKind,
  previewFallbackIcon,
  resolveFileTypeIcon,
} from './FileTypeIcon';
import { useAnalytics } from '../analytics/provider';
import {
  trackContextLinkResult,
  trackFigmaHelpModalSurfaceView,
  trackHomeChatComposerClick,
  trackProjectReferenceModalSurfaceView,
} from '../analytics/events';
import {
  chipsForGroup,
  HOME_APPLY_TEMPLATE_EVENT,
  orderedCreateChips,
  type ChipGroup,
  type HomeHeroChip,
} from './home-hero/chips';
import { homeHeroChipLabel } from './home-hero/chip-labels';
import { ScenarioArt } from './home-hero/ScenarioArt';
import { useEdgeAutoScroll, EdgeScrollZones } from './home-hero/EdgeAutoScroll';
import {
  inlineMentionToken,
  type InlineMentionEntity,
} from '../utils/inlineMentions';
import { useI18n, useT } from '../i18n';
import { localizePluginDescription, localizePluginTitle } from './plugins-home/localization';
import type { Locale } from '../i18n/types';
import {
  localizeSkillDescription,
  localizeSkillName,
} from '../i18n/content';
import { readHomeGuideStage, writeHomeGuideStage } from './home-hero/firstRunGuide';
import { notifyCompletionFeedbackGesture } from '../utils/notifications';
import { ComposerPlusMenu, PLUS_SUBMENU_RESOURCE_KIND } from './ComposerPlusMenu';
import { ContextChipHoverCard } from './ContextChipHoverCard';
import { workspaceContextDetailLine, workspaceContextKindLabel } from './workspace-context';
import { FigmaHelpModal } from './FigmaHelpModal';
import { TemplatePicker } from './home-hero/TemplatePicker';
import { LibraryPicker } from './LibraryPicker';
import { assetTitle } from './LibraryAssetMeta';
import { libraryAssetRawUrl } from '../providers/registry';
import type { LibraryAsset } from '@open-design/contracts';
import { WorkingDirPicker } from './WorkingDirPicker';
import {
  ProjectReferenceModal,
  type ProjectReferenceSelection,
} from './ProjectReferenceModal';
import {
  LexicalComposerInput,
  type LexicalComposerInputHandle,
  type CaretRect,
} from './composer/LexicalComposerInput';
import { CaretFloatingLayer } from './composer/CaretFloatingLayer';

export interface HomeHeroSubmitHandler {
  (): void;
}

// The homepage prompt input now shares the project composer's Lexical
// editor, so the forwarded handle is a small focus surface rather than a
// raw <textarea>. HomeView drives `focusEnd()` after seeding a prompt
// example / picking a plugin.
export interface HomeHeroHandle {
  focus(): void;
  focusEnd(): void;
  // Flash the send button twice — fired after a plugin Use action or an
  // example-prompt card seeds the composer, to pull the eye to the next step.
  pulseSend(): void;
}

interface Props {
  workspaceContext?: WorkspaceCollabContext | null;
  active?: boolean;
  // Arms the first-run guidance trail (prototype chip → first preset
  // card sheen). Tri-state: true = brand-new user (no projects), false =
  // existing user, undefined = projects still loading — the guide neither
  // arms nor completes until the answer is known.
  firstRunGuide?: boolean;
  prompt: string;
  onPromptChange: (value: string) => void;
  onSubmit: HomeHeroSubmitHandler;
  // Send pressed on an EMPTY composer while the placeholder carousel is
  // showing: the host seeds the prompt with `scenario.text`, binds the
  // scenario's template, and creates the project -- one-click "just start".
  // Wiring for the dormant `ComposerModePicker` (see the composer footer
  // below). Nothing in HomeHero reads these while the picker is off screen —
  // the host keeps its own `sessionMode` state, which now stays on the app
  // default. They are kept declared so the HomeView call site (and the restore
  // path) stays intact.
  sessionMode?: ChatSessionMode;
  onSessionModeChange?: (mode: ChatSessionMode) => void;
  activePluginTitle: string | null;
  // True when the active plugin chip shows a user-picked plugin (Community card
  // or example-prompt preset) rather than a task-type chip's default plugin —
  // an explicit pick owns its own clear (×) button even when a task chip is set.
  activePluginIsExplicit?: boolean;
  activePluginRecord?: InstalledPluginRecord | null;
  activeChipId: string | null;
  // Prototype's selected second-level scene is owned by HomeView so action
  // metadata and persistence stay aligned with the visible filter selection.
  activePrototypeSubtypeId?: string | null;
  onClearActivePlugin: () => void;
  onClearActiveChip?: () => void;
  activeSkillId?: string | null;
  activeSkillTitle?: string | null;
  activeSkillRecord?: SkillSummary | null;
  onClearActiveSkill?: () => void;
  selectedPluginContexts?: InstalledPluginRecord[];
  // Context-only selections (staged through the plain `Use` action, no inline
  // @mention pill). These have no in-prompt representation, so the active row
  // renders a removable chip for each — otherwise a kept-in-payload context
  // would be invisible and unremovable (silent context drift).
  contextOnlyPlugins?: InstalledPluginRecord[];
  contextWorkspaceItems?: WorkspaceContextItem[];
  onRemovePluginContext?: (pluginId: string) => void;
  onAddWorkspaceContext?: (item: WorkspaceContextItem) => void;
  onRemoveWorkspaceContext?: (id: string) => void;
  onAddPlugin?: () => void;
  onOpenPluginDetails?: (record: InstalledPluginRecord) => void;
  onOpenSkillDetails?: (skill: SkillSummary) => void;
  pluginInputFields?: InputFieldSpec[];
  pluginInputValues?: Record<string, unknown>;
  pluginInputTemplate?: string | null;
  onPluginInputValuesChange?: (values: Record<string, unknown>) => void;
  inlineEditableInputNames?: string[];
  footerInputNames?: string[];
  designSystems?: DesignSystemSummary[];
  // Persistent design-system selection, surfaced as a borderless picker in the
  // row below the composer (next to the working-directory picker) so it is
  // available for every product kind. `null` = "No design system".
  selectedDesignSystemId?: string | null;
  onDesignSystemChange?: (id: string | null) => void;
  stagedFiles?: File[];
  onAddFiles?: (files: File[]) => void;
  onRemoveFile?: (index: number) => void;
  /** Opens the "Import from Figma" dialog; omit to hide the menu entry. */
  onImportFigma?: () => void;
  pluginOptions: InstalledPluginRecord[];
  pluginsLoading: boolean;
  skillOptions?: SkillSummary[];
  skillsLoading?: boolean;
  pendingPluginId: string | null;
  pendingChipId: string | null;
  // True while Home is still choosing the composer's initial task type (first
  // visit default, restored draft, or host handoff). The task-type picker stays
  // disabled until then, so the commit that enables it already names the type.
  typeSelectionPending?: boolean;
  submitDisabled?: boolean;
  // True while the submitted run is being handed to project creation. This is
  // a logical single-flight guard only: the optimistic route owns progress, so
  // the Home arrow must stay visually stable until that route unmounts it.
  submitting?: boolean;
  onPickPlugin: (record: InstalledPluginRecord, nextPrompt: string | null) => void;
  onPickSkill?: (skill: SkillSummary, nextPrompt: string | null) => void;
  onPickChip: (chip: HomeHeroChip) => void;
  contextItemCount: number;
  error: string | null;
  showActivePluginChip?: boolean;
  workingDir?: string | null;
  recentDirs?: string[];
  onPickWorkingDir?: () => Promise<string | null> | string | null | void;
  /**
   * "Save to: <where>" (Home only): rendered in the composer row after the
   * creation type, so where the project lives is visible before Run.
   */
  destinationPicker?: ReactNode;
  /** Optional name for the new project (Home only), before "Save to". */
  projectNameField?: ReactNode;
  /**
   * The working-directory row is for a local (Only me) project. A team
   * destination hides its trigger unless something already occupies it.
   */
  workingDirVisible?: boolean;
  onPickLocalCodeDir?: () => Promise<string | null> | string | null | void;
  onSelectRecentWorkingDir?: (dir: string) => void;
  onClearWorkingDir?: () => void;
  // "…or start a blank project" — creates an empty project directly (no dialog,
  // no design system / template / prompt) and enters it. Omit to hide the link.
  onStartBlankProject?: () => void;
  executionSwitcher?: ReactNode;
  /**
   * `page` is Home's own full column — headline, composer, type row, examples.
   * `dock` is the composer ALONE, for surfaces that want Home's input without
   * Home's page (the community view's bottom bar). Everything the composer
   * itself does — @mentions, staged files, the working-directory row, submit —
   * is identical between the two; only the page furniture around it differs.
   */
  variant?: 'page' | 'dock';
  /**
   * Dock only: bump this to fold the bar back to its collapsed default. The
   * community view raises it on every tab change (per product: tab 之间的切换
   * 的时候这个输入框默认是收起来的) — the gallery under the bar has become a
   * different gallery, so the bar goes back to its resting state instead of
   * staying open over content the user has not looked at yet. A counter rather
   * than a boolean: two folds in a row are two distinct events, and a flag
   * would need clearing to fire twice.
   */
  collapseSignal?: number;
}

type HomeMentionTab = 'all' | 'files' | 'plugins' | 'skills';

// In the combined "All" overview, every surface is capped to a handful of top
// matches so no single section floods the picker. The dedicated "Design files"
// tab is exempt: staged files are the user's own finite content, so that tab
// lists every match (the results panel scrolls) and its count reflects the true
// total rather than the truncated preview.
const HOME_MENTION_ALL_TAB_PREVIEW = 6;

// The template chip leads the prompt's first line and shares it with the text,
// so a long template name would eat the line before the prompt starts. Cut it
// to a fixed count of characters (not a width) so every name yields the same
// short lead, and let the chip's `title` carry the full one. Counted in code
// points, so an emoji or a surrogate pair spends one slot, not two.
const LEAD_CHIP_TITLE_MAX_CHARS = 8;
function leadChipTitle(title: string): string {
  const chars = Array.from(title);
  if (chars.length <= LEAD_CHIP_TITLE_MAX_CHARS) return title;
  return `${chars.slice(0, LEAD_CHIP_TITLE_MAX_CHARS).join('').trimEnd()}…`;
}

interface HomeMentionOption {
  id: string;
  icon: IconName;
  title: string;
  description: string;
  meta: string;
  pluginRecord?: InstalledPluginRecord;
  disabled?: boolean;
  onPick: () => void;
}

interface HomeMentionSection {
  id: Exclude<HomeMentionTab, 'all'>;
  label: string;
  options: HomeMentionOption[];
}

const EMPTY_PLUGIN_CONTEXTS: InstalledPluginRecord[] = [];
const EMPTY_INPUT_FIELDS: InputFieldSpec[] = [];
const EMPTY_PLUGIN_INPUT_VALUES: Record<string, unknown> = {};
const EMPTY_INPUT_NAMES: string[] = [];
const EMPTY_DESIGN_SYSTEMS: DesignSystemSummary[] = [];
const EMPTY_STAGED_FILES: File[] = [];
const EMPTY_SKILLS: SkillSummary[] = [];
const EMPTY_WORKSPACE_ITEMS: WorkspaceContextItem[] = [];

export const HomeHero = forwardRef<HomeHeroHandle, Props>(function HomeHero(
  {
    workspaceContext = null,
    active = true,
    prompt,
    onPromptChange,
    onSubmit,
    firstRunGuide,
    activePluginTitle,
    activePluginIsExplicit = false,
    activePluginRecord = null,
    activeSkillId = null,
    activeSkillTitle = null,
    activeSkillRecord = null,
    activeChipId,
    onClearActivePlugin,
    onClearActiveChip = onClearActivePlugin,
    onClearActiveSkill = () => undefined,
    selectedPluginContexts = EMPTY_PLUGIN_CONTEXTS,
    contextOnlyPlugins = EMPTY_PLUGIN_CONTEXTS,
    contextWorkspaceItems = EMPTY_WORKSPACE_ITEMS,
    onRemovePluginContext = () => undefined,
    onAddWorkspaceContext = () => undefined,
    onRemoveWorkspaceContext = () => undefined,
    onAddPlugin,
    onOpenPluginDetails = () => undefined,
    onOpenSkillDetails = () => undefined,
    pluginInputFields = EMPTY_INPUT_FIELDS,
    pluginInputValues = EMPTY_PLUGIN_INPUT_VALUES,
    onPluginInputValuesChange = () => undefined,
    footerInputNames = EMPTY_INPUT_NAMES,
    designSystems = EMPTY_DESIGN_SYSTEMS,
    selectedDesignSystemId = null,
    onDesignSystemChange,
    stagedFiles = EMPTY_STAGED_FILES,
    onAddFiles = () => undefined,
    onImportFigma,
    onRemoveFile = () => undefined,
    pluginOptions,
    pluginsLoading,
    skillOptions = EMPTY_SKILLS,
    skillsLoading = false,
    pendingPluginId,
    pendingChipId,
    typeSelectionPending = false,
    submitDisabled = false,
    submitting = false,
    onPickPlugin,
    onPickSkill = () => undefined,
    onPickChip,
    activePrototypeSubtypeId,
    contextItemCount,
    error,
    showActivePluginChip = true,
    workingDir = null,
    recentDirs = [],
    onPickWorkingDir,
    destinationPicker = null,
    projectNameField = null,
    workingDirVisible = true,
    onPickLocalCodeDir,
    onSelectRecentWorkingDir,
    onClearWorkingDir,
    onStartBlankProject,
    executionSwitcher,
    variant = 'page',
    collapseSignal,
  },
  ref,
) {
  const { locale, t } = useI18n();
  const analytics = useAnalytics();
  // Docked = the composer without Home's page around it. Read in the render
  // below to drop the furniture (headline, type row, example grid) rather than
  // to change how the composer itself behaves.
  const isDock = variant === 'dock';
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [mentionTab, setMentionTab] = useState<HomeMentionTab>('all');
  const [hoveredPlugin, setHoveredPlugin] = useState<InstalledPluginRecord | null>(null);
  const [dragActive, setDragActive] = useState(false);
  // Border beam on the prompt card (styles/home/composer-beam.css). Mirrors
  // border-beam's own active/fading contract so blur fades the light out over
  // 0.5s instead of cutting it; `fading` clears when that keyframe ends.
  const [beamPhase, setBeamPhase] = useState<'idle' | 'active' | 'fading'>('idle');
  /* Does the composer card hold focus? Drives the docked bar's unfold (below).
     Its own state rather than a read of `beamPhase`: that one is an ANIMATION
     lifecycle (active -> fading -> idle) and lingers through the fade-out, so
     the bar would stay open for half a second after the caret left. */
  const [composerFocused, setComposerFocused] = useState(false);
  /* Docked only: the HOST folded the bar back down. Two things raise it —
     scrolling the page (per product: 滑动这个页面就会收起来，点击后展开) and the
     community view switching tabs (`collapseSignal` below). Its own flag rather
     than blurring the editor — a blur would take the caret with it, so anyone
     who scrolls mid-thought would have to click back in to keep typing. Cleared
     by a focus on the card, or by a pointer landing anywhere on the bar (see
     the composer card's `onPointerDownCapture`): the caret is often still in
     the field when the user clicks back, and then no focus event fires. */
  const [forcedCollapsed, setForcedCollapsed] = useState(false);
  const beamRef = useRef<HTMLDivElement | null>(null);
  const [libraryPickerOpen, setLibraryPickerOpen] = useState(false);
  const [projectReferenceOpen, setProjectReferenceOpen] = useState(false);
  const [figmaHelpOpen, setFigmaHelpOpen] = useState(false);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const homeHeroRef = useRef<HTMLElement | null>(null);
  // Two-flash attention pulse on the send button; armed via the
  // imperative `pulseSend()` handle, cleared when the animation ends.
  const [sendAttention, setSendAttention] = useState(false);
  // First-run guidance trail (see home-hero/firstRunGuide.ts): which rail
  // chip is pulsing, and whether the first example-prompt card is pulsing.
  const [guidePulseChipId, setGuidePulseChipId] = useState<string | null>(null);
  const [previewHomeFileKey, setPreviewHomeFileKey] = useState<string | null>(null);
  const [stagedFilePreviewUrls, setStagedFilePreviewUrls] = useState<Map<string, string>>(() => new Map());
  // Lexical-driven @-trigger state (replaces the old end-anchored
  // getContextMention regex) + the caret box the popover anchors to.
  const [mentionTrigger, setMentionTrigger] = useState<{ query: string } | null>(null);
  const [caretRect, setCaretRect] = useState<CaretRect | null>(null);
  // The scenario the placeholder carousel is currently showing. A Send on an
  // empty composer submits THIS scenario's text + template (see handleSend).
  // The beam's light rides `offset-path`, and a `path()` cannot be written in
  // terms of the element's own size — border-beam measures the box in JS for
  // exactly this reason. A ResizeObserver (rather than the original's window
  // resize listener) also catches the card growing as the prompt wraps.
  useEffect(() => {
    const node = beamRef.current;
    if (!node) return;
    const syncPath = () => {
      node.style.setProperty(
        '--beam-path',
        `path("M 0 0 H ${node.offsetWidth} V ${node.offsetHeight} H 0 V 0")`,
      );
    };
    syncPath();
    // jsdom has no ResizeObserver; the one sync above is the whole answer in a
    // test render, where nothing resizes. Guarded the same way the row-measure
    // observer further down already is — unguarded, this throws out of a
    // passive effect and takes the whole HomeHero render with it.
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(syncPath);
    observer.observe(node);
    return () => observer.disconnect();
  }, [beamPhase]);
  const editorRef = useRef<LexicalComposerInputHandle | null>(null);
  const promptEditorRef = useRef<HTMLDivElement | null>(null);
  // A single-line chip row leads the prompt's FIRST line and every wrapped line
  // returns to the chip's own left edge. A float cannot do that — its band is
  // as tall as the chip (~28px), so it would push the second line right as well
  // — so the row is taken out of flow and the first line is indented past it.
  // These publish the measurements that indent needs (see the effect below).
  const chipRowRef = useRef<HTMLDivElement | null>(null);
  const promptFlowRef = useRef<HTMLDivElement | null>(null);
  const mentionPickerRef = useRef<HTMLDivElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const shortcutsMenuRef = useRef<HTMLDivElement>(null);
  const canSubmit =
    (prompt.trim().length > 0 || stagedFiles.length > 0) && !submitDisabled && !submitting;
  const previewHomeFile = useMemo(() => {
    if (!previewHomeFileKey) return null;
    return stagedFiles.find((file, index) => homeFileKey(file, index) === previewHomeFileKey) ?? null;
  }, [previewHomeFileKey, stagedFiles]);
  const previewHomeFileUrl = previewHomeFileKey ? stagedFilePreviewUrls.get(previewHomeFileKey) ?? null : null;
  const placeholder = activePluginTitle || activeSkillTitle
    ? t('homeHero.placeholderActive')
    : t('homeHero.placeholder');
  const mentionActive = Boolean(mentionTrigger);
  const mentionQuery = mentionTrigger?.query ?? '';
  // No rotating example prompts: Home suggests only what the workspace really
  // holds (WorkspaceHome's suggestion row), and the field shows one neutral
  // placeholder.
  useEffect(() => {
    if (!isDock) return undefined;
    const onScroll = () => setForcedCollapsed(true);
    // Bind the SCROLLING ELEMENT itself. The entry page scrolls inside
    // `.entry-main--scroll`, not the window, and an element's scroll event does
    // not bubble — `window` never hears it. A capture-phase listener on
    // `document` does not either: measured on this page, it took 0 hits while
    // the pane's scrollTop moved. `.entry-main--scroll` is the same handle
    // HomeView and InlineModelSwitcher already reach for; window stays bound
    // for any host where the page itself is the scroller.
    const pane =
      homeHeroRef.current?.closest('.entry-main--scroll')
      ?? document.querySelector('.entry-main--scroll');
    pane?.addEventListener('scroll', onScroll, { passive: true });
    window.addEventListener('scroll', onScroll, { passive: true });
    return () => {
      pane?.removeEventListener('scroll', onScroll);
      window.removeEventListener('scroll', onScroll);
    };
  }, [isDock]);

  /* The host's other fold: the community view raises `collapseSignal` on every
     tab change, and the bar returns to its collapsed default (per product: tab
     之间的切换的时候这个输入框默认是收起来的). Folding rather than clearing —
     whatever the user has already put in the field survives in the one-line
     pill, exactly as it does after a scroll. Runs on mount too: the bar's
     resting state IS collapsed, so the first pass changes nothing. */
  useEffect(() => {
    if (!isDock) return;
    setForcedCollapsed(true);
  }, [collapseSignal, isDock]);

  // The composer holds nothing the user put there (no text, file, explicit
  // plugin/skill or open @mention). The docked bar folds on it.
  const carouselActive =
    active &&
    !submitting &&
    !submitDisabled &&
    prompt.trim().length === 0 &&
    stagedFiles.length === 0 &&
    !activeSkillTitle &&
    !activePluginIsExplicit &&
    !mentionActive;
  const sendEnabled = canSubmit;
  function handleSend() {
    if (submitting || submitDisabled) return;
    if (canSubmit) {
      notifyCompletionFeedbackGesture();
      onSubmit();
      return;
    }
  }
  const fileMatches = useMemo(
    () =>
      mentionActive
        ? stagedFiles
            .map((file, index) => ({ file, index }))
            .filter(({ file }) => fileMatchesQuery(file, mentionQuery))
        : [],
    [mentionActive, mentionQuery, stagedFiles],
  );
  const pluginMatches = useMemo(
    () =>
      mentionActive
        ? pluginOptions.filter((plugin) => pluginMatchesQuery(plugin, mentionQuery, locale))
        : [],
    [locale, mentionActive, mentionQuery, pluginOptions],
  );
  const skillMatches = useMemo(
    () =>
      mentionActive
        ? skillOptions.filter((skill) => skillMatchesQuery(skill, mentionQuery, locale))
        : [],
    [locale, mentionActive, mentionQuery, skillOptions],
  );
  const pickerOpen = active && mentionActive;
  const tabs: Array<{ id: HomeMentionTab; label: string; count: number }> = [
    // The All overview previews at most HOME_MENTION_ALL_TAB_PREVIEW files, so
    // its badge counts the previewed slice — not the full staged total — to keep
    // the count aligned with what that tab actually renders. The dedicated files
    // tab below lists every match and reports the true total.
    { id: 'all', label: t('common.all'), count: Math.min(fileMatches.length, HOME_MENTION_ALL_TAB_PREVIEW) + pluginMatches.length + skillMatches.length },
    { id: 'files', label: t('chat.mentionTabFiles'), count: fileMatches.length },
    { id: 'plugins', label: t('entry.navPlugins'), count: pluginMatches.length },
    { id: 'skills', label: t('homeHero.skills'), count: skillMatches.length },
  ];
  const showFiles = mentionTab === 'all' || mentionTab === 'files';
  const showPlugins = mentionTab === 'all' || mentionTab === 'plugins';
  const showSkills = mentionTab === 'all' || mentionTab === 'skills';
  const visibleSections: HomeMentionSection[] = [
    showFiles
      ? {
          id: 'files',
          label: t('chat.mentionSectionFiles'),
          options: (mentionTab === 'files' ? fileMatches : fileMatches.slice(0, HOME_MENTION_ALL_TAB_PREVIEW)).map(({ file, index }) => ({
            id: `file-${index}-${file.name}`,
            icon: isImageFile(file) ? 'image' : 'file',
            title: file.name,
            description: file.type || t('chat.mentionTabFiles'),
            meta: formatFileSize(file.size),
            onPick: () => pickFile(file),
          })),
        }
      : null,
    showPlugins
      ? {
          id: 'plugins',
          label: t('entry.navPlugins'),
          options: pluginMatches.map((plugin) => ({
            id: `plugin-${plugin.id}`,
            icon: 'sparkles',
            title: localizePluginTitle(locale, plugin),
            description: localizePluginDescription(locale, plugin) || plugin.id,
            meta: pendingPluginId === plugin.id ? t('homeHero.applying') : getPluginSourceLabel(plugin),
            pluginRecord: plugin,
            disabled: pendingPluginId !== null,
            onPick: () => pickPlugin(plugin),
          })),
        }
      : null,
    showSkills
      ? {
          id: 'skills',
          label: t('homeHero.skills'),
          options: skillMatches.map((skill) => ({
            id: `skill-${skill.id}`,
            icon: skill.id === activeSkillId ? 'check' : 'file',
            title: localizeSkillName(locale, skill),
            description: localizeSkillDescription(locale, skill) || skill.id,
            meta: skill.id === activeSkillId ? t('common.active') : skill.mode,
            onPick: () => pickSkill(skill),
          })),
        }
      : null,
  ].filter((section): section is HomeMentionSection => Boolean(section?.options.length));
  const visiblePickerOptions = visibleSections.flatMap((section) => section.options);
  const visibleLoading =
    (mentionTab === 'all' && (pluginsLoading || skillsLoading)) ||
    (mentionTab === 'plugins' && pluginsLoading) ||
    (mentionTab === 'skills' && skillsLoading);
  const promptMentionEntities = useMemo(
    () =>
      buildHomeMentionEntities({
        activePluginRecord,
        activeSkillId,
        activeSkillTitle,
        pluginOptions,
        contextWorkspaceItems,
        selectedPluginContexts,
        stagedFiles,
        skillOptions,
      }),
    [
      activePluginRecord,
      activeSkillId,
      activeSkillTitle,
      pluginOptions,
      contextWorkspaceItems,
      selectedPluginContexts,
      stagedFiles,
      skillOptions,
    ],
  );
  const fieldByName = useMemo(
    () => new Map(pluginInputFields.map((field) => [field.name, field])),
    [pluginInputFields],
  );
  const footerInputNameSet = useMemo(
    () => new Set(footerInputNames),
    [footerInputNames],
  );
  const footerInputFields = useMemo(
    () => footerInputNames
      .map((name) => fieldByName.get(name))
      .filter((field): field is InputFieldSpec => Boolean(field)),
    [fieldByName, footerInputNames],
  );
  const activeCreateChip = useMemo(
    () => activeChipId
      ? chipsForGroup('create').find((chip) => chip.id === activeChipId) ?? null
      : null,
    [activeChipId],
  );
  // Footer Template picker options: the ordered create-scenario chips (pure
  // project-type templates — Slides / Prototype / Wireframe / Document / …).
  // Excludes action chips (Brand Kit / Figma) that navigate away instead of
  // seeding a template, so the dropdown matches the rail's template set.
  const templateChips = useMemo(
    () => orderedCreateChips().filter((chip) => chip.action.kind === 'apply-scenario'),
    [],
  );
  // A surface outside the hero (e.g. the workspace tabs-bar) can hand off a
  // template pick through this window event; apply the chip exactly as if it
  // was clicked here. Deliberately depless (re-subscribes each render) so the
  // listener always sees the current handlers without threading them through
  // refs.
  useEffect(() => {
    function onApplyTemplate(event: Event) {
      const chipId = (event as CustomEvent<{ chipId?: string }>).detail?.chipId;
      if (!chipId) return;
      const chip = templateChips.find((item) => item.id === chipId);
      if (chip) handlePickTaskChip(chip);
    }
    window.addEventListener(HOME_APPLY_TEMPLATE_EVENT, onApplyTemplate);
    return () => window.removeEventListener(HOME_APPLY_TEMPLATE_EVENT, onApplyTemplate);
  });
  // First-run guide, beat 1: pulse the Prototype chip for brand-new users only
  // when Home could not bind a default type. A successfully seeded default has
  // already completed that choice. There is no second beat any more: the
  // example cards it pointed at are gone from Home, so a picked type ends the
  // trail.
  // The settle delay lets the composer finish its entrance before the sheen.
  useEffect(() => {
    if (firstRunGuide !== true) return;
    if (readHomeGuideStage() !== 'chip') return;
    if (activeChipId) {
      writeHomeGuideStage('done');
      setGuidePulseChipId(null);
      return;
    }
    const arm = window.setTimeout(() => setGuidePulseChipId('prototype'), 900);
    const disarm = window.setTimeout(() => setGuidePulseChipId(null), 3600);
    return () => {
      window.clearTimeout(arm);
      window.clearTimeout(disarm);
    };
  }, [firstRunGuide, activeChipId]);

  // Users with existing projects never see the trail — complete ANY
  // unfinished stage silently. A chip pick during the loading window can
  // move the stage to 'card' before we know the user is not new, so 'chip'
  // alone is not enough to close off.
  useEffect(() => {
    if (firstRunGuide !== false) return;
    if (readHomeGuideStage() !== 'done') writeHomeGuideStage('done');
  }, [firstRunGuide]);

  const authoringLayoutActive =
    activeChipId === 'create-plugin' || pendingChipId === 'create-plugin';
  const promptMaxHeight = authoringLayoutActive
    ? HOME_HERO_AUTHORING_PROMPT_MAX_HEIGHT
    : HOME_HERO_PROMPT_MAX_HEIGHT;
  const inputCardStyle = {
    '--home-hero-prompt-max-height': `${promptMaxHeight}px`,
  } as CSSProperties;

  useEffect(() => {
    if (selectedIndex >= visiblePickerOptions.length) setSelectedIndex(0);
  }, [selectedIndex, visiblePickerOptions.length]);

  useEffect(() => {
    if (!pickerOpen) setHoveredPlugin(null);
  }, [pickerOpen]);

  useEffect(() => {
    if (!pickerOpen) return;
    const isInsideMentionSurface = (target: EventTarget | null) => {
      if (!(target instanceof Node)) return false;
      return (
        promptEditorRef.current?.contains(target) ||
        mentionPickerRef.current?.contains(target)
      );
    };
    const closePicker = () => {
      setMentionTrigger(null);
      setMentionTab('all');
    };
    const closeOnOutsidePointer = (event: PointerEvent) => {
      if (!isInsideMentionSurface(event.target)) closePicker();
    };
    const closeOnOutsideMouse = (event: MouseEvent) => {
      if (!isInsideMentionSurface(event.target)) closePicker();
    };
    const closeOnOutsideFocus = (event: FocusEvent) => {
      if (!isInsideMentionSurface(event.target)) closePicker();
    };
    document.addEventListener('pointerdown', closeOnOutsidePointer, true);
    document.addEventListener('mousedown', closeOnOutsideMouse, true);
    document.addEventListener('focusin', closeOnOutsideFocus);
    return () => {
      document.removeEventListener('pointerdown', closeOnOutsidePointer, true);
      document.removeEventListener('mousedown', closeOnOutsideMouse, true);
      document.removeEventListener('focusin', closeOnOutsideFocus);
    };
  }, [pickerOpen]);

  useEffect(() => {
    if (!shortcutsOpen) return;
    const closeOnPointer = (event: PointerEvent) => {
      const target = event.target;
      if (target instanceof Node && shortcutsMenuRef.current?.contains(target)) return;
      // The dropdown is portaled to <body>, so it's outside shortcutsMenuRef;
      // recognize it explicitly or a click on a menu item would close the menu
      // before the item's handler runs.
      if (target instanceof Element && target.closest('[data-shortcuts-panel]')) return;
      setShortcutsOpen(false);
    };
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setShortcutsOpen(false);
    };
    document.addEventListener('pointerdown', closeOnPointer);
    document.addEventListener('keydown', closeOnEscape);
    return () => {
      document.removeEventListener('pointerdown', closeOnPointer);
      document.removeEventListener('keydown', closeOnEscape);
    };
  }, [shortcutsOpen]);

  useEffect(() => {
    const urls = new Map<string, string>();
    if (typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function') {
      stagedFiles.forEach((file, index) => {
        // Rasters, vectors AND videos all lead with a thumbnail now (per
        // product: 视频类、图像类位图、矢量图 默认展示可打开预览), so each of
        // them needs an object URL to draw from.
        if (fileTypePreviewKind(file.name, file.type)) {
          urls.set(homeFileKey(file, index), URL.createObjectURL(file));
        }
      });
    }
    setStagedFilePreviewUrls(urls);
    return () => {
      if (typeof URL === 'undefined' || typeof URL.revokeObjectURL !== 'function') return;
      urls.forEach((url) => URL.revokeObjectURL(url));
    };
  }, [stagedFiles]);

  useEffect(() => {
    if (previewHomeFileKey && !previewHomeFile) setPreviewHomeFileKey(null);
  }, [previewHomeFileKey, previewHomeFile]);

  useEffect(() => {
    if (!previewHomeFileKey) return;
    function onKeyDown(event: KeyboardEvent) {
      if (event.key === 'Escape') setPreviewHomeFileKey(null);
    }
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [previewHomeFileKey]);

  // Shared by the imperative pulseSend() handle (plugin Use / preset picks
  // routed through HomeView) and the component-internal static
  // prompt-example path — every "composer just got seeded" flow shows the
  // same Send cue.
  function triggerSendAttention() {
    // Drop the class for a frame so a pulse requested mid-animation
    // restarts instead of being swallowed.
    setSendAttention(false);
    requestAnimationFrame(() => setSendAttention(true));
  }

  useImperativeHandle(
    ref,
    (): HomeHeroHandle => ({
      focus() {
        editorRef.current?.focus();
      },
      focusEnd() {
        editorRef.current?.focus();
      },
      pulseSend() {
        triggerSendAttention();
      },
    }),
    [],
  );

  // Insert an atomic @mention pill at the active trigger and return the
  // editor's new serialized text. The pill replaces the in-flight `@query`
  // (Lexical's insertMention handles the range), so callers can forward the
  // resulting text to the host pick handler without computing offsets.
  function insertHomeMention(token: string, entity: InlineMentionEntity): string {
    editorRef.current?.insertMention({ token, entity });
    return editorRef.current?.getText() ?? prompt;
  }

  function pickPlugin(record: InstalledPluginRecord) {
    const token = pluginMentionText(record);
    const next = insertHomeMention(token, {
      id: record.id,
      kind: 'plugin',
      label: record.title,
      token,
    });
    onPickPlugin(record, next);
  }

  function pickFile(file: File) {
    const token = inlineMentionToken(file.name);
    insertHomeMention(token, { id: file.name, kind: 'file', label: file.name, token });
    setSelectedIndex(0);
    // The file is already staged; the editor's onChange has updated the
    // prompt text, so there is nothing else to forward to the host.
  }

  function pickSkill(skill: SkillSummary) {
    const token = inlineMentionToken(skill.name);
    const next = insertHomeMention(token, {
      id: skill.id,
      kind: 'skill',
      label: skill.name,
      token,
    });
    onPickSkill(skill, next);
  }

  /* 引用其它项目 / 关联本地代码 attach context; they do NOT write into the
     prompt (per product: 这4个选项选中后都是在工作目录显示，不要在上边的输入框
     展示). Both are answers to the working-directory question — "what may the
     agent read besides this thread" — so the picked thing belongs in that row
     with the folder, not as an @mention the user then has to edit around. */
  function addWorkspaceContextItem(item: WorkspaceContextItem) {
    onAddWorkspaceContext(item);
    dismissMentionPicker();
  }

  function handleReferenceProjects(selections: ProjectReferenceSelection[]) {
    for (const selection of selections) {
      const path = selection.resolvedDir.trim();
      const label = selection.project.name || selection.project.id;
      addWorkspaceContextItem(
        {
          id: `project:${selection.project.id}`,
          kind: 'project',
          label,
          title: label,
          path: selection.project.id,
          ...(path ? { absolutePath: path } : {}),
        }
      );
    }
    setProjectReferenceOpen(false);
    trackContextLinkResult(analytics.track, {
      page_name: 'home',
      area: 'chat_composer',
      context_kind: 'project',
      result: 'success',
      count: selections.length,
    });
  }

  async function handleLinkLocalCodeContext() {
    const selected = await onPickLocalCodeDir?.();
    if (!selected) {
      trackContextLinkResult(analytics.track, {
        page_name: 'home',
        area: 'chat_composer',
        context_kind: 'local_code',
        result: 'cancelled',
      });
      return;
    }
    const label = selected.split(/[/\\]/).filter(Boolean).pop() || selected;
    addWorkspaceContextItem(
      {
        id: `local-code:${selected}`,
        kind: 'local-code',
        label,
        title: label,
        path: selected,
        absolutePath: selected,
      }
    );
    trackContextLinkResult(analytics.track, {
      page_name: 'home',
      area: 'chat_composer',
      context_kind: 'local_code',
      result: 'success',
      count: 1,
    });
  }

  // Both context actions live in the Add menu only (OPEND-3126), where the
  // project composer offers them too. Their pick still lands on the
  // working-directory trigger below (see `workdirSelection`), but that row's
  // own menu no longer offers a second copy of either entry.
  function referenceProjectAction() {
    trackHomeChatComposerClick(analytics.track, {
      page_name: 'home',
      area: 'chat_composer',
      element: 'plus_pick',
      resource_kind: 'workspace',
      resource_id: 'reference-project',
    });
    trackProjectReferenceModalSurfaceView(analytics.track, {
      page_name: 'home',
      area: 'project_reference_modal',
    });
    setProjectReferenceOpen(true);
  }

  const linkLocalCodeAction = onPickLocalCodeDir
    ? () => {
        trackHomeChatComposerClick(analytics.track, {
          page_name: 'home',
          area: 'chat_composer',
          element: 'plus_pick',
          resource_kind: 'workspace',
          resource_id: 'local-code',
        });
        void handleLinkLocalCodeContext();
      }
    : undefined;

  function openDesignSystemPicker() {
    const trigger = homeHeroRef.current?.querySelector<HTMLButtonElement>(
      '[data-testid="home-hero-design-system-trigger"]',
    );
    if (!trigger || trigger.disabled) return;
    window.requestAnimationFrame(() => {
      if (trigger.getAttribute('aria-expanded') !== 'true') trigger.click();
      trigger.focus({ preventScroll: true });
    });
  }

  // Lexical reports the active @-trigger derived from the caret. HomeHero
  // has no slash surface, so only the mention branch is wired.
  function handleTrigger({
    mention: nextMention,
    anchorRect,
  }: {
    mention: { q: string } | null;
    slash: { q: string } | null;
    anchorRect: CaretRect | null;
  }) {
    if (!active) {
      setCaretRect(null);
      setMentionTrigger(null);
      setMentionTab('all');
      return;
    }
    setCaretRect(anchorRect);
    if (nextMention) {
      setMentionTrigger((prev) => {
        if (!prev || prev.query !== nextMention.q) setSelectedIndex(0);
        return { query: nextMention.q };
      });
    } else {
      setMentionTrigger(null);
      setMentionTab('all');
    }
  }

  function dismissMentionPicker() {
    setMentionTrigger(null);
    setMentionTab('all');
    setHoveredPlugin(null);
    setSelectedIndex(0);
  }

  useEffect(() => {
    if (!active) dismissMentionPicker();
  }, [active]);

  // Routes popover navigation keys from the Lexical editor over the visible
  // picker option union. Returns true when consumed so the editor can
  // preventDefault.
  function handlePopoverKey(
    key: 'ArrowDown' | 'ArrowUp' | 'Tab' | 'Enter' | 'Escape',
  ): boolean {
    if (!mentionActive) return false;
    if (key === 'Escape') {
      setMentionTrigger(null);
      return true;
    }
    if (visiblePickerOptions.length === 0) return false;
    if (key === 'ArrowDown') {
      setSelectedIndex((idx) => (idx + 1) % visiblePickerOptions.length);
      return true;
    }
    if (key === 'ArrowUp') {
      setSelectedIndex(
        (idx) => (idx - 1 + visiblePickerOptions.length) % visiblePickerOptions.length,
      );
      return true;
    }
    if (key === 'Tab' || key === 'Enter') {
      const selected = visiblePickerOptions[selectedIndex] ?? visiblePickerOptions[0];
      if (selected && !selected.disabled) selected.onPick();
      return true;
    }
    return false;
  }

  function handleFiles(files: File[]) {
    if (files.length === 0) return;
    onAddFiles(files);
  }

  // "Import from library": the home composer has no project yet, so we fetch
  // each picked asset's bytes and stage them as regular files. They ride the
  // existing upload-on-submit path into the new project's design files.
  async function importLibraryAssets(assets: LibraryAsset[]) {
    const files: File[] = [];
    for (const asset of assets) {
      const file = await fileFromLibraryAsset(asset);
      if (file) files.push(file);
    }
    handleFiles(files);
  }

  function removeFileChip(index: number, file: File) {
    const nextPrompt = stripHomeMentionToken(prompt, file.name);
    if (nextPrompt !== prompt) onPromptChange(nextPrompt);
    onRemoveFile(index);
  }

  // The task-type rail (原型 / 幻灯片 / HyperFrames / 视频 / …). Records which
  // task type the user picked before delegating to the host's chip handler.
  function handlePickTaskChip(chip: HomeHeroChip) {
    trackHomeChatComposerClick(analytics.track, {
      page_name: 'home',
      area: 'chat_composer',
      element: 'task_chip',
      chip_id: chip.id,
    });
    // First chip pick completes the guide (its only beat now).
    if (readHomeGuideStage() === 'chip') {
      writeHomeGuideStage('done');
      setGuidePulseChipId(null);
    }
    onPickChip(chip);
  }

  function handleDrop(event: ReactDragEvent<HTMLDivElement>) {
    const files = Array.from(event.dataTransfer.files ?? []);
    if (files.length === 0) return;
    event.preventDefault();
    setDragActive(false);
    handleFiles(files);
  }

  function openActivePluginDetails() {
    if (activePluginRecord) onOpenPluginDetails(activePluginRecord);
  }

  function openActiveSkillDetails() {
    if (activeSkillRecord) onOpenSkillDetails(activeSkillRecord);
  }

  // Inline-backed plugin contexts already render as @mention pills
  // in the editor. This row should mount only for content that has a visible chip
  // here; the aggregate context count is just an aria label when the row exists.
  const showActivePluginRow = Boolean(showActivePluginChip && activePluginTitle);
  // The active-template chip is NOT part of this row any more — it leads the
  // prompt text instead (see `.home-hero__lead-chip`).
  /* The working-directory row names ONE pick on its trigger: the most recent
     workspace item, since a directory (which outranks it) is named by the
     picker itself. Anything before that rides beside the trigger as a chip —
     the row can still show everything attached, it just leads with the answer
     the user gave last. */
  const workdirSelection = workingDir
    ? null
    : contextWorkspaceItems[contextWorkspaceItems.length - 1] ?? null;
  const workdirOverflowItems = workdirSelection
    ? contextWorkspaceItems.slice(0, -1)
    : contextWorkspaceItems;
  /* One slot, last pick wins (per product: 还是用户选择，但是只保留最新的一个).
     The working directory and the referenced projects / linked checkouts are
     separate pieces of state and nothing below can see both — the picker is
     handed `selection` only when there is NO directory (above), so a directory
     plus a linked checkout rendered happily side by side. This is the one place
     that holds both, so the rule belongs here.
     Enforced AFTER the fact rather than by clearing before a pick: every one of
     these rows opens something the user can still cancel (a native folder
     dialog, the project modal), and pre-clearing would throw away a good
     selection the moment they backed out of choosing its replacement. When both
     are occupied the one that did NOT just change is dropped; when neither did
     (nothing to compare) the host's own state is left alone. */
  const workspaceItemsKey = contextWorkspaceItems.map((item) => item.id).join('|');
  const prevWorkingDirRef = useRef(workingDir);
  const prevWorkspaceItemsKeyRef = useRef(workspaceItemsKey);
  useEffect(() => {
    const prevDir = prevWorkingDirRef.current;
    const prevKey = prevWorkspaceItemsKeyRef.current;
    prevWorkingDirRef.current = workingDir;
    prevWorkspaceItemsKeyRef.current = workspaceItemsKey;
    const dirChanged = workingDir !== prevDir;
    const itemsChanged = workspaceItemsKey !== prevKey;
    if (workingDir && contextWorkspaceItems.length > 0) {
      if (dirChanged && !itemsChanged) {
        for (const item of contextWorkspaceItems) onRemoveWorkspaceContext?.(item.id);
      } else if (itemsChanged && !dirChanged) {
        onClearWorkingDir?.();
      }
      return;
    }
    // No directory, but several attachments stacked up: keep the newest only.
    if (!workingDir && contextWorkspaceItems.length > 1) {
      for (const item of contextWorkspaceItems.slice(0, -1)) onRemoveWorkspaceContext?.(item.id);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [workingDir, workspaceItemsKey]);
  /* Workspace items (referenced projects / linked local code) are deliberately
     absent: they render in the working-directory row below the card, not in
     this band (see the row for why). */
  const showActiveContextRow =
    stagedFiles.length > 0 ||
    Boolean(activeSkillTitle) ||
    contextOnlyPlugins.length > 0;
  useEffect(() => {
    const flow = promptFlowRef.current;
    if (!flow) return;
    const clear = () => {
      flow.classList.remove('is-chip-inline');
      flow.style.removeProperty('--home-hero-chip-w');
      flow.style.removeProperty('--home-hero-chip-text-left');
      flow.style.removeProperty('--home-hero-chip-lead');
    };
    const row = chipRowRef.current;
    if (!row) {
      clear();
      return;
    }
    if (typeof ResizeObserver === 'undefined') return;
    const apply = () => {
      const rect = row.getBoundingClientRect();
      // Inline mode only fits a SINGLE line of chips: the row is taken out of
      // flow there, so a wrapped (multi-line) row would overlap the prompt text
      // instead of pushing it down. Anything taller falls back to the stacked
      // row above the editor.
      if (rect.width <= 0 || rect.height > 36) {
        clear();
        return;
      }
      // Wrapped lines align with the chip's own content edge (its icon), not
      // its border box — measured so a padding/border change can't desync it.
      const content = row.querySelector('.home-hero__active-icon, .home-hero__active-label');
      const textLeft = content ? content.getBoundingClientRect().left - rect.left : 0;
      // The chip is taller than one line of prompt text, so both starting at the
      // flow's top would leave the first line riding high against it. Drop the
      // text by half the difference instead of lifting the chip: a negative
      // offset would be clipped by this flow's own `overflow`.
      const editable = flow.querySelector('.composer-editable, [contenteditable="true"]');
      const lineHeight = editable ? parseFloat(getComputedStyle(editable).lineHeight) : Number.NaN;
      const lead = Number.isFinite(lineHeight) ? Math.max(0, (rect.height - lineHeight) / 2) : 0;
      flow.style.setProperty('--home-hero-chip-w', `${rect.width}px`);
      flow.style.setProperty('--home-hero-chip-text-left', `${Math.max(0, textLeft)}px`);
      flow.style.setProperty('--home-hero-chip-lead', `${lead}px`);
      flow.classList.add('is-chip-inline');
    };
    apply();
    if (typeof ResizeObserver === 'undefined') return clear;
    const observer = new ResizeObserver(apply);
    observer.observe(row);
    return () => {
      observer.disconnect();
      clear();
    };
  }, [showActivePluginRow]);
  let optionRenderIndex = 0;

  return (
    <section
      ref={homeHeroRef}
      className={`home-hero${isDock ? ' home-hero--dock' : ''}`}
      data-testid="home-hero"
      data-variant={variant}
      /* Docked only: an untouched, unfocused composer shows its input line and
         the send button and nothing else. It unfolds on EITHER trigger —
         something to send, or the caret arriving.
         `carouselActive` answers the first already: it is what decides whether
         the rotating scenario may play, i.e. whether the field holds anything
         the USER put there (typed text, a staged file, an explicit
         plugin/skill, an open @mention).
         Focus is the second (per product 2026-08-26, reversing the earlier
         "开始输入 only" rule — parking the caret now does open the bar).
         Scrolling the page folds it again (per product 2026-08-27) — and that
         branch is UNCONDITIONAL: it folds whatever is in the field, typed text
         included, because the ask is that scrolling always puts the bar back
         down. Only the first branch still asks `carouselActive`; it is what
         keeps a field with content open once the caret leaves it. */
      data-collapsed={
        isDock && ((carouselActive && !composerFocused) || forcedCollapsed) ? 'true' : undefined
      }
    >
      {/* #5517 wraps the input card + workdir row into one visible composer
          card so they read as a single surface. */}
      <div
        className="home-hero__composer-card"
        data-testid="home-hero-composer-card"
        /* Docked: a pointer anywhere on the bar opens it (per product: 我的鼠标
           只要点击这个模块包含输入框就展开). `onFocus` below cannot carry this on
           its own — a scroll folds the bar WITHOUT blurring the editor (that is
           deliberate: the caret has to survive a scroll), so the caret is
           usually STILL in the field when the user clicks back, no focus event
           fires, and the bar had no way to reopen. Capture phase, because the
           editor handles its own pointerdown.
           Anything focusable in the bar keeps its own click — only the inert
           parts hand the caret to the field, which is also what makes the
           reopen stick: `carouselActive && !composerFocused` would fold it
           straight back if nothing took focus. */
        onPointerDownCapture={
          isDock
            ? (event) => {
                setForcedCollapsed(false);
                const target = event.target;
                if (
                  target instanceof Element &&
                  target.closest(
                    'button, a, input, textarea, select, [role="button"], [contenteditable="true"]',
                  )
                ) {
                  return;
                }
                editorRef.current?.focus();
              }
            : undefined
        }
        /* Focus anywhere in the BAR holds it open — not just in the input card
           (per product: 没有输入时点工作目录，面板没弹出，直接收起来了). The
           工作目录 trigger, the execution switcher and the pickers' panels are
           SIBLINGS of the input card, so tracking focus on that card alone read
           a click on any of them as a blur: on an empty field `carouselActive`
           is still true, the bar folded, `display: none` took the row away
           mid-click, and the panel never got to open.
           focusin/focusout bubble, so this outer box hears every one of them,
           and `contains()` stops a move BETWEEN the bar's own controls from
           counting as leaving. The beam stays on the input card's own handlers
           below — it traces THAT box, not this one. */
        onFocus={() => {
          setComposerFocused(true);
          setForcedCollapsed(false);
        }}
        onBlur={(event) => {
          const next = event.relatedTarget;
          if (next instanceof Node && event.currentTarget.contains(next)) return;
          setComposerFocused(false);
        }}
      >
      <div
        className={`home-hero__input-card${
          authoringLayoutActive ? ' home-hero__input-card--compact-authoring' : ''
        }${dragActive ? ' is-drag-active' : ''}`}
        style={inputCardStyle}
        onFocus={() => {
          setBeamPhase('active');
        }}
        onBlur={(event) => {
          // focusout bubbles; ignore focus moving BETWEEN the card's own
          // controls (editor → plus menu → send button).
          const next = event.relatedTarget;
          if (next instanceof Node && event.currentTarget.contains(next)) return;
          setBeamPhase((phase) => (phase === 'active' ? 'fading' : phase));
        }}
        onDragEnter={(event) => {
          if (event.dataTransfer.types.includes('Files')) setDragActive(true);
        }}
        onDragOver={(event) => {
          if (!event.dataTransfer.types.includes('Files')) return;
          event.preventDefault();
          setDragActive(true);
        }}
        onDragLeave={(event) => {
          const nextTarget = event.relatedTarget;
          if (nextTarget instanceof Node && event.currentTarget.contains(nextTarget)) return;
          setDragActive(false);
        }}
        onDrop={handleDrop}
      >
        <div className="home-hero__prompt-flow" ref={promptFlowRef}>
        {showActiveContextRow ? (
          <AttachmentBand
            ariaLabel={
              contextItemCount > 0
                ? t('homeHero.contextItemsResolved', { n: contextItemCount })
                : undefined
            }
          >
            {stagedFiles.length > 0 ? (
              <span className="home-hero__active-file-group" data-testid="home-hero-staged-files">
                {stagedFiles.map((file, index) => {
                  const key = homeFileKey(file, index);
                  const previewUrl = stagedFilePreviewUrls.get(key) ?? null;
                  const previewKind = fileTypePreviewKind(file.name, file.type);
                  const fileBody = (
                    <>
                      {previewUrl && previewKind === 'video' ? (
                        // Its own first frame is the thumbnail: `preload
                        // metadata` is enough to paint one, and the element
                        // stays inert (no controls, muted) — the chip is a
                        // label, the click opens the real player.
                        <video
                          className="home-hero__active-thumb"
                          src={previewUrl}
                          muted
                          playsInline
                          preload="metadata"
                          aria-hidden
                        />
                      ) : previewUrl && previewKind ? (
                        <img
                          className="home-hero__active-thumb"
                          src={previewUrl}
                          alt=""
                          aria-hidden
                          draggable={false}
                        />
                      ) : (
                        <span className="home-hero__active-icon" aria-hidden>
                          {/* The type's own mark (per product). A previewable
                              file only lands here when its thumbnail could not
                              be made at all. */}
                          <FileTypeIcon
                            name={
                              previewKind
                                ? previewFallbackIcon(previewKind, file.name)
                                : resolveFileTypeIcon(file.name, file.type)
                            }
                            size={20}
                          />
                        </span>
                      )}
                      {/* Name over type · size (per product): two lines inside the
                          chip instead of one run, so the band stays a single
                          row of fixed-height chips. */}
                      <span className="home-hero__active-file-text">
                        <span className="home-hero__active-label">{file.name}</span>
                        <span className="home-hero__active-meta">{formatFileMeta(file)}</span>
                      </span>
                    </>
                  );
                  return (
                    <span
                      key={key}
                      className="home-hero__active-chip home-hero__active-chip--context home-hero__active-chip--file"
                      title={`${file.name} · ${formatFileSize(file.size)}`}
                    >
                      {previewUrl ? (
                        <button
                          type="button"
                          className="home-hero__active-chip-body home-hero__active-file-body"
                          onClick={() => setPreviewHomeFileKey(key)}
                          aria-label={`Preview ${file.name}`}
                        >
                          {fileBody}
                        </button>
                      ) : (
                        <span className="home-hero__active-file-body">
                          {fileBody}
                        </span>
                      )}
                      {/* No tooltip on this one: the × already sits inside a
                          chip that names the file, so the floating 移除文件
                          bubble was covering the chip above it for no new
                          information. `aria-label` still carries the action. */}
                      <button
                        type="button"
                        className="home-hero__active-clear"
                        onClick={() => removeFileChip(index, file)}
                        aria-label={t('chat.removeAria', { name: file.name })}
                      >
                        <Icon name="close" size={12} />
                      </button>
                    </span>
                  );
                })}
              </span>
            ) : null}
            {activeSkillTitle ? (
              <span
                className="home-hero__active-chip home-hero__active-chip--skill"
                data-testid="home-hero-active-skill"
              >
                <button
                  type="button"
                  className="home-hero__active-chip-body"
                  onPointerDown={(event) => {
                    event.preventDefault();
                    openActiveSkillDetails();
                  }}
                  onMouseDown={(event) => {
                    event.preventDefault();
                    openActiveSkillDetails();
                  }}
                  onClick={openActiveSkillDetails}
                  disabled={!activeSkillRecord}
                  title={activeSkillRecord ? activeSkillRecord.description || activeSkillTitle : undefined}
                >
                  <span className="home-hero__active-icon" aria-hidden>
                    <Icon name="sparkles" size={12} />
                  </span>
                  <span className="home-hero__active-label">{t('homeHero.skillPrefix', { title: activeSkillTitle })}</span>
                </button>
                <button
                  type="button"
                  className="home-hero__active-clear od-tooltip"
                  onClick={onClearActiveSkill}
                  aria-label={t('homeHero.clearActiveSkill')}
                  title={t('homeHero.clearActiveSkill')}
                  data-tooltip={t('homeHero.clearActiveSkill')}
                >
                  <Icon name="close" size={12} />
                </button>
              </span>
            ) : null}
            {contextOnlyPlugins.map((plugin) => (
              <ContextChipHoverCard
                key={`ctx-plugin-${plugin.id}`}
                className="home-hero__active-chip home-hero__active-chip--context"
                data-testid={`home-hero-context-plugin-${plugin.id}`}
                typeLabel="Plugin"
                detail={plugin.id}
              >
                <span className="home-hero__active-icon" aria-hidden>
                  <Icon name="sliders" size={12} />
                </span>
                <span className="home-hero__active-label">{plugin.title}</span>
                <button
                  type="button"
                  className="home-hero__active-clear od-tooltip"
                  onClick={() => {
                    trackHomeChatComposerClick(analytics.track, {
                      page_name: 'home',
                      area: 'chat_composer',
                      element: 'context_remove',
                      resource_kind: 'plugin',
                      resource_id: plugin.id,
                    });
                    onRemovePluginContext(plugin.id);
                  }}
                  aria-label={t('chat.removeAria', { name: plugin.title })}
                  title={t('common.close')}
                  data-tooltip={t('common.close')}
                  data-testid={`home-hero-context-clear-${plugin.id}`}
                >
                  <Icon name="close" size={12} />
                </button>
              </ContextChipHoverCard>
            ))}
          </AttachmentBand>
        ) : null}
        <div className="home-hero__prompt-surface">
          {/* The selected-template chip leads the prompt's first line and never
              shares the attachment row above (per product), so it lives here —
              beside the text it belongs to — rather than with staged files. */}
          {showActivePluginRow ? (
            <div ref={chipRowRef} className="home-hero__lead-chip">
                <span className="home-hero__active-chip" data-testid="home-hero-active-plugin">
                  <button
                    type="button"
                    className="home-hero__active-chip-body"
                    onPointerDown={(event) => {
                      event.preventDefault();
                      openActivePluginDetails();
                    }}
                    onMouseDown={(event) => {
                      event.preventDefault();
                      openActivePluginDetails();
                    }}
                    onClick={openActivePluginDetails}
                    disabled={!activePluginRecord}
                    title={activePluginRecord ? t('homeHero.pluginTitle', { title: activePluginRecord.title }) : undefined}
                  >
                    <span className="home-hero__active-icon" aria-hidden>
                      {/* Same mark the example rows below lead with
                          (`.home-hero__plugin-preset-row-icon`): picking a row
                          moves that exact object into the prompt, so it must
                          keep its glyph on the way. 12px, matching the × that
                          takes this slot on hover — the swap must not resize
                          the chip. */}
                      <Icon name="sparkles-filled" size={12} />
                    </span>
                    <span className="home-hero__active-label">
                      {leadChipTitle(activePluginTitle ?? '')}
                    </span>
                  </button>
                  {activeCreateChip && !activePluginIsExplicit ? null : (
                    <button
                      type="button"
                      className="home-hero__active-clear"
                      onClick={() => {
                        trackHomeChatComposerClick(analytics.track, {
                          page_name: 'home',
                          area: 'chat_composer',
                          element: 'plugin_chip_clear',
                          chip_id: activePluginRecord?.id,
                        });
                        onClearActivePlugin();
                      }}
                      /* No tooltip: the × sits inside the chip it clears, so a
                         floating label only covered the chip above it. The
                         aria-label still names the action for screen readers. */
                      aria-label={t('homeHero.clearActivePlugin')}
                    >
                      <Icon name="close" size={12} />
                    </button>
                  )}
                </span>
            </div>
          ) : null}
          <div ref={promptEditorRef} className="home-hero__prompt-editor home-hero__lexical">
            <LexicalComposerInput
              ref={editorRef}
              testId="home-hero-input"
              draft={prompt}
              placeholder={placeholder}
              title={placeholder}
              knownEntities={promptMentionEntities}
              onChange={(plainText) => {
                // A programmatic seed (host setPrompt → draft prop →
                // SeedingPlugin) echoes back through Lexical's onChange. The
                // old <textarea> never fired onChange for a controlled-value
                // change, so skip the echo here: otherwise seeding would run
                // the host's handlePromptChange — flipping promptEditedByUser
                // (spurious "replace prompt?" dialogs) and re-extracting plugin
                // inputs from the seeded text. Real user edits always differ
                // from the current prompt.
                if (plainText === prompt) return;
                onPromptChange(plainText);
              }}
              onTrigger={handleTrigger}
              onEnterSend={handleSend}
              onPasteFiles={handleFiles}
              // Backspace with the caret before the first character eats the
              // template chip leading the line — same effect as its ×, which
              // is easy to miss while typing. Guarded exactly like that ×: an
              // implicit create-chip template has no × to click, so the key
              // falls through to Lexical's own (no-op) handling instead.
              onBackspaceAtStart={() => {
                if (!showActivePluginRow) return false;
                if (activeCreateChip && !activePluginIsExplicit) return false;
                trackHomeChatComposerClick(analytics.track, {
                  page_name: 'home',
                  area: 'chat_composer',
                  element: 'plugin_chip_clear',
                  chip_id: activePluginRecord?.id,
                });
                onClearActivePlugin();
                return true;
              }}
              popoverOpen={pickerOpen && visiblePickerOptions.length > 0}
              onPopoverKey={handlePopoverKey}
              comboboxAria={{
                expanded: pickerOpen,
                activeId: pickerOpen ? `home-hero-option-${selectedIndex}` : null,
              }}
            />
          </div>
        </div>
        </div>
        <CaretFloatingLayer caret={caretRect} open={pickerOpen}>
          <div
            ref={mentionPickerRef}
            id="home-hero-context-picker"
            className="home-hero__plugin-picker home-hero__plugin-picker--floating"
            role="listbox"
            aria-label={t('homeHero.contextSearchResults')}
            data-testid="home-hero-plugin-picker"
          >
            <div className="home-hero__mention-tabs" role="tablist" aria-label={t('homeHero.contextSurfaces')}>
              {tabs.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  role="tab"
                  aria-selected={mentionTab === item.id}
                  className={`home-hero__mention-tab${mentionTab === item.id ? ' is-active' : ''}`}
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => {
                    setMentionTab(item.id);
                    setSelectedIndex(0);
                  }}
                >
                  <span>{item.label}</span>
                  {item.count > 0 ? <span>{item.count}</span> : null}
                </button>
              ))}
            </div>
            <div className="home-hero__plugin-picker-results">
              {visibleLoading && visiblePickerOptions.length === 0 ? (
                <div className="home-hero__plugin-picker-empty">{t('homeHero.loadingContext')}</div>
              ) : null}
              {!visibleLoading && visiblePickerOptions.length === 0 ? (
                <div className="home-hero__plugin-picker-empty">
                  {mentionQuery ? (
                    <>{t('homeHero.noResults', { query: mentionQuery })}</>
                  ) : (
                    <>{t('homeHero.searchPrompt')}</>
                  )}
                </div>
              ) : null}
              {visibleSections.map((section) => (
                <div key={section.id} className="home-hero__mention-section">
                  <div className="home-hero__mention-section-label">{section.label}</div>
                  {section.options.map((item) => {
                    const optionIndex = optionRenderIndex;
                    optionRenderIndex += 1;
                    return (
                      <button
                        key={item.id}
                        id={`home-hero-option-${optionIndex}`}
                        type="button"
                        role="option"
                        aria-selected={optionIndex === selectedIndex}
                        className={`home-hero__plugin-option${
                          optionIndex === selectedIndex ? ' is-active' : ''
                        }`}
                        onMouseEnter={() => {
                          setSelectedIndex(optionIndex);
                          setHoveredPlugin(item.pluginRecord ?? null);
                        }}
                        onMouseDown={(event) => {
                          event.preventDefault();
                          if (!item.disabled) item.onPick();
                        }}
                        disabled={item.disabled}
                      >
                        <span className="home-hero__plugin-option-icon" aria-hidden>
                          <Icon name={item.icon} size={13} />
                        </span>
                        <span className="home-hero__plugin-option-main">
                          <span>{item.title}</span>
                          <span>{item.description}</span>
                        </span>
                        <span className="home-hero__plugin-option-meta">
                          {item.meta}
                        </span>
                      </button>
                    );
                  })}
                </div>
              ))}
              {hoveredPlugin ? (
                <div
                  className="home-hero__plugin-hover-card"
                  data-testid="home-hero-plugin-hover-card"
                >
                  <div>
                    <span className="home-hero__plugin-hover-kicker">
                      {getPluginSourceLabel(hoveredPlugin)}
                    </span>
                    <strong>{localizePluginTitle(locale, hoveredPlugin)}</strong>
                    <p>{localizePluginDescription(locale, hoveredPlugin) || hoveredPlugin.id}</p>
                  </div>
                  <div className="home-hero__plugin-hover-meta">
                    <span>{t('homeHero.parameters', { n: (hoveredPlugin.manifest?.od?.inputs ?? []).length })}</span>
                    {getPluginQueryPreview(hoveredPlugin) ? (
                      <span>{getPluginQueryPreview(hoveredPlugin)}</span>
                    ) : null}
                  </div>
                  <button
                    type="button"
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={() => {
                      dismissMentionPicker();
                      onOpenPluginDetails(hoveredPlugin);
                    }}
                  >
                    {t('homeHero.details')}
                  </button>
                </div>
              ) : null}
            </div>
          </div>
        </CaretFloatingLayer>
        <div className="home-hero__input-foot">
          <input
            ref={fileInputRef}
            data-testid="home-hero-file-input"
            type="file"
            multiple
            style={{ display: 'none' }}
            onChange={(event) => {
              const files = Array.from(event.target.files ?? []);
              handleFiles(files);
              event.target.value = '';
            }}
          />
          <div className="home-hero__foot-left">
            {/* Upload entry: an icon-only disc, lifted out of the accessory row
                below into the head of this one (per product) but keeping that
                row's leading position. Sized and filled like the model chip
                across the row. */}
            <ComposerPlusMenu
              workspaceContext={workspaceContext}
              triggerTestId="home-hero-plus-trigger"
              placementPreference="down"
              onOpen={() =>
                trackHomeChatComposerClick(analytics.track, {
                  page_name: 'home',
                  area: 'chat_composer',
                  element: 'plus_menu_open',
                })
              }
              onSubmenuOpen={(submenu) => {
                // Home never passes the working-dir submenu (it keeps its own
                // footer picker), so only the resource submenus reach here.
                if (submenu === 'workingDir') return;
                trackHomeChatComposerClick(analytics.track, {
                  page_name: 'home',
                  area: 'chat_composer',
                  element: 'plus_submenu_open',
                  resource_kind: PLUS_SUBMENU_RESOURCE_KIND[submenu],
                });
              }}
              onSearchUsed={(submenu) => {
                trackHomeChatComposerClick(analytics.track, {
                  page_name: 'home',
                  area: 'chat_composer',
                  element: 'plus_search',
                  resource_kind: PLUS_SUBMENU_RESOURCE_KIND[submenu],
                });
              }}
              plugins={pluginOptions}
              onPickPlugin={(record) => {
                trackHomeChatComposerClick(analytics.track, {
                  page_name: 'home',
                  area: 'chat_composer',
                  element: 'plus_pick',
                  resource_kind: 'plugin',
                  resource_id: record.id,
                });
                pickPlugin(record);
              }}
              onAddPlugin={onAddPlugin ? () => {
                trackHomeChatComposerClick(analytics.track, {
                  page_name: 'home',
                  area: 'chat_composer',
                  element: 'plus_add',
                  resource_kind: 'plugin',
                });
                onAddPlugin();
              } : undefined}
              skills={skillOptions}
              onPickSkill={(skill) => {
                trackHomeChatComposerClick(analytics.track, {
                  page_name: 'home',
                  area: 'chat_composer',
                  element: 'plus_pick',
                  resource_kind: 'skill',
                  resource_id: skill.id,
                });
                pickSkill(skill);
              }}
              onAttachFiles={() => {
                trackHomeChatComposerClick(analytics.track, {
                  page_name: 'home',
                  area: 'chat_composer',
                  element: 'attachment',
                });
                fileInputRef.current?.click();
              }}
              // Both context actions sit in the Add menu on Home as well as
              // in the project composer (OPEND-3085, per the Demo). This is
              // their ONLY entry on Home (OPEND-3126): the working-directory
              // row below no longer carries copies, so the `plus_pick`
              // analytics are emitted from here alone.
              onReferenceProject={referenceProjectAction}
              onLinkLocalCode={linkLocalCodeAction}
              onSelectFromLibrary={() => {
                trackHomeChatComposerClick(analytics.track, {
                  page_name: 'home',
                  area: 'chat_composer',
                  element: 'library',
                });
                setLibraryPickerOpen(true);
              }}
              onImportFigma={onImportFigma ? () => {
                trackHomeChatComposerClick(analytics.track, {
                  page_name: 'home',
                  area: 'chat_composer',
                  element: 'figma_import',
                });
                onImportFigma();
              } : undefined}
              onShowFigmaHelp={() => {
                trackHomeChatComposerClick(analytics.track, {
                  page_name: 'home',
                  area: 'chat_composer',
                  element: 'figma_help',
                });
                trackFigmaHelpModalSurfaceView(analytics.track, {
                  page_name: 'home',
                  area: 'figma_help_modal',
                });
                setFigmaHelpOpen(true);
              }}
              onOpenDesignSystems={onDesignSystemChange ? () => {
                trackHomeChatComposerClick(analytics.track, {
                  page_name: 'home',
                  area: 'chat_composer',
                  element: 'design_system_open',
                });
                openDesignSystemPicker();
              } : undefined}
            />
            {/* The design system is a PERMANENT head-of-row control sitting
                directly after the upload disc (per product: 设计系统常驻在
                添加附件后面) — it no longer rides with the type pill, so it
                is there before anything is picked. Styled as that disc's twin
                (same 36px puck, same 16px glyph). */}
            {onDesignSystemChange ? (
              <DesignSystemPicker
                variant="home"
                designSystems={designSystems}
                selectedId={selectedDesignSystemId}
                onChange={onDesignSystemChange}
              />
            ) : null}
            {/* Task type follows the two icon controls: it picks WHAT is being
                made, and the pair before it answers "with what" / "in what
                style". */}
            <TemplatePicker
              templates={templateChips}
              onPick={handlePickTaskChip}
              disabled={pluginsLoading || typeSelectionPending || pendingChipId !== null || pendingPluginId !== null}
              activeChipId={activeChipId}
              labelFor={(id) => homeHeroChipLabel(id, t)}
            />
            {projectNameField}
            {destinationPicker}
            {libraryPickerOpen ? (
              <LibraryPicker
                onClose={() => setLibraryPickerOpen(false)}
                onConfirm={(assets) => importLibraryAssets(assets)}
              />
            ) : null}
            {projectReferenceOpen ? (
              <ProjectReferenceModal
                workspaceContext={workspaceContext}
                onClose={() => {
                  // Only the dismiss paths (X / backdrop / Escape / Cancel)
                  // land here — a confirmed pick closes via
                  // handleReferenceProjects, which reports 'success'.
                  trackContextLinkResult(analytics.track, {
                    page_name: 'home',
                    area: 'chat_composer',
                    context_kind: 'project',
                    result: 'cancelled',
                  });
                  setProjectReferenceOpen(false);
                }}
                onSelect={handleReferenceProjects}
              />
            ) : null}
            {figmaHelpOpen ? (
              <FigmaHelpModal onClose={() => setFigmaHelpOpen(false)} />
            ) : null}
            {footerInputFields.length > 0 ? (
              <div className="home-hero__footer-options" data-testid="home-hero-footer-options">
                {footerInputFields.map((field) => (
                  <FooterInputOption
                    key={field.name}
                    field={field}
                    value={pluginInputValues[field.name]}
                    designSystems={designSystems}
                    onChange={(value) => {
                      onPluginInputValuesChange({
                        ...pluginInputValues,
                        [field.name]: value,
                      });
                    }}
                    t={t}
                  />
                ))}
              </div>
            ) : null}
          </div>
          <div className="home-hero__foot-right">
            {/* No mode picker on Home (2026-09-08, product): the 「设计 ×」 chip
                used to sit here, left of the model switcher. The project
                composer dropped the same chooser first (2026-08-19 — see the
                matching comment in `ChatComposer.tsx`); Home was the last
                surface still carrying it, and every Home request defaulted
                past it to Design anyway.

                Behaviour is unchanged, only the control is gone: `HomeView`
                still owns the `sessionMode` state that feeds `conversationMode`
                (plus the task profile and plugin provenance), and with nothing
                calling `setSessionMode` it stays on the app default, `design`.

                To restore: re-add `import { ComposerModePicker } from
                './ComposerModePicker'`, re-destructure the `sessionMode` /
                `onSessionModeChange` props (still declared above, still passed
                by `HomeView`), and render the picker here with the
                `trackComposerSessionModeClick` call it had. Pinned by
                `tests/components/HomeView.mode-picker-removed.test.tsx`. */}
            {executionSwitcher ? (
              <div className="home-hero__execution-switcher">
                {executionSwitcher}
              </div>
            ) : null}
            <button
              type="button"
              className={`home-hero__submit${sendAttention ? ' home-hero__attention-sheen' : ''}`}
              data-testid="home-hero-submit"
              onClick={handleSend}
              onAnimationEnd={() => setSendAttention(false)}
              disabled={!sendEnabled}
              // No tooltip: the arrow is the composer's only send affordance,
              // and the 运行 bubble landed on the prompt text right above it.
              // Progress appears in the destination Chat frame, so this action
              // never flashes a transient loading name/state before unmount.
              aria-label={t('homeHero.run')}
              aria-busy={false}
            >
              {/* The supplied send mark: the glyph fills half of its 32 box in
                  the source file, and the icon carries that padding itself, so
                  it renders at the button's full size rather than inset —
                  which is why this tracks the disc (36, see
                  `.home-hero__submit`) instead of the file's own 32. */}
              <Icon name="arrow-up-fill" size={36} />
            </button>
          </div>
        </div>
        {beamPhase === 'idle' ? null : (
          <div
            ref={beamRef}
            className="home-hero__composer-beam"
            data-beam="composer"
            data-active={beamPhase === 'active' ? '' : undefined}
            data-fading={beamPhase === 'fading' ? '' : undefined}
            aria-hidden
            onAnimationEnd={(event) => {
              if (event.animationName.includes('beam-fade-out')) setBeamPhase('idle');
            }}
          >
            {/* The travelling light — a real node, since it carries its own
                offset-path animation. */}
            <div data-beam-bloom />
          </div>
        )}
      </div>

      {/* Accessory row under the composer card: just the working directory now
          — the upload entry moved up into the card's send cluster (per product)
          and the design system sits beside the type pill (per product:
          绿色 pill 后面跟设计系统 icon). */}
      <div className="home-hero__workdir-row">
        {onPickWorkingDir && (workingDirVisible || workingDir || workdirSelection) ? (
          <WorkingDirPicker
            className="home-hero__working-dir-picker"
            /* Docked at the foot of the community view, a downward panel opens
               straight off the bottom of the window — so this one hangs UP and
               over the composer instead. Home's copy of the same picker sits
               mid-column with room below it and keeps opening down. */
            placement={isDock ? 'up' : 'down'}
            emptyLabel={t('homeWorkingDir.triggerShort')}
            workingDir={workingDir}
            recentDirs={recentDirs}
            onPickDirectory={() => {
              trackHomeChatComposerClick(analytics.track, {
                page_name: 'home',
                area: 'chat_composer',
                element: 'working_dir',
              });
              void onPickWorkingDir();
            }}
            onSelectRecent={(dir) => {
              trackHomeChatComposerClick(analytics.track, {
                page_name: 'home',
                area: 'chat_composer',
                element: 'working_dir_recent',
              });
              onSelectRecentWorkingDir?.(dir);
            }}
            onClear={() => {
              trackHomeChatComposerClick(analytics.track, {
                page_name: 'home',
                area: 'chat_composer',
                element: 'working_dir_clear',
              });
              onClearWorkingDir?.();
            }}
            /* The folder rows here and the context actions in the Add menu
               answer one question — what may the agent read besides this
               thread — so they all report the same way: the trigger takes the
               pick's name, and its hover × clears it (per product: 工作目录会
               换成后边的文件名…和现在选择最近使用的文件夹的逻辑一样). The LAST
               attached item is the one named; a directory outranks it. */
            selection={
              workdirSelection
                ? {
                    label: workdirSelection.label,
                    icon: workdirSelection.kind === 'local-code' ? 'terminal' : 'folder',
                    title: workdirSelection.absolutePath ?? workdirSelection.title,
                    onClear: () => {
                      trackHomeChatComposerClick(analytics.track, {
                        page_name: 'home',
                        area: 'chat_composer',
                        element: 'context_remove',
                        resource_kind: 'workspace',
                        resource_id: workdirSelection.id,
                      });
                      onRemoveWorkspaceContext(workdirSelection.id);
                    },
                  }
                : null
            }
          />
        ) : null}
        {/* Only the OVERFLOW: with several projects referenced at once the
            trigger can name one, so the rest ride beside it rather than
            disappearing. A single pick — the normal case — leaves this empty. */}
        {workdirOverflowItems.map((item) => (
          <ContextChipHoverCard
            key={`ctx-workspace-${item.id}`}
            className="home-hero__active-chip home-hero__active-chip--context"
            data-testid={`home-hero-context-workspace-${item.id}`}
            typeLabel={workspaceContextKindLabel(item.kind)}
            detail={workspaceContextDetailLine(item)}
          >
            <span className="home-hero__active-icon" aria-hidden>
              <Icon name={item.kind === 'local-code' ? 'terminal' : 'folder'} size={12} />
            </span>
            <span className="home-hero__active-label">{item.label}</span>
            <button
              type="button"
              className="home-hero__active-clear od-tooltip"
              onClick={() => {
                trackHomeChatComposerClick(analytics.track, {
                  page_name: 'home',
                  area: 'chat_composer',
                  element: 'context_remove',
                  resource_kind: 'workspace',
                  resource_id: item.id,
                });
                // Nothing to strip from the prompt any more: attaching one of
                // these no longer writes a mention into it.
                onRemoveWorkspaceContext(item.id);
              }}
              aria-label={t('chat.removeAria', { name: item.label })}
              title={t('common.close')}
              data-tooltip={t('common.close')}
              data-testid={`home-hero-context-clear-${item.id}`}
            >
              <Icon name="close" size={12} />
            </button>
          </ContextChipHoverCard>
        ))}
      </div>
      </div>

      {error ? (
        <div role="alert" className="home-hero__error">
          {error}
        </div>
      ) : null}
      {previewHomeFile && previewHomeFileUrl ? createPortal(
        <div
          className="staged-preview-modal"
          role="dialog"
          aria-modal="true"
          aria-label={previewHomeFile.name}
          onMouseDown={(event) => {
            if (event.target === event.currentTarget) setPreviewHomeFileKey(null);
          }}
        >
          <div className="staged-preview-card">
            <div className="staged-preview-head">
              <span title={previewHomeFile.name}>{previewHomeFile.name}</span>
              <button
                type="button"
                className="icon-only od-tooltip"
                onClick={() => setPreviewHomeFileKey(null)}
                aria-label={t('common.close')}
                title={t('common.close')}
                data-tooltip={t('common.close')}
              >
                <Icon name="close" size={14} />
              </button>
            </div>
            {/* A video opens as a player, everything else as a still — the
                same card either way, so the chip's click always lands on the
                file itself rather than on a download. */}
            {fileTypePreviewKind(previewHomeFile.name, previewHomeFile.type) === 'video' ? (
              <video src={previewHomeFileUrl} controls autoPlay={false} playsInline />
            ) : (
              <img src={previewHomeFileUrl} alt={previewHomeFile.name} />
            )}
          </div>
        </div>,
        document.body,
      ) : null}
    </section>
  );
});

function homeFileKey(file: File, index: number): string {
  return `${file.name}-${file.size}-${file.lastModified}-${index}`;
}

const LIBRARY_MIME_EXT: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp',
  'image/svg+xml': 'svg',
  'image/avif': 'avif',
  'video/mp4': 'mp4',
  'video/webm': 'webm',
  'text/html': 'html',
  'text/css': 'css',
  'text/plain': 'txt',
  'application/json': 'json',
  'font/woff2': 'woff2',
  'font/woff': 'woff',
  'font/ttf': 'ttf',
  'font/otf': 'otf',
};

/** Fetch a library asset's bytes and wrap them in a named File for staging. */
async function fileFromLibraryAsset(asset: LibraryAsset): Promise<File | null> {
  try {
    const resp = await fetch(libraryAssetRawUrl(asset.id));
    if (!resp.ok) return null;
    const blob = await resp.blob();
    let name =
      asset.relPath?.split('/').pop() ||
      assetTitle(asset).replace(/[\\/:*?"<>|]+/g, '_').replace(/\s+/g, ' ').trim().slice(0, 80) ||
      `library-${asset.id.slice(0, 8)}`;
    if (!/\.[a-z0-9]{1,8}$/i.test(name)) {
      const ext = LIBRARY_MIME_EXT[(blob.type || asset.mime || '').toLowerCase()];
      if (ext) name = `${name}.${ext}`;
    }
    return new File([blob], name, { type: blob.type || asset.mime || 'application/octet-stream' });
  } catch {
    return null;
  }
}

function isImageFile(file: File): boolean {
  return file.type.startsWith('image/') || /\.(png|jpe?g|gif|webp|svg|avif|bmp)$/i.test(file.name);
}

/**
 * The staged-file chip's second line — "PNG · 1.7 MB". The extension is the
 * label people recognise; a name without a usable one falls back to the MIME
 * subtype's leading token (`image/svg+xml` → SVG) and, failing that, to the
 * size alone.
 */
function formatFileMeta(file: File): string {
  const size = formatFileSize(file.size);
  const ext = /\.([a-z0-9]{1,8})$/i.exec(file.name)?.[1];
  const kind = ext ?? file.type.split('/')[1]?.split(/[+;]/)[0];
  return kind ? `${kind.toUpperCase()} · ${size}` : size;
}

function formatFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB'];
  let value = bytes / 1024;
  for (const unit of units) {
    if (value < 1024 || unit === units[units.length - 1]) {
      return `${value.toFixed(value >= 10 ? 0 : 1)} ${unit}`;
    }
    value /= 1024;
  }
  return `${bytes} B`;
}

const HOME_HERO_PROMPT_MAX_HEIGHT = 180;
const HOME_HERO_AUTHORING_PROMPT_MAX_HEIGHT = 132;

function pluginMentionText(record: InstalledPluginRecord): string {
  return inlineMentionToken(record.title);
}

function buildHomeMentionEntities({
  activePluginRecord,
  activeSkillId,
  activeSkillTitle,
  contextWorkspaceItems,
  pluginOptions,
  selectedPluginContexts,
  stagedFiles,
  skillOptions,
}: {
  activePluginRecord: InstalledPluginRecord | null;
  activeSkillId: string | null;
  activeSkillTitle: string | null;
  contextWorkspaceItems: WorkspaceContextItem[];
  pluginOptions: InstalledPluginRecord[];
  selectedPluginContexts: InstalledPluginRecord[];
  stagedFiles: File[];
  skillOptions: SkillSummary[];
}): InlineMentionEntity[] {
  const entities: InlineMentionEntity[] = [];
  for (const item of contextWorkspaceItems) {
    entities.push({
      id: item.id,
      kind: 'workspace',
      label: item.label,
      token: inlineMentionToken(item.label),
      title: `Workspace: ${item.label}`,
    });
  }
  const fileSeen = new Set<string>();
  for (const file of stagedFiles) {
    if (fileSeen.has(file.name)) continue;
    fileSeen.add(file.name);
    entities.push({
      id: file.name,
      kind: 'file',
      label: file.name,
      token: inlineMentionToken(file.name),
      title: `File: ${file.name}`,
    });
  }
  const pluginSeen = new Set<string>();
  for (const plugin of [...selectedPluginContexts, ...pluginOptions]) {
    if (pluginSeen.has(plugin.id)) continue;
    pluginSeen.add(plugin.id);
    entities.push({
      id: plugin.id,
      kind: 'plugin',
      label: plugin.title,
      token: pluginMentionText(plugin),
      title: `Plugin: ${plugin.title}`,
    });
  }
  if (activePluginRecord && !pluginSeen.has(activePluginRecord.id)) {
    entities.push({
      id: activePluginRecord.id,
      kind: 'plugin',
      label: activePluginRecord.title,
      token: pluginMentionText(activePluginRecord),
      title: `Plugin: ${activePluginRecord.title}`,
    });
  }
  const skillSeen = new Set<string>();
  for (const skill of skillOptions) {
    if (skillSeen.has(skill.id)) continue;
    skillSeen.add(skill.id);
    entities.push({
      id: skill.id,
      kind: 'skill',
      label: skill.name,
      token: inlineMentionToken(skill.name),
      title: `Skill: ${skill.name}`,
    });
    if (skill.id !== skill.name) {
      entities.push({
        id: skill.id,
        kind: 'skill',
        label: skill.id,
        token: inlineMentionToken(skill.id),
        title: `Skill: ${skill.name}`,
      });
    }
  }
  if (activeSkillId && activeSkillTitle && !skillSeen.has(activeSkillId)) {
    entities.push({
      id: activeSkillId,
      kind: 'skill',
      label: activeSkillTitle,
      token: inlineMentionToken(activeSkillTitle),
      title: `Skill: ${activeSkillTitle}`,
    });
  }
  return entities;
}

function FooterInputOption({
  field,
  value,
  designSystems,
  onChange,
  t,
}: {
  field: InputFieldSpec;
  value: unknown;
  designSystems: DesignSystemSummary[];
  onChange: (value: unknown) => void;
  t: ReturnType<typeof useT>;
}) {
  const label = footerInputLabel(field, t);
  if (field.name === 'speakerNotes') {
    const checked = footerSpeakerNotesEnabled(value);
    return (
      <button
        type="button"
        className={`home-hero__footer-switch${checked ? ' is-on' : ''}`}
        aria-label={label}
        aria-pressed={checked}
        data-testid="home-hero-footer-option-speakerNotes"
        onClick={() => onChange(checked ? 'no speaker notes' : 'include speaker notes')}
      >
        <span>{t('homeHero.footer.speakerNotes')}</span>
        <i aria-hidden />
      </button>
    );
  }
  if (field.name === 'designSystem') {
    // The composer binds its design-system choice as a TITLE string in the
    // plugin input (used by the apply query template). The shared picker is
    // id-based, so adapt: "不指定 / No design system" (or an unset value) maps
    // to a null id; otherwise resolve the title to its system id.
    const noneTitle = t('designSystemPicker.noneTitle');
    const currentTitle = value === undefined || value === null ? '' : String(value).trim();
    const selectedId =
      currentTitle && currentTitle !== noneTitle && currentTitle !== 'the active project design system'
        ? designSystems.find((system) => system.title === currentTitle)?.id ?? null
        : null;
    return (
      <DesignSystemPicker
        variant="footer"
        label={label}
        designSystems={designSystems}
        selectedId={selectedId}
        onChange={(id) =>
          onChange(id == null ? noneTitle : designSystems.find((system) => system.id === id)?.title ?? noneTitle)
        }
      />
    );
  }
  if (field.type === 'select' && Array.isArray(field.options)) {
    return (
      <FooterSelectOption
        fieldName={field.name}
        label={label}
        value={value === undefined || value === null ? '' : String(value)}
        options={[
          ...(field.placeholder ? [{ value: '', label: field.placeholder }] : []),
          ...field.options.map((option) => ({
            value: option,
            label: footerInputValueLabel(field, option, t),
            icon: footerInputValueIcon(field, option),
            modelIcon: field.name === 'model' ? modelOptionIcon(option, footerInputValueLabel(field, option, t)) : undefined,
            ratioIcon: field.name === 'ratio' ? ratioOptionIcon(option) : undefined,
          })),
        ]}
        onChange={onChange}
      />
    );
  }
  return (
    <label className="home-hero__footer-option home-hero__footer-option--text" data-field-name={field.name}>
      <span>{label}</span>
      <input
        value={value === undefined || value === null ? '' : String(value)}
        onChange={(event) => onChange(event.target.value)}
        placeholder={field.placeholder ?? ''}
        aria-label={label}
        data-testid={`home-hero-footer-option-${field.name}`}
      />
    </label>
  );
}

function FooterSelectOption({
  fieldName,
  label,
  value,
  options,
  searchable = false,
  searchPlaceholder,
  onChange,
}: {
  fieldName: string;
  label: string;
  value: string;
  options: FooterSelectItemOption[];
  searchable?: boolean;
  searchPlaceholder?: string;
  onChange: (value: unknown) => void;
}) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState('');
  const ref = useRef<HTMLDivElement | null>(null);
  const selected = options.find((option) => option.value === value) ?? options[0];
  const visibleOptions = useMemo(() => {
    const query = search.trim().toLowerCase();
    if (!query) return options;
    return options.filter((option) => (
      option.label.toLowerCase().includes(query) ||
      option.value.toLowerCase().includes(query) ||
      (option.description ?? '').toLowerCase().includes(query) ||
      (option.meta ?? '').toLowerCase().includes(query) ||
      (option.group ?? '').toLowerCase().includes(query)
    ));
  }, [options, search]);
  const groupedOptions = useMemo(() => {
    const groups: { label: string | null; options: FooterSelectItemOption[] }[] = [];
    for (const option of visibleOptions) {
      const groupLabel = option.group ?? null;
      const last = groups[groups.length - 1];
      if (last && last.label === groupLabel) {
        last.options.push(option);
      } else {
        groups.push({ label: groupLabel, options: [option] });
      }
    }
    return groups;
  }, [visibleOptions]);
  useEffect(() => {
    if (!open) return;
    const closeOnPointer = (event: PointerEvent) => {
      const target = event.target;
      if (target instanceof Node && ref.current?.contains(target)) return;
      setOpen(false);
    };
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false);
    };
    document.addEventListener('pointerdown', closeOnPointer);
    document.addEventListener('keydown', closeOnEscape);
    return () => {
      document.removeEventListener('pointerdown', closeOnPointer);
      document.removeEventListener('keydown', closeOnEscape);
    };
  }, [open]);
  useEffect(() => {
    if (!open) setSearch('');
  }, [open]);

  return (
    <div
      ref={ref}
      className={`home-hero__footer-option home-hero__footer-option--select${open ? ' is-open' : ''}`}
      data-field-name={fieldName}
    >
      <span>{label}</span>
      <button
        type="button"
        className="home-hero__footer-select-trigger"
        aria-label={label}
        aria-haspopup="listbox"
        aria-expanded={open}
        data-testid={`home-hero-footer-option-${fieldName}`}
        onClick={() => setOpen((prev) => !prev)}
      >
        {selected?.preview ? <DesignSystemOptionPreview option={selected.preview} compact /> : null}
        {selected?.icon ? <FooterOptionIcon name={selected.icon} compact /> : null}
        {selected?.modelIcon ? <ModelOptionIcon icon={selected.modelIcon} compact /> : null}
        {selected?.ratioIcon ? <RatioOptionIcon icon={selected.ratioIcon} compact /> : null}
        <span className="home-hero__footer-select-label">{selected?.label ?? value}</span>
        <Icon name="chevron-down" size={12} aria-hidden />
      </button>
      {open ? (
        <div
          className={`home-hero__footer-select-menu${searchable ? ' home-hero__footer-select-menu--searchable' : ''}`}
          role="listbox"
          data-testid={`home-hero-footer-option-${fieldName}-menu`}
        >
          {searchable ? (
            <div className="home-hero__footer-select-search">
              <input
                value={search}
                onChange={(event) => setSearch(event.target.value)}
                placeholder={searchPlaceholder}
                aria-label={searchPlaceholder ?? label}
                autoFocus
                data-testid={`home-hero-footer-option-${fieldName}-search`}
              />
              <div className="home-hero__footer-select-count">
                {t('homeHero.footer.availableCount', { n: visibleOptions.length })}
              </div>
            </div>
          ) : null}
          {groupedOptions.length === 0 ? (
            <div className="home-hero__footer-select-empty">{t('homeHero.footer.noMatches')}</div>
          ) : (
            groupedOptions.map((group, index) => (
              <div
                className="home-hero__footer-select-group"
                key={`${group.label ?? 'ungrouped'}:${group.options[0]?.value ?? index}`}
              >
                {group.label ? (
                  <div className="home-hero__footer-select-group-label">{group.label}</div>
                ) : null}
                {group.options.map((option) => (
                  <button
                    key={option.value}
                    type="button"
                    role="option"
                    aria-selected={option.value === value}
                    className={`home-hero__footer-select-item${option.value === value ? ' is-selected' : ''}`}
                    onClick={() => {
                      onChange(option.submitValue ?? option.value);
                      setOpen(false);
                    }}
                  >
                    {option.preview ? <DesignSystemOptionPreview option={option.preview} /> : null}
                    {option.icon ? <FooterOptionIcon name={option.icon} /> : null}
                    {option.modelIcon ? <ModelOptionIcon icon={option.modelIcon} /> : null}
                    {option.ratioIcon ? <RatioOptionIcon icon={option.ratioIcon} /> : null}
                    <span className="home-hero__footer-select-copy">
                      <span className="home-hero__footer-select-label">{option.label}</span>
                      {option.description ? (
                        <span className="home-hero__footer-select-description">{option.description}</span>
                      ) : null}
                    </span>
                    {option.meta ? <span className="home-hero__footer-select-meta">{option.meta}</span> : null}
                    {option.value === value ? <Icon name="check" size={14} aria-hidden /> : null}
                  </button>
                ))}
              </div>
            ))
          )}
        </div>
      ) : null}
    </div>
  );
}

interface FooterSelectItemOption {
  value: string;
  submitValue?: string;
  label: string;
  group?: string;
  icon?: IconName;
  description?: string;
  meta?: string;
  modelIcon?: ModelOptionIconSpec;
  ratioIcon?: RatioOptionIconSpec;
  preview?: {
    title: string;
    swatches?: string[];
    logoUrl?: string;
  };
}

interface ModelOptionIconSpec {
  label: string;
  tone:
    | 'openai'
    | 'dalle'
    | 'seed'
    | 'sense'
    | 'grok'
    | 'google'
    | 'router'
    | 'flux'
    | 'elevenlabs'
    | 'fishaudio'
    | 'minimax'
    | 'suno'
    | 'audio'
    | 'custom';
  src?: string;
}

interface RatioOptionIconSpec {
  width: number;
  height: number;
  tone: 'square' | 'wide' | 'tall' | 'standard' | 'portrait' | 'custom';
}

function FooterOptionIcon({
  name,
  compact = false,
}: {
  name: IconName;
  compact?: boolean;
}) {
  return (
    <span
      className={`home-hero__footer-option-icon${compact ? ' home-hero__footer-option-icon--compact' : ''}`}
      aria-hidden
    >
      <Icon name={name} size={13} />
    </span>
  );
}

function ModelOptionIcon({
  icon,
  compact = false,
}: {
  icon: ModelOptionIconSpec;
  compact?: boolean;
}) {
  return (
    <span
      className={`home-hero__model-option-icon home-hero__model-option-icon--${icon.tone}${compact ? ' home-hero__model-option-icon--compact' : ''}`}
      aria-hidden
    >
      {icon.src ? <img src={icon.src} alt="" draggable={false} /> : icon.label}
    </span>
  );
}

function RatioOptionIcon({
  icon,
  compact = false,
}: {
  icon: RatioOptionIconSpec;
  compact?: boolean;
}) {
  return (
    <span
      className={`home-hero__ratio-option-icon home-hero__ratio-option-icon--${icon.tone}${compact ? ' home-hero__ratio-option-icon--compact' : ''}`}
      aria-hidden
    >
      <i style={{ width: icon.width, height: icon.height }} />
    </span>
  );
}

function DesignSystemOptionPreview({
  option,
  compact = false,
}: {
  option: { title: string; swatches?: string[]; logoUrl?: string };
  compact?: boolean;
}) {
  const swatches = (option.swatches ?? []).filter(Boolean).slice(0, compact ? 2 : 3);
  const initial = option.title.trim().charAt(0).toUpperCase() || 'D';
  return (
    <span
      className={`home-hero__ds-option-preview${compact ? ' home-hero__ds-option-preview--compact' : ''}`}
      aria-hidden
    >
      {option.logoUrl ? (
        <img src={option.logoUrl} alt="" loading="lazy" />
      ) : swatches.length > 0 ? (
        swatches.map((swatch, index) => (
          <i key={`${swatch}-${index}`} style={{ background: swatch }} />
        ))
      ) : (
        <b>{initial}</b>
      )}
    </span>
  );
}

function footerInputLabel(field: InputFieldSpec, t: ReturnType<typeof useT>): string {
  switch (field.name) {
    case 'designSystem':
      return t('homeHero.footer.designSystem');
    case 'fidelity':
      return t('newproj.fidelityLabel');
    case 'speakerNotes':
      return t('homeHero.footer.speakerNotes');
    case 'model':
      return t('newproj.modelLabel');
    case 'ratio':
      return t('homeHero.footer.ratio');
    case 'duration':
      return t('homeHero.footer.duration');
    case 'resolution':
      return t('homeHero.footer.resolution');
    default:
      return field.label ?? field.name;
  }
}

function footerInputValueLabel(field: InputFieldSpec, value: string, t: ReturnType<typeof useT>): string {
  if (field.name === 'fidelity') {
    if (value === 'wireframe') return t('newproj.fidelityWireframe');
    if (value === 'high-fidelity') return t('newproj.fidelityHigh');
  }
  if (field.name === 'speakerNotes') {
    return footerSpeakerNotesEnabled(value) ? t('homeHero.footer.speakerNotes') : t('homeHero.footer.noSpeakerNotes');
  }
  return optionLabelMap(field)[value] ?? value;
}

function footerSpeakerNotesEnabled(value: unknown): boolean {
  if (typeof value === 'boolean') return value;
  if (value === undefined || value === null) return false;
  const normalized = String(value).trim().toLowerCase();
  if (!normalized) return false;
  return !(
    normalized === 'false' ||
    normalized === 'no' ||
    normalized === 'none' ||
    normalized.includes('no speaker')
  );
}

function footerInputValueIcon(field: InputFieldSpec, value: string): IconName | undefined {
  if (field.name === 'fidelity') {
    if (value === 'wireframe') return 'grid';
    if (value === 'high-fidelity') return 'sparkles';
  }
  return undefined;
}

function modelOptionIcon(value: string, label: string): ModelOptionIconSpec {
  const normalized = `${value} ${label}`.toLowerCase();
  if (normalized.includes('dall-e')) return { label: 'OpenAI', tone: 'dalle', src: '/model-icons/openai.svg' };
  if (normalized.includes('gpt-image') || normalized.includes('openai') || normalized.includes('sora')) {
    return { label: 'OpenAI', tone: 'openai', src: '/model-icons/openai.svg' };
  }
  if (normalized.includes('seedream') || normalized.includes('seededit') || normalized.includes('seedance') || normalized.includes('doubao') || normalized.includes('bytedance')) {
    return { label: 'ByteDance', tone: 'seed', src: '/model-icons/bytedance.svg' };
  }
  if (normalized.includes('senseaudio')) return { label: 'SA', tone: 'sense' };
  if (normalized.includes('grok') || normalized.includes('xai') || normalized.includes('xai/')) {
    return { label: 'xAI', tone: 'grok', src: '/model-icons/x.svg' };
  }
  if (normalized.includes('gemini') || normalized.includes('imagen') || normalized.includes('veo') || normalized.includes('google') || normalized.includes('nano-banana')) {
    return { label: 'Google Gemini', tone: 'google', src: '/model-icons/google-gemini.svg' };
  }
  if (normalized.includes('flux') || normalized.includes('bfl') || normalized.includes('black-forest')) {
    return { label: 'FLUX', tone: 'flux', src: '/model-icons/flux.svg' };
  }
  if (normalized.includes('openrouter')) return { label: 'OpenRouter', tone: 'router', src: '/model-icons/openrouter.svg' };
  if (normalized.includes('imagerouter') || normalized.includes('/')) return { label: 'IR', tone: 'router' };
  if (normalized.includes('eleven')) {
    return { label: 'ElevenLabs', tone: 'elevenlabs', src: '/model-icons/elevenlabs.svg' };
  }
  if (normalized.includes('fish')) {
    return { label: 'Fish Audio', tone: 'fishaudio', src: '/model-icons/fishaudio.svg' };
  }
  if (normalized.includes('minimax')) {
    return { label: 'MiniMax', tone: 'minimax', src: '/model-icons/minimax.svg' };
  }
  if (normalized.includes('suno')) return { label: 'Suno', tone: 'suno', src: '/model-icons/suno.svg' };
  if (
    normalized.includes('udio') ||
    normalized.includes('audio') ||
    normalized.includes('voice')
  ) {
    return { label: modelInitials(label), tone: 'audio' };
  }
  return { label: modelInitials(label || value), tone: 'custom' };
}

function modelInitials(input: string): string {
  const cleaned = input
    .replace(/^[^a-z0-9]+/i, '')
    .replace(/^(gpt|model)[-_ ]*/i, '')
    .trim();
  const parts = cleaned.split(/[^a-z0-9]+/i).filter(Boolean);
  const initials = parts.length >= 2
    ? `${parts[0]?.[0] ?? ''}${parts[1]?.[0] ?? ''}`
    : (parts[0] ?? cleaned).slice(0, 2);
  return initials.toUpperCase() || 'M';
}

function ratioOptionIcon(value: string): RatioOptionIconSpec {
  const match = value.trim().match(/^(\d+(?:\.\d+)?)\s*[:x/]\s*(\d+(?:\.\d+)?)$/i);
  const rawWidth = Number(match?.[1] ?? 1);
  const rawHeight = Number(match?.[2] ?? 1);
  const ratioWidth = Number.isFinite(rawWidth) && rawWidth > 0 ? rawWidth : 1;
  const ratioHeight = Number.isFinite(rawHeight) && rawHeight > 0 ? rawHeight : 1;
  const maxEdge = 17;
  const scale = maxEdge / Math.max(ratioWidth, ratioHeight);
  const width = Math.max(8, Math.round(ratioWidth * scale));
  const height = Math.max(8, Math.round(ratioHeight * scale));
  const normalized = `${ratioWidth}:${ratioHeight}`;
  const tone = (() => {
    if (normalized === '1:1') return 'square';
    if (normalized === '16:9') return 'wide';
    if (normalized === '9:16') return 'tall';
    if (normalized === '4:3') return 'standard';
    if (normalized === '3:4') return 'portrait';
    return ratioWidth > ratioHeight ? 'wide' : ratioHeight > ratioWidth ? 'tall' : 'custom';
  })();
  return { width, height, tone };
}

function optionLabelMap(field: InputFieldSpec): Record<string, string> {
  const labels = (field as { optionLabels?: unknown }).optionLabels;
  return labels && typeof labels === 'object' && !Array.isArray(labels)
    ? labels as Record<string, string>
    : {};
}

function stripHomeMentionToken(value: string, label: string): string {
  const token = inlineMentionToken(label);
  return value.replace(
    new RegExp(`(^|[\\s([{"'])${escapeRegExp(token)}(?=$|\\s|[.,;:!?)}\\]"'])([^\\S\\r\\n])?`, 'g'),
    '$1',
  );
}

function fileMatchesQuery(file: File, query: string): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  return [file.name, file.type || '']
    .join(' ')
    .toLowerCase()
    .includes(q);
}

function pluginMatchesQuery(plugin: InstalledPluginRecord, query: string, locale: Locale): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  return [
    plugin.title,
    localizePluginTitle(locale, plugin),
    plugin.id,
    plugin.sourceKind,
    plugin.manifest?.description ?? '',
    localizePluginDescription(locale, plugin),
    ...(plugin.manifest?.tags ?? []),
  ]
    .join(' ')
    .toLowerCase()
    .includes(q);
}

function skillMatchesQuery(skill: SkillSummary, query: string, locale: Locale): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  return [
    skill.id,
    skill.name,
    localizeSkillName(locale, skill),
    skill.description,
    localizeSkillDescription(locale, skill),
    skill.mode,
    skill.surface ?? '',
    ...skill.triggers,
  ]
    .join(' ')
    .toLowerCase()
    .includes(q);
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function getPluginSourceLabel(plugin: InstalledPluginRecord): string {
  return plugin.sourceKind === 'bundled' ? 'Official' : 'My plugin';
}

function getPluginQueryPreview(plugin: InstalledPluginRecord): string {
  const raw = plugin.manifest?.od?.useCase?.query;
  const value =
    typeof raw === 'string'
      ? raw
      : raw && typeof raw === 'object' && !Array.isArray(raw)
        ? raw.en ?? raw['zh-CN'] ?? Object.values(raw).find((entry): entry is string => (
            typeof entry === 'string' && entry.length > 0
          )) ?? ''
        : '';
  const trimmed = value.replace(/\s+/g, ' ').trim();
  return trimmed.length > 96 ? `${trimmed.slice(0, 96)}…` : trimmed;
}

/**
 * The staged-attachment band: one nowrap row of chips that scrolls sideways.
 * Once the chips outrun the card, the overflowing edge gets a mask in the
 * card's own fill with a paging button on top, so the row reads as "there is
 * more this way" instead of a chip silently sliced off at the border.
 */
function AttachmentBand({ ariaLabel, children }: { ariaLabel?: string; children: ReactNode }) {
  const t = useT();
  const scrollerRef = useRef<HTMLDivElement | null>(null);
  const [edges, setEdges] = useState({ start: false, end: false });

  useEffect(() => {
    const el = scrollerRef.current;
    if (!el) return undefined;
    const measure = () => {
      const max = el.scrollWidth - el.clientWidth;
      // 1px of slack: fractional scroll offsets (page zoom, trackpad momentum)
      // otherwise strand the arrow at either end of the track.
      const next =
        max > 1
          ? { start: el.scrollLeft > 1, end: el.scrollLeft < max - 1 }
          : { start: false, end: false };
      setEdges((prev) => (prev.start === next.start && prev.end === next.end ? prev : next));
    };
    measure();
    el.addEventListener('scroll', measure, { passive: true });
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(measure) : null;
    ro?.observe(el);
    // Staging a file grows the row's scrollWidth without touching the
    // scroller's own box, so ResizeObserver alone never fires — watch the
    // subtree for added/removed chips too. (`.home-hero__active-file-group` is
    // `display: contents`, so its chips are NOT direct children here.)
    const mo = typeof MutationObserver !== 'undefined' ? new MutationObserver(measure) : null;
    mo?.observe(el, { childList: true, subtree: true });
    return () => {
      el.removeEventListener('scroll', measure);
      ro?.disconnect();
      mo?.disconnect();
    };
  }, []);

  const page = (direction: 1 | -1) => {
    const el = scrollerRef.current;
    if (!el) return;
    // Just under a full viewport so the chip at the edge stays half in frame
    // and the jump reads as continuous.
    el.scrollBy({ left: direction * Math.max(120, el.clientWidth * 0.8), behavior: 'smooth' });
  };

  return (
    <div className="home-hero__active-band">
      <div className="home-hero__active" ref={scrollerRef} aria-label={ariaLabel}>
        {children}
      </div>
      {edges.start ? (
        <>
          <span className="home-hero__active-fade home-hero__active-fade--start" aria-hidden />
          <button
            type="button"
            className="home-hero__active-page home-hero__active-page--prev"
            data-testid="home-hero-attachments-prev"
            aria-label={t('homeHero.attachmentsScrollPrev')}
            onClick={() => page(-1)}
          >
            <Icon name="chevron-left" size={16} />
          </button>
        </>
      ) : null}
      {edges.end ? (
        <>
          <span className="home-hero__active-fade home-hero__active-fade--end" aria-hidden />
          <button
            type="button"
            className="home-hero__active-page home-hero__active-page--next"
            data-testid="home-hero-attachments-next"
            aria-label={t('homeHero.attachmentsScrollNext')}
            onClick={() => page(1)}
          >
            <Icon name="chevron-right" size={16} />
          </button>
        </>
      ) : null}
    </div>
  );
}

interface ShortcutsMenuProps {
  activeChipId: string | null;
  pendingChipId: string | null;
  pendingPluginId: string | null;
  pluginsLoading: boolean;
  open: boolean;
  refNode: RefObject<HTMLDivElement>;
  onOpenChange: (open: boolean) => void;
  onPickChip: (chip: HomeHeroChip) => void;
}

function ShortcutsMenu({
  activeChipId,
  pendingChipId,
  pendingPluginId,
  pluginsLoading,
  open,
  refNode,
  onOpenChange,
  onPickChip,
}: ShortcutsMenuProps) {
  const t = useT();
  const shortcuts = useMemo(() => chipsForGroup('migrate'), []);
  const disabled = pluginsLoading || pendingPluginId !== null;
  const hasActiveShortcut = shortcuts.some((chip) => chip.id === activeChipId);
  const hasPendingShortcut = shortcuts.some((chip) => chip.id === pendingChipId);
  const triggerClass = [
    'home-hero__type-tab',
    'home-hero__type-tab--more',
    hasActiveShortcut ? 'is-active' : '',
    hasPendingShortcut ? 'is-pending' : '',
  ].filter(Boolean).join(' ');

  // The trigger lives inside the horizontally-scrolling rail, whose
  // `overflow-x: auto` also clips vertically — so an in-flow dropdown gets
  // truncated. Portal the panel to the body with fixed positioning anchored to
  // the trigger, and keep it aligned as the rail scrolls or the window resizes.
  const triggerRef = useRef<HTMLButtonElement>(null);
  const [panelPos, setPanelPos] = useState<{ top: number; right: number } | null>(
    null,
  );
  useEffect(() => {
    if (!open) {
      setPanelPos(null);
      return;
    }
    const update = () => {
      const el = triggerRef.current;
      if (!el) return;
      const rect = el.getBoundingClientRect();
      setPanelPos({
        top: Math.round(rect.bottom + 6),
        right: Math.round(window.innerWidth - rect.right),
      });
    };
    update();
    window.addEventListener('resize', update);
    // Capture phase: scroll events don't bubble, so this is how the panel
    // follows the trigger when the rail itself scrolls.
    window.addEventListener('scroll', update, true);
    return () => {
      window.removeEventListener('resize', update);
      window.removeEventListener('scroll', update, true);
    };
  }, [open]);
  return (
    <div
      ref={refNode}
      className="home-hero__shortcut-menu"
      data-testid="home-hero-shortcuts"
      data-rail-group="migrate"
    >
      <button
        ref={triggerRef}
        type="button"
        className={triggerClass}
        data-testid="home-hero-shortcuts-trigger"
        disabled={disabled}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={t('homeHero.moreShortcuts')}
        title={t('homeHero.moreShortcuts')}
        onClick={() => onOpenChange(!open)}
      >
        <Icon name="more-horizontal" size={16} className="home-hero__type-tab-icon" />
      </button>
      {open && panelPos
        ? createPortal(
        <div
          className="home-hero__shortcut-menu-panel"
          role="menu"
          aria-label={t('homeHero.moreShortcuts')}
          data-testid="home-hero-shortcuts-menu"
          data-shortcuts-panel=""
          data-rail-group="migrate"
          style={{ position: 'fixed', top: panelPos.top, right: panelPos.right }}
        >
          {shortcuts.map((chip) => {
            const isActive = activeChipId === chip.id;
            const isPending = pendingChipId === chip.id;
            const cls = ['home-hero__shortcut-menu-item'];
            if (isActive) cls.push('is-active');
            if (isPending) cls.push('is-pending');
            return (
              <button
                key={chip.id}
                type="button"
                role="menuitem"
                className={cls.join(' ')}
                data-chip-id={chip.id}
                data-testid={`home-hero-rail-${chip.id}`}
                disabled={pluginsLoading || isPending || pendingPluginId !== null}
                title={homeHeroChipTitle(chip, t)}
                onClick={() => onPickChip(chip)}
              >
                <Icon name={chip.icon} size={14} className="home-hero__shortcut-menu-icon" />
                <span>{homeHeroChipLabel(chip.id, t)}</span>
              </button>
            );
          })}
        </div>,
          document.body,
        )
        : null}
    </div>
  );
}

// The hover "what happens next" line — describes how the scenario will be
// consumed once picked (e.g. "Open a chat that builds a clickable prototype").
function homeHeroChipTitle(chip: HomeHeroChip, t: ReturnType<typeof useT>): string {
  switch (chip.id) {
    case 'prototype': return t('homeHero.chip.prototypeNext');
    case 'web-clone': return t('homeHero.chip.webCloneNext');
    case 'wireframe': return t('homeHero.chip.wireframeNext');
    case 'mobile': return t('homeHero.chip.mobileNext');
    case 'deck': return t('homeHero.chip.deckNext');
    case 'document': return t('homeHero.chip.documentNext');
    case 'image': return t('homeHero.chip.imageNext');
    case 'video': return t('homeHero.chip.videoNext');
    case 'audio': return t('homeHero.chip.audioNext');
    case 'live-artifact': return t('homeHero.chip.liveArtifactHint');
    case 'hyperframes': return t('homeHero.chip.hyperframesHint');
    case 'create-brand-kit': return t('homeHero.chip.createBrandKitHint');
    case 'create-plugin': return t('homeHero.chip.createPluginHint');
    case 'figma': return t('homeHero.chip.figmaHint');
    case 'template': return t('homeHero.chip.templateHint');
    default: return homeHeroChipLabel(chip.id, t);
  }
}
