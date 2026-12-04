import Database from 'better-sqlite3';
import express from 'express';
import type { AddressInfo } from 'node:net';
import { describe, expect, it, vi } from 'vitest';
import { createCapabilityRetiredResponse } from '@open-design/contracts';
import { registerPluginRunRoutes } from '../src/routes/plugin-runs.js';
import { mixedProjectCompilerRequest } from './fixtures/design-runtime/compiler-selections.js';
import { compileComponentRegistry } from '../src/services/design-runtime/registry-compiler.js';
import { resolvePluginSnapshot } from '../src/plugins/resolve-snapshot.js';
import { createSnapshot } from '../src/plugins/snapshots.js';
import { migratePlugins } from '../src/plugins/persistence.js';
import { runPipelineForRun } from '../src/plugins/pipeline-runner.js';
import { createProjectDesignRuntimeService } from '../src/services/design-runtime/project-service.js';
import { createDesignRuntimeStore, migrateDesignRuntimeStore } from '../src/storage/design-runtime-store.js';

async function fixture(run: (f: { base: string; db: Database.Database; request: (method: string, url: string, body?: unknown) => Promise<{ status: number; body: any }>; authorize: ReturnType<typeof vi.fn>; readSource: ReturnType<typeof vi.fn>; service: ReturnType<typeof createProjectDesignRuntimeService> }) => Promise<void>) {
  const db = new Database(':memory:');
  db.exec("CREATE TABLE projects (id TEXT PRIMARY KEY, name TEXT); CREATE TABLE conversations (id TEXT PRIMARY KEY, project_id TEXT, title TEXT); INSERT INTO projects VALUES ('p', 'P');");
  migratePlugins(db); migrateDesignRuntimeStore(db);
  const authorize = vi.fn(async (_req: any, res: any) => { if (_req.headers['x-denied']) { res.status(403).json({ error: { code: 'FORBIDDEN' } }); return false; } return true; });
  const readSource = vi.fn(async () => { throw new Error('Retired capability must not read or compile source'); });
  const store = createDesignRuntimeStore(db);
  const service = createProjectDesignRuntimeService({ store, readSource });
  // A legacy persisted React registration is readable, but cannot be refreshed.
  const code = compileComponentRegistry({ designSystemId: 'old', selections: [{ sourcePath: 'Old.tsx', sourceText: 'export function Old() {}', exportName: 'Old', componentId: 'old', codeComponentId: 'old' }] }).codeIndex.components[0]!;
  const legacy = service.get('p');
  store.write('p', legacy.revision, { ...legacy, projectCodeIndex: { ...legacy.projectCodeIndex, components: [code] } });
  const app = express(); app.use(express.json());
  registerPluginRunRoutes(app, { db, design: { runs: { get: () => ({ projectId: 'p' }) } }, authorizeProjectRequest: authorize });
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try { await run({ base, db, authorize, readSource, service, request: async (method, url, body) => {
    const response = await fetch(base + url, { method, headers: { 'content-type': 'application/json', ...(url.includes('denied=1') ? { 'x-denied': '1' } : {}) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: response.status, body: await response.json() };
  } }); } finally { await new Promise<void>((resolve) => server.close(() => resolve())); db.close(); }
}

describe('retired product capabilities', () => {
  it('binds historical replay to the authorized run project and strips executable surfaces', async () => {
    await fixture(async ({ db, request, authorize }) => {
      db.prepare('INSERT INTO projects (id,name) VALUES (?,?)').run('other', 'Other');
      const input = { pluginId: 'legacy', pluginVersion: '1', taskKind: 'new-generation' as const, manifestSourceDigest: 'old', inputs: { prompt: 'private' }, resolvedContext: { items: [] }, capabilitiesGranted: [], capabilitiesRequired: [], assetsStaged: [], connectorsRequired: [], connectorsResolved: [], mcpServers: [] };
      const other = createSnapshot(db, { ...input, projectId: 'other' });
      const own = createSnapshot(db, { ...input, projectId: 'p' });
      const denied = await request('POST', '/api/runs/run/replay', { snapshotId: other.snapshotId });
      expect(denied).toEqual({ status: 404, body: { error: 'snapshot not found' } });
      expect(denied.body).not.toHaveProperty('inputs');
      const allowed = await request('POST', '/api/runs/run/replay', { snapshotId: own.snapshotId });
      expect(allowed.status).toBe(200);
      expect(allowed.body.snapshot.genuiSurfaces).toEqual([]);
      expect(allowed.body.rerun.inputs).toEqual(input.inputs);
      expect(authorize).toHaveBeenCalledWith(expect.anything(), expect.anything(), 'p', { mode: 'read' });
    });
  });

  it('rejects legacy runner snapshots with generated surfaces without running a stage', async () => {
    await fixture(async ({ db }) => {
      const runStage = vi.fn(() => ({ signals: {} }));
      await expect(runPipelineForRun({ db, runId: 'run', projectId: 'p', snapshot: { snapshotId: 's', genuiSurfaces: [{ id: 'old', kind: 'confirmation', persist: 'run' }] } as any, pipeline: { stages: [{ id: 'old', atoms: [] }] }, env: { maxIterations: 3 }, runStage })).rejects.toMatchObject({ code: 'CAPABILITY_RETIRED' });
      expect(runStage).not.toHaveBeenCalled();
    });
  });

  it('rejects internal compile, preview, library and handoff emission before source access', async () => {
    await fixture(async ({ service, readSource }) => {
      for (const operation of [() => service.compile('p', mixedProjectCompilerRequest(1).request), () => service.componentPreview('p', {} as any), () => service.preview('p', {} as any), () => service.registerLocalBinding('p', {} as any), () => service.refreshCodeComponent('p', 'old', { expectedRevision: 1 }), () => service.emitHandoff('p', {} as any)]) {
        await expect(operation()).rejects.toMatchObject({ code: 'CAPABILITY_RETIRED' });
      }
      expect(readSource).not.toHaveBeenCalled();
      expect(service.get('p').revision).toBe(1);
    });
  });

  it('refuses old pinned GenUI snapshots before starting or linking a run', async () => {
    await fixture(async ({ db }) => {
      const snapshot = createSnapshot(db, { projectId: 'p', pluginId: 'legacy', pluginVersion: '1', taskKind: 'new-generation', manifestSourceDigest: 'old', inputs: {}, resolvedContext: { items: [] }, capabilitiesGranted: [], capabilitiesRequired: [], assetsStaged: [], connectorsRequired: [], connectorsResolved: [], mcpServers: [] });
      db.prepare('UPDATE applied_plugin_snapshots SET genui_surfaces_json = ? WHERE id = ?').run(JSON.stringify([{ id: 'old', kind: 'confirmation', persist: 'run', component: { path: 'old.tsx' } }]), snapshot.snapshotId);
      expect(resolvePluginSnapshot({ db, body: { appliedPluginSnapshotId: snapshot.snapshotId }, projectId: 'p', requireSnapshotProjectMatch: true, registry: { skills: [], designSystems: [], craft: [], atoms: [] } })).toMatchObject({ ok: false, status: 410, body: createCapabilityRetiredResponse('genui') });
    });
  });
});
