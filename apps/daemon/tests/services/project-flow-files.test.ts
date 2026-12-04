import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { FLOW_INTERNAL_ACCESS, buildProjectArchive, listFiles, readProjectFile, writeProjectFile, deleteProjectFile, renameProjectFile, isReservedProjectFilePath } from '../../src/projects.js';

const roots: string[] = [];
afterEach(async () => { for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }); });
async function fixture() { const root = await mkdtemp(path.join(process.env.OD_DATA_DIR!, 'flow-files-')); roots.push(root); await mkdir(path.join(root, 'project')); return root; }
describe('Flow internal file boundary', () => {
  it('refuses public metadata/image writes and cannot grant internal access through a JSON-like option', async () => {
    const root = await fixture();
    for (const name of ['od-flow/flow.json', 'od-flow/images/' + 'a'.repeat(64) + '.png', 'pages/od-flow/flow.json']) {
      await expect(writeProjectFile(root, 'project', name, '{}')).rejects.toThrow('reserved');
      await expect(writeProjectFile(root, 'project', name, '{}', { FLOW_INTERNAL_ACCESS: true } as never)).rejects.toThrow('reserved');
      expect(isReservedProjectFilePath(name)).toBe(true);
    }
  });
  it('allows only internal readers/writers, retains traversal/symlink checks and hides the tree from default discovery/archive', async () => {
    const root = await fixture(), internal = { [FLOW_INTERNAL_ACCESS]: true };
    await writeProjectFile(root, 'project', 'pages/main.html', '<p>Main</p>');
    await writeProjectFile(root, 'project', 'od-flow/flow.json', '{"layout":{}}', internal);
    await writeProjectFile(root, 'project', 'od-flow/images/' + 'a'.repeat(64) + '.png', Buffer.from('owned png'), internal);
    expect((await readProjectFile(root, 'project', 'od-flow/flow.json', undefined, internal)).buffer.toString()).toContain('layout');
    await expect(readProjectFile(root, 'project', 'od-flow/flow.json')).rejects.toThrow('reserved');
    await expect(writeProjectFile(root, 'project', 'od-flow/../../escape.json', '{}', internal)).rejects.toThrow('invalid');
    await expect(writeProjectFile(root, 'project', '.git/config', '{}', internal)).rejects.toThrow('reserved');
    const outside = path.join(root, 'outside.png'), escapedImage = `od-flow/images/${'c'.repeat(64)}.png`;
    await writeFile(outside, 'private'); await symlink(outside, path.join(root, 'project', escapedImage));
    await expect(readProjectFile(root, 'project', escapedImage, undefined, internal)).rejects.toThrow('symlink');
    await expect(writeProjectFile(root, 'project', escapedImage, 'replace', internal)).rejects.toThrow('symlink');
    expect((await listFiles(root, 'project')).map((file: { name: string }) => file.name)).toEqual(['pages/main.html']);
    const archive = await buildProjectArchive(root, 'project', '');
    const { default: JSZip } = await import('jszip'); const zip = await JSZip.loadAsync(archive.buffer);
    expect(Object.keys(zip.files).some(file => file.includes('od-flow'))).toBe(false);
    await expect(deleteProjectFile(root, 'project', 'od-flow/flow.json')).rejects.toThrow('reserved');
    await expect(renameProjectFile(root, 'project', 'od-flow', 'pages/stolen')).rejects.toThrow('reserved');
  });
  it('uses the same conditional file group boundary for PNG and metadata', async () => {
    const root = await fixture(), internal = { [FLOW_INTERNAL_ACCESS]: true };
    await expect(writeProjectFile(root, 'project', 'od-flow/flow.json', '{}', {
      ...internal, expectedContentHash: null,
      conditionalWrites: [{ name: 'od-flow/images/' + 'b'.repeat(64) + '.png', body: Buffer.from('png'), expectedContentHash: null }],
      beforeCommit: async () => { throw new Error('current actor revoked'); },
    })).rejects.toThrow('current actor revoked');
    await expect(readProjectFile(root, 'project', 'od-flow/flow.json', undefined, internal)).rejects.toThrow();
    await expect(readProjectFile(root, 'project', 'od-flow/images/' + 'b'.repeat(64) + '.png', undefined, internal)).rejects.toThrow();
  });
});
