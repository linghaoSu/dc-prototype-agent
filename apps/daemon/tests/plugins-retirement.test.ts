import Database from 'better-sqlite3';
import express from 'express';
import type { AddressInfo } from 'node:net';
import { describe, expect, it, vi } from 'vitest';
import type { InstalledPluginRecord } from '@open-design/contracts';
import { applyPlugin } from '../src/plugins/apply.js';
import { migratePlugins } from '../src/plugins/persistence.js';
import { getInstalledPlugin, listInstalledPlugins, upsertInstalledPlugin } from '../src/plugins/registry.js';
import { resolvePluginSnapshot } from '../src/plugins/resolve-snapshot.js';
import { createSnapshot, getSnapshot } from '../src/plugins/snapshots.js';
import { runPipelineForRun } from '../src/plugins/pipeline-runner.js';
import { renderPluginSharePrompt } from '../src/plugins/share-helpers.js';
import { pluginRetirement, officialPluginSubmissionRetirement } from '../src/plugins/retirement.js';
import { createPluginShareTaskStore } from '../src/services/plugin-share-tasks.js';
import { registerProjectPluginRoutes } from '../src/routes/plugins/index.js';

const registry = { skills: [], designSystems: [], craft: [], atoms: [] };
function plugin(id: string): InstalledPluginRecord {
  return { id, title: id, version: '1', sourceKind: 'bundled', source: '/unused', trust: 'trusted',
    capabilitiesGranted: [], fsPath: '/unused', installedAt: 1, updatedAt: 1,
    manifest: { name: id, version: '1', description: 'fixture', od: { kind: 'scenario', inputs: [{ name: 'url', type: 'string', required: true }] } } };
}
function database() {
  const db = new Database(':memory:');
  db.exec("CREATE TABLE projects(id TEXT PRIMARY KEY, name TEXT); CREATE TABLE conversations(id TEXT PRIMARY KEY, project_id TEXT); INSERT INTO projects VALUES ('p','P');");
  migratePlugins(db);
  return db;
}

describe('retired plugin selection and dispatch', () => {
  it.each(['od-nextjs-export', 'od-plugin-contribute-open-design'])('retains %s history while rejecting selection and pinned execution', async (id) => {
    const db = database();
    try {
      const installed = plugin(id); upsertInstalledPlugin(db, installed);
      const historical = createSnapshot(db, { projectId: 'p', pluginId: id, pluginVersion: '1', taskKind: 'new-generation', manifestSourceDigest: 'old', inputs: {}, resolvedContext: { items: [] }, capabilitiesGranted: [], capabilitiesRequired: [], assetsStaged: [], connectorsRequired: [], connectorsResolved: [], mcpServers: [] });
      const before = getSnapshot(db, historical.snapshotId);
      expect(listInstalledPlugins(db)).toEqual([]);
      expect(getInstalledPlugin(db, id)?.manifest).toEqual(installed.manifest);
      expect(() => applyPlugin({ plugin: installed, inputs: {}, registry })).toThrow(expect.objectContaining({ status: pluginRetirement(id)!.status }));
      for (const body of [{ pluginId: id }, { appliedPluginSnapshotId: historical.snapshotId }]) {
        expect(resolvePluginSnapshot({ db, body, projectId: 'p', requireSnapshotProjectMatch: true, registry })).toMatchObject({ ok: false, ...pluginRetirement(id) });
      }
      const runStage = vi.fn();
      await expect(runPipelineForRun({ db, runId: 'new', projectId: 'p', snapshot: before!, pipeline: { stages: [] }, env: { maxIterations: 1 }, runStage })).rejects.toMatchObject({ status: pluginRetirement(id)!.status });
      expect(runStage).not.toHaveBeenCalled();
      expect(getSnapshot(db, historical.snapshotId)).toEqual(before);
      expect(db.prepare('SELECT COUNT(*) AS n FROM applied_plugin_snapshots').get()).toEqual({ n: 1 });
    } finally { db.close(); }
  });

  it('keeps ordinary HTML/Vue plugin application and arbitrary TSX source input available', () => {
    const installed = plugin('html-vue-migration');
    const result = applyPlugin({ plugin: installed, inputs: { url: 'legacy/component.tsx' }, registry });
    expect(result.result.appliedPlugin.pluginId).toBe(installed.id);
    expect(result.result.appliedPlugin.inputs.url).toBe('legacy/component.tsx');
  });

  it('cannot create a fresh submission task, render a submission prompt, or restart its old task through an internal executor', async () => {
    const randomUUID = vi.fn(() => '00000000-0000-4000-8000-000000000001' as const); const exec = vi.fn();
    const store = createPluginShareTaskStore({ randomUUID, execCommandViaLoginShell: exec, OD_NODE_BIN: '/node', OD_BIN: '/cli' });
    expect(() => store.createAndStart('p', { action: 'contribute-open-design', path: 'plugin' }, '/unused')).toThrow(expect.objectContaining({ code: 'OFFICIAL_SERVICE_DISABLED' }));
    expect(randomUUID).not.toHaveBeenCalled();
    expect(() => renderPluginSharePrompt({ action: 'contribute-open-design', sourcePlugin: { id: 'source', title: 'Source' }, stagedPath: 'plugin' })).toThrow(expect.objectContaining({ code: 'OFFICIAL_SERVICE_DISABLED' }));
    const historical = store.create('old', 'p', { action: 'contribute-open-design', path: 'plugin' });
    const before = store.snapshot(historical);
    await expect(store.run(historical, '/unused')).rejects.toMatchObject({ code: 'OFFICIAL_SERVICE_DISABLED' });
    expect(store.snapshot(historical)).toEqual(before);
    expect(exec).not.toHaveBeenCalled();
    expect(renderPluginSharePrompt({ action: 'publish-github', sourcePlugin: { id: 'source', title: 'Source' }, stagedPath: 'plugin' })).toContain('/plugins/publish-github');
  });

  it('returns the typed disabled response after project authorization and before drafts, files, or external execution', async () => {
    const app = express(); app.use(express.json());
    const authorize = vi.fn(async (req: express.Request, res: express.Response) => {
      if (req.headers['x-denied']) { res.status(403).json({ error: 'denied' }); return false; }
      return true;
    });
    const helper = vi.fn(async (_req: unknown, res: express.Response) => res.json({ ok: true }));
    registerProjectPluginRoutes(app, { db: {}, paths: {}, plugins: {}, authorizeProjectRequest: authorize,
      helpers: { handleProjectPluginCli: helper, handleCandidateShareTask: helper, handleProjectShareTask: helper },
    } as unknown as Parameters<typeof registerProjectPluginRoutes>[1]);
    const server = app.listen(0, '127.0.0.1');
    await new Promise<void>(resolve => server.once('listening', resolve));
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      for (const path of ['/api/projects/p/plugins/contribute-open-design', '/api/projects/p/plugins/share-tasks', '/api/projects/p/plugin-candidates/old/share-tasks']) {
        const response = await fetch(origin + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action: 'contribute-open-design', path: 'plugin' }) });
        expect(response.status).toBe(409);
        expect(await response.json()).toEqual(officialPluginSubmissionRetirement().body);
        const denied = await fetch(origin + path, { method: 'POST', headers: { 'content-type': 'application/json', 'x-denied': '1' }, body: JSON.stringify({ action: 'contribute-open-design' }) });
        expect(denied.status).toBe(403);
      }
      expect(helper).not.toHaveBeenCalled();
      const allowed = await fetch(origin + '/api/projects/p/plugins/share-tasks', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action: 'publish-github', path: 'plugin' }) });
      expect(allowed.status).toBe(200); expect(helper).toHaveBeenCalledTimes(1);
    } finally { await new Promise<void>(resolve => server.close(() => resolve())); }
  });
});
