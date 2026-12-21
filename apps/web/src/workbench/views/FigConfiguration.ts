import { parse } from 'yaml';

type Row = Record<string, string>;

export function config(text: string) {
  const obj: unknown = parse(text, { maxAliasCount: 0, uniqueKeys: true });
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) throw Error('请提供 YAML 配置对象');
  const attrs: Row = {};
  const mapping = new Map(
    Object.entries({
      gpuType: 'GPU类型',
      gpuModel: 'GPU型号',
      model: '模型名称',
      serviceName: '服务名称',
      stack: '编排框架',
      modelName: '模型名称',
      framework: '编排框架',
      orchestrationFramework: '编排框架',
      inferenceEngine: '推理引擎',
      engine: '推理引擎',
      resourceSummary: '资源配置',
      inferenceMode: '推理模式',
      gpuCount: 'GPU数量',
      cpu: 'CPU',
      memory: '内存',
      tp: 'TP',
      pp: 'PP',
      dp: 'DP',
      ep: 'EP',
      nodes: '节点数',
      distributed: '分布式',
      nics: '网卡数',
      cardsPerNode: '单机卡数',
      mode: '推理模式',
      replicas: '实例数',
      image: '镜像',
    }),
  );
  const allowed = new Set(mapping.values());
  const roles = new Map(
    Object.entries({
      prefill: 'Prefill',
      decode: 'Decode',
      frontend: 'frontend',
      router: 'llm-d router',
      llmdrouter: 'llm-d router',
      routingproxy: 'routing proxy',
      workerpool: 'Worker pool',
      modelserver: 'model-server',
    }),
  );
  function visit(value: unknown, depth: number, role?: string) {
    if (depth > 16 || !value || typeof value !== 'object') return;
    for (const [key, v] of Object.entries(value)) {
      if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') {
        const label = mapping.get(key) ?? key;
        if (!allowed.has(label)) continue;
        if (typeof v === 'boolean' && label !== 'EP' && label !== '分布式') continue;
        const text = typeof v === 'boolean' ? (v ? '开启' : '关闭') : String(v);
        if (role) {
          attrs[role + ' ' + label] = text;
          // A card may summarise the first compute role but a router must
          // never overwrite the GPU count or image for the compute roles.
          if (!/router|proxy|frontend/.test(role)) attrs[label] ??= text;
        } else if (depth === 0) attrs[label] = text;
        else attrs[label] ??= text;
      } else visit(v, depth + 1, roles.get(key.toLowerCase().replace(/[-_ ]/g, '')) ?? role);
    }
  }
  visit(obj, 0);
  // An authored YAML editor may contain the native llm-d values structure.
  const deployment = (obj as Record<string, unknown>)['llm-d-modelservice'];
  if (deployment && typeof deployment === 'object' && !Array.isArray(deployment)) {
    const values = deployment as Record<string, unknown>;
    const model = values.modelArtifacts as { name?: unknown } | undefined;
    if (typeof model?.name === 'string') attrs.模型名称 ??= model.name;
    attrs.编排框架 ??= 'llm-d';
    if (values.prefill && values.decode) attrs.推理模式 ??= 'PD 分离';
  }
  return attrs;
}

// A card is a projection of one record. Do not inherit the example model,
// accelerator or parallelism from the card that supplies its Sketch layout.
export function workspaceTemplate(data: Row): Row {
  const gpu = data.GPU型号 || data.GPU类型 || '';
  const hardware = [
    data.实例数 && data.实例数 + ' 副本',
    gpu,
    data.GPU数量 && data.GPU数量 + ' 卡',
    data.CPU && data.CPU + ' CPU',
    data.内存,
  ]
    .filter(Boolean)
    .join(' ');
  const strategy = ['TP', 'PP', 'DP']
    .filter((k) => data[k])
    .map((k) => k + ' ' + data[k])
    .join(' / ');
  const summary = [data.资源配置 || hardware, strategy].filter(Boolean).join(' · ');
  const vendor = data.GPU类型 || gpu;
  const gpuType =
    /NVIDIA|英伟达/i.test(vendor) || /^[AHBL]\d{2,3}/i.test(vendor)
      ? '英伟达'
      : /Huawei|Ascend|华为|昇腾/i.test(vendor)
        ? '华为 GPU'
        : /MetaX|沐曦/i.test(vendor)
          ? '沐曦 GPU'
          : vendor;
  return {
    模板类型: '自定义',
    来源: '工作空间',
    GPU类型: gpuType,
    资源配置: summary || '—',
    描述: data.描述 ?? '',
    状态: data.模板状态 || data.状态 || '—',
    模型名称: data.模型名称 || '—',
    推理引擎: data.推理引擎 || '—',
    编排框架: data.编排框架 || '—',
    推理模式: data.推理模式 || '—',
  };
}
