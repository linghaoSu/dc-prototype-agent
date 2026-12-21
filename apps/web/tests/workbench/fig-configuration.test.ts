import { expect, it } from 'vitest';
import { config, workspaceTemplate } from '../../src/workbench/views/FigConfiguration';
import { roles } from '../../src/workbench/views/FigDeploymentState';

it('keeps compute and routing settings separate across frameworks and form transfers', () => {
  const data = config(
    'llm-d-modelservice:\n  router: {cpu: 2, gpuCount: 0}\n  prefill: {gpuModel: H100, gpuCount: 8}\n  decode: {gpuModel: A100, gpuCount: 4}',
  );
  expect(data).toMatchObject({
    'llm-d router CPU': '2',
    'Prefill GPU型号': 'H100',
    'Decode GPU型号': 'A100',
    'Decode GPU数量': '4',
    GPU数量: '8',
  });
  expect(roles(data.推理模式!, data.编排框架!)).toEqual(['Prefill', 'Decode', 'routing proxy', 'llm-d router']);
  expect(roles('PD 分离', 'Dynamo')).toEqual(['Prefill', 'Decode', 'frontend']);
  expect(roles('PD 共置', 'Dynamo')).toEqual(['Worker pool', 'frontend']);
  expect(roles('PD 共置', 'llm-d')).toEqual(['model-server', 'llm-d router']);
});

it('projects imported accelerator, parallelism and model metadata into a workspace card', () => {
  const data = config(
    'model: Qwen3-32B\ngpuType: NVIDIA\ngpuModel: H100\ngpuCount: 4\nstack: llm-d\nmode: PD 分离\ntp: 4\nengine: vLLM',
  );
  expect(workspaceTemplate({ ...data, 模板状态: '抢先体验' })).toMatchObject({
    GPU类型: '英伟达',
    来源: '工作空间',
    模板类型: '自定义',
    状态: '抢先体验',
    资源配置: 'H100 4 卡 · TP 4',
    模型名称: 'Qwen3-32B',
    推理引擎: 'vLLM',
    编排框架: 'llm-d',
    推理模式: 'PD 分离',
  });
  expect(workspaceTemplate(config('gpuType: Ascend'))).toMatchObject({
    GPU类型: '华为 GPU',
    模型名称: '—',
    描述: '',
    推理引擎: '—',
  });
});
it('reads nested values and refuses non-mappings, repeated keys and alias expansion', () => {
  const spec = config(
    'llm-d-modelservice:\n  modelArtifacts:\n    name: small-model\n  prefill: {}\n  decode: {}',
  );
  expect(spec).toMatchObject({ 编排框架: 'llm-d', 模型名称: 'small-model', 推理模式: 'PD 分离' });
  for (const src of ['[a, b]', 'model: x\nmodel: y', 'a: &one {a: 1}\nb: *one'])
    expect(() => config(src)).toThrow();
});
