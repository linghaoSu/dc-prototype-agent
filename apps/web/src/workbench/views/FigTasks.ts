import type { FigScreen } from '@open-design/contracts';

export type Row = Record<string, string>;
export type Tables = Record<string, Row[]>;
export type JourneyMemory = Map<string, Tables>;

export function historyKey(service: Row) {
  return JSON.stringify(['history', service.集群, service.命名空间, service.服务名称]);
}

export function taskForm(screens: FigScreen[], editing: boolean) {
  return screens.find(
    (s) =>
      s.elements.some((e) => e.operation === (editing ? 'update' : 'create')) &&
      s.elements.some((e) => e.dataKey === '任务名称'),
  );
}

// A local task can have the same display name as another task. Retain object
// identity on a visit so later edits affect exactly the item that was opened.
export function receiveTask(rows: Row[], task: Row) {
  if (rows.includes(task)) return rows;
  const matches = rows.filter(
    (r) =>
      r.任务名称 === task.任务名称 &&
      r.目标服务 === task.目标服务 &&
      r.集群 === task.集群 &&
      r.命名空间 === task.命名空间 &&
      r.创建时间 === task.创建时间,
  );
  return matches.length === 1 ? rows.map((r) => (r === matches[0] ? task : r)) : [task, ...rows];
}

export function replaceTask(memory: JourneyMemory | undefined, original: Row, next?: Row) {
  if (!memory || !original.任务名称) return;
  for (const [key, tables] of memory) {
    let updated = tables;
    for (const [id, rows] of Object.entries(tables)) {
      if (!rows.includes(original)) continue;
      updated = { ...updated, [id]: rows.flatMap((r) => (r !== original ? [r] : next ? [next] : [])) };
    }
    if (updated !== tables) memory.set(key, updated);
  }
}

export function serviceForTask(services: Row[], task: Row) {
  const matches = services.filter(
    (r) =>
      r.服务名称 === task.目标服务 &&
      (!task.集群 || task.集群 === r.集群) &&
      (!task.命名空间 || task.命名空间 === r.命名空间),
  );
  return matches.length === 1 ? matches[0] : undefined;
}

export function taskVersion(task: Row, services: Row[], tables?: Tables) {
  const service = serviceForTask(services, task);
  const latest = service && tables?.[historyKey(service)]?.[0]?.版本;
  return latest ?? task.当前版本 ?? task.服务版本 ?? 'v1';
}

export function resumeTask(record: Row, version: string): Row {
  // Pausing must never acknowledge a service upgrade or discard prior successes.
  const reset = !!record.服务版本 && record.服务版本 !== version;
  return {
    状态: '进行中',
    测试结果: reset ? '全部重试' : '未完成',
    已通过: reset ? '' : (record.已通过 ?? ''),
    健康检查: reset ? '未完成' : (record.健康检查 ?? '未完成'),
    报告生成时间: '',
    当前版本: version,
    服务版本: version,
  };
}
