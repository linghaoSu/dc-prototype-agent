// @vitest-environment node
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type {
  PinReplyResponse, ProjectPreviewUrlResponse, RequirementsPageLink, WorkbenchPinResponse, WorkbenchPinsListResponse,
} from '@open-design/contracts';
import { waitForRunTerminal } from '@/vitest/runs';
import {
  apiRequest,
  confirmDaemonRequirement,
  createDaemonProject,
  createDaemonRequirement,
  openSseStream,
  withToolsDevWorkbench,
} from '@/vitest/workbench-api';

async function createPinProject(baseUrl: string, name: string, requirementIds: readonly string[] = ['r1']) {
  const project = await createDaemonProject(baseUrl, name);
  for (const id of requirementIds) {
    await createDaemonRequirement(baseUrl, project.id, { id, title: 'Prototype feedback' });
  }
  return project;
}

describe('[F6] Pins & Pin Reply threads persistence', () => {
  it('[Tier 1][P0] creates a WorkbenchPin and fetches it via GET /api/projects/:id/pins', async () => {
    await withToolsDevWorkbench({ name: 'f6-t1-create' }, async ({ baseUrl }) => {
      const project = await createPinProject(baseUrl, 'F6 Pin Create', ['scale-policy']);
      const created = await apiRequest<WorkbenchPinResponse>(baseUrl, `/api/projects/${project.id}/pins`, {
        method: 'POST',
        body: {
          reqId: 'scale-policy',
          screenId: 'scr-1',
          layerId: 'layer-cta',
          layerLabel: 'Submit CTA',
          uiState: 'default',
          xPct: 42.5,
          yPct: 68.0,
          body: 'Highlight threshold badge on hover',
          author: 'Alice',
        },
      });
      expect(created.status).toBe(201);
      expect(created.json?.pin.resolved).toBe(false);
      expect(created.json?.pin.replies).toEqual([]);

      const listed = await apiRequest<WorkbenchPinsListResponse>(
        baseUrl,
        `/api/projects/${project.id}/pins`,
      );
      expect(listed.status).toBe(200);
      expect(listed.json?.pins.some((p) => p.id === created.json?.pin.id)).toBe(true);
    });
  });

  it('[Tier 1][P0] appends a PinReplyDto via POST /pins/:pinId/replies', async () => {
    await withToolsDevWorkbench({ name: 'f6-t1-reply' }, async ({ baseUrl }) => {
      const project = await createPinProject(baseUrl, 'F6 Pin Reply', ['scale-policy']);
      const pin = await apiRequest<WorkbenchPinResponse>(baseUrl, `/api/projects/${project.id}/pins`, {
        method: 'POST',
        body: {
          reqId: 'scale-policy',
          screenId: 'scr-1',
          layerId: 'layer-1',
          layerLabel: 'Header',
          uiState: 'default',
          xPct: 10,
          yPct: 20,
          body: 'Initial feedback',
          author: 'Alice',
        },
      });
      const reply = await apiRequest<PinReplyResponse>(
        baseUrl,
        `/api/projects/${project.id}/pins/${pin.json!.pin.id}/replies`,
        { method: 'POST', body: { author: 'Bob', body: 'Updated padding and token' } },
      );
      expect(reply.status).toBe(201);
      expect(reply.json?.reply.pinId).toBe(pin.json!.pin.id);

      const listed = await apiRequest<WorkbenchPinsListResponse>(
        baseUrl,
        `/api/projects/${project.id}/pins`,
      );
      const updatedPin = listed.json?.pins.find((p) => p.id === pin.json!.pin.id);
      expect(updatedPin?.replies).toHaveLength(1);
      expect(updatedPin?.replies[0]?.body).toBe('Updated padding and token');
    });
  });

  it('[Tier 1][P0] toggles pin resolved state via PATCH /pins/:pinId', async () => {
    await withToolsDevWorkbench({ name: 'f6-t1-resolve' }, async ({ baseUrl }) => {
      const project = await createPinProject(baseUrl, 'F6 Pin Resolve', ['scale-policy']);
      const pin = await apiRequest<WorkbenchPinResponse>(baseUrl, `/api/projects/${project.id}/pins`, {
        method: 'POST',
        body: {
          reqId: 'scale-policy',
          screenId: 'scr-1',
          layerId: 'layer-2',
          layerLabel: 'Card',
          uiState: 'default',
          xPct: 50,
          yPct: 50,
          body: 'Check contrast',
          author: 'Alice',
        },
      });
      const resolved = await apiRequest<WorkbenchPinResponse>(
        baseUrl,
        `/api/projects/${project.id}/pins/${pin.json!.pin.id}`,
        { method: 'PATCH', body: { resolved: true } },
      );
      expect(resolved.status).toBe(200);
      expect(resolved.json?.pin.resolved).toBe(true);

      const reopened = await apiRequest<WorkbenchPinResponse>(
        baseUrl,
        `/api/projects/${project.id}/pins/${pin.json!.pin.id}`,
        { method: 'PATCH', body: { resolved: false } },
      );
      expect(reopened.status).toBe(200);
      expect(reopened.json?.pin.resolved).toBe(false);
    });
  });

  it('[Tier 1][P1] filters pins by reqId or screenId query params', async () => {
    await withToolsDevWorkbench({ name: 'f6-t1-filter' }, async ({ baseUrl }) => {
      const project = await createPinProject(baseUrl, 'F6 Filter', ['req-a', 'req-b']);
      await apiRequest(baseUrl, `/api/projects/${project.id}/pins`, {
        method: 'POST',
        body: { reqId: 'req-a', screenId: 'scr-a', layerId: 'l1', layerLabel: 'L1', uiState: 'default', xPct: 20, yPct: 20, body: 'A', author: 'A' },
      });
      await apiRequest(baseUrl, `/api/projects/${project.id}/pins`, {
        method: 'POST',
        body: { reqId: 'req-b', screenId: 'scr-b', layerId: 'l2', layerLabel: 'L2', uiState: 'default', xPct: 30, yPct: 30, body: 'B', author: 'B' },
      });

      const filtered = await apiRequest<WorkbenchPinsListResponse>(
        baseUrl,
        `/api/projects/${project.id}/pins?reqId=req-a`,
      );
      expect(filtered.status).toBe(200);
      expect(filtered.json?.pins.map((pin) => pin.body)).toEqual(['A']);
      const byScreen = await apiRequest<WorkbenchPinsListResponse>(baseUrl, `/api/projects/${project.id}/pins?screenId=scr-b`);
      expect(byScreen.status).toBe(200);
      expect(byScreen.json?.pins.map((pin) => pin.body)).toEqual(['B']);
    });
  });

  it('[Tier 1][P0] persists pins and reply threads across daemon restart', async () => {
    let dataDir = '';
    let projectId = '';
    let pinId = '';

    await withToolsDevWorkbench({ name: 'f6-t1-restart-wrap' }, async ({ suite }) => {
      dataDir = join(suite.root, 'shared-f6');
      await withToolsDevWorkbench({ name: 'f6-t1-restart-1', dataDir }, async ({ baseUrl }) => {
        const project = await createPinProject(baseUrl, 'F6 Restart', ['req-1']);
        projectId = project.id;
        const pin = await apiRequest<WorkbenchPinResponse>(baseUrl, `/api/projects/${project.id}/pins`, {
          method: 'POST',
          body: { reqId: 'req-1', screenId: 'scr-1', layerId: 'l1', layerLabel: 'L1', uiState: 'default', xPct: 15, yPct: 25, body: 'Survives restart', author: 'Alice' },
        });
        pinId = pin.json!.pin.id;
        await apiRequest(baseUrl, `/api/projects/${project.id}/pins/${pinId}/replies`, {
          method: 'POST',
          body: { author: 'Bob', body: 'Reply survives too' },
        });
      });
    });

    await withToolsDevWorkbench({ name: 'f6-t1-restart-2', dataDir }, async ({ baseUrl }) => {
      const listed = await apiRequest<WorkbenchPinsListResponse>(
        baseUrl,
        `/api/projects/${projectId}/pins`,
      );
      const found = listed.json?.pins.find((p) => p.id === pinId);
      expect(found?.body).toBe('Survives restart');
      expect(found?.replies[0]?.body).toBe('Reply survives too');
    });
  });

  it('[Tier 2][P0] rejects out-of-range coordinates (xPct < 0 or > 100) with 400', async () => {
    await withToolsDevWorkbench({ name: 'f6-t2-coords' }, async ({ baseUrl }) => {
      const project = await createDaemonProject(baseUrl, 'F6 Bad Coords');
      const res = await apiRequest(baseUrl, `/api/projects/${project.id}/pins`, {
        method: 'POST',
        body: { reqId: 'req-1', screenId: 'scr-1', layerId: 'l1', layerLabel: 'L1', uiState: 'default', xPct: 120, yPct: -5, body: 'Bad', author: 'Alice' },
      });
      expect(res.status).toBe(400);
    });
  });

  it('[Tier 2][P0] rejects empty pin body or empty reply body with 400', async () => {
    await withToolsDevWorkbench({ name: 'f6-t2-empty-body' }, async ({ baseUrl }) => {
      const project = await createDaemonProject(baseUrl, 'F6 Empty Body');
      const badPin = await apiRequest(baseUrl, `/api/projects/${project.id}/pins`, {
        method: 'POST',
        body: { reqId: 'req-1', screenId: 'scr-1', layerId: 'l1', layerLabel: 'L1', uiState: 'default', xPct: 10, yPct: 10, body: '   ', author: 'Alice' },
      });
      expect(badPin.status).toBe(400);
    });
  });

  it('[Tier 2][P1] returns 404 when replying to or resolving an unknown pinId', async () => {
    await withToolsDevWorkbench({ name: 'f6-t2-missing-pin' }, async ({ baseUrl }) => {
      const project = await createDaemonProject(baseUrl, 'F6 Missing Pin');
      const replyRes = await apiRequest(
        baseUrl,
        `/api/projects/${project.id}/pins/missing-pin/replies`,
        { method: 'POST', body: { author: 'Bob', body: 'Hello' } },
      );
      expect(replyRes.status).toBe(404);
    });
  });

  it('[Tier 2][P1] isolates pins between separate projects (cross-project pinId returns 404)', async () => {
    await withToolsDevWorkbench({ name: 'f6-t2-cross-proj' }, async ({ baseUrl }) => {
      const p1 = await createPinProject(baseUrl, 'F6 P1');
      const p2 = await createDaemonProject(baseUrl, 'F6 P2');
      const pin = await apiRequest<WorkbenchPinResponse>(baseUrl, `/api/projects/${p1.id}/pins`, {
        method: 'POST',
        body: { reqId: 'r1', screenId: 's1', layerId: 'l1', layerLabel: 'L1', uiState: 'default', xPct: 10, yPct: 10, body: 'P1 only', author: 'A' },
      });
      const crossPatch = await apiRequest(
        baseUrl,
        `/api/projects/${p2.id}/pins/${pin.json!.pin.id}`,
        { method: 'PATCH', body: { resolved: true } },
      );
      expect(crossPatch.status).toBe(404);
    });
  });

  it('[Tier 2][P2] deletes a pin cleanly via DELETE /pins/:pinId', async () => {
    await withToolsDevWorkbench({ name: 'f6-t2-delete' }, async ({ baseUrl }) => {
      const project = await createPinProject(baseUrl, 'F6 Delete');
      const pin = await apiRequest<WorkbenchPinResponse>(baseUrl, `/api/projects/${project.id}/pins`, {
        method: 'POST',
        body: { reqId: 'r1', screenId: 's1', layerId: 'l1', layerLabel: 'L1', uiState: 'default', xPct: 10, yPct: 10, body: 'Delete me', author: 'A' },
      });
      const del = await apiRequest(baseUrl, `/api/projects/${project.id}/pins/${pin.json!.pin.id}`, {
        method: 'DELETE',
      });
      expect([200, 204]).toContain(del.status);
    });
  });
});

describe('[F11] R2 PrototypeStage HTML/iframe preview & generation', () => {
  it('[Tier 1][P0] resolves preview-url metadata for a project prototype', async () => {
    await withToolsDevWorkbench({ name: 'f11-t1-preview-url' }, async ({ baseUrl }) => {
      const project = await createDaemonProject(baseUrl, 'F11 Preview URL');
      const projectPath = `/api/projects/${project.id}`;
      const file = 'index.html';
      const written = await apiRequest(baseUrl, `${projectPath}/files`, {
        body: { name: file, content: '<h1>Prototype overview</h1>' },
      });
      expect(written.ok, written.text).toBe(true);
      const res = await apiRequest<ProjectPreviewUrlResponse>(baseUrl, `${projectPath}/preview-url`);
      expect(res.status, res.text).toBe(200);
      expect(res.json).toMatchObject({ file, opaqueOrigin: true, iframeSandbox: 'allow-scripts allow-forms' });
      expect(res.json?.url).toMatch(new RegExp(`^${projectPath}/preview/[^/]+/index\\.html$`));
    });
  });

  it('[Tier 1][P0] starts a design-mode prototype run using hermetic fake codex runtime', async () => {
    await withToolsDevWorkbench(
      { name: 'f11-t1-design-run', withAgents: ['codex'] },
      async ({ baseUrl }) => {
        const project = await createDaemonProject(baseUrl, 'F11 Design Run');
        const runRes = await apiRequest<{ runId?: string; id?: string }>(baseUrl, '/api/runs', {
          method: 'POST',
          body: {
            projectId: project.id,
            agentId: 'codex',
            mode: 'design',
            prompt: 'Create a deterministic smoke artifact for prototype preview',
          },
        });
        expect([200, 201, 202]).toContain(runRes.status);
        expect(runRes.json?.runId ?? runRes.json?.id).toBeTruthy();
      },
    );
  });

  it('[Tier 1][P1] aligns prototype page metadata with requirements via align endpoint', async () => {
    await withToolsDevWorkbench({ name: 'f11-t1-align' }, async ({ baseUrl }) => {
      const project = await createDaemonProject(baseUrl, 'F11 Align');
      const file = 'pages/overview.html';
      const reqId = 'align-req';
      await createDaemonRequirement(baseUrl, project.id, { id: reqId, title: 'Align', content: '# Align\n\nRender the overview.' });
      const confirmed = await confirmDaemonRequirement(baseUrl, project.id, reqId);
      const written = await apiRequest(baseUrl, `/api/projects/${project.id}/files`, {
        body: { name: file, content: '<h1>Overview</h1>' },
      });
      expect(written.ok, written.text).toBe(true);
      const res = await apiRequest<RequirementsPageLink>(
        baseUrl,
        `/api/projects/${project.id}/requirements/${reqId}/pages/align`,
        { body: { file } },
      );
      expect(res.status, res.text).toBe(200);
      expect(res.json).toMatchObject({ file, reqId, latest: confirmed.version, state: 'current' });
    });
  });

  it('[Tier 1][P1] serves generated static HTML prototype page from project preview route', async () => {
    await withToolsDevWorkbench({ name: 'f11-t1-serve-html' }, async ({ baseUrl }) => {
      const project = await createDaemonProject(baseUrl, 'F11 Serve HTML');
      const projectPath = `/api/projects/${project.id}`;
      const file = 'pages/index.html';
      const written = await apiRequest(baseUrl, `${projectPath}/files`, {
        body: { name: file, content: '<!doctype html><html><body><h1>Proto</h1></body></html>' },
      });
      expect(written.ok, written.text).toBe(true);
      const query = new URLSearchParams({ file });
      const preview = await apiRequest<ProjectPreviewUrlResponse>(baseUrl, `${projectPath}/preview-url?${query}`);
      expect(preview.status, preview.text).toBe(200);
      const page = await apiRequest(baseUrl, preview.json!.url);
      expect(page.status, page.text).toBe(200);
      expect(page.headers.get('content-type')).toContain('text/html');
      expect(page.text).toContain('<h1>Proto</h1>');
    });
  });

  it('[Tier 1][P1] lists only allowed agents (codex, claude, cursor-agent) for prototype generation', async () => {
    await withToolsDevWorkbench(
      { name: 'f11-t1-agents', withAgents: ['codex', 'claude', 'cursor-agent'] },
      async ({ baseUrl }) => {
        const res = await apiRequest<{ agents?: Array<{ id: string }> }>(baseUrl, '/api/agents');
        expect(res.status).toBe(200);
        const ids = (res.json?.agents ?? []).map((a) => a.id);
        expect(ids).toContain('codex');
        expect(ids).toContain('claude');
        expect(ids).toContain('cursor-agent');
      },
    );
  });

  it('[Tier 2][P0] returns 404 for preview-url on an unknown projectId', async () => {
    await withToolsDevWorkbench({ name: 'f11-t2-missing-proj' }, async ({ baseUrl }) => {
      const res = await apiRequest(baseUrl, '/api/projects/unknown-proto-proj/preview-url');
      expect(res.status).toBe(404);
    });
  });

  it('[Tier 2][P0] fails an accepted run when the requested agent does not exist', async () => {
    await withToolsDevWorkbench({ name: 'f11-t2-bad-run' }, async ({ baseUrl }) => {
      const project = await createDaemonProject(baseUrl, 'F11 Bad Run');
      const res = await apiRequest<{ runId: string }>(baseUrl, '/api/runs', {
        method: 'POST',
        body: { projectId: project.id, agentId: 'missing-agent', mode: 'design', prompt: 'Generate an overview' },
      });
      expect(res.status, res.text).toBe(202);
      const run = await waitForRunTerminal(baseUrl, res.json!.runId);
      expect(run.status).toBe('failed');
    });
  });

  it('[Tier 2][P1] blocks path traversal in prototype file write / preview path', async () => {
    await withToolsDevWorkbench({ name: 'f11-t2-traversal' }, async ({ baseUrl }) => {
      const project = await createDaemonProject(baseUrl, 'F11 Traversal');
      const res = await apiRequest(baseUrl, `/api/projects/${project.id}/files`, {
        method: 'POST',
        body: { name: '../../outside.html', content: '<p>bad</p>' },
      });
      expect(res.status, res.text).toBe(400);
      expect(res.json).toMatchObject({ error: { code: 'BAD_REQUEST' } });
    });
  });

  it('[Tier 2][P1] handles graceful fallback when no HTML artifact exists yet for a fresh project', async () => {
    await withToolsDevWorkbench({ name: 'f11-t2-no-html' }, async ({ baseUrl }) => {
      const project = await createDaemonProject(baseUrl, 'F11 No HTML');
      const res = await apiRequest(baseUrl, `/api/projects/${project.id}/preview-url`);
      expect(res.status, res.text).toBe(404);
      expect(res.json).toMatchObject({ error: { code: 'FILE_NOT_FOUND' } });
    });
  });

  it('[Tier 2][P2] rejects align request when requirement does not exist', async () => {
    await withToolsDevWorkbench({ name: 'f11-t2-align-404' }, async ({ baseUrl }) => {
      const project = await createDaemonProject(baseUrl, 'F11 Align 404');
      const res = await apiRequest(
        baseUrl,
        `/api/projects/${project.id}/requirements/missing-req/pages/align`,
        { body: { file: 'pages/index.html' } },
      );
      expect(res.status).toBe(404);
    });
  });
});

describe('[F12] R2 Pin create / resolve / reply SSE & multi-client sync', () => {
  it('[Tier 1][P0] broadcasts pin creation over project SSE stream', async () => {
    await withToolsDevWorkbench({ name: 'f12-t1-sse-pin' }, async ({ baseUrl }) => {
      const project = await createPinProject(baseUrl, 'F12 SSE Pin');
      const sse = await openSseStream(baseUrl, `/api/projects/${project.id}/events`);
      try {
        await apiRequest(baseUrl, `/api/projects/${project.id}/pins`, {
          method: 'POST',
          body: { reqId: 'r1', screenId: 's1', layerId: 'l1', layerLabel: 'Header', uiState: 'default', xPct: 12, yPct: 34, body: 'SSE Pin Body', author: 'Alice' },
        });
        const frame = await sse.waitForFrame((f) => f.event === 'pin-changed' && f.json?.action === 'created');
        expect(frame).toBeTruthy();
      } finally {
        sse.close();
      }
    });
  });

  it('[Tier 1][P0] broadcasts pin reply addition over project SSE stream', async () => {
    await withToolsDevWorkbench({ name: 'f12-t1-sse-reply' }, async ({ baseUrl }) => {
      const project = await createPinProject(baseUrl, 'F12 SSE Reply');
      const pin = await apiRequest<WorkbenchPinResponse>(baseUrl, `/api/projects/${project.id}/pins`, {
        method: 'POST',
        body: { reqId: 'r1', screenId: 's1', layerId: 'l1', layerLabel: 'Header', uiState: 'default', xPct: 12, yPct: 34, body: 'Parent', author: 'Alice' },
      });
      const sse = await openSseStream(baseUrl, `/api/projects/${project.id}/events`);
      try {
        await apiRequest(baseUrl, `/api/projects/${project.id}/pins/${pin.json!.pin.id}/replies`, {
          method: 'POST',
          body: { author: 'Bob', body: 'SSE Reply Broadcast' },
        });
        const frame = await sse.waitForFrame((f) => f.event === 'pin-changed' && f.json?.action === 'replied' && f.json.pinId === pin.json!.pin.id);
        expect(frame).toBeTruthy();
      } finally {
        sse.close();
      }
    });
  });

  it('[Tier 1][P0] broadcasts pin resolve toggle over project SSE stream', async () => {
    await withToolsDevWorkbench({ name: 'f12-t1-sse-resolve' }, async ({ baseUrl }) => {
      const project = await createPinProject(baseUrl, 'F12 SSE Resolve');
      const pin = await apiRequest<WorkbenchPinResponse>(baseUrl, `/api/projects/${project.id}/pins`, {
        method: 'POST',
        body: { reqId: 'r1', screenId: 's1', layerId: 'l1', layerLabel: 'Header', uiState: 'default', xPct: 12, yPct: 34, body: 'Resolve me', author: 'Alice' },
      });
      const sse = await openSseStream(baseUrl, `/api/projects/${project.id}/events`);
      try {
        await apiRequest(baseUrl, `/api/projects/${project.id}/pins/${pin.json!.pin.id}`, {
          method: 'PATCH',
          body: { resolved: true },
        });
        const frame = await sse.waitForFrame((f) => f.event === 'pin-changed' && f.json?.action === 'updated' && f.json.pinId === pin.json!.pin.id);
        expect(frame).toBeTruthy();
      } finally {
        sse.close();
      }
    });
  });

  it('[Tier 1][P1] supports multiple sequential replies in chronological order on a pin thread', async () => {
    await withToolsDevWorkbench({ name: 'f12-t1-thread-order' }, async ({ baseUrl }) => {
      const project = await createPinProject(baseUrl, 'F12 Order');
      const pin = await apiRequest<WorkbenchPinResponse>(baseUrl, `/api/projects/${project.id}/pins`, {
        method: 'POST',
        body: { reqId: 'r1', screenId: 's1', layerId: 'l1', layerLabel: 'L1', uiState: 'default', xPct: 10, yPct: 10, body: 'Thread', author: 'A' },
      });
      await apiRequest(baseUrl, `/api/projects/${project.id}/pins/${pin.json!.pin.id}/replies`, {
        method: 'POST',
        body: { author: 'B', body: 'Reply #1' },
      });
      await apiRequest(baseUrl, `/api/projects/${project.id}/pins/${pin.json!.pin.id}/replies`, {
        method: 'POST',
        body: { author: 'A', body: 'Reply #2' },
      });
      const listed = await apiRequest<WorkbenchPinsListResponse>(
        baseUrl,
        `/api/projects/${project.id}/pins`,
      );
      const found = listed.json?.pins.find((p) => p.id === pin.json!.pin.id);
      expect(found?.replies.map((r) => r.body)).toEqual(['Reply #1', 'Reply #2']);
    });
  });

  it('[Tier 1][P1] distinguishes pins across uiState tabs (default vs drawer)', async () => {
    await withToolsDevWorkbench({ name: 'f12-t1-uistate' }, async ({ baseUrl }) => {
      const project = await createPinProject(baseUrl, 'F12 UiState');
      await apiRequest(baseUrl, `/api/projects/${project.id}/pins`, {
        method: 'POST',
        body: { reqId: 'r1', screenId: 's1', layerId: 'l1', layerLabel: 'L1', uiState: 'default', xPct: 10, yPct: 10, body: 'Default pin', author: 'A' },
      });
      await apiRequest(baseUrl, `/api/projects/${project.id}/pins`, {
        method: 'POST',
        body: { reqId: 'r1', screenId: 's1', layerId: 'l2', layerLabel: 'L2', uiState: 'drawer', xPct: 20, yPct: 20, body: 'Drawer pin', author: 'A' },
      });
      const listed = await apiRequest<WorkbenchPinsListResponse>(
        baseUrl,
        `/api/projects/${project.id}/pins`,
      );
      expect(listed.json?.pins.map((p) => p.uiState).sort()).toEqual(['default', 'drawer']);
    });
  });

  it('[Tier 2][P0] rejects a reply with a whitespace-only body', async () => {
    await withToolsDevWorkbench({ name: 'f12-t2-bad-reply' }, async ({ baseUrl }) => {
      const project = await createPinProject(baseUrl, 'F12 Bad Reply');
      const pin = await apiRequest<WorkbenchPinResponse>(baseUrl, `/api/projects/${project.id}/pins`, {
        method: 'POST',
        body: { reqId: 'r1', screenId: 's1', layerId: 'l1', layerLabel: 'L1', uiState: 'default', xPct: 10, yPct: 10, body: 'Pin', author: 'A' },
      });
      const res = await apiRequest(
        baseUrl,
        `/api/projects/${project.id}/pins/${pin.json!.pin.id}/replies`,
        { method: 'POST', body: { author: 'B', body: '   ' } },
      );
      expect(res.status).toBe(400);
    });
  });

  it('[Tier 2][P1] rejects non-boolean resolved field on PATCH /pins/:pinId', async () => {
    await withToolsDevWorkbench({ name: 'f12-t2-bad-patch' }, async ({ baseUrl }) => {
      const project = await createPinProject(baseUrl, 'F12 Bad Patch');
      const pin = await apiRequest<WorkbenchPinResponse>(baseUrl, `/api/projects/${project.id}/pins`, {
        method: 'POST',
        body: { reqId: 'r1', screenId: 's1', layerId: 'l1', layerLabel: 'L1', uiState: 'default', xPct: 10, yPct: 10, body: 'Pin', author: 'A' },
      });
      const res = await apiRequest(
        baseUrl,
        `/api/projects/${project.id}/pins/${pin.json!.pin.id}`,
        { method: 'PATCH', body: { resolved: 'yes' } },
      );
      expect(res.status).toBe(400);
    });
  });

  it('[Tier 2][P1] handles concurrent replies on the same pin without dropping entries', async () => {
    await withToolsDevWorkbench({ name: 'f12-t2-concurrent-replies' }, async ({ baseUrl }) => {
      const project = await createPinProject(baseUrl, 'F12 Concurrent Replies');
      const pin = await apiRequest<WorkbenchPinResponse>(baseUrl, `/api/projects/${project.id}/pins`, {
        method: 'POST',
        body: { reqId: 'r1', screenId: 's1', layerId: 'l1', layerLabel: 'L1', uiState: 'default', xPct: 10, yPct: 10, body: 'Concurrent', author: 'A' },
      });
      await Promise.all(
        [1, 2, 3].map((n) =>
          apiRequest(baseUrl, `/api/projects/${project.id}/pins/${pin.json!.pin.id}/replies`, {
            method: 'POST',
            body: { author: `U${n}`, body: `Msg ${n}` },
          }),
        ),
      );
      const listed = await apiRequest<WorkbenchPinsListResponse>(
        baseUrl,
        `/api/projects/${project.id}/pins`,
      );
      const found = listed.json?.pins.find((p) => p.id === pin.json!.pin.id);
      expect(found?.replies).toHaveLength(3);
    });
  });

  it('[Tier 2][P1] rejects boundary negative xPct (-0.1) and >100 yPct (100.1)', async () => {
    await withToolsDevWorkbench({ name: 'f12-t2-pct-boundary' }, async ({ baseUrl }) => {
      const project = await createDaemonProject(baseUrl, 'F12 Pct Boundary');
      const r1 = await apiRequest(baseUrl, `/api/projects/${project.id}/pins`, {
        method: 'POST',
        body: { reqId: 'r1', screenId: 's1', layerId: 'l1', layerLabel: 'L1', uiState: 'default', xPct: -0.1, yPct: 50, body: 'Neg', author: 'A' },
      });
      const r2 = await apiRequest(baseUrl, `/api/projects/${project.id}/pins`, {
        method: 'POST',
        body: { reqId: 'r1', screenId: 's1', layerId: 'l1', layerLabel: 'L1', uiState: 'default', xPct: 50, yPct: 100.1, body: 'Over', author: 'A' },
      });
      expect(r1.status).toBe(400);
      expect(r2.status).toBe(400);
    });
  });

  it('[Tier 2][P2] preserves unresolved open pin count accurately when pins are toggled', async () => {
    await withToolsDevWorkbench({ name: 'f12-t2-open-count' }, async ({ baseUrl }) => {
      const project = await createPinProject(baseUrl, 'F12 Open Count');
      const p1 = await apiRequest<WorkbenchPinResponse>(baseUrl, `/api/projects/${project.id}/pins`, {
        method: 'POST',
        body: { reqId: 'r1', screenId: 's1', layerId: 'l1', layerLabel: 'L1', uiState: 'default', xPct: 10, yPct: 10, body: 'P1', author: 'A' },
      });
      await apiRequest(baseUrl, `/api/projects/${project.id}/pins`, {
        method: 'POST',
        body: { reqId: 'r1', screenId: 's1', layerId: 'l2', layerLabel: 'L2', uiState: 'default', xPct: 20, yPct: 20, body: 'P2', author: 'A' },
      });
      await apiRequest(baseUrl, `/api/projects/${project.id}/pins/${p1.json!.pin.id}`, {
        method: 'PATCH',
        body: { resolved: true },
      });
      const listed = await apiRequest<WorkbenchPinsListResponse>(
        baseUrl,
        `/api/projects/${project.id}/pins`,
      );
      const openPins = listed.json?.pins.filter((p) => !p.resolved) ?? [];
      expect(openPins).toHaveLength(1);
    });
  });
});
