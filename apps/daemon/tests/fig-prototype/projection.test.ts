import type { FigScreen } from '@open-design/contracts';
import { it, expect, vi } from 'vitest';
import { createProjectionReader } from '../../src/services/fig-prototype/projection.js';

const frame = (): FigScreen => ({ id: 'first', name: '原稿', width: 1440, height: 860, elements: [] });

it('shares work only for identical FIG bytes and the same reader, without sharing mutable values', async () => {
  const project = createProjectionReader();
  const read = vi.fn(async () => [frame()]);
  const bytes = Buffer.from('draft');
  const [a, b] = await Promise.all([project(bytes, true, read), project(bytes, true, read)]);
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
  await expect(project(bytes, true, read)).rejects.toThrow('paint failed');
  for (let i = 0; i < 2; i++) expect(await project(bytes, true, read)).toEqual([frame()]);
  expect(read).toHaveBeenCalledTimes(3);
});

it('keeps several SVG-heavy projections within the byte budget and isolates warm readers', async () => {
  const reader = createProjectionReader(512 * 1024);
  const drawings = ['one', 'two', 'three', 'four'].map((id) => Buffer.from(id));
  const paths = '<path d="M0 4L12 20Z"/>'.repeat(15_000);
  const parse = vi.fn(async (bytes: Buffer) => [{ ...frame(), id: bytes.toString(), name: paths }]);
  for (const b of drawings) await reader(b, false, parse);
  for (const b of drawings) {
    const [a, b2] = await Promise.all([reader(b, false, parse), reader(b, false, parse)]);
    a[0]!.name = 'edited';
    expect(b2[0]!.name === paths).toBe(true);
    expect(b2[0]!.id).toEqual(b.toString());
  }
  expect(parse).toHaveBeenCalledTimes(drawings.length);
});

it('does not admit a highly compressible projection above the raw limit', async () => {
  const reader = createProjectionReader(320 * 1024);
  const parse = vi.fn(async () => [{ ...frame(), name: 'a'.repeat(370 * 1024) }]);
  for (let i = 0; i < 2; i++) await reader(Buffer.from('long'), false, parse);
  expect(parse).toHaveBeenCalledTimes(2);
});

it('refreshes recency without exceeding the entry limit', async () => {
  const read = createProjectionReader();
  const parse = vi.fn(async (b: Buffer) => [{ ...frame(), id: b.toString() }]);
  const get = (id: number) => read(Buffer.from(String(id)), true, parse);
  for (let i = 0; i < 32; i++) await get(i);
  await get(0);
  await get(32);
  await get(0);
  expect(parse).toHaveBeenCalledTimes(33);
  await get(1);
  expect(parse).toHaveBeenCalledTimes(34);
});
