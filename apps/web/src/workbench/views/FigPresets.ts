import { roleSlots } from './FigDeploymentState';
import type { FigElement } from '@open-design/contracts';
import type { Row } from './FigTasks';
import { config } from './FigConfiguration';

const clean = (v: string | undefined) => (v && v !== '—' ? v : '');
const keyFor = (e: FigElement) => String(e.hints?.templateSlot ?? e.choice?.value);
const normalized = (v: string) => v.toLowerCase().replace(/\s/g, '').replace('一体', '共置');

function authoredTemplate(card: FigElement): Row {
  const h = card.hints!;
  return {
    模型名称: card.name,
    模板名称: String(h.templateName),
    资源配置: String(h.config),
    编排框架: String(h.framework),
    推理模式: String(h.mode),
    推理引擎: String(h.engine),
    GPU型号: String(h.gpu),
    状态: String(h.state),
    创建时间: String(h.created),
  };
}

function matches(row: Row, filters: Row) {
  return Object.entries(filters).every(([key, input]) => {
    const q = normalized(input);
    if (!q || q === 'all' || q === '全部') return true;
    if (key === '搜索模型名称')
      return [row.模型名称, row.模板名称].some((v) => v && normalized(v).includes(q));
    if (key === 'GPU 类型') return [row.GPU型号, row.GPU类型].some((v) => v && normalized(v) === q);
    return !['推理模式', '编排框架'].includes(key) || normalized(row[key] ?? '') === q;
  });
}

// The preset board has six real card instances. Prefer its authored display
// order, filling repeated sample slots with actual workspace records. Keep the
// selected record when the user changes a filter or switches deployment mode.
export function presetCards(
  cards: FigElement[],
  available: Row[],
  incoming: Row | undefined,
  selected: string | undefined,
  filters: Row,
) {
  const samples = cards.map(authoredTemplate);
  const overrides = new Map<string, Row>();
  const linked = incoming ? [incoming, ...available] : available;
  const seen = new Set<string>();
  const used = new Set<string>();
  const duplicates = cards.filter(
    (_, i) => samples.findIndex((r) => r.模板名称 === samples[i]?.模板名称) !== i,
  );
  const ordered = [...linked.filter((r) => selected && r.模板名称 === selected), ...linked];
  for (const row of ordered) {
    const name = row.模板名称;
    if (!name || seen.has(name) || !matches(row, filters)) continue;
    if (
      incoming !== row &&
      !row.YAML &&
      samples.some((sample) => sample.模板名称 === name && sample.模型名称 === row.模型名称)
    )
      continue;
    seen.add(name);
    const choose = (c: FigElement) => !used.has(c.id);
    const target =
      (incoming === row ? cards.find(choose) : undefined) ??
      duplicates.find(choose) ??
      cards.find((c, i) => choose(c) && !matches(samples[i]!, filters)) ??
      cards.find(choose);
    if (!target) break;
    used.add(target.id);
    overrides.set(keyFor(target), row);
  }
  const current = (field: FigElement) => overrides.get(keyFor(field));
  const data = (card: FigElement) => current(card) ?? authoredTemplate(card);
  const chosen =
    cards.find((c) => current(c)?.模板名称 === selected && !!selected) ??
    cards.find((c) => !current(c) && (c.choice?.value === selected || c.hints?.templateName === selected)) ??
    (!selected ? cards[0] : undefined);
  function visible(field: FigElement) {
    const card = cards.find((c) => keyFor(c) === keyFor(field));
    return !!card && matches(data(card), filters);
  }
  function label(field: FigElement) {
    const row = current(field);
    if (!row) return field.name;
    return [row.模板名称, row.模型名称].filter(Boolean).join(' · ');
  }
  function text(field: FigElement) {
    const row = current(field);
    if (!row) return field.text;
    const value = clean(row[field.name]);
    if (field.name === '状态' && cards.some((c) => c.hints?.state === value)) return field.text;
    if (field.name === '创建时间') {
      const date = value.replaceAll('/', '-').replace(/:(\d{2}):(\d{2})$/, ':$1');
      return date ? date + '  创建' : '';
    }
    return value || '—';
  }
  const changed = overrides.size > 0 || cards.some((card) => !visible(card)) || !!selected;
  function states(svg: string) {
    const result: Record<string, { svg: string; from: string }> = {};
    for (const card of cards) {
      const row = current(card);
      const assign = (part: string, from?: FigElement) => {
        if (from && card !== from)
          result[keyFor(card) + '-' + part] = { svg, from: keyFor(from) + '-' + part };
      };
      if (changed) {
        const donor =
          chosen === card
            ? cards.find((c) => c.choice?.selected)
            : cards.find((c) => !c.choice?.selected && !c.hints?.previewHover);
        if (chosen === card || card.choice?.selected || card.hints?.previewHover) assign('bg', donor);
      }
      if (!row) continue;
      const vendor = clean(row.模型名称)
        .split(/[-_/\s]/)[0]
        ?.toLowerCase();
      if (vendor)
        assign(
          'logo',
          cards.find((c) => c.name.toLowerCase().startsWith(vendor + '-')),
        );
      assign(
        'badge',
        cards.find((c) => c.hints?.state === row.状态),
      );
    }
    return Object.keys(result).length ? result : undefined;
  }
  return { chosen, current, data, label, visible, text, states, changed };
}

// Only deployment settings can cross the template boundary. A service,
// cluster, model path, namespace and PVC belong to the deployment itself.
export function presetParameters(template: Row): Row {
  const data = { ...template, ...(template.YAML ? config(template.YAML) : {}) };
  const settings: Row = {
    部署模板: data.模板名称 ?? '',
    部署方式: '预置模板',
    编排框架: normalized(data.编排框架 ?? '') === 'dynamo' ? 'Dynamo' : 'llm-d',
    推理模式: data.推理模式?.includes('分离') ? 'PD分离' : 'PD共置',
  };
  const summary = data.资源配置 ?? '';
  const hardware: Row = {
    GPU型号: clean(data.GPU型号) || summary.match(/\b[A-Z]\d{2,3}[A-Z]?\b/i)?.[0] || '',
    单机卡数: data.单机卡数 || data.GPU数量 || summary.match(/(\d+)\s*卡/)?.[1] || '',
    实例数: data.实例数 || summary.match(/(\d+)\s*副本/)?.[1] || '',
  };
  for (const [slot, source] of roleSlots(settings)) {
    if (!source) continue;
    const computeSlot = slot === 'Prefill' || slot === 'Decode';
    const part = summary.split(/[,，;；]/).find((s) => s.toLowerCase().includes(source.toLowerCase()));
    for (const name of [
      '实例数',
      '镜像',
      'CPU',
      '内存',
      '推理引擎',
      'GPU型号',
      'GPU类型',
      '单机卡数',
      'TP',
      'PP',
      'DP',
      'EP',
      '分布式',
      '节点数',
      '网卡数',
      'RDMA 网络',
    ]) {
      const value =
        clean(data[source + ' ' + name]) ||
        (computeSlot
          ? (name === '实例数' && part?.match(/(\d+)\s*副本/)?.[1]) ||
            (name === '单机卡数' && part?.match(/(\d+)\s*卡/)?.[1]) ||
            hardware[name] ||
            clean(data[name])
          : '');
      if (value) settings[source + ' ' + name] = value;
    }
  }
  return settings;
}
