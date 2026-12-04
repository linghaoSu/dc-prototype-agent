import { chmod, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadProjectFlowProvenanceKey } from '../../src/services/project-flow-provenance-key.js';
import { PROJECTION_ENTRIES, removeOdDataProjection, writeOdDataProjection } from '../../src/services/execution-isolation/projection.js';

describe('private persistent single-user Flow provenance', () => {
  let root: string;
  beforeEach(async () => { root = await mkdtemp(path.join(process.env.OD_DATA_DIR!, 'flow-key-')); });
  afterEach(async () => { removeOdDataProjection(path.join(root, 'users', 'alice', 'od-data')); await rm(root, { recursive: true, force: true }); });

  it('atomically publishes one private key across concurrent initializers and subsequent loads', async () => {
    const keys = await Promise.all(Array.from({ length: 8 }, () => loadProjectFlowProvenanceKey(root)));
    expect(keys.every(key => key.length === 32 && key.equals(keys[0]!))).toBe(true);
    expect((await loadProjectFlowProvenanceKey(root)).equals(keys[0]!)).toBe(true);
    expect(await readdir(root)).toEqual(['flow-provenance.key']);
    if (process.platform !== 'win32') expect((await stat(path.join(root, 'flow-provenance.key'))).mode & 0o777).toBe(0o600);
  });

  it('rejects malformed or publicly readable existing keys without replacing them', async () => {
    const file = path.join(root, 'flow-provenance.key');
    await writeFile(file, 'bad key', { mode: 0o600 });
    await expect(loadProjectFlowProvenanceKey(root)).rejects.toThrow('FLOW_PROVENANCE_KEY_INVALID');
    expect(await readFile(file, 'utf8')).toBe('bad key');
    if (process.platform !== 'win32') {
      await writeFile(file, Buffer.alloc(32, 9)); await chmod(file, 0o644);
      await expect(loadProjectFlowProvenanceKey(root)).rejects.toThrow('FLOW_PROVENANCE_KEY_INVALID');
      expect((await stat(file)).mode & 0o777).toBe(0o644);
    }
  });

  it('refuses a symlink and never places the private key in an agent projection', async () => {
    const victim = path.join(root, 'victim'); await writeFile(victim, Buffer.alloc(32, 7), { mode: 0o600 });
    await symlink(victim, path.join(root, 'flow-provenance.key'));
    await expect(loadProjectFlowProvenanceKey(root)).rejects.toThrow('FLOW_PROVENANCE_KEY_INVALID');
    expect((await readFile(victim)).equals(Buffer.alloc(32, 7))).toBe(true);
    await rm(path.join(root, 'flow-provenance.key')); const key = await loadProjectFlowProvenanceKey(root);
    const target = path.join(root, 'users', 'alice', 'od-data');
    writeOdDataProjection({ targetDir: target, appConfig: { installationId: 'public-id' }, mediaConfigText: null, links: { skills: '/a', designSystems: '/b', designTemplates: '/c' } });
    expect((await readdir(target)).sort()).toEqual(PROJECTION_ENTRIES.filter(name => name !== 'media-config.json').sort());
    expect((await readFile(path.join(target, 'app-config.json'))).includes(key)).toBe(false);
  });
});
