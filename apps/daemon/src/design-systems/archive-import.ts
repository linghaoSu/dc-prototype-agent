import { mkdir, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import JSZip from 'jszip';

export const DESIGN_SYSTEM_ARCHIVE_MAX_BYTES = 50 * 1024 * 1024;
const DESIGN_SYSTEM_ARCHIVE_MAX_ENTRIES = 2_000;
const DESIGN_SYSTEM_ARCHIVE_MAX_RAW_ENTRIES = 10_000;

function safeArchivePath(input: string): string {
  const value = input.replace(/\\/g, '/');
  if (!value || value.includes('\0') || value.startsWith('/') || /^[A-Za-z]:\//u.test(value)) {
    throw new Error(`invalid ZIP entry path: ${input}`);
  }
  const parts = value.split('/').filter(Boolean);
  if (parts.length === 0 || parts.some((part) => part === '.' || part === '..')) {
    throw new Error(`unsafe ZIP entry path: ${input}`);
  }
  return parts.join(path.sep);
}

function isIgnoredArchivePath(relativePath: string): boolean {
  const parts = relativePath.split(path.sep);
  const normalizedParts = parts.map((part) => part.toLocaleLowerCase('en-US'));
  const fileName = normalizedParts.at(-1) ?? '';
  return normalizedParts.includes('__macosx')
    || normalizedParts.includes('.git')
    || normalizedParts.includes('.file-versions')
    || fileName === '.ds_store'
    || fileName.startsWith('._');
}

export async function extractDesignSystemArchive(buffer: Buffer, destination: string): Promise<string> {
  if (buffer.length === 0) throw new Error('ZIP file is empty');
  if (buffer.length > DESIGN_SYSTEM_ARCHIVE_MAX_BYTES) throw new Error('ZIP file exceeds 50 MiB');

  const zip = await JSZip.loadAsync(buffer);
  const entries = Object.values(zip.files);
  if (entries.length === 0) throw new Error('ZIP contains no files');
  if (entries.length > DESIGN_SYSTEM_ARCHIVE_MAX_RAW_ENTRIES) {
    throw new Error(`ZIP contains more than ${DESIGN_SYSTEM_ARCHIVE_MAX_RAW_ENTRIES} raw entries`);
  }

  const seen = new Set<string>();
  let extractedBytes = 0;
  let extractedEntries = 0;
  for (const entry of entries) {
    if (entry.dir) continue;
    const originalName = entry.unsafeOriginalName ?? entry.name;
    const relativePath = safeArchivePath(originalName);
    if (isIgnoredArchivePath(relativePath)) continue;
    extractedEntries += 1;
    if (extractedEntries > DESIGN_SYSTEM_ARCHIVE_MAX_ENTRIES) {
      throw new Error(`ZIP contains more than ${DESIGN_SYSTEM_ARCHIVE_MAX_ENTRIES} importable entries`);
    }
    const collisionKey = relativePath.toLocaleLowerCase('en-US');
    if (seen.has(collisionKey)) throw new Error(`ZIP contains a duplicate path: ${originalName}`);
    seen.add(collisionKey);

    const unixMode = typeof entry.unixPermissions === 'number' ? entry.unixPermissions : 0;
    if ((unixMode & 0o170000) === 0o120000) {
      throw new Error(`ZIP entry is a symbolic link: ${originalName}`);
    }

    const content = await entry.async('nodebuffer');
    extractedBytes += content.length;
    if (extractedBytes > DESIGN_SYSTEM_ARCHIVE_MAX_BYTES) {
      throw new Error('ZIP extracted size exceeds 50 MiB');
    }
    const target = path.join(destination, relativePath);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, content);
  }

  return findDesignSystemArchiveRoot(destination);
}

async function findDesignSystemArchiveRoot(destination: string): Promise<string> {
  const direct = await readdir(destination, { withFileTypes: true });
  if (direct.some((entry) => entry.isFile() && entry.name.toLocaleLowerCase('en-US') === 'design.md')) {
    return destination;
  }
  const directories = direct.filter((entry) => entry.isDirectory());
  const files = direct.filter((entry) => entry.isFile());
  if (files.length === 0 && directories.length === 1) {
    const nested = path.join(destination, directories[0]!.name);
    const nestedEntries = await readdir(nested, { withFileTypes: true });
    if (nestedEntries.some((entry) => entry.isFile() && entry.name.toLocaleLowerCase('en-US') === 'design.md')) {
      return nested;
    }
  }
  throw new Error('ZIP must contain DESIGN.md at its root or inside one top-level folder');
}
