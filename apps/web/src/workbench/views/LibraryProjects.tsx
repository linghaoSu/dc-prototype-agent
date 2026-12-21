import { useEffect, useState } from 'react';
import type {
  FigLibraryImpact,
  FigLibrarySync,
  FigLibraryPlan,
  FigLibraryBatch,
} from '@open-design/contracts';
import { libraryRequest, type LibraryProject } from './figLibraryApi';

type Props = {
  projects: LibraryProject[];
  scope: string[];
  setScope: (ids: string[]) => void;
  headers: HeadersInit;
  expected: string;
  affected?: string[];
  busy: boolean;
  working: (active: boolean) => void;
  onUpdated: () => void;
};
type Impact = { project: LibraryProject; rows?: FigLibraryImpact[]; error?: string };
function endpoint(project: string, operation: 'impact' | 'sync') {
  return '/api/projects/' + encodeURIComponent(project) + '/fig-library/' + operation;
}
const key = (p: string, r: string) => JSON.stringify([p, r]);
const resultName = { updated: '已更新', aligned: '已对齐', failed: '失败', conflict: '有冲突' };

export function LibraryProjects({
  projects,
  scope,
  setScope,
  headers,
  expected,
  affected,
  busy,
  working,
  onUpdated,
}: Props) {
  const [plan, setPlan] = useState<Impact[]>([]);
  const [checked, select] = useState<string[]>([]);
  const [outcomes, setOutcomes] = useState<Record<string, FigLibrarySync>>({});
  const [pending, poll] = useState(false);
  const [retry, recheck] = useState(0);
  const [filter, setFilter] = useState('');
  const [expanded, expand] = useState(false);
  const scoped = projects.filter((p) => scope.includes(p.id));
  const selected = JSON.stringify(scoped.map((p) => p.id));
  const identity = JSON.stringify(headers);
  const affectedIds = JSON.stringify(affected);
  useEffect(() => {
    const cancel = new AbortController();
    const { signal } = cancel;
    setPlan([]);
    select([]);
    setOutcomes({});
    async function check() {
      const request: FigLibraryPlan = { expected, ...(affected ? { affected } : {}) };
      const choices: string[] = [];
      poll(true);
      for (const project of scoped) {
        if (signal.aborted) return;
        try {
          const rows = await libraryRequest<FigLibraryImpact[]>(
            endpoint(project.id, 'impact'),
            request,
            headers,
            signal,
          );
          if (signal.aborted) return;
          setPlan((s) => [...s, { project, rows }]);
          for (const row of rows)
            if (!row.aligned && !row.issues.length) choices.push(key(project.id, row.requirement));
        } catch (e) {
          if (!signal.aborted)
            setPlan((s) => [...s, { project, error: e instanceof Error ? e.message : '无法检查权限' }]);
        }
      }
      if (!signal.aborted) {
        poll(false);
        select(choices);
      }
    }
    void check();
    return () => cancel.abort();
  }, [selected, expected, affectedIds, identity, retry]);
  async function apply() {
    if (
      !checked.length ||
      pending ||
      busy ||
      affected ||
      !confirm(
        '将当前 DCE6 样式应用到勾选的 ' + checked.length + ' 份 FIG 草稿？每份已更新的草稿会保存为新修订。',
      )
    )
      return;
    working(true);
    const done: string[] = [];
    try {
      for (const { project, rows } of plan) {
        const items = (rows ?? [])
          .filter((row) => checked.includes(key(project.id, row.requirement)))
          .map(({ requirement, revision }) => ({ requirement, revision }));
        if (!items.length) continue;
        const body: FigLibraryBatch = { expected, items };
        let results: FigLibrarySync[];
        try {
          results = await libraryRequest<FigLibrarySync[]>(endpoint(project.id, 'sync'), body, headers);
        } catch (e) {
          results = items.map(({ requirement }) => ({
            requirement,
            result: 'failed',
            message: e instanceof Error ? e.message : '请求失败',
          }));
        }
        for (const result of results) {
          const id = key(project.id, result.requirement);
          if (result.result === 'updated' || result.result === 'aligned') done.push(id);
          setOutcomes((current) => ({ ...current, [id]: result }));
        }
      }
      select((s) => s.filter((id) => !done.includes(id)));
      if (done.length) onUpdated();
    } finally {
      working(false);
    }
  }
  const all = plan.flatMap((p) => p.rows ?? []);
  const boards = all.flatMap((row) => row.screens);
  const matches = projects.filter((p) =>
    (p.name + ' ' + p.id).toLowerCase().includes(filter.trim().toLowerCase()),
  );
  const name = (p: LibraryProject) =>
    projects.some((other) => p.id !== other.id && p.name === other.name)
      ? p.name + ' · ' + p.id.slice(0, 8)
      : p.name;
  return (
    <section className="fl-projects">
      <div className="fl-row">
        <h3>{affected ? '预计影响' : '同步项目'}</h3>
        <div className="fl-grow" />
        <button
          type="button"
          disabled={busy || pending || !scope.length}
          onClick={() => recheck((n) => n + 1)}
        >
          重新检查
        </button>
      </div>
      {projects.length > 1 && (
        <details open={expanded || !scope.length} onToggle={(e) => expand(e.currentTarget.open)}>
          <summary>
            选择项目 · {scope.length} / {projects.length}
          </summary>
          <div className="fl-row">
            <input
              type="search"
              placeholder="搜索项目"
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
            />
            <button
              type="button"
              disabled={busy}
              onClick={() => setScope([...new Set([...scope, ...matches.map((p) => p.id)])])}
            >
              全选
            </button>
            <button type="button" disabled={busy} onClick={() => setScope([])}>
              清空
            </button>
          </div>
          <div className="fl-project-list">
            {matches.map((p) => (
              <label key={p.id}>
                <input
                  type="checkbox"
                  disabled={busy}
                  checked={scope.includes(p.id)}
                  onChange={(e) =>
                    setScope(e.target.checked ? [...scope, p.id] : scope.filter((id) => id !== p.id))
                  }
                />
                {name(p)}
              </label>
            ))}
          </div>
        </details>
      )}
      {!projects.length ? (
        <p>当前工作区没有可检查的项目。</p>
      ) : !scope.length ? (
        <p>选择项目，检查画板、实例覆盖和冲突。</p>
      ) : null}
      {pending ? (
        <p role="status">
          正在核对 {plan.length + 1} / {scoped.length} 个项目…
        </p>
      ) : (
        scope.length > 0 && (
          <p className="fl-summary">
            {all.length} 份草稿 · {boards.length} 个画板 · {boards.reduce((sum, b) => sum + b.instances, 0)}{' '}
            个实例
          </p>
        )
      )}
      {plan.map(({ project, error, rows }) => (
        <div key={project.id} className="fl-project">
          <b>{name(project)}</b>
          {error ? (
            <p role="alert">已跳过 · {error}</p>
          ) : !rows?.length ? (
            <p>暂无 FIG 草稿</p>
          ) : (
            rows.map((row) => {
              const id = key(project.id, row.requirement);
              const outcome = outcomes[id];
              const disabled =
                busy ||
                pending ||
                row.aligned ||
                !!row.issues.length ||
                outcome?.result === 'updated' ||
                outcome?.result === 'aligned';
              return (
                <div key={id}>
                  <label>
                    {!affected && (
                      <input
                        type="checkbox"
                        checked={checked.includes(id)}
                        disabled={disabled}
                        onChange={(e) =>
                          select(e.target.checked ? [...checked, id] : checked.filter((k) => k !== id))
                        }
                      />
                    )}
                    <strong>{row.title}</strong> <small>v{outcome?.revision ?? row.revision}</small>
                  </label>
                  <p>
                    {row.screens.length} 个画板 · 保留 {row.preserved} 条覆盖
                    {!affected &&
                      ' · ' +
                        (outcome
                          ? resultName[outcome.result]
                          : row.aligned
                            ? '已对齐'
                            : row.issues.length
                              ? '跳过'
                              : '待同步')}
                  </p>
                  {row.screens.length > 0 && (
                    <details>
                      <summary>查看画板</summary>
                      {row.screens.map((s) => (
                        <p key={s.id}>
                          {s.name} · {s.instances} 个实例
                        </p>
                      ))}
                    </details>
                  )}
                  {row.issues.length > 0 && <p role="alert">{row.issues.join('、')}</p>}
                  {outcome?.message && <p role="alert">{outcome.message}</p>}
                </div>
              );
            })
          )}
        </div>
      ))}
      {!affected && scope.length > 0 && (
        <button
          className="fl-primary"
          type="button"
          onClick={apply}
          disabled={!checked.length || busy || pending}
        >
          {busy ? '同步中…' : '同步所选草稿（' + checked.length + '）'}
        </button>
      )}
    </section>
  );
}
