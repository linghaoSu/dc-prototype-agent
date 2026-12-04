import { describe, expect, it } from 'vitest';

import { ZipFormatError, bufferSource, extractSketch, readCentralDirectory, readEntry } from '../../src/sketch-extract/index.js';
import { rawZip } from './fixtures.js';

const text = Buffer.from('{"hello":"world","pad":"' + 'x'.repeat(2000) + '"}');

async function readOnly(zip: Buffer, name = 'a.json'): Promise<Buffer> {
  const source = bufferSource(zip);
  const entries = await readCentralDirectory(source);
  return readEntry(source, entries.get(name)!);
}

describe('zip reader', () => {
  it('reads stored and deflated entries and verifies their CRC-32', async () => {
    expect((await readOnly(rawZip([{ name: 'a.json', data: text, method: 0 }]))).equals(text)).toBe(true);
    expect((await readOnly(rawZip([{ name: 'a.json', data: text, method: 8 }]))).equals(text)).toBe(true);
  });

  it('refuses a deflated entry larger than its declared size without inflating past it', async () => {
    const lying = rawZip([{ name: 'a.json', data: text, method: 8, declaredSize: 100 }]);
    await expect(readOnly(lying)).rejects.toBeInstanceOf(ZipFormatError);
  });

  it('refuses an entry smaller than its declared size', async () => {
    await expect(readOnly(rawZip([{ name: 'a.json', data: text, method: 8, declaredSize: text.byteLength + 10 }]))).rejects.toThrow(
      /header says/,
    );
    await expect(readOnly(rawZip([{ name: 'a.json', data: text, method: 0, declaredSize: text.byteLength - 1 }]))).rejects.toThrow(
      /header says/,
    );
  });

  it('refuses a CRC-32 mismatch', async () => {
    await expect(readOnly(rawZip([{ name: 'a.json', data: text, method: 8, declaredCrc: 12345 }]))).rejects.toThrow(/CRC-32 mismatch/);
    await expect(readOnly(rawZip([{ name: 'a.json', data: text, method: 0, declaredCrc: 1 }]))).rejects.toThrow(/CRC-32 mismatch/);
  });

  it('reports a broken central directory as a ZipFormatError, not a RangeError', async () => {
    const zip = rawZip([{ name: 'a.json', data: text }]);
    const cdStart = zip.readUInt32LE(zip.byteLength - 22 + 16);
    const longName = Buffer.from(zip);
    longName.writeUInt16LE(0xffff, cdStart + 28);
    await expect(readCentralDirectory(bufferSource(longName))).rejects.toBeInstanceOf(ZipFormatError);

    const badExtra = Buffer.from(zip);
    badExtra.writeUInt16LE(40, cdStart + 30);
    await expect(readCentralDirectory(bufferSource(badExtra))).rejects.toBeInstanceOf(ZipFormatError);

    const tooManyEntries = Buffer.from(zip);
    tooManyEntries.writeUInt16LE(5, zip.byteLength - 22 + 10);
    await expect(readCentralDirectory(bufferSource(tooManyEntries))).rejects.toBeInstanceOf(ZipFormatError);

    const outOfRange = Buffer.from(zip);
    outOfRange.writeUInt32LE(0x7fffffff, zip.byteLength - 22 + 16);
    await expect(readCentralDirectory(bufferSource(outOfRange))).rejects.toBeInstanceOf(ZipFormatError);
  });

  it('turns a corrupt entry inside a .sketch into a not-a-zip extraction error', async () => {
    const zip = rawZip([{ name: 'document.json', data: Buffer.from('{"pages":[]}'), method: 8, declaredCrc: 7 }]);
    await expect(extractSketch(zip, { label: 'x' })).rejects.toMatchObject({ code: 'not-a-zip' });
  });

  it('accepts exactly 0xFFFF entries in a plain (non-ZIP64) archive', async () => {
    const entries = Array.from({ length: 0xffff }, (_, index) => ({ name: `e/${index}`, data: Buffer.alloc(0) }));
    const directory = await readCentralDirectory(bufferSource(rawZip(entries)));
    expect(directory.size).toBe(0xffff);
    expect(directory.get('e/65534')).toMatchObject({ uncompressedSize: 0 });
  });
});
