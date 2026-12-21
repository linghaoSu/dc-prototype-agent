import type { FigScreen } from '@open-design/contracts';
import { createHash } from 'node:crypto';
import { deserialize, serialize } from 'node:v8';

// A projection is a derivative of immutable FIG bytes, never an editable
// source. Keep it bounded and local to a database lifetime. Snapshot before
// returning so edits to a reply (or in a save) cannot affect another reader.
export function createProjectionReader(limit = 64 * 1024 * 1024) {
  const cached = new Map<string, Buffer>();
  const pending = new Map<string, Promise<Buffer>>();
  let size = 0;
  return async (bytes: Buffer, isolated: boolean, parse: (b: Buffer) => Promise<FigScreen[]>) => {
    const key = (isolated ? 'native/' : 'draft/') + createHash('sha256').update(bytes).digest('hex');
    const hit = cached.get(key);
    if (hit) {
      cached.delete(key);
      cached.set(key, hit);
      return deserialize(hit) as FigScreen[];
    }
    let load = pending.get(key);
    if (!load) {
      load = parse(bytes).then((screens) => {
        const value = serialize(screens);
        if (value.length <= limit) {
          for (const [id, old] of cached) {
            if (size + value.length <= limit && cached.size < 32) break;
            cached.delete(id);
            size -= old.length;
          }
          size += value.length;
          cached.set(key, value);
        }
        return value;
      }).finally(() => pending.delete(key));
      pending.set(key, load);
    }
    return deserialize(await load) as FigScreen[];
  };
}
