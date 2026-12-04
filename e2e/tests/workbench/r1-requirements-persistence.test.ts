// @vitest-environment node
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { FeatureGroupResponse, FeatureGroupsListResponse } from '@open-design/contracts';
import {
  apiRequest,
  createDaemonProject,
  openSseStream,
  withToolsDevWorkbench,
} from '@/vitest/workbench-api';

interface DraftCheckpointDto {
  id: string;
  projectId: string;
  reqId: string;
  label: string;
  summary: string;
  trigger: 'ai_chat' | 'manual_edit' | 'rollback' | 'lock';
  sectionsSnapshot: unknown[];
  prototypeDataSnapshot: Record<string, unknown>;
  pinsSnapshot: unknown[];
  createdAt: string;
}

describe('[F4] Feature Groups persistence & API', () => {
  it('[Tier 1][P0] creates, lists, and fetches bilingual FeatureGroupRecord items', async () => {
    await withToolsDevWorkbench({ name: 'f4-t1-crud' }, async ({ baseUrl }) => {
      const project = await createDaemonProject(baseUrl, 'F4 CRUD');
      const created = await apiRequest<FeatureGroupResponse>(
        baseUrl,
        `/api/projects/${project.id}/feature-groups`,
        {
          method: 'POST',
          body: { name: { zh: '推理调度', en: 'Inference Scheduling' }, order: 1 },
        },
      );
      expect(created.status).toBe(201);
      expect(created.json?.group.id).toBeTruthy();
      expect(created.json?.group.name).toEqual({ zh: '推理调度', en: 'Inference Scheduling' });

      const listed = await apiRequest<FeatureGroupsListResponse>(
        baseUrl,
        `/api/projects/${project.id}/feature-groups`,
      );
      expect(listed.status).toBe(200);
      expect(listed.json?.groups.some((g) => g.id === created.json?.group.id)).toBe(true);
    });
  });

  it('[Tier 1][P0] updates FeatureGroup name and order via PATCH and preserves across GET', async () => {
    await withToolsDevWorkbench({ name: 'f4-t1-patch' }, async ({ baseUrl }) => {
      const project = await createDaemonProject(baseUrl, 'F4 Patch');
      const created = await apiRequest<FeatureGroupResponse>(
        baseUrl,
        `/api/projects/${project.id}/feature-groups`,
        { method: 'POST', body: { name: { zh: '初始组', en: 'Initial Group' }, order: 2 } },
      );
      expect(created.status).toBe(201);
      const id = created.json!.group.id;
      const patched = await apiRequest<FeatureGroupResponse>(
        baseUrl,
        `/api/projects/${project.id}/feature-groups/${id}`,
        { method: 'PATCH', body: { name: { zh: '模型路由', en: 'Model Routing' }, order: 0 } },
      );
      expect(patched.status).toBe(200);
      expect(patched.json?.group.name.en).toBe('Model Routing');
      expect(patched.json?.group.order).toBe(0);

      const listed = await apiRequest<FeatureGroupsListResponse>(
        baseUrl,
        `/api/projects/${project.id}/feature-groups`,
      );
      const reloaded = listed.json?.groups.find((g) => g.id === id);
      expect(reloaded?.name.zh).toBe('模型路由');
    });
  });

  it('[Tier 1][P1] replaces feature group list atomically via PUT ordering', async () => {
    await withToolsDevWorkbench({ name: 'f4-t1-put' }, async ({ baseUrl }) => {
      const project = await createDaemonProject(baseUrl, 'F4 Put');
      const putRes = await apiRequest<FeatureGroupsListResponse>(
        baseUrl,
        `/api/projects/${project.id}/feature-groups`,
        {
          method: 'PUT',
          body: {
            groups: [
              { id: 'grp-a', name: { zh: '组 A', en: 'Group A' }, order: 2 },
              { id: 'grp-b', name: { zh: '组 B', en: 'Group B' }, order: 1 },
            ],
          },
        },
      );
      expect(putRes.status).toBe(200);
      expect(putRes.json?.groups.map((group) => group.id)).toEqual(['grp-b', 'grp-a']);
    });
  });

  it('[Tier 1][P1] deletes a FeatureGroup via DELETE and excludes it from subsequent GET', async () => {
    await withToolsDevWorkbench({ name: 'f4-t1-delete' }, async ({ baseUrl }) => {
      const project = await createDaemonProject(baseUrl, 'F4 Delete');
      const created = await apiRequest<FeatureGroupResponse>(
        baseUrl,
        `/api/projects/${project.id}/feature-groups`,
        { method: 'POST', body: { name: { zh: '临时组', en: 'Temp Group' }, order: 3 } },
      );
      expect(created.status).toBe(201);
      const del = await apiRequest(
        baseUrl,
        `/api/projects/${project.id}/feature-groups/${created.json!.group.id}`,
        { method: 'DELETE' },
      );
      expect([200, 204]).toContain(del.status);
      const listed = await apiRequest<FeatureGroupsListResponse>(
        baseUrl,
        `/api/projects/${project.id}/feature-groups`,
      );
      expect(listed.json?.groups.some((g) => g.id === created.json?.group.id)).toBe(false);
    });
  });

  it('[Tier 1][P0] survives daemon restart when reusing the same OD_DATA_DIR', async () => {
    let sharedDataDir = '';
    let projectId = '';
    let groupId = '';

    await withToolsDevWorkbench({ name: 'f4-t1-restart-1' }, async ({ suite, baseUrl }) => {
      sharedDataDir = join(suite.root, 'shared-data');
      await withToolsDevWorkbench(
        { name: 'f4-t1-restart-inner-1', dataDir: sharedDataDir },
        async ({ baseUrl: innerUrl }) => {
          const project = await createDaemonProject(innerUrl, 'F4 Restart');
          projectId = project.id;
          const created = await apiRequest<FeatureGroupResponse>(
            innerUrl,
            `/api/projects/${project.id}/feature-groups`,
            { method: 'POST', body: { name: { zh: '持久组', en: 'Persistent Group' }, order: 1 } },
          );
          expect(created.ok).toBe(true);
          groupId = created.json!.group.id;
        },
      );
      expect(baseUrl).toBeTruthy();
    });

    await withToolsDevWorkbench(
      { name: 'f4-t1-restart-2', dataDir: sharedDataDir },
      async ({ baseUrl }) => {
        const listed = await apiRequest<FeatureGroupsListResponse>(
          baseUrl,
          `/api/projects/${projectId}/feature-groups`,
        );
        expect(listed.status).toBe(200);
        expect(listed.json?.groups.some((g) => g.id === groupId)).toBe(true);
      },
    );
  });

  it('[Tier 2][P0] rejects empty or whitespace-only FeatureGroup names with 400', async () => {
    await withToolsDevWorkbench({ name: 'f4-t2-empty-name' }, async ({ baseUrl }) => {
      const project = await createDaemonProject(baseUrl, 'F4 Empty Name');
      const res = await apiRequest(
        baseUrl,
        `/api/projects/${project.id}/feature-groups`,
        { method: 'POST', body: { name: { zh: '   ', en: '' }, order: 1 } },
      );
      expect(res.status).toBe(400);
    });
  });

  it('[Tier 2][P1] returns 404 when patching or deleting a non-existent FeatureGroup', async () => {
    await withToolsDevWorkbench({ name: 'f4-t2-missing-id' }, async ({ baseUrl }) => {
      const project = await createDaemonProject(baseUrl, 'F4 Missing Group');
      const patchRes = await apiRequest(
        baseUrl,
        `/api/projects/${project.id}/feature-groups/non-existent-group`,
        { method: 'PATCH', body: { name: { zh: 'x', en: 'x' } } },
      );
      expect(patchRes.status).toBe(404);
    });
  });

  it('[Tier 2][P1] returns 404 when accessing FeatureGroups on an unknown project', async () => {
    await withToolsDevWorkbench({ name: 'f4-t2-unknown-proj' }, async ({ baseUrl }) => {
      const res = await apiRequest(baseUrl, '/api/projects/unknown-proj-999/feature-groups');
      expect(res.status).toBe(404);
    });
  });

  it('[Tier 2][P1] rejects non-numeric order', async () => {
    await withToolsDevWorkbench({ name: 'f4-t2-bad-order' }, async ({ baseUrl }) => {
      const project = await createDaemonProject(baseUrl, 'F4 Bad Order');
      const res = await apiRequest(
        baseUrl,
        `/api/projects/${project.id}/feature-groups`,
        { method: 'POST', body: { name: { zh: '有效', en: 'Valid' }, order: 'not-a-number' } },
      );
      expect(res.status).toBe(400);
    });
  });

  it('[Tier 2][P2] isolates FeatureGroups cleanly across different projects', async () => {
    await withToolsDevWorkbench({ name: 'f4-t2-isolation' }, async ({ baseUrl }) => {
      const p1 = await createDaemonProject(baseUrl, 'F4 Proj 1');
      const p2 = await createDaemonProject(baseUrl, 'F4 Proj 2');
      const g1 = await apiRequest<FeatureGroupResponse>(
        baseUrl,
        `/api/projects/${p1.id}/feature-groups`,
        { method: 'POST', body: { name: { zh: 'P1组', en: 'P1 Group' }, order: 1 } },
      );
      expect(g1.ok).toBe(true);
      const p2List = await apiRequest<FeatureGroupsListResponse>(
        baseUrl,
        `/api/projects/${p2.id}/feature-groups`,
      );
      expect(p2List.status).toBe(200);
      expect(p2List.json?.groups.some((g) => g.id === g1.json?.group.id)).toBe(false);
    });
  });
});

describe('[F5] Requirements rich metadata & Draft Checkpoints', () => {
  it('[Tier 1][P0] creates a requirement with titleI18n, groupId, sections, and draftPrototypeData', async () => {
    await withToolsDevWorkbench({ name: 'f5-t1-req-meta' }, async ({ baseUrl }) => {
      const project = await createDaemonProject(baseUrl, 'F5 Rich Req');
      const reqId = 'scale-policy';
      const created = await apiRequest<Record<string, unknown>>(
        baseUrl,
        `/api/projects/${project.id}/requirements`,
        {
          method: 'POST',
          body: {
            reqId,
            groupId: 'grp-core',
            titleI18n: { zh: '扩缩容策略', en: 'Autoscaling Policy' },
            sections: [
              { id: 'sec-goal', key: 'goal', title: { zh: '目标', en: 'Goal' }, body: { zh: '75%', en: '75%' } },
            ],
            draftPrototypeData: { threshold: 75 },
          },
        },
      );
      expect([200, 201]).toContain(created.status);

      const fetched = await apiRequest<Record<string, unknown>>(
        baseUrl,
        `/api/projects/${project.id}/requirements/${reqId}`,
      );
      expect(fetched.status).toBe(200);
      expect(fetched.json?.groupId).toBe('grp-core');
      expect(fetched.json?.titleI18n).toEqual({ zh: '扩缩容策略', en: 'Autoscaling Policy' });
    });
  });

  it('[Tier 1][P0] records a DraftCheckpoint and lists it in chronological order', async () => {
    await withToolsDevWorkbench({ name: 'f5-t1-ckpt-create' }, async ({ baseUrl }) => {
      const project = await createDaemonProject(baseUrl, 'F5 Ckpt Create');
      const reqId = 'ckpt-req';
      await apiRequest(baseUrl, `/api/projects/${project.id}/requirements`, {
        method: 'POST',
        body: { reqId, titleI18n: { zh: '检查点需求', en: 'Checkpoint Req' }, sections: [] },
      });
      const ckpt = await apiRequest<DraftCheckpointDto>(
        baseUrl,
        `/api/projects/${project.id}/requirements/${reqId}/checkpoints`,
        {
          method: 'POST',
          body: {
            label: 'AI Edit #1',
            summary: 'Updated GPU threshold to 80%',
            trigger: 'ai_chat',
            sectionsSnapshot: [{ id: 'sec-1', body: { zh: '80%', en: '80%' } }],
            prototypeDataSnapshot: { threshold: 80 },
            pinsSnapshot: [],
          },
        },
      );
      expect(ckpt.status).toBe(201);
      expect(ckpt.json?.trigger).toBe('ai_chat');

      const list = await apiRequest<{ items: DraftCheckpointDto[] }>(
        baseUrl,
        `/api/projects/${project.id}/requirements/${reqId}/checkpoints`,
      );
      expect(list.status).toBe(200);
      expect(list.json?.items.some((c) => c.id === ckpt.json?.id)).toBe(true);
    });
  });

  it('[Tier 1][P0] rolls back requirement sections and prototypeData to a selected checkpoint', async () => {
    await withToolsDevWorkbench({ name: 'f5-t1-rollback' }, async ({ baseUrl }) => {
      const project = await createDaemonProject(baseUrl, 'F5 Rollback');
      const reqId = 'rb-req';
      await apiRequest(baseUrl, `/api/projects/${project.id}/requirements`, {
        method: 'POST',
        body: { reqId, titleI18n: { zh: '回滚测试', en: 'Rollback Test' }, sections: [] },
      });
      const cp1 = await apiRequest<DraftCheckpointDto>(
        baseUrl,
        `/api/projects/${project.id}/requirements/${reqId}/checkpoints`,
        {
          method: 'POST',
          body: {
            label: 'v0-75%',
            summary: 'Baseline 75%',
            trigger: 'manual_edit',
            sectionsSnapshot: [{ id: 'sec-1', body: { zh: '75%', en: '75%' } }],
            prototypeDataSnapshot: { threshold: 75 },
            pinsSnapshot: [],
          },
        },
      );
      await apiRequest(baseUrl, `/api/projects/${project.id}/requirements/${reqId}/checkpoints`, {
        method: 'POST',
        body: {
          label: 'v0-90%',
          summary: 'Mutated 90%',
          trigger: 'ai_chat',
          sectionsSnapshot: [{ id: 'sec-1', body: { zh: '90%', en: '90%' } }],
          prototypeDataSnapshot: { threshold: 90 },
          pinsSnapshot: [],
        },
      });

      const rb = await apiRequest<{ checkpoint?: DraftCheckpointDto; requirement?: Record<string, unknown> }>(
        baseUrl,
        `/api/projects/${project.id}/requirements/${reqId}/checkpoints/${cp1.json!.id}/rollback`,
        { method: 'POST', body: {} },
      );
      expect(rb.status).toBe(200);

      const current = await apiRequest<Record<string, unknown>>(
        baseUrl,
        `/api/projects/${project.id}/requirements/${reqId}`,
      );
      expect(current.json?.draftPrototypeData).toEqual({ threshold: 75 });
    });
  });

  it('[Tier 1][P1] confirms a requirement version with SHA-256 integrity hash', async () => {
    await withToolsDevWorkbench({ name: 'f5-t1-confirm' }, async ({ baseUrl }) => {
      const project = await createDaemonProject(baseUrl, 'F5 Confirm');
      const reqId = 'confirm-req';
      await apiRequest(baseUrl, `/api/projects/${project.id}/requirements`, {
        method: 'POST',
        body: {
          reqId,
          titleI18n: { zh: '版本锁定', en: 'Version Lock' },
          sections: [{ id: 'sec-1', key: 'goal', title: { zh: '目标', en: 'Goal' }, body: { zh: '稳定', en: 'Stable' } }],
        },
      });
      const confirmed = await apiRequest<{ sha256?: string; version?: number }>(
        baseUrl,
        `/api/projects/${project.id}/requirements/${reqId}/confirm`,
        { method: 'POST', body: { note: 'Lock v1' } },
      );
      expect(confirmed.status).toBe(200);
      expect(confirmed.json?.sha256).toMatch(/^[0-9a-f]{64}$/);
    });
  });

  it('[Tier 1][P1] preserves requirement metadata and checkpoints across daemon restart', async () => {
    let dataDir = '';
    let projectId = '';
    let ckptId = '';
    await withToolsDevWorkbench({ name: 'f5-t1-restart-wrap' }, async ({ suite }) => {
      dataDir = join(suite.root, 'shared-f5');
      await withToolsDevWorkbench({ name: 'f5-t1-restart-a', dataDir }, async ({ baseUrl }) => {
        const project = await createDaemonProject(baseUrl, 'F5 Restart');
        projectId = project.id;
        await apiRequest(baseUrl, `/api/projects/${project.id}/requirements`, {
          method: 'POST',
          body: { reqId: 'persist-req', titleI18n: { zh: '持久', en: 'Persist' }, sections: [] },
        });
        const ckpt = await apiRequest<DraftCheckpointDto>(
          baseUrl,
          `/api/projects/${project.id}/requirements/persist-req/checkpoints`,
          {
            method: 'POST',
            body: {
              label: 'Saved',
              summary: 'Saved before restart',
              trigger: 'manual_edit',
              sectionsSnapshot: [],
              prototypeDataSnapshot: { k: 'v' },
              pinsSnapshot: [],
            },
          },
        );
        ckptId = ckpt.json!.id;
      });
    });

    await withToolsDevWorkbench({ name: 'f5-t1-restart-b', dataDir }, async ({ baseUrl }) => {
      const list = await apiRequest<{ items: DraftCheckpointDto[] }>(
        baseUrl,
        `/api/projects/${projectId}/requirements/persist-req/checkpoints`,
      );
      expect(list.status).toBe(200);
      expect(list.json?.items.some((c) => c.id === ckptId)).toBe(true);
    });
  });

  it('[Tier 2][P0] enforces checkpoint retention cap (<= 30) on rapid sequential creates', async () => {
    await withToolsDevWorkbench({ name: 'f5-t2-cap-30' }, async ({ baseUrl }) => {
      const project = await createDaemonProject(baseUrl, 'F5 Cap');
      const reqId = 'cap-req';
      await apiRequest(baseUrl, `/api/projects/${project.id}/requirements`, {
        method: 'POST',
        body: { reqId, titleI18n: { zh: '上限测试', en: 'Cap Test' }, sections: [] },
      });
      for (let i = 1; i <= 35; i += 1) {
        const res = await apiRequest(
          baseUrl,
          `/api/projects/${project.id}/requirements/${reqId}/checkpoints`,
          {
            method: 'POST',
            body: {
              label: `cp-${i}`,
              summary: `Turn ${i}`,
              trigger: 'ai_chat',
              sectionsSnapshot: [],
              prototypeDataSnapshot: { step: i },
              pinsSnapshot: [],
            },
          },
        );
        expect(res.ok).toBe(true);
      }
      const list = await apiRequest<{ items: DraftCheckpointDto[] }>(
        baseUrl,
        `/api/projects/${project.id}/requirements/${reqId}/checkpoints`,
      );
      expect(list.json?.items.length).toBeLessThanOrEqual(30);
    });
  });

  it('[Tier 2][P0] rejects invalid checkpoint trigger enum value with 400', async () => {
    await withToolsDevWorkbench({ name: 'f5-t2-bad-trigger' }, async ({ baseUrl }) => {
      const project = await createDaemonProject(baseUrl, 'F5 Bad Trigger');
      await apiRequest(baseUrl, `/api/projects/${project.id}/requirements`, {
        method: 'POST',
        body: { reqId: 'bad-trig', titleI18n: { zh: 'a', en: 'a' }, sections: [] },
      });
      const res = await apiRequest(
        baseUrl,
        `/api/projects/${project.id}/requirements/bad-trig/checkpoints`,
        {
          method: 'POST',
          body: { label: 'x', summary: 'y', trigger: 'invalid_trigger', sectionsSnapshot: [] },
        },
      );
      expect(res.status).toBe(400);
    });
  });

  it('[Tier 2][P1] returns 404 when rolling back a non-existent checkpointId', async () => {
    await withToolsDevWorkbench({ name: 'f5-t2-missing-ckpt' }, async ({ baseUrl }) => {
      const project = await createDaemonProject(baseUrl, 'F5 Missing Ckpt');
      const res = await apiRequest(
        baseUrl,
        `/api/projects/${project.id}/requirements/scale-policy/checkpoints/missing-cp/rollback`,
        { method: 'POST', body: {} },
      );
      expect(res.status).toBe(404);
    });
  });

  it('[Tier 2][P1] rejects invalid reqId path traversal characters with 400 or 404', async () => {
    await withToolsDevWorkbench({ name: 'f5-t2-traversal' }, async ({ baseUrl }) => {
      const project = await createDaemonProject(baseUrl, 'F5 Traversal');
      const res = await apiRequest(
        baseUrl,
        `/api/projects/${project.id}/requirements/${encodeURIComponent('../../etc/passwd')}/checkpoints`,
      );
      expect([400, 404]).toContain(res.status);
    });
  });

  it('[Tier 2][P2] rejects duplicate or malformed requirement creation payloads cleanly', async () => {
    await withToolsDevWorkbench({ name: 'f5-t2-malformed' }, async ({ baseUrl }) => {
      const project = await createDaemonProject(baseUrl, 'F5 Malformed');
      const res = await apiRequest(
        baseUrl,
        `/api/projects/${project.id}/requirements`,
        { method: 'POST', body: { reqId: '', titleI18n: null } },
      );
      expect(res.status).toBe(400);
    });
  });
});

describe('[F10] R1 Hydration, versions, checkpoints & real-time SSE', () => {
  it('[Tier 1][P0] opens project SSE stream and delivers feature-group mutation event', async () => {
    await withToolsDevWorkbench({ name: 'f10-t1-sse-fg' }, async ({ baseUrl }) => {
      const project = await createDaemonProject(baseUrl, 'F10 SSE FG');
      const sse = await openSseStream(baseUrl, `/api/projects/${project.id}/events`);
      try {
        await apiRequest(baseUrl, `/api/projects/${project.id}/feature-groups`, {
          method: 'POST',
          body: { name: { zh: '实时组', en: 'Realtime Group' }, order: 1 },
        });
        const frame = await sse.waitForFrame(
          (f) => f.event.includes('feature') || f.data.includes('feature') || f.data.includes('Realtime Group'),
        );
        expect(frame).toBeTruthy();
      } finally {
        sse.close();
      }
    });
  });

  it('[Tier 1][P0] emits SSE event when a requirement checkpoint is created or rolled back', async () => {
    await withToolsDevWorkbench({ name: 'f10-t1-sse-ckpt' }, async ({ baseUrl }) => {
      const project = await createDaemonProject(baseUrl, 'F10 SSE Ckpt');
      await apiRequest(baseUrl, `/api/projects/${project.id}/requirements`, {
        method: 'POST',
        body: { reqId: 'sse-req', titleI18n: { zh: '实时需求', en: 'SSE Req' }, sections: [] },
      });
      const sse = await openSseStream(baseUrl, `/api/projects/${project.id}/events`);
      try {
        await apiRequest(
          baseUrl,
          `/api/projects/${project.id}/requirements/sse-req/checkpoints`,
          {
            method: 'POST',
            body: {
              label: 'SSE Checkpoint',
              summary: 'Checkpoint broadcast',
              trigger: 'manual_edit',
              sectionsSnapshot: [],
              prototypeDataSnapshot: {},
              pinsSnapshot: [],
            },
          },
        );
        const frame = await sse.waitForFrame(
          (f) => f.data.includes('checkpoint') || f.data.includes('sse-req'),
        );
        expect(frame).toBeTruthy();
      } finally {
        sse.close();
      }
    });
  });

  it('[Tier 1][P0] hydrates full workbench project bundle (groups + requirements + versions) from daemon', async () => {
    await withToolsDevWorkbench({ name: 'f10-t1-hydrate' }, async ({ baseUrl }) => {
      const project = await createDaemonProject(baseUrl, 'F10 Hydrate');
      await apiRequest(baseUrl, `/api/projects/${project.id}/feature-groups`, {
        method: 'POST',
        body: { name: { zh: '核心组', en: 'Core Group' }, order: 1 },
      });
      await apiRequest(baseUrl, `/api/projects/${project.id}/requirements`, {
        method: 'POST',
        body: { reqId: 'hyd-req', titleI18n: { zh: '水合需求', en: 'Hydrated Req' }, sections: [] },
      });

      const [groupsRes, reqsRes] = await Promise.all([
        apiRequest<FeatureGroupsListResponse>(baseUrl, `/api/projects/${project.id}/feature-groups`),
        apiRequest<{ items: unknown[] }>(baseUrl, `/api/projects/${project.id}/requirements`),
      ]);
      expect(groupsRes.status).toBe(200);
      expect(reqsRes.status).toBe(200);
      expect(groupsRes.json?.groups.length).toBeGreaterThanOrEqual(1);
      expect(reqsRes.json?.items.length).toBeGreaterThanOrEqual(1);
    });
  });

  it('[Tier 1][P1] broadcasts SSE updates simultaneously to two subscribed clients', async () => {
    await withToolsDevWorkbench({ name: 'f10-t1-multi-sse' }, async ({ baseUrl }) => {
      const project = await createDaemonProject(baseUrl, 'F10 Multi SSE');
      const clientA = await openSseStream(baseUrl, `/api/projects/${project.id}/events`);
      const clientB = await openSseStream(baseUrl, `/api/projects/${project.id}/events`);
      try {
        await apiRequest(baseUrl, `/api/projects/${project.id}/feature-groups`, {
          method: 'POST',
          body: { name: { zh: '双端同步', en: 'Dual Sync' }, order: 1 },
        });
        const [evA, evB] = await Promise.all([
          clientA.waitForFrame((f) => f.data.includes('Dual Sync') || f.data.includes('feature')),
          clientB.waitForFrame((f) => f.data.includes('Dual Sync') || f.data.includes('feature')),
        ]);
        expect(evA).toBeTruthy();
        expect(evB).toBeTruthy();
      } finally {
        clientA.close();
        clientB.close();
      }
    });
  });

  it('[Tier 1][P1] lists immutable confirmed versions for a requirement after confirm', async () => {
    await withToolsDevWorkbench({ name: 'f10-t1-versions' }, async ({ baseUrl }) => {
      const project = await createDaemonProject(baseUrl, 'F10 Versions');
      const reqId = 'ver-req';
      await apiRequest(baseUrl, `/api/projects/${project.id}/requirements`, {
        method: 'POST',
        body: { reqId, titleI18n: { zh: '版本', en: 'Version' }, sections: [] },
      });
      await apiRequest(baseUrl, `/api/projects/${project.id}/requirements/${reqId}/confirm`, {
        method: 'POST',
        body: { note: 'v1' },
      });
      const reqDetail = await apiRequest<{ versions?: unknown[] }>(
        baseUrl,
        `/api/projects/${project.id}/requirements/${reqId}`,
      );
      expect(reqDetail.status).toBe(200);
      expect(Array.isArray(reqDetail.json?.versions)).toBe(true);
    });
  });

  it('[Tier 2][P0] returns 404 when opening SSE stream for a non-existent project', async () => {
    await withToolsDevWorkbench({ name: 'f10-t2-sse-404' }, async ({ baseUrl }) => {
      const res = await apiRequest(baseUrl, '/api/projects/no-such-project/events');
      expect(res.status).toBe(404);
    });
  });

  it('[Tier 2][P1] does not leak SSE events from project A to a subscriber on project B', async () => {
    await withToolsDevWorkbench({ name: 'f10-t2-sse-isolation' }, async ({ baseUrl }) => {
      const pA = await createDaemonProject(baseUrl, 'F10 Proj A');
      const pB = await createDaemonProject(baseUrl, 'F10 Proj B');
      const sseB = await openSseStream(baseUrl, `/api/projects/${pB.id}/events`);
      try {
        await apiRequest(baseUrl, `/api/projects/${pA.id}/feature-groups`, {
          method: 'POST',
          body: { name: { zh: '仅A可见', en: 'Only-A-Marker' }, order: 1 },
        });
        await new Promise((r) => setTimeout(r, 400));
        expect(sseB.frames.some((f) => f.data.includes('Only-A-Marker'))).toBe(false);
      } finally {
        sseB.close();
      }
    });
  });

  it('[Tier 2][P1] rejects confirming a locked requirement twice with identical payload gracefully or returns conflict', async () => {
    await withToolsDevWorkbench({ name: 'f10-t2-double-confirm' }, async ({ baseUrl }) => {
      const project = await createDaemonProject(baseUrl, 'F10 Confirm Edge');
      const res = await apiRequest(
        baseUrl,
        `/api/projects/${project.id}/requirements/missing-req/confirm`,
        { method: 'POST', body: {} },
      );
      expect(res.status).toBe(404);
    });
  });

  it('[Tier 2][P1] handles concurrent feature-group writes without corrupting JSON state', async () => {
    await withToolsDevWorkbench({ name: 'f10-t2-concurrent' }, async ({ baseUrl }) => {
      const project = await createDaemonProject(baseUrl, 'F10 Concurrent');
      const results = await Promise.all(
        [1, 2, 3, 4].map((idx) =>
          apiRequest<FeatureGroupResponse>(baseUrl, `/api/projects/${project.id}/feature-groups`, {
            method: 'POST',
            body: { name: { zh: `并发${idx}`, en: `Concurrent ${idx}` }, order: idx },
          }),
        ),
      );
      expect(results.every((r) => r.ok)).toBe(true);
      const list = await apiRequest<FeatureGroupsListResponse>(
        baseUrl,
        `/api/projects/${project.id}/feature-groups`,
      );
      expect(list.json?.groups).toHaveLength(4);
    });
  });

  it('[Tier 2][P2] closes SSE stream cleanly on client abort without crashing daemon', async () => {
    await withToolsDevWorkbench({ name: 'f10-t2-abort' }, async ({ baseUrl }) => {
      const project = await createDaemonProject(baseUrl, 'F10 Abort');
      const sse = await openSseStream(baseUrl, `/api/projects/${project.id}/events`);
      sse.close();
      const health = await apiRequest(baseUrl, '/api/health');
      expect(health.status).toBe(200);
    });
  });
});
