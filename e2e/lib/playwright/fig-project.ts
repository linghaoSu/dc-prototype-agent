import { randomUUID } from 'node:crypto';
import type { FigPrototype, FigResponse } from '@open-design/contracts';
import type { Page, Locator } from '@playwright/test';
import { expect } from './suite.ts';
import { T } from '../timeouts.ts';

// Synthetic requirement briefs only. The source of the design is the
// operator's Sketch document. No rendered page/HTML files are seeded.
const briefs: Record<string, [string, string[], string]> = {
  orders: ['订单', ['orders 订单列表', 'order-create 新建订单'], ''],
  tests: [
    '模型测试',
    [
      'tests 模型测试列表',
      'test-create 新建测试',
      'test 测试任务详情',
      'test-edit 编辑测试配置',
      'report 测试报告',
    ],
    '测试任务名称、目标服务、测试范围、功能用例、描述\n|基本功能|回答准确性|\n| |非流式 Token 用量|\n|高级功能|特殊 Token 停止|',
  ],
  templates: [
    '部署模板库',
    ['templates 模板列表与筛选', 'template-import 导入模板', 'template 模板详情', 'template-edit 编辑模板'],
    '模板名称、模板状态、YAML、描述',
  ],
  services: [
    '模型服务',
    [
      'index 模型服务列表',
      'deploy 新建部署',
      'service 模型服务详情',
      'service-config 拓扑与配置',
      'resources 资源列表',
      'resource 资源详情',
      'monitoring 运行监控',
      'service-tests 服务测试任务',
      'service-history 历史版本',
      'yaml 查看/编辑 YAML',
      'update 更新服务',
      'export-template 导出模板',
      'scale 扩缩容',
    ],
    '## 新建部署\n默认通用模板。填写部署方式、集群、命名空间、服务名称、模型访问名称、推理模式、镜像、GPU 类型、实例数。',
  ],
  hydra: [
    'Hydra',
    ['hydra-deploy Hydra 带参部署'],
    '## Hydra 发起推理加速部署\n集群、命名空间、服务名称、模型访问名称、镜像、GPU 类型、实例数',
  ],
};
export const hasSketch = Boolean(process.env.OD_FIG_SKETCH_FILE || process.env.OD_FIG_SKETCH_URL);
export const button = (page: Page | Locator, name: string) => page.getByRole('button', { name, exact: true });
export const layer = (page: Page, key: string) => page.locator('[data-layer$="/' + key + '"]');
export async function board(page: Page, key: string) {
  await expect(
    page.locator('[data-layer="' + key + '/bar"]'),
    'The selected FIG frame must be visible',
  ).toBeVisible({ timeout: T.long });
}

export function figBrief(key: string) {
  const [title, targets, description] = briefs[key]!;
  const lines = targets.map((target) => {
    const [screen, ...words] = target.split(' ');
    return '- ' + screen + '.html（' + words.join(' ') + '）';
  });
  const content = ['# ' + title, ...lines, description].join('\n');
  return { title, content };
}

export async function figProject(page: Page, keys: string[]) {
  const id = randomUUID();
  const base = '/api/projects/' + id + '/requirements';
  const create = await page.request.post('/api/projects', { data: { id, name: 'FIG ' + id, skillId: null } });
  expect(create.ok(), await create.text()).toBeTruthy();
  for (const key of keys) {
    const { title, content } = figBrief(key);
    const req = await page.request.post(base, { data: { id: key, title, content } });
    expect(req.ok(), await req.text()).toBeTruthy();
  }
  const endpoint = (key: string) => base + '/' + key + '/fig';
  const path = (key: string, screen?: string) =>
    '/projects/' +
    id +
    '?figProject=' +
    id +
    '&figRequirement=' +
    key +
    (screen ? '&figScreen=' + screen : '');
  async function generate(key: string, expected = 0): Promise<FigPrototype> {
    const res = await page.request.post(endpoint(key), {
      data: { action: 'generate', source: 'draft', expected },
      timeout: T.xlong * 2,
    });
    const body = (await res.json()) as FigResponse & { error?: { message?: string } };
    expect(res.status(), body.error?.message).toBe(200);
    expect(body.document?.revision).toBe(expected + 1);
    expect(body.document?.screens.every((s) => s.scene?.origin?.placements.length)).toBe(true);
    return body.document!;
  }
  return { id, endpoint, path, generate };
}
