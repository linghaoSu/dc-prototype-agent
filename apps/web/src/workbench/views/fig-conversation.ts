import { figPlanPrompt, parseFigPlan, type FigEditScope, type FigPrototype } from '@open-design/contracts';
import { runWorkbenchAiViaDaemon, type RunWorkbenchAiOptions } from '../daemon-bridge';
import type { AiChatMessage } from '../types';
import type { useWorkbenchFig } from './useWorkbenchFig';

type FigModel = ReturnType<typeof useWorkbenchFig>;
type Turn = Pick<
  RunWorkbenchAiOptions,
  | 'projectId'
  | 'workspaceContext'
  | 'agentProvider'
  | 'prompt'
  | 'priorMessages'
  | 'reqId'
  | 'locale'
  | 'signal'
>;
export type FigReply = Pick<AiChatMessage, 'text' | 'figRevision'>;

function generated(next: FigPrototype, zh: boolean): FigReply {
  const count = next.screens.length;
  const states = next.states?.length ?? 0;
  const version = 'FIG v' + next.revision;
  return {
    text: zh ? version + ' 已生成，共 ' + count + ' 个页面，' + states + ' 个交互状态。'
      : version + ' generated with ' + count + ' pages and ' + states + ' states.',
    figRevision: next.revision,
  };
}

export function figChatScope(fig: FigModel, all = false): FigEditScope {
  const source = fig.confirmedDigest ? 'confirmed' : fig.live || (!fig.hasDraft && fig.data?.linked) ? 'feishu' : 'draft';
  const expectedDigest = fig.confirmedDigest ?? (source === 'feishu' ? fig.visible?.digest : fig.draftDigest);
  const screen =
    fig.doc && !all && [...fig.doc.screens, ...(fig.doc.states ?? [])].find((s) => s.id === fig.screen);
  return {
    source,
    ...(expectedDigest ? { expectedDigest } : {}),
    ...(screen ? { screen: screen.id, ...(fig.selected?.node ? { node: fig.selected.node } : {}) } : {}),
  };
}

export function figReference(fig:FigModel,zh:boolean) {
  const library=fig.doc?.sceneLibrary;
  const origin=library?.origins?.find(entry=>entry.screen===fig.screen);
  const name=library?.templates.find(t=>t.board===origin?.board)?.name;
  if(!origin)return zh?'从当前需求匹配原始画板和组件':'Match the requirement to source boards and components';
  const count=origin.evidence.placements.length;
  return [name,zh?count+' 处原稿引用':count+' original placements'].filter(Boolean).join(' · ');
}

export function figTarget(fig: FigModel, zh: boolean) {
  const screen = fig.doc && [...fig.doc.screens, ...(fig.doc.states ?? [])].find((s) => s.id === fig.screen);
  const control = screen?.elements
    .flatMap((e) => [e, ...(e.nativePreview?.fields ?? [])])
    .find((e) => e.id === fig.selected?.node);
  return (
    [screen?.name, control?.text || control?.name].filter(Boolean).join(' / ') ||
    (zh ? '当前需求' : 'Current requirement')
  );
}

// Separate the read-only planning turn from the versioned daemon write. Agent
// output is never displayed as a successful mutation, saved as a file, or
// interpreted as a command.
export async function runFigConversation(
  fig: FigModel,
  input: Turn,
  all: boolean,
  writing: () => void,
): Promise<FigReply> {
  const { signal, locale } = input;
  const zh = locale !== 'en';
  const { doc } = fig;
  const expected = doc?.revision ?? fig.data?.headRevision ?? 0;
  const scope = figChatScope(fig, all);
  if (fig.loading || fig.loadingSource || !fig.data)
    throw Error(
      fig.error || (zh ? '请等待需求和 FIG 加载完成。' : 'Wait for the requirement and FIG to load.'),
    );
  if (!doc && !scope.expectedDigest)
    throw Error(
      fig.sourceError ||
        (zh ? '请先绑定飞书需求或保存需求正文。' : 'Link Feishu or save the requirement first.'),
    );
  // The explicit full-generation action is already an unambiguous plan.
  // Pin both the locked document and the FIG head, just like the studio.
  if (all && scope.source === 'confirmed' && scope.expectedDigest) {
    signal.throwIfAborted();
    writing();
    const next = await fig.save({
      action: 'generate', source: 'confirmed', expected, expectedDigest: scope.expectedDigest,
    }, signal);
    return generated(next, zh);
  }
  const prompt = figPlanPrompt({
    scope,
    doc,
    title: fig.active.title.zh || fig.active.title.en,
    prompt: input.prompt,
    ...(fig.anchor?.section ? { section: fig.anchor.section } : {}),
    history: input.priorMessages
      .filter((m) => m.role === 'user' || m.figRevision)
      .slice(-4)
      .map((m) => m.text),
  });
  let delta = '';
  let raw: string | undefined;
  let failure: Error | undefined;
  await runWorkbenchAiViaDaemon({
    ...input,
    prompt,
    mode: 'design',
    priorMessages: [],
    conversationId: null,
    onDelta: (chunk) => {
      delta += chunk;
    },
    onDone: (value) => {
      raw = value || delta;
    },
    onError: (error) => {
      failure = error;
    },
  });
  signal.throwIfAborted();
  if (failure) throw failure;
  if (raw === undefined) throw Error(zh ? '没有收到完整的修改方案。' : 'No completed FIG plan received.');
  const plan = parseFigPlan(raw, doc ?? null, scope);
  if (plan.action === 'clarify') return { text: plan.question };
  if (plan.action === 'generate' && !scope.expectedDigest)
    throw Error(zh ? '请重新读取需求后再生成。' : 'Reload the requirement before generating.');
  writing();
  const next = await fig.save({ action: 'assistant', expected, scope, plan: raw }, signal);
  signal.throwIfAborted();
  const version = 'FIG v' + next.revision;
  if (plan.action === 'generate') {
    if (plan.onlyScreen)
      return {
        text:
          version +
          (zh
            ? ' 已更新当前画板，其他画板的设计保持不变。'
            : ' refreshed the current board. Other designs are unchanged.'),
        figRevision: next.revision,
      };
    return generated(next, zh);
  }
  const edits = plan.changes.map((c) => {
    const before = doc?.screens
      .concat(doc.states ?? [])
      .flatMap((s) => s.elements)
      .find((e) => e.id === c.id);
    const after = next.screens
      .concat(next.states ?? [])
      .flatMap((s) => s.elements)
      .find((e) => e.id === c.id);
    return c.attributes.text && before && after
      ? '「' + before.text + '」→「' + after.text + '」'
      : after?.name || c.id;
  });
  return { text: version + (zh ? ' 已保存。' : ' saved. ') + edits.join('、'), figRevision: next.revision };
}
