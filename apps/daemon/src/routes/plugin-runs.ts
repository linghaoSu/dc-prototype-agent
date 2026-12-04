import type { Express } from 'express';
import type Database from 'better-sqlite3';

import { getSnapshot, listIterationsForRun } from '../plugins/index.js';
import type { AuthorizeProjectRequest } from '../collab/project-request-authority.js';

// Plugin-run evidence routes: devloop iteration history and snapshot replay
// for a run. A replayed snapshot never carries historical generated-UI
// surfaces (that capability is retired; see services/capability-retirement).
export interface RegisterPluginRunRoutesDeps {
  db: Database.Database;
  design: {
    runs: {
      get(runId: string): { projectId?: string | null } | undefined;
    };
  };
  authorizeProjectRequest: AuthorizeProjectRequest;
}

export function registerPluginRunRoutes(app: Express, deps: RegisterPluginRunRoutesDeps): void {
  const { db, design } = deps;
  const authorizeRun = async (
    req: any,
    res: any,
    options: { mode: 'read' } | { mode: 'write'; capability: 'writeFiles' },
  ) => {
    const run = design.runs.get(req.params.runId);
    if (!run) {
      res.status(404).json({ error: 'run not found' });
      return false;
    }
    if (!run.projectId) return true;
    return deps.authorizeProjectRequest(req, res, run.projectId, options);
  };

  app.get('/api/runs/:runId/devloop-iterations', async (req, res) => {
    try {
      if (!await authorizeRun(req, res, { mode: 'read' })) return;
      const iterations = listIterationsForRun(db, req.params.runId);
      res.json({ runId: req.params.runId, iterations });
    } catch (err) {
      res.status(500).json({ error: String(err) });
    }
  });

  app.post('/api/runs/:runId/replay', async (req, res) => {
    try {
      const runProjectId = design.runs.get(req.params.runId)?.projectId;
      if (!await authorizeRun(req, res, { mode: 'read' })) return;
      const body = req.body && typeof req.body === 'object' ? req.body : {};
      const explicitSnapshotId = typeof body.snapshotId === 'string' ? body.snapshotId : '';
      const snapshotId = explicitSnapshotId;
      if (!snapshotId) {
        return res.status(400).json({
          error: 'snapshotId is required (runs are in-memory; pass the snapshotId returned by /api/plugins/:id/apply)',
        });
      }
      const snapshot = getSnapshot(db, snapshotId);
      const snapshotProject = db.prepare('SELECT project_id AS projectId FROM applied_plugin_snapshots WHERE id = ?').get(snapshotId) as { projectId?: string } | undefined;
      if (!snapshot || !runProjectId || snapshotProject?.projectId !== runProjectId) return res.status(404).json({ error: 'snapshot not found' });
      res.json({
        ok: true,
        runId: req.params.runId,
        snapshotId,
        snapshot: { ...snapshot, genuiSurfaces: [] },
        rerun: {
          pluginId: snapshot.pluginId,
          pluginSpecVersion: snapshot.pluginSpecVersion,
          pluginVersion: snapshot.pluginVersion,
          inputs: snapshot.inputs,
          manifestSourceDigest: snapshot.manifestSourceDigest,
        },
      });
    } catch (err) {
      res.status(500).json({ error: String(err) });
    }
  });
}
