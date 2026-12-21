import type { FigScreen } from '@open-design/contracts';
import { it, expect, vi } from 'vitest';
import { createProjectionReader } from '../../src/services/fig-prototype/projection.js';

const frame = (): FigScreen => ({ id: 'first', name: '原稿', width: 1440, height: 860, elements: [] });

it('shares work only for identical FIG bytes and the same reader, without sharing mutable values', async () => {
  const project = createProjectionReader();
  const read = vi.fn(async () => [frame()]);
  const bytes = Buffer.from('draft');
  const [a,b] = await Promise.all([project(bytes, true, read), project(bytes, true, read)]);
  a[0]!.name = 'changed';
  expect(b).toEqual([frame()]);
  expect(await project(bytes, true, read)).toEqual([frame()]);
  expect(read).toHaveBeenCalledTimes(1);
  await project(bytes, false, read);
  await project(Buffer.from('new'), true, read);
  expect(read).toHaveBeenCalledTimes(3);
});

it('allows retries and retains no oversized projections', async () => {
  const project = createProjectionReader(4);
  const read = vi.fn(async () => [frame()]).mockRejectedValueOnce(Error('paint failed'));
  const bytes = Buffer.from('frame');
  await expect(project(bytes,true,read)).rejects.toThrow('paint failed');
  for (let i=0;i<2;i++) expect(await project(bytes,true,read)).toEqual([frame()]);
  expect(read).toHaveBeenCalledTimes(3);
});
