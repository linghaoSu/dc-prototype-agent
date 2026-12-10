import { describe, expect, it } from 'vitest';
import { splitThinkingBlocks } from '../../src/workbench/components/ContextPanel';
import {
  emptyProjectRepoMapping,
  resolveRepoForModule,
  type ProjectRepoMapping,
} from '../../src/workbench/components/project-repo-mapping';

describe('v0.2.0 workbench helpers', () => {
  it('resolves frontend, backend, and QA repo reuse modes', () => {
    const base: ProjectRepoMapping = {
      ...emptyProjectRepoMapping(),
      frontend: { projectId: 4120, label: 'ndx/frontend-ui' },
      backend: { projectId: 4121, label: 'ndx/infery-server' },
      qaMode: 'reuse_frontend',
      qa: { projectId: 4122, label: 'ndx/e2e-suite' },
    };

    expect(resolveRepoForModule(base, 'frontend')?.projectId).toBe(4120);
    expect(resolveRepoForModule(base, 'backend')?.projectId).toBe(4121);
    expect(resolveRepoForModule(base, 'qa')?.projectId).toBe(4120);

    const reuseBe: ProjectRepoMapping = { ...base, qaMode: 'reuse_backend' };
    expect(resolveRepoForModule(reuseBe, 'qa')?.projectId).toBe(4121);

    const customQa: ProjectRepoMapping = { ...base, qaMode: 'custom' };
    expect(resolveRepoForModule(customQa, 'qa')?.projectId).toBe(4122);
  });

  it('extracts <thinking> blocks separately from assistant response body', () => {
    const raw = '<thinking>先核对 GitLab #56</thinking>\n已更新模型测试草稿。';
    expect(splitThinkingBlocks(raw)).toEqual({
      thinking: '先核对 GitLab #56',
      body: '已更新模型测试草稿。',
    });
  });
});
