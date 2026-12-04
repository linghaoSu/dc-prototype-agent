import type { Express, Request, Response } from 'express';
import type { AutomationProposalStatus } from '@open-design/contracts';

import {
  applyAutomationProposal,
  createAutomationProposal,
  getAutomationProposal,
  listAutomationProposals,
  rejectAutomationProposal,
} from '../automation-proposals.js';
import {
  getAutomationSourcePacket,
  ingestAutomationSource,
  listAutomationSourcePackets,
} from '../automation-ingestions.js';

export interface RegisterAutomationRoutesDeps {
  paths: {
    RUNTIME_DATA_DIR: string;
  };
  multiUser?: boolean;
  /** Existing verified request / Run tool owner HOME; no ambient user. */
  automationDataDirForRequest?: (req: unknown) => string | null;
}

function errorMessage(err: unknown): string {
  return String((err as { message?: unknown } | null)?.message || err);
}

function proposalStatus(raw: unknown): AutomationProposalStatus | 'all' {
  return typeof raw === 'string' ? raw as AutomationProposalStatus | 'all' : 'all';
}

export function registerAutomationRoutes(app: Express, deps: RegisterAutomationRoutesDeps): void {
  const { RUNTIME_DATA_DIR } = deps.paths;

  const requestDataDir = (req: Request): string | null => deps.multiUser === true
    ? deps.automationDataDirForRequest?.(req) ?? null : RUNTIME_DATA_DIR;
  const stillOwnsScope = (req: Request, res: Response): boolean => {
    try {
      if (requestDataDir(req) === res.locals.automationDataDir) return true;
    } catch { /* A failed identity read cannot use the shared store. */ }
    res.status(403).json({ error: 'automation_owner_required' });
    return false;
  };
  app.use(['/api/automation-source-packets', '/api/automation-ingestions', '/api/automation-proposals'], (req, res, next) => {
    try {
      const dataDir = requestDataDir(req);
      if (dataDir) { res.locals.automationDataDir = dataDir; next(); return; }
    } catch { /* Never fall back to the unowned global store. */ }
    res.status(403).json({ error: 'automation_owner_required' });
  });

  app.get('/api/automation-source-packets', async (req, res) => {
    try {
      const limit = typeof req.query.limit === 'string' ? Number(req.query.limit) : undefined;
      const packets = await listAutomationSourcePackets(
        res.locals.automationDataDir as string,
        limit === undefined ? {} : { limit },
      );
      if (stillOwnsScope(req, res)) res.json({ packets });
    } catch (err) {
      if (!stillOwnsScope(req, res)) return;
      res.status(500).json({ error: errorMessage(err) });
    }
  });

  app.post('/api/automation-ingestions', async (req, res) => {
    try {
      const body = req.body && typeof req.body === 'object' ? req.body : {};
      const result = await ingestAutomationSource(res.locals.automationDataDir as string, body);
      if (stillOwnsScope(req, res)) res.json(result);
    } catch (err) {
      if (!stillOwnsScope(req, res)) return;
      res.status(400).json({ error: errorMessage(err) });
    }
  });

  app.get('/api/automation-source-packets/:id', async (req, res) => {
    try {
      const packet = await getAutomationSourcePacket(res.locals.automationDataDir as string, req.params.id);
      if (!stillOwnsScope(req, res)) return;
      if (!packet) return res.status(404).json({ error: 'automation source packet not found' });
      res.json({ packet });
    } catch (err) {
      if (!stillOwnsScope(req, res)) return;
      res.status(400).json({ error: errorMessage(err) });
    }
  });

  app.get('/api/automation-proposals', async (req, res) => {
    try {
      const rawStatus = proposalStatus(req.query.status);
      const proposals = await listAutomationProposals(res.locals.automationDataDir as string, {
        status: rawStatus,
      });
      if (stillOwnsScope(req, res)) res.json({ proposals });
    } catch (err) {
      if (!stillOwnsScope(req, res)) return;
      res.status(500).json({ error: errorMessage(err) });
    }
  });

  app.post('/api/automation-proposals', async (req, res) => {
    try {
      const body = req.body && typeof req.body === 'object' ? req.body : {};
      const proposal = await createAutomationProposal(res.locals.automationDataDir as string, body);
      if (stillOwnsScope(req, res)) res.json({ proposal });
    } catch (err) {
      if (!stillOwnsScope(req, res)) return;
      res.status(400).json({ error: errorMessage(err) });
    }
  });

  app.get('/api/automation-proposals/:id', async (req, res) => {
    try {
      const proposal = await getAutomationProposal(res.locals.automationDataDir as string, req.params.id);
      if (!stillOwnsScope(req, res)) return;
      if (!proposal) return res.status(404).json({ error: 'automation proposal not found' });
      res.json({ proposal });
    } catch (err) {
      if (!stillOwnsScope(req, res)) return;
      res.status(400).json({ error: errorMessage(err) });
    }
  });

  app.post('/api/automation-proposals/:id/apply', async (req, res) => {
    try {
      const result = await applyAutomationProposal(res.locals.automationDataDir as string, req.params.id);
      if (stillOwnsScope(req, res)) res.json(result);
    } catch (err) {
      if (!stillOwnsScope(req, res)) return;
      const message = errorMessage(err);
      const status = message.includes('not found') ? 404 : 400;
      res.status(status).json({ error: message });
    }
  });

  app.post('/api/automation-proposals/:id/reject', async (req, res) => {
    try {
      const body = req.body && typeof req.body === 'object' ? req.body : {};
      const proposal = await rejectAutomationProposal(
        res.locals.automationDataDir as string,
        req.params.id,
        typeof body.reason === 'string' ? body.reason : undefined,
      );
      if (stillOwnsScope(req, res)) res.json({ proposal });
    } catch (err) {
      if (!stillOwnsScope(req, res)) return;
      const message = errorMessage(err);
      const status = message.includes('not found') ? 404 : 400;
      res.status(status).json({ error: message });
    }
  });
}
