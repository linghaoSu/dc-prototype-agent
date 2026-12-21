import type { FigElement, FigScreen } from '@open-design/contracts';
import { stringify } from 'yaml';
import type { Row } from './FigTasks';

type Operation = 'sync' | 'delete';
// Transient playback data stays out of FIG, YAML and frontend props. Using
// the actual row as the key keeps duplicate names and independent previews
// isolated. Editing/replacing a row also cancels its pending completion.
const pending = new WeakMap<Row, { action: Operation; due: number }>();
const source = new WeakMap<Row, Row>();

export function cardSource(record: Row) {
  return source.get(record) ?? record;
}

// Keep the two authored labels together, and carry the selected row through
// filtering. The Sketch menu and service table can use different aliases.
export function monitorServices(
  fields: Pick<FigElement, 'hints' | 'kind' | 'name' | 'text'>[],
  originals: Row[],
  rows: Row[],
  term: string,
) {
  const slots = new Map<number, Row>();
  for (const field of fields) {
    const index = field.hints?.monitorIndex;
    if (typeof index !== 'number' || field.kind !== 'text') continue;
    const slot = slots.get(index) ?? {};
    slot[field.name] = field.text;
    slots.set(index, slot);
  }
  const labels = new Map<Row, Row>();
  const remaining = new Set(originals);
  for (const slot of slots.values()) {
    const available = [...remaining];
    const match =
      available.find((r) => r.服务名称 === slot.服务名称 && r.模型访问名称 === slot.模型访问名称) ??
      available.find((r) => r.模型访问名称 && r.模型访问名称 === slot.模型访问名称) ??
      available.find((r) => r.服务名称 && r.服务名称 === slot.服务名称);
    if (match) {
      labels.set(match, slot);
      remaining.delete(match);
    }
  }
  const options = rows.flatMap((row) => {
    const source = cardSource(row);
    const authored = labels.get(source);
    const title = (name: string) => (source[name] === row[name] && authored?.[name]) || row[name] || '';
    const name = title('服务名称');
    const model = title('模型访问名称');
    return [name, model, row.服务名称, row.模型访问名称].some((v) => v?.toLowerCase().includes(term))
      ? [{ row, name, model }]
      : [];
  });
  return options.slice(0, slots.size);
}
export function retainCard(record: Row, next: Row, action?: Operation, now = Date.now()) {
  source.set(next, cardSource(record));
  if (action) pending.set(next, { action, due: now + 1500 });
}
export function serviceActionAllowed(record: Row, action: 'sync' | 'pause' | 'delete') {
  const transition = pending.get(record)?.action;
  if (transition === 'delete') return false;
  if (action === 'delete') return true;
  if (action === 'pause') return record.资源状态 === '更新中';
  return !transition && record.同步状态?.trim().toLowerCase() === 'outofsync';
}
export function upcoming(rows: Row[]) {
  const queued = rows.flatMap((row) => {
    const task = pending.get(row);
    return task ? [{ ...task, row }] : [];
  });
  return queued.sort((a, b) => a.due - b.due)[0];
}
export function finishedService(record: Row) {
  if (pending.get(record)?.action !== 'sync') return;
  const next = { ...record, 资源状态: '运行中', 同步状态: 'Synced' };
  retainCard(record, next);
  return next;
}

export function serviceStates(
  record: Row,
  originals: Row[],
  screen: FigScreen,
  states: FigScreen[] | undefined,
  card = false,
) {
  const parts: Record<string, string | { svg: string; from: string }> = {};
  const statuses = states?.find((s) => s.scene?.state === 'status')?.elements;
  for (const [slot, key] of Object.entries({
    'state-icon': '状态',
    'resource-icon': '资源状态',
    'sync-icon': '同步状态',
    'mode-tag': '推理模式',
    'framework-tag': '编排框架',
  })) {
    if (card && record[key] === cardSource(record)[key] && originals.includes(cardSource(record))) continue;
    const index = originals.includes(record)
      ? originals.indexOf(record)
      : originals.findIndex((r) => record[key] && r[key] === record[key]);
    const svg = screen.elements.find((e) => e.rowIndex === index)?.nativePreview?.svg;
    if (svg?.includes('data-loom-slot="' + slot + '"')) parts[slot] = svg;
    const section =
      key === '资源状态' && record[key] === '资源异常'
        ? 'UnhealthyTag'
        : key === '同步状态' && record[key]?.toLowerCase() === 'outofsync'
          ? 'OutOfSyncTag'
          : undefined;
    if (section) {
      const asset = statuses?.find((n) => n.hints?.section === section)?.nativePreview?.svg;
      if (asset) parts[slot] = { svg: asset, from: 'status-tag' };
    }
  }
  return parts;
}

// Project the two service revisions into the same resource. Neither a
// lifecycle label nor the whole UI record is a Kubernetes configuration.
type Resource = { name: string; kind: string };
export function serviceYaml(record: Row, previous?: Row, resource?: Resource) {
  const render = (service: Row) => {
    const replicas = Number(service['worker 实例数'] ?? service.实例数 ?? '1');
    const name = record.服务名称,
      namespace = record.命名空间;
    const labels = { app: name };
    const values =
      service.YAML?.trim() ||
      stringify({
        model: service.模型访问名称,
        framework: service.编排框架,
        mode: service.推理模式,
        image: service.镜像,
        replicas,
      }).trim();
    if (!resource) return values;
    const metadata = { name: resource.name, namespace, labels };
    const kind = resource.kind;
    const header = { kind, metadata };
    if (kind === 'ConfigMap')
      return stringify({ apiVersion: 'v1', ...header, data: { 'values.yaml': values } }).trim();
    if (kind === 'Deployment')
      return stringify({
        apiVersion: 'apps/v1',
        ...header,
        spec: {
          replicas,
          selector: { matchLabels: labels },
          template: { metadata: { labels }, spec: { containers: [{ name: 'worker', image: service.镜像 }] } },
        },
      }).trim();
    if (kind === 'Service')
      return stringify({ apiVersion: 'v1', ...header, spec: { selector: labels } }).trim();
    if (kind === 'HTTPRoute')
      return stringify({
        apiVersion: 'gateway.networking.k8s.io/v1',
        ...header,
        spec: { rules: [{ backendRefs: [{ name }] }] },
      }).trim();
    if (kind === 'InferencePool') return stringify({ ...header, spec: { selector: labels } }).trim();
    return stringify(header).trim();
  };
  const target = render(record);
  // Fall back only in the simulated journey with no captured prior version.
  // The representative interrupted rollout has one fewer ready replica.
  const before: Row = previous ?? {
    ...record,
    实例数: String(Math.max(0, (Number(record.实例数) || 1) - 1)),
  };
  if (!previous) {
    delete before.YAML;
    delete before['worker 实例数'];
  }
  return { current: render(before), target };
}

// Retain the authored per-resource suffixes when substituting the actual
// service. Sketch shortened some labels; prefer their full accordion text.
export function resourceNames(samples: string[], headings: string[], name: string) {
  // A shared character prefix alone is not evidence of the service stem.
  // Prefer a complete label repeated at a resource-name boundary. Keep
  // a designer's custom labels that are outside this family unchanged.
  const complete = [...new Set(samples.filter((s) => s && !s.endsWith('…')))];
  const prefix = complete
    .map((root) => ({ root, matches: samples.filter((s) => s.startsWith(root + '-')).length }))
    .filter((entry) => entry.matches > 0)
    .sort((a, b) => b.matches - a.matches || b.root.length - a.root.length)[0]?.root;
  return (sample: string) => {
    const short = sample.replace(/…$/, '');
    const full = sample.endsWith('…') ? (headings.find((h) => h.startsWith(short)) ?? short) : sample;
    return prefix && (full === prefix || full.startsWith(prefix + '-')) && name
      ? name + full.slice(prefix.length)
      : full;
  };
}
