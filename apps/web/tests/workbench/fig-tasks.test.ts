import { expect, it } from 'vitest';
import type { FigElement, FigScreen } from '@open-design/contracts';
import {
  historyKey,
  receiveTask,
  replaceTask,
  resumeTask,
  serviceForTask,
  taskForm,
  taskVersion,
  type JourneyMemory,
} from '../../src/workbench/views/FigTasks';

const testCase = {
  任务名称: '健康检查',
  目标服务: 'infer',
  集群: 'test',
  命名空间: 'team',
  创建时间: '10:20',
  服务版本: 'v2',
  当前版本: 'v2',
  健康检查: '通过',
  已通过: 'A|B',
};

it('resolves a task form by its operation and purpose, even when a service update exists first', () => {
  const form = (id: string, key: string, operation: FigElement['operation']) =>
    ({
      id,
      name: id,
      width: 200,
      height: 200,
      elements: [{ dataKey: key }, { operation }] as FigElement[],
    }) satisfies FigScreen;
  const pages = [form('update', '服务名称', 'update'), form('create', '任务名称', 'create')];
  expect(taskForm(pages, true)).toBeUndefined();
  expect(taskForm(pages, false)?.id).toBe('create');
  pages.push(form('configure', '任务名称', 'update'));
  expect(taskForm(pages, true)?.id).toBe('configure');
});

it('tracks a cross-requirement edit by the selected record, never by display name alone', () => {
  const original = { ...testCase },
    duplicate = { ...testCase };
  const memory: JourneyMemory = new Map([['service/3', { tasks: [duplicate, original] }]]);
  const imported = receiveTask([{ ...duplicate }], original);
  expect(imported[0]).toBe(original);
  expect(receiveTask(imported, original)).toBe(imported);
  const other = { ...testCase, 集群: 'qa' };
  expect(receiveTask([other], original)).toEqual([original, other]);
  expect(receiveTask([{ ...duplicate }, { ...duplicate }], original)).toHaveLength(3);
  memory.set('test/4', { all: imported });
  const changed = { ...original, 状态: '进行中' };
  replaceTask(memory, original, changed);
  expect(memory.get('service/3')?.tasks).toEqual([duplicate, changed]);
  expect(memory.get('test/4')?.all?.[0]).toBe(changed);
  replaceTask(memory, changed);
  expect(memory.get('service/3')?.tasks).toEqual([duplicate]);
  expect(memory.get('test/4')?.all).toEqual([]);
});

it('resumes successful cases until the selected service version actually changes', () => {
  const original = { 服务名称: 'infer', 集群: 'test', 命名空间: 'team' };
  const other = { ...original, 命名空间: 'other' };
  expect(serviceForTask([other, original], testCase)).toBe(original);
  expect(serviceForTask([other, original], { 目标服务: 'infer' })).toBeUndefined();
  const history = { [historyKey(other)]: [{ 版本: 'v8' }] };
  const old = taskVersion(testCase, [other, original], history);
  expect(old).toBe('v2');
  expect(resumeTask(testCase, old)).toMatchObject({ 已通过: 'A|B', 健康检查: '通过', 测试结果: '未完成' });
  history[historyKey(original)] = [{ 版本: 'v3' }];
  const current = taskVersion(testCase, [other, original], history);
  const reset = resumeTask(testCase, current);
  expect(reset).toMatchObject({
    状态: '进行中',
    当前版本: 'v3',
    服务版本: 'v3',
    已通过: '',
    健康检查: '未完成',
    测试结果: '全部重试',
  });
  expect(resumeTask(reset, 'v3').测试结果).toBe('未完成');
});
