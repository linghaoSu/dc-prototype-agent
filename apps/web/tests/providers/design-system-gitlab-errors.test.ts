import { afterEach, describe, expect, it, vi } from 'vitest';

import { updateDesignSystemGitLabVisibility } from '../../src/providers/design-system-gitlab';
import { ProjectGitLabRequestError } from '../../src/providers/project-gitlab';

afterEach(() => {
  vi.unstubAllGlobals();
});

function respond(status: number, body: unknown) {
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })));
}

describe('design-system GitLab request errors', () => {
  it('reads a flat `{ error: "CODE", message }` refusal instead of reporting a bare HTTP status', async () => {
    respond(403, { error: 'WORKSPACE_DESIGN_SYSTEM_PERMISSION_DENIED', message: 'workspace design_system mutation is not allowed' });
    const err = await updateDesignSystemGitLabVisibility('acme', 'internal').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ProjectGitLabRequestError);
    expect((err as ProjectGitLabRequestError).status).toBe(403);
    expect((err as ProjectGitLabRequestError).code).toBe('WORKSPACE_DESIGN_SYSTEM_PERMISSION_DENIED');
    expect((err as ProjectGitLabRequestError).message).toBe('workspace design_system mutation is not allowed');
  });

  it('still reads the nested `{ error: { code, message, details } }` envelope', async () => {
    respond(409, { error: { code: 'PROJECT_SCAFFOLD_PENDING', message: 'the team space is still being set up', details: { scaffold: { state: 'pending' } } } });
    const err = await updateDesignSystemGitLabVisibility('acme', 'internal').catch((e: unknown) => e) as ProjectGitLabRequestError;
    expect(err.code).toBe('PROJECT_SCAFFOLD_PENDING');
    expect(err.message).toBe('the team space is still being set up');
    expect(err.details).toEqual({ scaffold: { state: 'pending' } });
  });

  it('falls back to the status when the flat refusal carries no message', async () => {
    respond(403, { error: 'WORKSPACE_DESIGN_SYSTEM_PERMISSION_DENIED' });
    const err = await updateDesignSystemGitLabVisibility('acme', 'internal').catch((e: unknown) => e) as ProjectGitLabRequestError;
    expect(err.code).toBe('WORKSPACE_DESIGN_SYSTEM_PERMISSION_DENIED');
    expect(err.message).toBe('HTTP 403');
  });
});
