import { describe, expect, it } from 'vitest';
import { splitSectionIntoSubblocks } from '../../src/workbench/components/subblocks';

describe('splitSectionIntoSubblocks', () => {
  const sample = [
    '前置说明行',
    '',
    '### 部署配置',
    '选择模型与推理引擎。',
    '',
    '#### 通用模板',
    '支持 PD 分离和 KV Cache 卸载。',
    '',
    '<table><thead><tr><th>项</th></tr></thead><tbody><tr><td>值</td></tr></tbody></table>',
  ].join('\n');

  it('defaults to subheading split when ###/#### exist', () => {
    const blocks = splitSectionIntoSubblocks(sample, 'sec-deploy', 'auto');
    expect(blocks.map((b) => `${b.anchorCode}:${b.title ?? 'lead'}`)).toEqual([
      'B1:lead',
      'B2:部署配置',
      'B3:通用模板',
    ]);
  });

  it('supports atomic block-level split inside a section', () => {
    const blocks = splitSectionIntoSubblocks(sample, 'sec-deploy', 'block');
    expect(blocks.length).toBeGreaterThanOrEqual(4);
    expect(blocks.some((b) => b.body.includes('<table'))).toBe(true);
  });

  it('keeps section intact when granularity is section', () => {
    expect(splitSectionIntoSubblocks(sample, 'sec-deploy', 'section')).toEqual([]);
  });
});
