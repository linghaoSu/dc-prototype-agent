import type { ProjectFlowResponse } from '@open-design/contracts';
import type {
  FeatureGroup,
  FeishuCommentItem,
  LayerPinAnnotation,
  LocalizedText,
  PromotedDesignComponent,
  PrototypeScreen,
  RequirementItem,
  SketchStyleOverride,
  UserFlowEdge,
  UserFlowGraph,
  UserFlowNode,
  VerificationCheckItem,
  VerificationReport,
} from './types';

export const DEFAULT_SKETCH_OVERRIDE: SketchStyleOverride = {
  density: 'comfortable',
  radius: 'md',
  emphasis: 'neutral',
  layoutVariant: 'table',
};

/**
 * Project overview shows page-to-page relations. The demo data supplies its
 * own sample flow when a Daemon graph is unavailable in fixture mode.
 */
export function buildProjectUserFlowGraph(
  groups: readonly FeatureGroup[],
  requirements: readonly RequirementItem[],
  screens: readonly PrototypeScreen[],
  flow?: ProjectFlowResponse,
): UserFlowGraph {
  const groupById = new Map(groups.map((g) => [g.id, g]));
  const reqById = new Map(requirements.map((r) => [r.id, r]));

  const nodes: UserFlowNode[] = screens.map((scr) => {
    const req = reqById.get(scr.reqId);
    const grp = req ? groupById.get(req.groupId) : undefined;
    return {
      id: `flow-${scr.id}`,
      screenId: scr.id,
      reqId: scr.reqId,
      title: scr.name,
      groupName: grp?.name ?? { zh: '原型页面', en: 'Prototype' },
      kind: scr.kind,
      status: scr.status,
    };
  });

  const screenIds = new Set(screens.map((s) => s.id));
  if (screens.some(screen => screen.figBoard)) {
    const edges: UserFlowEdge[] = [];
    for (const screen of screens) {
      for (const {target, label} of screen.figBoard?.links ?? []) {
        if (!screenIds.has(target) || screen.id === target) continue;
        edges.push({ id: JSON.stringify([screen.id, target]), fromScreenId: screen.id,
          toScreenId: target, label: { zh: label, en: label } });
      }
    }
    return { nodes, edges };
  }
  if (flow) {
    const fileByNodeId = new Map(flow.nodes.filter((node) => !node.retired).map((node) => [node.id, node.file]));
    const edges = flow.edges.flatMap((edge): UserFlowEdge[] => {
      if (!edge.to || edge.hidden || edge.mergedInto) return [];
      const fromScreenId = fileByNodeId.get(edge.from);
      const toScreenId = fileByNodeId.get(edge.to);
      if (!fromScreenId || !toScreenId || fromScreenId === toScreenId
        || !screenIds.has(fromScreenId) || !screenIds.has(toScreenId)) return [];
      return [{
        id: edge.id,
        fromScreenId,
        toScreenId,
        label: { zh: edge.label, en: edge.label },
        kind: edge.kind,
      }];
    });
    return { nodes, edges };
  }

  const edges: UserFlowEdge[] = [];
  const edgeKeys = new Set<string>();

  const addEdge = (from: string, to: string, label: LocalizedText) => {
    if (!screenIds.has(from) || !screenIds.has(to) || from === to) return;
    const key = `${from}->${to}`;
    if (edgeKeys.has(key)) return;
    edgeKeys.add(key);
    edges.push({ id: `edge-${edges.length + 1}`, fromScreenId: from, toScreenId: to, label });
  };

  for (const scr of screens) {
    if (scr.parentId) {
      addEdge(scr.parentId, scr.id, {
        zh: scr.kind === 'drawer' ? '打开配置抽屉' : scr.kind === 'dialog' ? '弹出对照窗' : '进入子页面',
        en: scr.kind === 'drawer' ? 'Open drawer' : scr.kind === 'dialog' ? 'Open dialog' : 'Open sub-view',
      });
    }
  }

  for (let i = 0; i < screens.length; i += 1) {
    const cur = screens[i]!;
    for (let j = i + 1; j < screens.length; j += 1) {
      const candidate = screens[j]!;
      const sharesDep = cur.dependencies.some((d) =>
        candidate.dependencies.some((cd) => cd.reqId === d.reqId),
      );
      if (sharesDep && !candidate.parentId) {
        addEdge(cur.id, candidate.id, { zh: '跨页面联动状态', en: 'Shared req state' });
      }
    }
  }

  // Fallback linear backbone across root primary screens so flow is connected.
  const rootScreens = screens.filter((s) => !s.parentId);
  for (let i = 0; i + 1 < rootScreens.length; i += 1) {
    addEdge(rootScreens[i]!.id, rootScreens[i + 1]!.id, {
      zh: '主流程跳转',
      en: 'Primary flow',
    });
  }

  return { nodes, edges };
}

/**
 * Evaluates traceability and semantic/data alignment between a PRD requirement,
 * its data-driven prototype screens, acceptance criteria, and open annotations.
 */
export function runRequirementVerification(
  requirement: RequirementItem,
  linkedScreens: readonly PrototypeScreen[],
  boundPrototypeData: Record<string, unknown>,
  comments: readonly FeishuCommentItem[],
  pins: readonly LayerPinAnnotation[],
  commentsChecked = true,
): VerificationReport {
  const items: VerificationCheckItem[] = [];

  const allRows = linkedScreens.flatMap((scr) => scr.dataSchema.rows);
  const coveredSections = requirement.draftSections.filter((sec) =>
    allRows.some((r) => r.reqId === requirement.id && r.sectionId === sec.id),
  );
  const coveragePassed =
    requirement.draftSections.length > 0 && (coveredSections.length > 0 || linkedScreens.length > 0);
  items.push({
    id: 'chk-coverage',
    category: 'coverage',
    passed: coveragePassed,
    title: { zh: '章节与原型行映射覆盖', en: 'PRD-to-Screen Row Coverage' },
    detail: {
      zh:
        linkedScreens.length === 0
          ? '尚未生成关联原型页面。'
          : `共 ${linkedScreens.length} 个关联页面、${allRows.length} 个绑定字段（直接映射 ${coveredSections.length} 个章节）。`,
      en: `${linkedScreens.length} linked screens, ${allRows.length} bound rows (${coveredSections.length} direct section links).`,
    },
    sectionId: requirement.draftSections[0]?.id,
    screenId: linkedScreens[0]?.id,
  });

  const driftedScreens = linkedScreens.filter((s) => s.status === 'outdated');
  const hasBoundOverrides = Object.keys(boundPrototypeData).length > 0 || linkedScreens.length > 0;
  const dataPassed = driftedScreens.length === 0 && hasBoundOverrides;
  items.push({
    id: 'chk-data',
    category: 'data_alignment',
    passed: dataPassed,
    title: { zh: '数据驱动口径对齐', en: 'Data-Driven Fixture Alignment' },
    detail: {
      zh:
        driftedScreens.length > 0
          ? `${driftedScreens.length} 个关联原型页面待对齐最新文档章节。`
          : '全部关联原型页面数据绑定一致，无漂移。',
      en:
        driftedScreens.length > 0
          ? `${driftedScreens.length} prototype screen(s) drifted behind PRD updates.`
          : 'All linked prototype screens are aligned with PRD fixtures.',
    },
    screenId: driftedScreens[0]?.id ?? linkedScreens[0]?.id,
  });

  const hasAcceptance = requirement.draftSections.some(
    (s) => s.key === 'acceptance' || /验收|ac\b/i.test(`${s.title.zh} ${s.body.zh}`),
  );
  items.push({
    id: 'chk-ac',
    category: 'acceptance',
    passed: hasAcceptance,
    title: { zh: '量化验收标准 (AC) 完整', en: 'Acceptance Criteria Present' },
    detail: {
      zh: hasAcceptance ? 'PRD 已定义清晰验收条件，可供 QA 与研发核对。' : '缺少量化验收标准章节，建议补全。',
      en: hasAcceptance ? 'Acceptance criteria documented for QA/dev verification.' : 'Missing measurable acceptance criteria.',
    },
    sectionId: requirement.draftSections[requirement.draftSections.length - 1]?.id,
  });

  const openComments = comments.filter((c) => c.reqId === requirement.id && !c.resolved);
  const openPins = pins.filter((p) => p.reqId === requirement.id && !p.resolved);
  const annotationsPassed = commentsChecked && openComments.length === 0 && openPins.length === 0;
  const annotationCounts: LocalizedText = annotationsPassed ? {
    zh: '当前无未解决批注与原位图钉。',
    en: 'Zero open doc comments or layer pins.',
  } : {
    zh: `仍有 ${openComments.length} 条未决文档评论、${openPins.length} 个未解决画布图钉。`,
    en: `${openComments.length} open comments and ${openPins.length} open pins remain.`,
  };
  items.push({
    id: 'chk-annotations',
    category: 'annotations',
    passed: annotationsPassed,
    title: { zh: '评审批注与原位图钉收敛', en: 'Review Comments & Pins Resolved' },
    detail: commentsChecked ? annotationCounts : {
      zh: `飞书评论核验尚未完成，当前有 ${openPins.length} 个未解决画布图钉。`,
      en: `Feishu comments are still unchecked. ${openPins.length} open pins remain.`,
    },
    screenId: openPins[0]?.screenId,
    sectionId: openComments[0]?.sectionId,
  });

  const passedCount = items.filter((item) => item.passed).length;
  const score = Math.round((passedCount / items.length) * 100);
  return {
    score,
    passed: passedCount === items.length,
    items,
    summary: {
      zh: `核验得分 ${score}/100 · 通过 ${passedCount}/${items.length} 项校验`,
      en: `Verification ${score}/100 · ${passedCount}/${items.length} checks passed`,
    },
  };
}

/**
 * Promotes a Sketch-tuned prototype screen layout + style override back into the team `dce6` library.
 */
export function promotePatternToDesignSystem(
  screen: PrototypeScreen,
  override: SketchStyleOverride,
  customName?: string,
): PromotedDesignComponent {
  const cleanName = customName?.trim() || screen.name.zh;
  const suffix = `dce6 · ${override.layoutVariant}`;
  return {
    id: `dce6-${screen.id}-${Date.now().toString(36)}`,
    name: {
      zh: `${cleanName}（${suffix}）`,
      en: `${customName?.trim() || screen.name.en} (${suffix})`,
    },
    designSystem: 'dce6',
    sourceScreenId: screen.id,
    override: { ...override },
    createdAt: '2026-12-03',
  };
}
