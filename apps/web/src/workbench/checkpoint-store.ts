import type {
  ContextPanelTab,
  DepartmentInfo,
  DraftCheckpoint,
  FeatureGroup,
  IntakePlacementStrategy,
  IntakeProposal,
  LocalizedText,
  PrdCompletenessResult,
  ProjectSummary,
  PromotedDesignComponent,
  PrototypeScreen,
  RequirementItem,
  RequirementSection,
  SmartReferenceItem,
  WorkbenchLocale,
  WorkbenchTheme,
} from './types';

export const MAX_CHECKPOINTS_PER_REQ = 30;
export const WORKBENCH_PREFS_STORAGE_KEY = 'od.workbench.prefs.v1';

export type CheckpointStore = Record<string, DraftCheckpoint[]>;

export interface CreateCheckpointInput {
  projectId: string;
  reqId: string;
  label: string;
  sections: RequirementSection[];
  prototypeData: Record<string, Record<string, unknown>>;
  feishuSynced: boolean;
}

export interface CreateCheckpointResult {
  store: CheckpointStore;
  checkpoint: DraftCheckpoint;
}

export interface RollbackCheckpointResult {
  store: CheckpointStore;
  sections: RequirementSection[];
  prototypeData: Record<string, Record<string, unknown>>;
  checkpoint: DraftCheckpoint;
}

export interface WorkbenchPersistedPrefs {
  locale: WorkbenchLocale;
  theme: WorkbenchTheme;
  sidebarCollapsed: boolean;
  contextPanelTab: ContextPanelTab;
  lastProjectId?: string;
}

const DEFAULT_PREFS: WorkbenchPersistedPrefs = {
  locale: 'zh',
  theme: 'light',
  sidebarCollapsed: false,
  contextPanelTab: 'ai',
};

/**
 * Resolves localized text for the active workbench locale with non-empty fallback.
 */
export function tr(text: LocalizedText, locale: WorkbenchLocale): string {
  const primary = locale === 'en' ? text.en : text.zh;
  if (primary.length > 0) return primary;
  return locale === 'en' ? text.zh : text.en;
}

function deepClone<T>(value: T): T {
  if (typeof globalThis.structuredClone === 'function') {
    return globalThis.structuredClone(value);
  }
  return JSON.parse(JSON.stringify(value)) as T;
}

function generateCheckpointId(): string {
  const rand = Math.random().toString(36).slice(2, 8);
  return `cp_${Date.now().toString(36)}_${rand}`;
}

/**
 * Prepends an immutable deep-cloned `DraftCheckpoint` (capped at 30 per requirement)
 * for AI-Native pre-write auto-save without mutating the caller's store or inputs.
 */
export function createCheckpoint(
  store: CheckpointStore,
  input: CreateCheckpointInput,
): CreateCheckpointResult {
  const existing = store[input.reqId] ?? [];
  const checkpoint: DraftCheckpoint = {
    id: generateCheckpointId(),
    projectId: input.projectId,
    reqId: input.reqId,
    label: input.label,
    createdAt: new Date().toISOString(),
    sections: deepClone(input.sections),
    prototypeData: deepClone(input.prototypeData),
    feishuSynced: input.feishuSynced,
  };
  const nextList = [checkpoint, ...existing].slice(0, MAX_CHECKPOINTS_PER_REQ);
  return {
    store: {
      ...store,
      [input.reqId]: nextList,
    },
    checkpoint: deepClone(checkpoint),
  };
}

/**
 * Restores sections and prototype fixture overrides from a checkpoint and marks
 * newer checkpoints as rolled back without discarding history.
 */
export function rollbackToCheckpoint(
  store: CheckpointStore,
  reqId: string,
  checkpointId: string,
): RollbackCheckpointResult | null {
  const list = store[reqId];
  if (!list || list.length === 0) return null;

  const targetIndex = list.findIndex((item) => item.id === checkpointId);
  if (targetIndex < 0) return null;

  const target = list[targetIndex];
  if (!target) return null;

  const nextList = list.map((item, idx) => {
    if (idx < targetIndex) {
      return { ...item, rolledBack: true };
    }
    if (idx === targetIndex) {
      return { ...item, rolledBack: false };
    }
    return item;
  });

  const restoredTarget = nextList[targetIndex] ?? target;
  return {
    store: {
      ...store,
      [reqId]: nextList,
    },
    sections: deepClone(target.sections),
    prototypeData: deepClone(target.prototypeData),
    checkpoint: deepClone(restoredTarget),
  };
}

interface CompletenessDimension {
  key: PrdCompletenessResult['missingChecks'][number]['key'];
  label: LocalizedText;
  keyPattern: RegExp;
  textPattern: RegExp;
}

const COMPLETENESS_DIMENSIONS: readonly CompletenessDimension[] = [
  {
    key: 'goal',
    label: { zh: '业务目标与场景背景', en: 'Business Goal & Background' },
    keyPattern: /goal|overview|background|objective|purpose|scope|summary|intro|target/i,
    textPattern: /目标|背景|概述|目的|价值|场景|定位|goal|objective|background|purpose|overview|problem/i,
  },
  {
    key: 'rules',
    label: { zh: '核心业务规则与校验条件', en: 'Core Business Rules & Validation' },
    keyPattern: /rule|logic|validation|constraint|flow|spec|config|field|threshold|limit|quota/i,
    textPattern: /规则|逻辑|校验|约束|限制|阈值|上限|下限|流程|配置|字段|rule|validation|constraint|limit|threshold|logic|policy|workflow/i,
  },
  {
    key: 'edge_cases',
    label: { zh: '边界条件与异常处理', en: 'Edge Cases & Error Handling' },
    keyPattern: /edge|error|exception|fallback|empty|timeout|boundary|failure/i,
    textPattern: /边界|异常|错误|空状态|超时|降级|重试|失败|冲突|edge|exception|error|empty|timeout|fallback|boundary|conflict|failure/i,
  },
  {
    key: 'permissions',
    label: { zh: '角色权限与访问控制', en: 'Roles & Access Permissions' },
    keyPattern: /perm|auth|role|access|rbac|security|visibility/i,
    textPattern: /权限|角色|鉴权|访问控制|管理员|成员|只读|可见性|permission|role|auth|rbac|access|admin|member|owner|readonly|security/i,
  },
  {
    key: 'acceptance',
    label: { zh: '量化验收标准 (AC)', en: 'Acceptance Criteria (AC)' },
    keyPattern: /accept|criteria|metric|kpi|verify|test|dod|definition/i,
    textPattern: /验收|标准|指标|测试|完成定义|通过条件|given|when|then|acceptance|criteria|metric|kpi|verify|dod/i,
  },
];

function hasMeaningfulSectionBody(section: RequirementSection): boolean {
  return section.body.zh.trim().length >= 4 || section.body.en.trim().length >= 4;
}

/**
 * Validates PRD completeness across 5 dimensions (`goal`, `rules`, `edge_cases`,
 * `permissions`, `acceptance`), returning a 0..100 score, pass flag, and missing items.
 */
export function validatePrdCompleteness(sections: RequirementSection[]): PrdCompletenessResult {
  const populated = sections.filter(hasMeaningfulSectionBody);
  const missingChecks: PrdCompletenessResult['missingChecks'] = [];

  for (const dim of COMPLETENESS_DIMENSIONS) {
    const matched = populated.some((sec) => {
      if (dim.keyPattern.test(sec.key)) return true;
      const combined = [
        sec.title.zh,
        sec.title.en,
        sec.body.zh,
        sec.body.en,
        ...(sec.keywords ?? []),
      ].join(' ');
      return dim.textPattern.test(combined);
    });
    if (!matched) {
      missingChecks.push({ key: dim.key, label: dim.label });
    }
  }

  const total = COMPLETENESS_DIMENSIONS.length;
  const score = Math.round(((total - missingChecks.length) / total) * 100);
  return {
    score,
    passed: missingChecks.length === 0,
    missingChecks,
  };
}

interface ExtractedThreshold {
  label: string;
  raw: string;
  numericValue: number;
  unit: string;
}

const THRESHOLD_RE = /([A-Za-z\u4e00-\u9fa5_-]{0,16})\s*[:：=]?\s*(\d+(?:\.\d+)?)\s*(%|ms|s|MB|GB|KB|px|秒|分钟|小时|天|个|条|次|人|项|元|rows?|items?|days?|hours?|minutes?|seconds?)?/giu;
const RESERVED_OVERRIDE_KEYS = new Set(['screenId', 'thresholds', 'rules', 'rows']);

function extractThresholdsFromText(text: string): ExtractedThreshold[] {
  const results: ExtractedThreshold[] = [];
  for (const match of text.matchAll(THRESHOLD_RE)) {
    const numStr = match[2];
    if (!numStr) continue;
    const numericValue = Number(numStr);
    if (!Number.isFinite(numericValue)) continue;
    const unit = (match[3] ?? '').trim();
    const label = (match[1] ?? '').trim();
    const raw = unit ? `${numStr} ${unit}` : numStr;
    results.push({ label, raw, numericValue, unit });
  }
  return results;
}

function extractRuleClauses(text: string): string[] {
  return text
    .split(/[\n；;。]+/u)
    .map((line) => line.replace(/^[-*•\d.)\s]+/u, '').trim())
    .filter((line) => line.length >= 2);
}

function tokenizeSearchText(text: string): string[] {
  const normalized = text.toLowerCase();
  const latin = normalized.match(/[a-z0-9_-]{2,}/g) ?? [];
  const cjkRuns = normalized.match(/[\u4e00-\u9fa5]{2,}/g) ?? [];
  const cjkTokens: string[] = [];
  for (const run of cjkRuns) {
    cjkTokens.push(run);
    for (let i = 0; i <= run.length - 2; i += 1) {
      cjkTokens.push(run.slice(i, i + 2));
    }
  }
  return [...new Set([...latin, ...cjkTokens])];
}

function scoreTokenOverlap(queryTokens: readonly string[], candidateText: string): number {
  if (queryTokens.length === 0) return 0;
  const hay = candidateText.toLowerCase();
  let hits = 0;
  for (const token of queryTokens) {
    if (hay.includes(token)) hits += 1;
  }
  return hits;
}

/**
 * Extracts numeric thresholds and field rules from PRD sections into a data-driven
 * fixture override map for the target `PrototypeScreen` without rewriting template code.
 */
export function syncPrototypeDataFromSections(
  screen: PrototypeScreen,
  sections: RequirementSection[],
): Record<string, unknown> {
  const thresholds: Record<string, number | string> = {};
  const rules: Record<string, string[]> = {};
  const rows: Record<string, { value: string; numericValue?: number; sectionId: string; syncedFromText: string }> = {};
  const overrides: Record<string, unknown> = {
    screenId: screen.id,
    thresholds,
    rules,
    rows,
  };

  for (const section of sections) {
    const combinedBody = [section.body.zh, section.body.en].filter(Boolean).join('\n');
    const extracted = extractThresholdsFromText(combinedBody);
    extracted.forEach((item, idx) => {
      const slug = item.label
        ? `${section.key}_${item.label}`.replace(/\s+/g, '_')
        : `${section.key}_limit_${idx + 1}`;
      thresholds[slug] = item.numericValue;
    });

    const clauses = extractRuleClauses(section.body.zh || section.body.en);
    if (clauses.length > 0) {
      rules[section.key || section.id] = clauses;
    }
  }

  for (const row of screen.dataSchema.rows) {
    const rowTokens = tokenizeSearchText(
      `${row.label.zh} ${row.label.en} ${row.detail.zh} ${row.detail.en}`,
    );
    const linkedSection =
      sections.find((sec) => sec.id === row.sectionId)
      ?? sections.reduce<RequirementSection | undefined>((best, sec) => {
        const secText = `${sec.title.zh} ${sec.title.en} ${sec.body.zh} ${sec.body.en} ${(sec.keywords ?? []).join(' ')}`;
        const score = scoreTokenOverlap(rowTokens, secText);
        if (score <= 0) return best;
        if (!best) return sec;
        const bestText = `${best.title.zh} ${best.title.en} ${best.body.zh} ${best.body.en} ${(best.keywords ?? []).join(' ')}`;
        return score > scoreTokenOverlap(rowTokens, bestText) ? sec : best;
      }, undefined);

    if (!linkedSection) continue;

    const sectionBody = linkedSection.body.zh || linkedSection.body.en;
    const clauses = extractRuleClauses(sectionBody);
    const matchingClause =
      clauses.find((c) => scoreTokenOverlap(rowTokens, c) > 0)
      ?? clauses[0]
      ?? sectionBody.trim();

    const rowThresholds = extractThresholdsFromText(matchingClause);
    const baselineThresholds = extractThresholdsFromText(`${row.value.zh} ${row.value.en}`);
    const targetUnit = baselineThresholds[0]?.unit ?? '';
    const matchedThreshold =
      (targetUnit ? rowThresholds.find((t) => t.unit === targetUnit) : undefined)
      ?? rowThresholds[0];

    const syncedValue = matchedThreshold
      ? matchedThreshold.raw
      : (matchingClause || row.value.zh || row.value.en);

    rows[row.id] = {
      value: syncedValue,
      ...(matchedThreshold ? { numericValue: matchedThreshold.numericValue } : {}),
      sectionId: linkedSection.id,
      syncedFromText: matchingClause,
    };

    if (!RESERVED_OVERRIDE_KEYS.has(row.id)) {
      overrides[row.id] = matchedThreshold ? matchedThreshold.numericValue : syncedValue;
    }
  }

  return overrides;
}

interface BuiltInTemplateSpec {
  id: string;
  title: LocalizedText;
  description: LocalizedText;
  layoutHint: string;
  keywords: readonly string[];
}

const BUILTIN_REFERENCE_TEMPLATES: readonly BuiltInTemplateSpec[] = [
  {
    id: 'tpl-list-filter-drawer',
    title: { zh: '列表 + 筛选 + 右抽屉', en: 'List + Filter + Right Drawer' },
    description: {
      zh: '适用于多维检索、批量操作与详情侧滑查看的管理台主视图。',
      en: 'Admin primary view with multi-filter search, bulk actions, and slide-over detail drawer.',
    },
    layoutHint: 'list-filter-drawer',
    keywords: ['列表', '筛选', '搜索', '表格', '抽屉', '详情', '分页', '状态', '审批', 'list', 'table', 'filter', 'search', 'drawer', 'detail'],
  },
  {
    id: 'tpl-config-form-yaml',
    title: { zh: '配置表单 + YAML 双视图', en: 'Config Form + YAML Dual View' },
    description: {
      zh: '适用于策略配置、配额管理与声明式资源编辑，支持表单与源码实时联动。',
      en: 'Policy and quota configuration with live synchronized form and YAML dual view.',
    },
    layoutHint: 'config-form-yaml',
    keywords: ['配置', '表单', 'yaml', '策略', '规则', '配额', '参数', '校验', '保存', 'config', 'form', 'policy', 'rule', 'quota', 'schema'],
  },
  {
    id: 'tpl-metrics-drilldown',
    title: { zh: '监控指标下钻页', en: 'Monitoring Metrics Drilldown' },
    description: {
      zh: '适用于趋势图表、SLA 告警汇总及点击指标下钻到明细列表的分析页面。',
      en: 'Analytics dashboard with KPI cards, trend charts, SLA alerts, and detail drilldown.',
    },
    layoutHint: 'metrics-drilldown',
    keywords: ['监控', '指标', '统计', '趋势', '报表', '下钻', '告警', 'sla', '大盘', '分析', 'metric', 'monitor', 'chart', 'analytics', 'dashboard', 'drilldown'],
  },
  {
    id: 'tpl-version-compare-modal',
    title: { zh: '版本对比弹窗', en: 'Version Compare Modal' },
    description: {
      zh: '适用于多版本差异 Diff、变更高亮、确认冻结与快速回滚的对比弹窗。',
      en: 'Modal for multi-version diff highlighting, freeze confirmation, and rollback.',
    },
    layoutHint: 'version-compare-modal',
    keywords: ['版本', '对比', 'diff', '历史', '回滚', '变更', '弹窗', '确认', '审核', 'version', 'compare', 'history', 'rollback', 'modal', 'dialog', 'review'],
  },
];

export interface SmartReferenceContext {
  currentProjectId?: string;
  allProjects?: ProjectSummary[];
  allDepartments?: DepartmentInfo[];
  allScreens?: PrototypeScreen[];
  promotedComponents?: PromotedDesignComponent[];
}

/**
 * Scores existing `PrototypeScreen` items (current project + cross-project/department
 * screens when provided via `context`) alongside built-in dce6 standard templates and
 * returns the top 2–4 `SmartReferenceItem` candidates.
 */
export function matchSmartReferences(
  queryText: string,
  screens: PrototypeScreen[],
  currentReqId?: string,
  existingRefs?: SmartReferenceItem[],
  context?: SmartReferenceContext,
): SmartReferenceItem[] {
  const queryTokens = tokenizeSearchText(queryText);
  const existingSelectedIds = new Set(
    (existingRefs ?? [])
      .filter((ref) => ref.selected)
      .flatMap((ref) => (ref.screenId ? [ref.id, ref.screenId] : [ref.id])),
  );

  const projectMap = new Map<string, ProjectSummary>();
  for (const proj of context?.allProjects ?? []) {
    projectMap.set(proj.id, proj);
  }
  const deptMap = new Map<string, DepartmentInfo>();
  for (const dept of context?.allDepartments ?? []) {
    deptMap.set(dept.id, dept);
  }

  const combinedScreensMap = new Map<string, PrototypeScreen>();
  for (const scr of screens) {
    combinedScreensMap.set(scr.id, scr);
  }
  for (const scr of context?.allScreens ?? []) {
    if (!combinedScreensMap.has(scr.id)) {
      combinedScreensMap.set(scr.id, scr);
    }
  }
  const poolScreens = Array.from(combinedScreensMap.values());
  const activeProjectId = context?.currentProjectId ?? screens[0]?.projectId;

  interface ScoredCandidate {
    item: SmartReferenceItem;
    score: number;
    order: number;
  }

  const candidates: ScoredCandidate[] = [];
  let order = 0;

  for (const screen of poolScreens) {
    const isCrossProject = Boolean(activeProjectId && screen.projectId !== activeProjectId);
    const sourceProj = projectMap.get(screen.projectId);
    const sourceDept = sourceProj ? deptMap.get(sourceProj.deptId) : undefined;
    const searchable = [
      screen.name.zh,
      screen.name.en,
      screen.description.zh,
      screen.description.en,
      screen.kind,
      sourceProj?.name.zh ?? '',
      sourceProj?.name.en ?? '',
      ...screen.dataSchema.rows.map((r) => `${r.label.zh} ${r.label.en}`),
    ].join(' ');
    const baseScore = scoreTokenOverlap(queryTokens, searchable);
    // Prefer sibling requirements for reuse; boost matched cross-project screens too.
    const reuseBonus = currentReqId && screen.reqId !== currentReqId ? 0.5 : 0;
    const score = baseScore > 0 ? baseScore * 2 + reuseBonus : isCrossProject ? 0.25 : 0;

    const id = `ref-screen-${screen.id}`;
    candidates.push({
      score,
      order: order++,
      item: {
        id,
        kind: 'existing_screen',
        sourceScope: isCrossProject ? 'cross_project' : 'current_project',
        sourceProjectId: screen.projectId,
        ...(sourceProj ? { sourceProjectName: sourceProj.name } : {}),
        ...(sourceDept ? { departmentName: sourceDept.name } : {}),
        title: screen.name,
        description: screen.description,
        matchReason:
          baseScore > 0
            ? {
                zh: isCrossProject && sourceProj
                  ? `跨项目复用 · ${sourceProj.name.zh}（命中 ${baseScore} 词）`
                  : `复用已有页面（命中 ${baseScore} 个语义关键词）`,
                en: isCrossProject && sourceProj
                  ? `Cross-project · ${sourceProj.name.en} (${baseScore} hits)`
                  : `Reuses existing screen (${baseScore} semantic keyword matches)`,
              }
            : {
                zh: isCrossProject && sourceProj
                  ? `跨项目参考 · ${sourceProj.name.zh}`
                  : '项目内可参考的已有原型页面',
                en: isCrossProject && sourceProj
                  ? `Cross-project ref · ${sourceProj.name.en}`
                  : 'Existing prototype screen available for reference',
              },
        layoutHint: screen.kind,
        screenId: screen.id,
        selected: existingSelectedIds.has(id) || existingSelectedIds.has(screen.id),
      },
    });
  }

  for (const promoted of context?.promotedComponents ?? []) {
    const searchable = `${promoted.name.zh} ${promoted.name.en} ${promoted.sourceScreenId} ${promoted.override.layoutVariant} dce6`;
    const hits = scoreTokenOverlap(queryTokens, searchable);
    const id = `ref-promoted-${promoted.id}`;
    candidates.push({
      score: hits * 2 + 1,
      order: order++,
      item: {
        id,
        kind: 'template',
        sourceScope: 'team_template',
        title: promoted.name,
        description: {
          zh: `团队沉淀组件（${promoted.designSystem} · density:${promoted.override.density}）`,
          en: `Team promoted component (${promoted.designSystem} · density:${promoted.override.density})`,
        },
        matchReason: {
          zh: `来自团队设计系统 ${promoted.designSystem} 组件沉淀`,
          en: `Promoted component in ${promoted.designSystem} library`,
        },
        layoutHint: promoted.override.layoutVariant,
        selected: existingSelectedIds.has(id),
      },
    });
  }

  for (const tpl of BUILTIN_REFERENCE_TEMPLATES) {
    const searchable = `${tpl.title.zh} ${tpl.title.en} ${tpl.description.zh} ${tpl.description.en} ${tpl.keywords.join(' ')}`;
    const hits = scoreTokenOverlap(queryTokens, searchable);
    const id = tpl.id;
    candidates.push({
      score: hits * 1.5,
      order: order++,
      item: {
        id,
        kind: 'template',
        sourceScope: 'team_template',
        title: tpl.title,
        description: tpl.description,
        matchReason:
          hits > 0
            ? {
                zh: `dce6 标准样板匹配（命中 ${hits} 个场景词）`,
                en: `dce6 standard pattern match (${hits} domain keyword hits)`,
              }
            : {
                zh: '内置 dce6 标准工作台交互样板',
                en: 'Built-in dce6 standard workbench pattern',
              },
        layoutHint: tpl.layoutHint,
        selected: existingSelectedIds.has(id),
      },
    });
  }

  candidates.sort((a, b) => b.score - a.score || a.order - b.order);

  const limit = Math.min(4, Math.max(2, candidates.length));
  const picked = candidates.slice(0, limit).map((entry) => entry.item);

  // If no prior selection was provided, pre-select the highest-ranked candidate.
  if (existingSelectedIds.size === 0 && picked[0]) {
    picked[0] = { ...picked[0], selected: true };
  }

  return picked;
}

function slugifyId(input: string, fallback: string): string {
  const ascii = input
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32);
  return ascii || fallback;
}

function deriveConciseTitle(prompt: string): LocalizedText {
  const cleaned = prompt.trim().replace(/\s+/g, ' ');
  const firstClause = cleaned.split(/[，。,.；;\n]/u)[0]?.trim() || cleaned;
  const zh = firstClause.length > 24 ? `${firstClause.slice(0, 24)}...` : (firstClause || '新需求提案');
  const asciiMatch = cleaned.match(/[A-Za-z0-9][A-Za-z0-9\s_-]{2,36}/);
  const en = asciiMatch ? asciiMatch[0].trim() : `Requirement: ${zh}`;
  return { zh, en };
}

function makeUniqueReqId(baseSlug: string, existing: readonly RequirementItem[]): string {
  const used = new Set(existing.map((r) => r.id));
  const candidate = `req-${baseSlug}`;
  if (!used.has(candidate)) return candidate;
  let n = 2;
  while (used.has(`${candidate}-${n}`)) n += 1;
  return `${candidate}-${n}`;
}

function buildInitialDraftSections(prompt: string, title: LocalizedText): RequirementSection[] {
  const summary = prompt.trim();
  return [
    {
      id: 'sec-goal',
      key: 'goal',
      title: { zh: '业务目标与背景', en: 'Goal & Background' },
      body: {
        zh: `围绕「${title.zh}」解决核心业务诉求：${summary}`,
        en: `Address core objective for "${title.en}": ${summary}`,
      },
      keywords: ['goal', '目标', '背景'],
    },
    {
      id: 'sec-rules',
      key: 'rules',
      title: { zh: '核心业务规则', en: 'Business Rules' },
      body: {
        zh: '1. 支持列表分页（默认 20 条/页，上限 100 条/页）与状态筛选。\n2. 关键配置变更需校验字段合法性并记录审计日志。',
        en: '1. Support pagination (default 20 items/page, max 100 items/page) and status filters.\n2. Validate field constraints and record audit logs on config changes.',
      },
      keywords: ['rules', '规则', '校验'],
    },
    {
      id: 'sec-edge-cases',
      key: 'edge_cases',
      title: { zh: '边界条件与异常处理', en: 'Edge Cases & Error Handling' },
      body: {
        zh: '1. 空列表展示引导状态；请求超时（> 5s）提供重试入口。\n2. 并发编辑冲突时提示差异并保留草稿。',
        en: '1. Show empty-state guidance when no items match; provide retry on timeout (> 5s).\n2. Surface conflict diff and preserve draft on concurrent edits.',
      },
      keywords: ['edge_cases', '边界', '异常'],
    },
    {
      id: 'sec-permissions',
      key: 'permissions',
      title: { zh: '角色权限控制', en: 'Permissions & Access' },
      body: {
        zh: '管理员可执行新增、编辑与发布确认；普通成员仅可查看与发表评审批注。',
        en: 'Admins can create, edit, and confirm releases; members have read and comment access.',
      },
      keywords: ['permissions', '权限', '角色'],
    },
    {
      id: 'sec-acceptance',
      key: 'acceptance',
      title: { zh: '验收标准 (AC)', en: 'Acceptance Criteria' },
      body: {
        zh: '1. 主流程在桌面与窄屏下均可完整操作。\n2. 飞书同步与原型预览数据保持一致。',
        en: '1. Primary flow completes cleanly on desktop and compact viewports.\n2. Feishu sync and prototype fixture data stay aligned.',
      },
      keywords: ['acceptance', '验收', 'AC'],
    },
  ];
}

/**
 * Analyzes a user intake prompt against existing `FeatureGroup`s and `RequirementItem`s
 * to recommend `merge_existing`, `new_in_group`, or `new_group`, inheriting Feishu folder
 * config and matching smart references.
 */
export function buildIntakeProposal(
  prompt: string,
  project: ProjectSummary,
  groups: FeatureGroup[],
  requirements: RequirementItem[],
  screens: PrototypeScreen[],
  refContext?: SmartReferenceContext,
): IntakeProposal {
  const queryTokens = tokenizeSearchText(prompt);

  let bestReq: RequirementItem | undefined;
  let bestReqScore = 0;
  for (const req of requirements) {
    const reqText = [
      req.id,
      req.title.zh,
      req.title.en,
      ...req.draftSections.map((s) => `${s.title.zh} ${s.title.en} ${(s.keywords ?? []).join(' ')}`),
    ].join(' ');
    const titleScore = scoreTokenOverlap(queryTokens, `${req.id} ${req.title.zh} ${req.title.en}`);
    const fullScore = titleScore * 2 + scoreTokenOverlap(queryTokens, reqText);
    if (titleScore >= 2 && fullScore > bestReqScore) {
      bestReqScore = fullScore;
      bestReq = req;
    }
  }

  let bestGroup: FeatureGroup | undefined;
  let bestGroupScore = 0;
  for (const group of groups) {
    const groupReqs = requirements.filter((r) => r.groupId === group.id);
    const groupText = [
      group.name.zh,
      group.name.en,
      ...groupReqs.map((r) => `${r.title.zh} ${r.title.en}`),
    ].join(' ');
    const score = scoreTokenOverlap(queryTokens, groupText);
    if (score > bestGroupScore) {
      bestGroupScore = score;
      bestGroup = group;
    }
  }

  const proposedTitle = deriveConciseTitle(prompt);
  let recommendedStrategy: IntakePlacementStrategy;
  let targetReqId: string | undefined;
  let targetGroupId: string;
  let newGroupName: LocalizedText | undefined;
  let proposedReqId: string;
  let rationale: LocalizedText;

  if (bestReq) {
    recommendedStrategy = 'merge_existing';
    targetReqId = bestReq.id;
    targetGroupId = bestReq.groupId;
    proposedReqId = bestReq.id;
    rationale = {
      zh: `输入语义与现有需求「${bestReq.title.zh}」高度重合，建议合并迭代草稿以保持上下文连贯。`,
      en: `Prompt overlaps strongly with existing requirement "${bestReq.title.en}"; merging into its draft preserves context.`,
    };
  } else if (bestGroup && bestGroupScore >= 1) {
    recommendedStrategy = 'new_in_group';
    targetGroupId = bestGroup.id;
    proposedReqId = makeUniqueReqId(slugifyId(prompt, 'feature'), requirements);
    rationale = {
      zh: `归属现有功能组「${bestGroup.name.zh}」，建议在该分组下新建独立需求文档。`,
      en: `Matches feature group "${bestGroup.name.en}"; creating a new requirement inside this group is recommended.`,
    };
  } else {
    recommendedStrategy = 'new_group';
    const groupSlug = slugifyId(prompt, 'domain');
    targetGroupId = `grp-${groupSlug}`;
    newGroupName = {
      zh: proposedTitle.zh,
      en: proposedTitle.en,
    };
    proposedReqId = makeUniqueReqId(groupSlug, requirements);
    rationale = {
      zh: '未命中现有功能模块，建议新建功能组并创建对应需求与飞书目录节点。',
      en: 'No existing feature group matched closely; creating a new group and requirement is recommended.',
    };
  }

  const feishuFolder = project.feishuTarget
    ? (project.feishuTarget.folderLabel || project.feishuTarget.spaceName)
    : `${project.name.zh} / 需求草稿`;

  return {
    prompt,
    recommendedStrategy,
    ...(targetReqId ? { targetReqId } : {}),
    targetGroupId,
    ...(newGroupName ? { newGroupName } : {}),
    proposedTitle,
    proposedReqId,
    feishuFolder,
    rationale,
    draftSections: buildInitialDraftSections(prompt, proposedTitle),
    references: matchSmartReferences(prompt, screens, targetReqId, undefined, {
      currentProjectId: project.id,
      ...refContext,
    }),
  };
}

function getSafeLocalStorage(): Storage | null {
  if (typeof window === 'undefined') return null;
  try {
    return window.localStorage ?? null;
  } catch {
    return null;
  }
}

/**
 * Loads persisted workbench UI preferences from `localStorage` safely (SSR-safe).
 */
export function loadPersistedWorkbenchPrefs(): WorkbenchPersistedPrefs {
  const storage = getSafeLocalStorage();
  if (!storage) return { ...DEFAULT_PREFS };
  try {
    const raw = storage.getItem(WORKBENCH_PREFS_STORAGE_KEY);
    if (!raw) return { ...DEFAULT_PREFS };
    const parsed = JSON.parse(raw) as Partial<WorkbenchPersistedPrefs> | null;
    if (!parsed || typeof parsed !== 'object') return { ...DEFAULT_PREFS };
    return {
      locale: parsed.locale === 'en' || parsed.locale === 'zh' ? parsed.locale : DEFAULT_PREFS.locale,
      theme: parsed.theme === 'dark' || parsed.theme === 'light' ? parsed.theme : DEFAULT_PREFS.theme,
      sidebarCollapsed: typeof parsed.sidebarCollapsed === 'boolean'
        ? parsed.sidebarCollapsed
        : DEFAULT_PREFS.sidebarCollapsed,
      contextPanelTab: parsed.contextPanelTab === 'annotations' || parsed.contextPanelTab === 'ai'
        ? parsed.contextPanelTab
        : DEFAULT_PREFS.contextPanelTab,
      ...(typeof parsed.lastProjectId === 'string' && parsed.lastProjectId.length > 0
        ? { lastProjectId: parsed.lastProjectId }
        : {}),
    };
  } catch {
    return { ...DEFAULT_PREFS };
  }
}

/**
 * Merges and persists workbench UI preferences to `localStorage` safely (SSR-safe).
 */
export function savePersistedWorkbenchPrefs(
  patch: Partial<WorkbenchPersistedPrefs>,
): WorkbenchPersistedPrefs {
  const current = loadPersistedWorkbenchPrefs();
  const next: WorkbenchPersistedPrefs = {
    ...current,
    ...patch,
  };
  const storage = getSafeLocalStorage();
  if (storage) {
    try {
      storage.setItem(WORKBENCH_PREFS_STORAGE_KEY, JSON.stringify(next));
    } catch {
      // Ignore quota / privacy-mode storage errors.
    }
  }
  return next;
}
