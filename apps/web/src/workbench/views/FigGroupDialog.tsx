import { WorkbenchDropdown } from '../components/WorkbenchDropdown';
import { useEffect, useRef, useState } from 'react';
import {
  figRoles,
  groupPrompt,
  readFigBrief,
  repairFigReply,
  diffRequirementSections,
  parseRequirementSections,
  directPrompt,
  parseProgram,
  parseGroupReply,
  type FigGroup,
  type FigGroups,
  type FigGroupRequest,
  type FigSource,
  type FigSampleReport,
  type FigPageRole,
} from '@open-design/contracts';
import { runWorkbenchAiViaDaemon, type RunWorkbenchAiOptions } from '../daemon-bridge';
import type { useWorkbenchFig } from './useWorkbenchFig';

type Props = {
  instruction?: string;
  fig: ReturnType<typeof useWorkbenchFig>;
  source: FigSource['source'];
  context: RunWorkbenchAiOptions['workspaceContext'];
  agent: RunWorkbenchAiOptions['agentProvider'];
  locale: RunWorkbenchAiOptions['locale'];
  close: () => void;
  show: (id: string) => void;
};
export function FigGroupDialog({
  instruction = '',
  fig,
  source,
  context,
  agent,
  locale,
  close,
  show,
}: Props) {
  const ref = useRef<HTMLDialogElement>(null);
  const task = useRef<AbortController>();
  const [plan, setPlan] = useState<FigGroups>();
  const [busy, setBusy] = useState('');
  const [mode, setMode] = useState<'standard' | 'agent'>('standard');
  const [message, setMessage] = useState('');
  const [dirty, setDirty] = useState(false);
  const [answer, setAnswer] = useState('');
  const [history, setHistory] = useState<string[]>(instruction ? [instruction] : []);
  const [question, setQuestion] = useState('');
  const changeContext = useRef('');
  const priorSource = useRef<string>(fig.doc?.requirement?.markdown ?? '');
  const [changes, setChanges] = useState('');
  function readChanges(doc: FigSource) {
    const previous = priorSource.current;
    priorSource.current = doc.markdown;
    if (!previous || previous === doc.markdown) return '';
    const diff = diffRequirementSections(
      parseRequirementSections(previous),
      parseRequirementSections(doc.markdown),
    );
    const label =
      '正文差异 · ' +
      (diff
        .map((c) => ({ changed: '修改', added: '新增', removed: '移除' })[c.change] + c.title)
        .join('、') || '正文内容变动');
    setChanges(label);
    changeContext.current = label;
    return label;
  }
  const base = fig.url.split('?')[0];
  async function request<T>(path: string, signal: AbortSignal, body?: FigGroupRequest): Promise<T> {
    const response = await fetch(base + '/' + path + '?source=' + source, {
      headers: { ...fig.headers, 'Content-Type': 'application/json' },
      cache: 'no-store',
      signal,
      ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}),
    });
    const data = await response.json();
    if (!response.ok) throw Error(data.error?.message ?? data.message ?? '读取需求失败');
    signal.throwIfAborted();
    return data;
  }
  async function run(label: string, fn: (signal: AbortSignal) => Promise<void>) {
    task.current?.abort();
    const controller = (task.current = new AbortController());
    setBusy(label);
    setMessage('');
    try {
      await fn(controller.signal);
    } catch (error) {
      if (!controller.signal.aborted) {
        const feedback = error instanceof Error ? error.message : String(error);
        setMessage('需要补充或重试 · ' + feedback);
        setHistory((old) => [...old, feedback]);
      }
    } finally {
      if (!controller.signal.aborted) setBusy('');
    }
  }
  async function ask(prompt: string, signal: AbortSignal) {
    let raw = '',
      delta = '',
      failure: unknown;
    await runWorkbenchAiViaDaemon({
      projectId: fig.active.projectId,
      reqId: fig.active.id,
      workspaceContext: context,
      agentProvider: agent,
      locale,
      prompt,
      priorMessages: [],
      conversationId: null,
      signal,
      mode: 'design',
      onDelta: (v) => {
        delta += v;
      },
      onDone: (v) => {
        raw = v || delta;
      },
      onError: (e) => {
        failure = e;
      },
    });
    signal.throwIfAborted();
    if (failure) throw Error('AI 代理执行失败 · '+(failure instanceof Error ? failure.message : String(failure)));
    return raw;
  }
  async function suggest(p: FigGroups, signal: AbortSignal) {
    setBusy('AI 正在按业务对象拆分页面…');
    const turns = answer.trim() ? [...history, answer.trim()] : history;
    // Intake can plan from its saved draft before the design library is available.
    const doc = await request<FigSource>('source', signal);
    const diff = readChanges(doc) || changeContext.current;
    if (p.digest !== doc.digest) {
      const latest = await request<FigGroups>('groups', signal);
      setPlan(latest);
      setDirty(false);
      setMessage('已读取新版本，请核对差异后重新拆分。');
      return;
    }
    const requestText = (prompt: string) => ask(prompt, signal);
    const brief = await readFigBrief(doc.markdown, requestText);
    const reply = await repairFigReply(
      requestText,
      groupPrompt(brief, [...turns, diff].join('\n'), p.groups),
      (raw) => parseGroupReply(raw, doc.markdown),
    );
    setQuestion(reply.question);
    setAnswer('');
    setHistory([...turns, reply.question || '分组建议已更新，请核对页面和示例数据。']);
    if (reply.groups.length) {
      const locked = p.groups.filter((g) => g.locked);
      const revised = reply.groups.filter((g) => !locked.some((old) => old.name === g.name));
      const reserved = new Set(locked.map((g) => g.id));
      for (const g of revised) {
        while (reserved.has(g.id)) g.id += 'x';
        reserved.add(g.id);
      }
      setPlan({ ...p, groups: [...locked, ...revised] });
      setDirty(true);
    }
  }
  useEffect(() => {
    ref.current?.showModal();
    void run('正在读取页面清单…', async (signal) => {
      const p = await request<FigGroups>('groups', signal);
      setPlan(p);
      setDirty(!p.revision);
      if (!p.revision) await suggest(p, signal);
      else readChanges(await request<FigSource>('source', signal));
    });
    return () => task.current?.abort();
  }, []);
  const groups = plan?.groups ?? [];
  function edit(next: FigGroup[]) {
    if (plan) {
      setPlan({ ...plan, groups: next });
      setDirty(true);
      setMessage('');
    }
  }
  function change(g: FigGroup, patch: Partial<FigGroup>) {
    edit(groups.map((old) => (old === g ? { ...g, ...patch } : old)));
  }
  function move(g: FigGroup, index: number, target: string) {
    const page = g.pages[index]!;
    const next = groups
      .map((item) =>
        item === g
          ? { ...item, pages: item.pages.filter((p) => p !== page) }
          : item.id === target
            ? { ...item, pages: [...item.pages, page] }
            : item,
      )
      .filter((item) => item.pages.length);
    if (!target)
      next.push({
        id: 'g' + Date.now(),
        name: page.name,
        locked: false,
        pages: [page],
        rows: [],
        columns: [],
      });
    edit(next);
  }
  function persist(lock?: 'lock' | 'unlock', id = '*') {
    if (!plan) return;
    void run('正在保存…', async (signal) => {
      let p = plan;
      if (dirty) {
        p = await request<FigGroups>('groups', signal, { ...p, operation: 'save' });
        setPlan(p);
        setDirty(false);
      }
      if (lock) {
        p = await request<FigGroups>('groups', signal, {
          digest: p.digest,
          revision: p.revision,
          operation: lock,
          id,
        });
        setPlan(p);
      }
      setMessage(
        lock === 'lock' ? '已锁定分组，可生成 FIG。原需求版本保持不变。' : lock ? '已解锁' : '分组已保存',
      );
    });
  }
  function generate(ids: string[]) {
    if (!plan) return;
    void run('正在核对 Sketch 样板并生成 FIG…', async (signal) => {
      let expected = fig.doc?.revision ?? fig.data?.headRevision ?? 0;
      const results: string[] = [];
      let targets: FigGroup[] = [];
      let compile: ((feedback: string) => Promise<ReturnType<typeof parseProgram>>) | undefined;
      let program: ReturnType<typeof parseProgram> | undefined;
      const current = await request<FigSource>('source', signal);
      if (current.digest !== plan.digest) {
        readChanges(current);
        const latest = await request<FigGroups>('groups', signal);
        setPlan(latest);
        setDirty(false);
        setMessage('已读取最新差异，原锁定版保留，请核对后重新拆分。');
        return;
      }
      if (mode === 'agent') {
        setBusy('AI 正在编排原始组件、字段与交互…');
        const report = await request<FigSampleReport>('samples', signal);
        if (report.digest !== plan.digest) throw Error('需求已更新，请重新核对差异');
        const requestText = (prompt: string) => ask(prompt, signal);
        const brief = await readFigBrief(current.markdown, requestText);

        compile = (feedback) =>
          repairFigReply(
            requestText,
            directPrompt(
              brief,
              targets,
              report,
              [...history, changeContext.current, answer, feedback].join('\n'),
            ),
            (raw) => parseProgram(raw, report),
          );
      }
      for (const id of ids) {
        const name = groups.find((g) => g.id === id)!.name;
        setBusy('正在生成 · ' + name);
        targets = groups.filter((g) => g.id === id);
        if (compile)
          try {
            program = await compile('');
          } catch (error) {
            signal.throwIfAborted();
            setHistory((old) => [...old, name + ' · ' + String(error)]);
            results.push(name + ' 待补充');
            continue;
          }
        for (let retry = 0; retry <= 2; retry++)
          try {
            const doc = await fig.save(
              {
                action: 'generate',
                source,
                expected,
                expectedDigest: plan.digest,
                groups: { revision: plan.revision, ids: [id], mode, ...(program ? { program } : {}) },
              },
              signal,
            );
            signal.throwIfAborted();
            expected = doc.revision;
            results.push(
              name +
                ' · FIG v' +
                expected +
                ' 已生成 ' +
                doc.screens.filter((s) => s.scene?.records?.group === id).length +
                ' 页',
            );
            break;
          } catch (e) {
            signal.throwIfAborted();
            const latest = await request<FigSource>('source', signal);
            if (latest.digest !== plan.digest) {
              readChanges(latest);
              setPlan(await request<FigGroups>('groups', signal));
              setDirty(false);
              setMessage('正文已更新，请核对差异后重新拆分');
              return;
            }
            if (compile && retry < 2) {
              setBusy('AI 正在按校验反馈调整 · ' + name + ' · ' + (retry + 1));
              program = await compile(
                '请修正操作并重新输出：' +
                  JSON.stringify({
                    error: String(e),
                    previous: program?.pages.filter((p) =>
                      groups.find((g) => g.id === id)?.pages.some((x) => x.name === p.name),
                    ),
                  }),
              );
              continue;
            }
            setHistory((old) => [
              ...old,
              name + ' · ' + String(e) + '。请补充希望调整的布局或字段，再继续生成。',
            ]);
            results.push(name + ' 待补充');
            break;
          }
      }
      setMessage((mode === 'standard' ? 'A · ' : 'B · ') + results.join('；'));
    });
  }
  const ready = (g: FigGroup) => g.locked && !!g.columns.length && g.pages.some((p) => !p.later);
  const ids = groups.filter(ready).map((g) => g.id);
  return (
    <dialog ref={ref} onCancel={close} className="wb-modal wb-modal--share wb-fig-groups">
      <div className="wb-modal-header">
        <div>
          <strong>
            需求分组 · {groups.length} 组 / {groups.flatMap((g) => g.pages).length} 页
          </strong>
          <p className="wb-modal-hint">
            {source === 'feishu' ? '飞书正文' : source === 'draft' ? '当前草稿' : '锁定需求'} ·
            每组以列表为入口，关联表单与详情。分组不会改写原文。
          </p>
        </div>
        <button className="wb-btn" onClick={close}>
          关闭
        </button>
      </div>
      <div>
        <div className="wb-modal-header" role="group" aria-label="生成方式">
          <button
            className={'wb-btn ' + (mode === 'standard' ? 'wb-btn-primary' : '')}
            aria-pressed={mode === 'standard'}
            disabled={!!busy}
            onClick={() => setMode('standard')}
          >
            A · 规范化 Sketch 样板
          </button>
          <button
            className={'wb-btn ' + (mode === 'agent' ? 'wb-btn-primary' : '')}
            aria-pressed={mode === 'agent'}
            disabled={!!busy}
            onClick={() => setMode('agent')}
          >
            B · Coding Agent 直接生成
          </button>
        </div>
        <p className="wb-modal-hint">
          {mode === 'standard'
            ? '根据整理后的字段、交互和容量自动匹配样板。'
            : '由 Agent 单独编排组件实例、字段与交互，执行前核验原稿位置。'}{' '}
          切换方式会从锁定内容重新生成所选组，之前的微调保留在历史版本。
          {fig.doc?.screens[0]?.scene?.records?.generationMode &&
            ' 当前 v' +
              fig.doc.revision +
              ' · ' +
              (fig.doc.screens[0].scene.records.generationMode === 'agent' ? 'B' : 'A')}
        </p>
      </div>
      {changes && <p>{changes}</p>}
      <div role="status">
        {busy || message}
        {busy.startsWith('AI') && (
          <button
            className="wb-btn"
            onClick={() => {
              task.current?.abort();
              setBusy('');
              setMessage('已停止，可继续补充需求。');
            }}
          >
            停止并手动调整
          </button>
        )}
      </div>
      <div className="group-scroll">
        <div aria-live="polite">
          {history.slice(-4).map((line, i) => (
            <p key={i}>{line}</p>
          ))}
        </div>
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (plan && !busy) void run('AI 补充', (s) => suggest(plan, s));
          }}
        >
          <textarea
            aria-label="补充需求"
            value={answer}
            onChange={(e) => setAnswer(e.target.value)}
            placeholder="补充说明，或让 AI 根据已有信息给出建议。B 模式下，可直接填写布局建议后点生成。"
          />
          <button
            className="wb-btn"
            disabled={
              !answer.trim() || !plan || !!busy || (groups.length > 0 && groups.every((g) => g.locked))
            }
          >
            发送给 {agent}
          </button>
        </form>
        {groups.map((g) => {
          const board =
            fig.doc?.requirement?.digest === plan?.digest
              ? fig.doc?.screens.find((s) => s.scene?.records?.group === g.id)
              : undefined;
          return (
            <section key={g.id}>
              <div className="wb-modal-header">
                <input
                  aria-label="组名"
                  disabled={!!busy || g.locked}
                  value={g.name}
                  onChange={(e) => change(g, { name: e.target.value })}
                />
                <button
                  className="wb-btn"
                  disabled={!!busy || (!g.locked && !!question)}
                  onClick={() => persist(g.locked ? 'unlock' : 'lock', g.id)}
                >
                  {g.locked ? '解锁' : '保存并锁定本组'}
                </button>
                {ready(g) && (
                  <button className="wb-btn" disabled={!!busy || dirty} onClick={() => generate([g.id])}>
                    生成本组 FIG
                  </button>
                )}
                {board && (
                  <button
                    className="wb-btn"
                    onClick={() => {
                      close();
                      show(board.id);
                    }}
                  >
                    查看原型
                  </button>
                )}
              </div>
              {g.pages.map((p, i) => {
                const update = (patch: Partial<typeof p>) =>
                  change(g, { pages: g.pages.map((item) => (item === p ? { ...p, ...patch } : item)) });
                return (
                  <fieldset key={i} disabled={!!busy || g.locked}>
                    <span title={p.purpose}>{p.name}</span>
                    <WorkbenchDropdown
                      ariaLabel={p.name + ' 类型'}
                      value={p.role}
                      onChange={(role) => update({ role: role as FigPageRole })}
                      options={Object.entries(figRoles).map(([value, label]) => ({ value, label }))}
                      disabled={!!busy || g.locked}
                    />
                    <WorkbenchDropdown
                      ariaLabel={p.name + ' 所属组'}
                      value={g.id}
                      onChange={(target) => move(g, i, target)}
                      disabled={!!busy || g.locked}
                      options={[
                        ...groups
                          .filter((o) => !o.locked || o === g)
                          .map((o) => ({ value: o.id, label: o.name })),
                        { value: '', label: '拆到新组' },
                      ]}
                    />
                    <label>
                      <input
                        type="checkbox"
                        checked={p.later}
                        onChange={(e) => update({ later: e.target.checked })}
                      />
                      后续
                    </label>
                  </fieldset>
                );
              })}
              {g.pages.some((p) => !p.later) && !g.pages.some((p) => !p.later && p.role === 'list') && (
                <p>请指定本期列表或移入关联组。其他组可以继续生成。</p>
              )}
              <label>
                首屏列（逗号分隔）
                <input
                  aria-label={g.name + ' 首屏列'}
                  disabled={!!busy || g.locked}
                  value={(g.visible ?? g.columns).join(',')}
                  onChange={(e) => change(g, { visible: e.target.value.split(/[,，]/) })}
                />
              </label>
              <details>
                <summary>列表列名和示例数据 · 逗号分隔，每行一条，首行写列名</summary>
                <textarea
                  disabled={!!busy || g.locked}
                  aria-label={g.name + ' 示例数据'}
                  value={[g.columns, ...g.rows].map((r) => r.join(',')).join('\n')}
                  placeholder="名称,集群,状态"
                  onChange={(e) => {
                    const [columns, ...rows] = e.target.value.split('\n').map((r) => r.split(/[,，]/));
                    change(g, { columns: columns ?? [], rows });
                  }}
                />
              </details>
              {board?.scene?.records?.pendingPages?.map((name) => (
                <p key={name}>待补充 · {name}</p>
              ))}
            </section>
          );
        })}
      </div>
      <div className="wb-modal-footer">
        <button
          className="wb-btn"
          disabled={!plan || !!busy || (groups.length > 0 && groups.every((g) => g.locked))}
          onClick={() => plan && run('AI 拆分', (s) => suggest(plan, s))}
        >
          AI 重新拆分
        </button>
        <button className="wb-btn" disabled={!dirty || !!busy || !groups.length} onClick={() => persist()}>
          保存调整
        </button>
        <button
          className="wb-btn"
          disabled={!groups.length || !!busy || !!question}
          onClick={() => persist('lock')}
        >
          保存并锁定全部
        </button>
        <button
          className="wb-btn wb-btn-primary"
          disabled={dirty || !!busy || !ids.length}
          onClick={() => generate(ids)}
        >
          生成可用组 FIG ({ids.length})
        </button>
      </div>
    </dialog>
  );
}
