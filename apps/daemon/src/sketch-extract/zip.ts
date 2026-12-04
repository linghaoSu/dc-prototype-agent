import { open, type FileHandle } from 'node:fs/promises';
import { crc32, inflateRawSync } from 'node:zlib';

/**
 * Minimal random-access zip reader. A .sketch file is ~250 MB, so entries
 * are read on demand from a file handle (or an in-memory buffer in tests)
 * instead of loading the whole archive. Supports stored and deflated
 * entries and ZIP64 sizes/offsets; no encryption, no multi-disk archives.
 *
 * Every structural read is bounds-checked and every failure is a
 * `ZipFormatError`; an entry is inflated no further than its declared size
 * and must match that size and its CRC-32.
 */

export interface ZipSource {
  size: number;
  read(offset: number, length: number): Promise<Buffer>;
  /** Size and modification time now, to detect a file changed while it was read. */
  fingerprint(): Promise<{ size: number; mtimeMs: number }>;
  close(): Promise<void>;
}

export interface ZipEntry {
  name: string;
  method: number;
  crc32: number;
  compressedSize: number;
  uncompressedSize: number;
  localHeaderOffset: number;
}

export class ZipFormatError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ZipFormatError';
  }
}

export function bufferSource(bytes: Uint8Array): ZipSource {
  const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return {
    size: buffer.byteLength,
    read: async (offset, length) => buffer.subarray(offset, Math.min(offset + length, buffer.byteLength)),
    fingerprint: async () => ({ size: buffer.byteLength, mtimeMs: 0 }),
    close: async () => undefined,
  };
}

export async function fileSource(filePath: string): Promise<ZipSource> {
  const handle: FileHandle = await open(filePath, 'r');
  try {
    const { size } = await handle.stat();
    return {
      size,
      async read(offset, length) {
        const target = Buffer.alloc(Math.max(0, Math.min(length, size - offset)));
        let done = 0;
        while (done < target.byteLength) {
          const { bytesRead } = await handle.read(target, done, target.byteLength - done, offset + done);
          if (bytesRead === 0) break;
          done += bytesRead;
        }
        return target.subarray(0, done);
      },
      async fingerprint() {
        const stat = await handle.stat();
        return { size: stat.size, mtimeMs: stat.mtimeMs };
      },
      close: () => handle.close(),
    };
  } catch (error) {
    await handle.close();
    throw error;
  }
}

const EOCD = 0x06054b50;
const ZIP64_LOCATOR = 0x07064b50;
const ZIP64_EOCD = 0x06064b50;
const CENTRAL = 0x02014b50;
const LOCAL = 0x04034b50;

function need(buffer: Buffer, offset: number, length: number, what: string): void {
  if (offset < 0 || offset + length > buffer.byteLength) throw new ZipFormatError(`truncated ${what}`);
}

function u64(buffer: Buffer, offset: number, what: string): number {
  need(buffer, offset, 8, what);
  const value = buffer.readBigUInt64LE(offset);
  if (value > BigInt(Number.MAX_SAFE_INTEGER)) throw new ZipFormatError(`${what} too large`);
  return Number(value);
}

export async function readCentralDirectory(source: ZipSource): Promise<Map<string, ZipEntry>> {
  const tailLength = Math.min(source.size, 22 + 0xffff);
  const tail = await source.read(source.size - tailLength, tailLength);
  let eocd = -1;
  for (let index = tail.byteLength - 22; index >= 0; index -= 1) {
    if (tail.readUInt32LE(index) === EOCD) {
      eocd = index;
      break;
    }
  }
  if (eocd < 0) throw new ZipFormatError('no end-of-central-directory record');
  let count = tail.readUInt16LE(eocd + 10);
  let cdSize = tail.readUInt32LE(eocd + 12);
  let cdOffset = tail.readUInt32LE(eocd + 16);
  const hasLocator = eocd >= 20 && tail.readUInt32LE(eocd - 20) === ZIP64_LOCATOR;
  // 0xFFFF entries is a legal plain-zip count; only a ZIP64 record overrides it.
  if (hasLocator || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    if (!hasLocator) throw new ZipFormatError('missing ZIP64 locator');
    const zip64Offset = u64(tail, eocd - 20 + 8, 'ZIP64 locator');
    const record = await source.read(zip64Offset, 56);
    if (record.byteLength < 56 || record.readUInt32LE(0) !== ZIP64_EOCD) throw new ZipFormatError('bad ZIP64 record');
    count = u64(record, 32, 'ZIP64 entry count');
    cdSize = u64(record, 40, 'ZIP64 directory size');
    cdOffset = u64(record, 48, 'ZIP64 directory offset');
  }
  if (cdOffset + cdSize > source.size) throw new ZipFormatError('central directory out of range');
  const cd = await source.read(cdOffset, cdSize);
  const entries = new Map<string, ZipEntry>();
  let pos = 0;
  for (let index = 0; index < count; index += 1) {
    need(cd, pos, 46, 'central directory entry');
    if (cd.readUInt32LE(pos) !== CENTRAL) throw new ZipFormatError('bad central directory entry');
    const nameLength = cd.readUInt16LE(pos + 28);
    const extraLength = cd.readUInt16LE(pos + 30);
    const commentLength = cd.readUInt16LE(pos + 32);
    need(cd, pos + 46, nameLength + extraLength + commentLength, 'central directory entry name/extra');
    const entry: ZipEntry = {
      name: cd.toString('utf8', pos + 46, pos + 46 + nameLength),
      method: cd.readUInt16LE(pos + 10),
      crc32: cd.readUInt32LE(pos + 16),
      compressedSize: cd.readUInt32LE(pos + 20),
      uncompressedSize: cd.readUInt32LE(pos + 24),
      localHeaderOffset: cd.readUInt32LE(pos + 42),
    };
    // ZIP64 extra field: present values replace the 0xFFFFFFFF placeholders, in this order.
    let extra = pos + 46 + nameLength;
    const extraEnd = extra + extraLength;
    while (extra + 4 <= extraEnd) {
      const id = cd.readUInt16LE(extra);
      const size = cd.readUInt16LE(extra + 2);
      if (extra + 4 + size > extraEnd) throw new ZipFormatError('truncated extra field');
      if (id === 0x0001) {
        let field = extra + 4;
        const fieldEnd = field + size;
        const take = (what: string): number => {
          if (field + 8 > fieldEnd) throw new ZipFormatError(`truncated ZIP64 ${what}`);
          const value = u64(cd, field, `ZIP64 ${what}`);
          field += 8;
          return value;
        };
        if (entry.uncompressedSize === 0xffffffff) entry.uncompressedSize = take('size');
        if (entry.compressedSize === 0xffffffff) entry.compressedSize = take('compressed size');
        if (entry.localHeaderOffset === 0xffffffff) entry.localHeaderOffset = take('offset');
      }
      extra += 4 + size;
    }
    entries.set(entry.name, entry);
    pos = extraEnd + commentLength;
  }
  return entries;
}

export async function readEntry(source: ZipSource, entry: ZipEntry): Promise<Buffer> {
  const header = await source.read(entry.localHeaderOffset, 30);
  if (header.byteLength < 30 || header.readUInt32LE(0) !== LOCAL) throw new ZipFormatError(`bad local header for ${entry.name}`);
  const dataStart = entry.localHeaderOffset + 30 + header.readUInt16LE(26) + header.readUInt16LE(28);
  if (dataStart + entry.compressedSize > source.size) throw new ZipFormatError(`entry ${entry.name} out of range`);
  const data = await source.read(dataStart, entry.compressedSize);
  if (data.byteLength < entry.compressedSize) throw new ZipFormatError(`truncated entry ${entry.name}`);
  let output: Buffer;
  if (entry.method === 0) {
    output = data;
  } else if (entry.method === 8) {
    try {
      // Never inflate past the declared size: a lying header cannot balloon memory.
      output = inflateRawSync(data, { maxOutputLength: Math.max(1, entry.uncompressedSize) });
    } catch (error) {
      throw new ZipFormatError(`cannot inflate ${entry.name}: ${(error as Error).message}`);
    }
  } else {
    throw new ZipFormatError(`unsupported compression method ${entry.method} for ${entry.name}`);
  }
  if (output.byteLength !== entry.uncompressedSize) {
    throw new ZipFormatError(`${entry.name} is ${output.byteLength} bytes, header says ${entry.uncompressedSize}`);
  }
  if (crc32(output) >>> 0 !== entry.crc32 >>> 0) throw new ZipFormatError(`CRC-32 mismatch in ${entry.name}`);
  return output;
}

/** sha256 of the whole source, read through the same handle extraction uses. */
export async function hashSource(source: ZipSource, update: (chunk: Buffer) => void): Promise<void> {
  const chunk = 8 * 1024 * 1024;
  for (let offset = 0; offset < source.size; offset += chunk) {
    const part = await source.read(offset, chunk);
    if (part.byteLength === 0) throw new ZipFormatError('file shrank while it was read');
    update(part);
  }
}
