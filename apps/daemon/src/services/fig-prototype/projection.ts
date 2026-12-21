import type { FigScreen } from '@open-design/contracts';
import { createHash } from 'node:crypto';
import { promisify } from 'node:util';
import { deserialize, serialize } from 'node:v8';
import { deflateRaw, inflateRaw } from 'node:zlib';

const pack = promisify(deflateRaw);
const unpack = promisify(inflateRaw);
type Snapshot = { bytes: Buffer; rawLength?: number };

// Repeated SVG paths can make a single project's projections larger than
// the entire LRU. Compress off the event loop, keeping the raw size cap too.
async function snapshot(value: Buffer): Promise<Snapshot> {
  if (value.length >= 256 * 1024) {
    const bytes = await pack(value, { level: 1 });
    if (bytes.length < value.length) return { bytes, rawLength: value.length };
  }
  return { bytes: value };
}

// A projection is a derivative of immutable FIG bytes, never an editable
// source. Keep it bounded and local to a database lifetime. Snapshot before
// returning so edits to a reply (or in a save) cannot affect another reader.
export function createProjectionReader(limit = 64 * 1024 * 1024) {
  const cached = new Map<string, Snapshot>();
  const pending = new Map<string, Promise<Buffer>>();
  let size = 0;
  return async (bytes: Buffer, isolated: boolean, parse: (b: Buffer) => Promise<FigScreen[]>) => {
    const key = (isolated ? 'native/' : 'draft/') + createHash('sha256').update(bytes).digest('hex');
    const hit = cached.get(key);
    if (hit) {
      cached.delete(key);
      cached.set(key, hit);
      const value = hit.rawLength ? await unpack(hit.bytes, { maxOutputLength: hit.rawLength }) : hit.bytes;
      return deserialize(value) as FigScreen[];
    }
    let load = pending.get(key);
    if (!load) {
      load = parse(bytes)
        .then(async (screens) => {
          const value = serialize(screens);
          if (value.length <= limit) {
            const entry = await snapshot(value);
            for (const [id, old] of cached) {
              if (size + entry.bytes.length <= limit && cached.size < 32) break;
              cached.delete(id);
              size -= old.bytes.length;
            }
            size += entry.bytes.length;
            cached.set(key, entry);
          }
          return value;
        })
        .finally(() => pending.delete(key));
      pending.set(key, load);
    }
    return deserialize(await load) as FigScreen[];
  };
}
