import express from 'express';
import type { AddressInfo } from 'node:net';
import { describe, expect, it } from 'vitest';

import { markRequestAuthResolved, slowRequestLogMiddleware } from '../../src/http/slow-request-log.js';

async function withApp(setup: (app: express.Express, lines: string[]) => void, run: (base: string) => Promise<void>): Promise<string[]> {
  const lines: string[] = [];
  const app = express();
  setup(app, lines);
  const server = app.listen(0);
  await new Promise((r) => server.once('listening', r));
  try {
    await run(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
    await new Promise((r) => setTimeout(r, 20));
  } finally {
    await new Promise((r) => server.close(r));
  }
  return lines;
}

describe('slow-request log', () => {
  it('logs the route template with auth/handler split for slow requests only', async () => {
    let clock = 0n;
    const now = () => clock;
    const lines = await withApp((app, out) => {
      app.use('/api', slowRequestLogMiddleware({ thresholdMs: 200, log: (l) => out.push(l), now }));
      app.use('/api', (req, _res, next) => { clock += 30_000_000n; markRequestAuthResolved(req, now); next(); });
      app.get('/api/projects/:id/files', (_req, res) => { clock += 400_000_000n; res.json({ files: [] }); });
      app.get('/api/fast', (_req, res) => { res.json({}); });
      app.get('/api/events', (_req, res) => { clock += 9_000_000_000n; res.type('text/event-stream').end('data: x\n\n'); });
    }, async (base) => {
      await fetch(`${base}/api/projects/0a1b2c3d-1111-2222-3333-444455556666/files?since=1`);
      await fetch(`${base}/api/fast`);
      await fetch(`${base}/api/events`);
    });
    expect(lines).toEqual(['[slow-request] GET /api/projects/:id/files 430ms auth=30ms handler=400ms status=200']);
  });
});

describe('slow-request route label', () => {
  it('never carries file names, directories or slug ids from RegExp or unmatched routes', async () => {
    const { routeTemplate } = await import('../../src/http/slow-request-log.js');
    const at = (url: string, route?: unknown) => routeTemplate({ baseUrl: '', originalUrl: url, url, route: route as never });
    expect(at('/api/projects/acme-roadmap/raw/q3-layoff-plan.html', { path: /^\/api\/projects\/([^/]+)\/raw\/(.+)$/u })).toBe('/api/projects/:id/raw/*');
    expect(at('/api/projects/acme-roadmap/raw/hr', { path: /x/u })).toBe('/api/projects/:id/raw/*');
    expect(at('/api/projects/acme-roadmap/files/secret/plan.html/versions?x=1', { path: /x/u })).toBe('/api/projects/:id/files/*');
    expect(at('/api/projects/acme-roadmap/preview/scope/a/b.css')).toBe('/api/projects/:id/preview/*');
    expect(at('/api/projects/acme-roadmap/unknown-thing/x')).toBe('/api/projects/:id/*');
    expect(at('/api/projects/acme-roadmap')).toBe('/api/projects/:id');
    expect(at('/api/Some.File/x')).toBe('/api/*');
    expect(at('/api/skills/' + 'my-private-skill')).toBe('/api/skills/:id');
    expect(at('/api/projects/x/files', { path: '/api/projects/:id/files' })).toBe('/api/projects/:id/files');
  });
});
