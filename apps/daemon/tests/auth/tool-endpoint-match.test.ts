import { describe, expect, it } from 'vitest';

import {
  MEDIA_TASK_WAIT_TOOL_ENDPOINT,
  PROJECT_EXPORT_TOOL_ENDPOINT,
  ToolTokenRegistry,
  matchToolEndpoint,
  validateToolTokenForPath,
} from '../../src/tool-tokens.js';

describe('matchToolEndpoint', () => {
  it('matches templated segments against concrete paths', () => {
    expect(matchToolEndpoint(PROJECT_EXPORT_TOOL_ENDPOINT, '/api/projects/p1/export/html')).toBe(true);
    expect(matchToolEndpoint(MEDIA_TASK_WAIT_TOOL_ENDPOINT, '/api/media/tasks/t-123/wait')).toBe(true);
  });

  it('matches exact literal endpoints', () => {
    expect(matchToolEndpoint('/api/tools/media/generate', '/api/tools/media/generate')).toBe(true);
    expect(matchToolEndpoint('/api/tools/media/generate', '/api/tools/media/generat')).toBe(false);
  });

  it('rejects extra, missing, or empty segments', () => {
    expect(matchToolEndpoint(PROJECT_EXPORT_TOOL_ENDPOINT, '/api/projects/p1/export/html/extra')).toBe(false);
    expect(matchToolEndpoint(PROJECT_EXPORT_TOOL_ENDPOINT, '/api/projects//export/html')).toBe(false);
    expect(matchToolEndpoint(PROJECT_EXPORT_TOOL_ENDPOINT, '/api/projects/p1/export//')).toBe(false);
    expect(matchToolEndpoint(MEDIA_TASK_WAIT_TOOL_ENDPOINT, '/api/media/tasks/t-1')).toBe(false);
    expect(matchToolEndpoint(MEDIA_TASK_WAIT_TOOL_ENDPOINT, '/api/media/tasks//wait')).toBe(false);
  });

  it('the export template also covers the bare POST /api/projects/:id/export route', () => {
    // import-export-routes.ts registers `/api/projects/:id/export` (format in
    // the body) alongside the `/export/<format>` family; both authorize with
    // PROJECT_EXPORT_TOOL_ENDPOINT, so the grant must name both shapes.
    expect(matchToolEndpoint(PROJECT_EXPORT_TOOL_ENDPOINT, '/api/projects/p1/export')).toBe(true);
    expect(matchToolEndpoint(PROJECT_EXPORT_TOOL_ENDPOINT, '/api/projects/p1/export/')).toBe(true);
    expect(matchToolEndpoint(PROJECT_EXPORT_TOOL_ENDPOINT, '/api/projects/p1/export/pptx')).toBe(true);
    // Only the export template's trailing `:format` is optional; other templates stay strict.
    expect(matchToolEndpoint(MEDIA_TASK_WAIT_TOOL_ENDPOINT, '/api/media/tasks/t-1/')).toBe(false);
    expect(matchToolEndpoint('/api/projects/:id/export', '/api/projects/p1/export/html')).toBe(false);
  });

  it('normalises a single trailing slash before segment matching', () => {
    expect(matchToolEndpoint('/api/tools/media/generate', '/api/tools/media/generate/')).toBe(true);
    expect(matchToolEndpoint(MEDIA_TASK_WAIT_TOOL_ENDPOINT, '/api/media/tasks/t-123/wait/')).toBe(true);
    expect(matchToolEndpoint('/api/tools/media/generate', '/api/tools/media/generate//')).toBe(false);
    expect(matchToolEndpoint('/api/tools/media/generate/', '/api/tools/media/generate')).toBe(true);
  });

  it('never treats a literal segment as a wildcard', () => {
    expect(matchToolEndpoint('/api/tools/media/generate', '/api/tools/other/generate')).toBe(false);
  });
});

describe('validateToolTokenForPath', () => {
  it('accepts a live grant for a granted endpoint and denies others', () => {
    const registry = new ToolTokenRegistry();
    const grant = registry.mint({ runId: 'run-1', projectId: 'p1' });
    expect(validateToolTokenForPath(registry, grant.token, '/api/tools/media/generate').ok).toBe(true);
    expect(validateToolTokenForPath(registry, grant.token, '/api/projects/p1/export/html').ok).toBe(true);
    expect(validateToolTokenForPath(registry, grant.token, '/api/projects/p1/export').ok).toBe(true);
    expect(validateToolTokenForPath(registry, grant.token, '/api/tools/media/generate/').ok).toBe(true);
    const denied = validateToolTokenForPath(registry, grant.token, '/api/projects');
    expect(denied).toEqual({ ok: false, code: 'TOOL_ENDPOINT_DENIED', message: expect.any(String) });
    expect(validateToolTokenForPath(registry, 'odtt_nope', '/api/tools/media/generate')).toMatchObject({
      ok: false,
      code: 'TOOL_TOKEN_INVALID',
    });
    expect(validateToolTokenForPath(registry, undefined, '/api/tools/media/generate')).toMatchObject({
      ok: false,
      code: 'TOOL_TOKEN_MISSING',
    });
    registry.revokeToken(grant.token);
  });
});
