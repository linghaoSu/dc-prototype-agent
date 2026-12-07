// @vitest-environment node
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type {
  DraftCheckpointResponse,
  DraftCheckpointRollbackResponse,
  DraftCheckpointsListResponse,
  FeatureGroupResponse,
  FeatureGroupsListResponse,
  RequirementsConfirmResponse,
  RequirementsListResponse,
  RequirementsStatusResponse,
  RequirementsVersionResponse,
  WorkbenchRequirementSectionDto,
} from '@open-design/contracts';
import {
  apiRequest,
  createDaemonProject,
  createDaemonRequirement,
  openSseStream,
  withToolsDevWorkbench,
} from '@/vitest/workbench-api';

const thresholdSection = (percentage: number): WorkbenchRequirementSectionDto => ({
  id: 'sec-goal', key: 'goal', title: { zh: '目标', en: 'Goal' },
  body: { zh: `${percentage}%`, en: `${percentage}%` },
});

it('keeps Workbench AI conversations stable for one requirement and separate across requirements', async () => {
  await withToolsDevWorkbench({ name: 'workbench-conversation-scope' }, async ({ baseUrl }) => {
    const project = await createDaemonProject(baseUrl, 'Conversation scope');
    for (const id of ['ordering', 'shipping']) {
      await createDaemonRequirement(baseUrl, project.id, { id, title: 'Identical user-facing title' });
    }
    const conversation = (id: string, method: 'GET' | 'POST' = 'GET') => apiRequest<{ conversationId: string | null }>(
      baseUrl, `/api/projects/${project.id}/requirements/${id}/assistant-conversation`, { method },
    );
    expect((await conversation('ordering')).json).toEqual({ conversationId: null });
    const first = await conversation('ordering', 'POST');
    expect(first.status).toBe(200);
    expect(first.json?.conversationId).toBeTruthy();
    expect((await conversation('ordering', 'POST')).json).toEqual(first.json);
    expect((await conversation('ordering')).json).toEqual(first.json);
    const second = await conversation('shipping', 'POST');
    expect(second.status).toBe(200);
    expect(second.json?.conversationId).toBeTruthy();
    expect(second.json?.conversationId).not.toBe(first.json?.conversationId);
    expect((await conversation('missing', 'POST')).status).toBe(404);
  });
});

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
      await createDaemonRequirement(baseUrl, project.id, {
        id: reqId,
        title: '扩缩容策略',
        groupId: 'grp-core',
        titleI18n: { zh: '扩缩容策略', en: 'Autoscaling Policy' },
        sections: [thresholdSection(75)],
        draftPrototypeData: { overview: { threshold: 75 } },
      });

      const fetched = await apiRequest<RequirementsStatusResponse>(
        baseUrl,
        `/api/projects/${project.id}/requirements/${reqId}`,
      );
      expect(fetched.status).toBe(200);
      expect(fetched.json?.groupId).toBe('grp-core');
      expect(fetched.json?.titleI18n).toEqual({ zh: '扩缩容策略', en: 'Autoscaling Policy' });
      expect(fetched.json?.draftSections).toEqual([thresholdSection(75)]);
      expect(fetched.json?.draftPrototypeData).toEqual({ overview: { threshold: 75 } });
    });
  });

  it('[Tier 1][P0] records draft checkpoints and lists the newest first', async () => {
    await withToolsDevWorkbench({ name: 'f5-t1-ckpt-create' }, async ({ baseUrl }) => {
      const project = await createDaemonProject(baseUrl, 'F5 Ckpt Create');
      const reqId = 'ckpt-req';
      await createDaemonRequirement(baseUrl, project.id, { id: reqId, title: '检查点需求' });
      const ckpt = await apiRequest<DraftCheckpointResponse>(
        baseUrl,
        `/api/projects/${project.id}/requirements/${reqId}/checkpoints`,
        {
          method: 'POST',
          body: {
            label: 'AI Edit #1',
            summary: 'Updated GPU threshold to 80%',
            trigger: 'ai_chat',
            sectionsSnapshot: [thresholdSection(80)],
            prototypeDataSnapshot: { overview: { threshold: 80 } },
            pinsSnapshot: [],
          },
        },
      );
      expect(ckpt.status).toBe(201);
      expect(ckpt.json?.checkpoint.trigger).toBe('ai_chat');
      const second = await apiRequest<DraftCheckpointResponse>(
        baseUrl, `/api/projects/${project.id}/requirements/${reqId}/checkpoints`,
        { method: 'POST', body: { label: 'AI Edit #2', trigger: 'ai_chat', sectionsSnapshot: [thresholdSection(90)] } },
      );
      expect(second.status).toBe(201);

      const list = await apiRequest<DraftCheckpointsListResponse>(
        baseUrl,
        `/api/projects/${project.id}/requirements/${reqId}/checkpoints`,
      );
      expect(list.status).toBe(200);
      expect(list.json?.checkpoints.map((checkpoint) => checkpoint.id)).toEqual([second.json?.checkpoint.id, ckpt.json?.checkpoint.id]);
    });
  });

  it('[Tier 1][P0] rolls back requirement sections and prototypeData to a selected checkpoint', async () => {
    await withToolsDevWorkbench({ name: 'f5-t1-rollback' }, async ({ baseUrl }) => {
      const project = await createDaemonProject(baseUrl, 'F5 Rollback');
      const reqId = 'rb-req';
      await createDaemonRequirement(baseUrl, project.id, {
        id: reqId, title: '回滚测试', sections: [thresholdSection(75)], draftPrototypeData: { overview: { threshold: 75 } },
      });
      const cp1 = await apiRequest<DraftCheckpointResponse>(
        baseUrl,
        `/api/projects/${project.id}/requirements/${reqId}/checkpoints`,
        {
          method: 'POST',
          body: {
            label: 'v0-75%',
            summary: 'Baseline 75%',
            trigger: 'manual_edit',
            sectionsSnapshot: [thresholdSection(75)],
            prototypeDataSnapshot: { overview: { threshold: 75 } },
            pinsSnapshot: [],
          },
        },
      );
      expect(cp1.status).toBe(201);
      const changed = await apiRequest<RequirementsStatusResponse>(baseUrl, `/api/projects/${project.id}/requirements/${reqId}/draft`, {
        method: 'PUT',
        body: { sections: [thresholdSection(90)], draftPrototypeData: { overview: { threshold: 90 } } },
      });
      expect(changed.status).toBe(200);

      const rb = await apiRequest<DraftCheckpointRollbackResponse>(
        baseUrl,
        `/api/projects/${project.id}/requirements/${reqId}/checkpoints/${cp1.json!.checkpoint.id}/rollback`,
        { method: 'POST', body: { expectedContentSha256: changed.json?.contentSha256 } },
      );
      expect(rb.status).toBe(200);

      const current = await apiRequest<RequirementsStatusResponse>(
        baseUrl,
        `/api/projects/${project.id}/requirements/${reqId}`,
      );
      expect(current.json?.draftPrototypeData).toEqual({ overview: { threshold: 75 } });
      expect(current.json?.draftSections).toEqual([thresholdSection(75)]);
    });
  });

  it('[Tier 1][P1] confirms a requirement version with SHA-256 integrity hash', async () => {
    await withToolsDevWorkbench({ name: 'f5-t1-confirm' }, async ({ baseUrl }) => {
      const project = await createDaemonProject(baseUrl, 'F5 Confirm');
      const reqId = 'confirm-req';
      await createDaemonRequirement(baseUrl, project.id, { id: reqId, title: '版本锁定', sections: [thresholdSection(75)] });
      const before = await apiRequest<RequirementsStatusResponse>(baseUrl, `/api/projects/${project.id}/requirements/${reqId}`);
      const expectedSha = before.json?.contentSha256;
      expect(expectedSha).toMatch(/^[0-9a-f]{64}$/u);
      const confirmed = await apiRequest<RequirementsConfirmResponse>(
        baseUrl,
        `/api/projects/${project.id}/requirements/${reqId}/confirm`,
        { method: 'POST', body: { mode: 'direct', expectedContentSha256: expectedSha, note: 'Lock v1' } },
      );
      expect(confirmed.status).toBe(200);
      expect(confirmed.json?.outcome).toBe('confirmed');
      expect(confirmed.json?.status.versions[0]?.contentSha256).toBe(expectedSha);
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
        await createDaemonRequirement(baseUrl, project.id, { id: 'persist-req', title: '持久' });
        const ckpt = await apiRequest<DraftCheckpointResponse>(
          baseUrl,
          `/api/projects/${project.id}/requirements/persist-req/checkpoints`,
          {
            method: 'POST',
            body: {
              label: 'Saved',
              summary: 'Saved before restart',
              trigger: 'manual_edit',
              sectionsSnapshot: [],
              prototypeDataSnapshot: { overview: { k: 'v' } },
              pinsSnapshot: [],
            },
          },
        );
        expect(ckpt.status).toBe(201);
        ckptId = ckpt.json!.checkpoint.id;
      });
    });

    await withToolsDevWorkbench({ name: 'f5-t1-restart-b', dataDir }, async ({ baseUrl }) => {
      const list = await apiRequest<DraftCheckpointsListResponse>(
        baseUrl,
        `/api/projects/${projectId}/requirements/persist-req/checkpoints`,
      );
      expect(list.status).toBe(200);
      expect(list.json?.checkpoints.some((c) => c.id === ckptId)).toBe(true);
    });
  });

  it('[Tier 2][P0] enforces checkpoint retention cap (<= 30) on rapid sequential creates', async () => {
    await withToolsDevWorkbench({ name: 'f5-t2-cap-30' }, async ({ baseUrl }) => {
      const project = await createDaemonProject(baseUrl, 'F5 Cap');
      const reqId = 'cap-req';
      await createDaemonRequirement(baseUrl, project.id, { id: reqId, title: '上限测试' });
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
              prototypeDataSnapshot: { overview: { step: i } },
              pinsSnapshot: [],
            },
          },
        );
        expect(res.ok).toBe(true);
      }
      const list = await apiRequest<DraftCheckpointsListResponse>(
        baseUrl,
        `/api/projects/${project.id}/requirements/${reqId}/checkpoints`,
      );
      expect(list.json?.checkpoints).toHaveLength(30);
      expect(list.json?.checkpoints.map((checkpoint) => checkpoint.label)).not.toContain('cp-1');
    });
  });

  it('[Tier 2][P0] rejects invalid checkpoint trigger enum value with 400', async () => {
    await withToolsDevWorkbench({ name: 'f5-t2-bad-trigger' }, async ({ baseUrl }) => {
      const project = await createDaemonProject(baseUrl, 'F5 Bad Trigger');
      await createDaemonRequirement(baseUrl, project.id, { id: 'bad-trig', title: '检查点参数验证' });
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
      const path = `/api/projects/${project.id}/requirements/sse-req`;
      await createDaemonRequirement(baseUrl, project.id, { id: 'sse-req', title: '实时需求', sections: [thresholdSection(75)] });
      const sse = await openSseStream(baseUrl, `/api/projects/${project.id}/events`);
      try {
        const created = await apiRequest<DraftCheckpointResponse>(
          baseUrl, `${path}/checkpoints`,
          {
            method: 'POST',
            body: {
              label: 'SSE Checkpoint',
              summary: 'Checkpoint broadcast',
              trigger: 'manual_edit',
              sectionsSnapshot: [thresholdSection(75)],
              prototypeDataSnapshot: {},
              pinsSnapshot: [],
            },
          },
        );
        expect(created.status).toBe(201);
        const id = created.json!.checkpoint.id;
        await sse.waitForFrame((frame) => frame.event === 'checkpoint-changed' && frame.json?.checkpointId === id && frame.json.action === 'created');
        const rolledBack = await apiRequest<DraftCheckpointRollbackResponse>(baseUrl, `${path}/checkpoints/${id}/rollback`, {
          method: 'POST', body: {},
        });
        expect(rolledBack.status).toBe(200);
        await sse.waitForFrame((frame) => frame.event === 'checkpoint-changed'
          && frame.json?.checkpointId === rolledBack.json?.rollbackCheckpoint?.id && frame.json?.action === 'rolled_back');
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
      await createDaemonRequirement(baseUrl, project.id, { id: 'hyd-req', title: '需求载入', sections: [thresholdSection(75)] });
      const path = `/api/projects/${project.id}/requirements/hyd-req`;
      const before = await apiRequest<RequirementsStatusResponse>(baseUrl, path);
      const confirmed = await apiRequest<RequirementsConfirmResponse>(baseUrl, `${path}/confirm`, {
        method: 'POST', body: { mode: 'direct', expectedContentSha256: before.json?.contentSha256 },
      });
      expect(confirmed.status).toBe(200);

      const [groupsRes, reqsRes] = await Promise.all([
        apiRequest<FeatureGroupsListResponse>(baseUrl, `/api/projects/${project.id}/feature-groups`),
        apiRequest<RequirementsListResponse>(baseUrl, `/api/projects/${project.id}/requirements`),
      ]);
      expect(groupsRes.status).toBe(200);
      expect(reqsRes.status).toBe(200);
      expect(groupsRes.json?.groups.length).toBeGreaterThanOrEqual(1);
      expect(reqsRes.json?.requirements).toEqual(expect.arrayContaining([
        expect.objectContaining({ id: 'hyd-req', current: confirmed.json?.version }),
      ]));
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
      const path = `/api/projects/${project.id}/requirements/ver-req`;
      await createDaemonRequirement(baseUrl, project.id, { id: 'ver-req', title: '版本', sections: [thresholdSection(75)] });
      const before = await apiRequest<RequirementsStatusResponse>(baseUrl, path);
      const confirmed = await apiRequest<RequirementsConfirmResponse>(baseUrl, `${path}/confirm`, {
        method: 'POST', body: { mode: 'direct', expectedContentSha256: before.json?.contentSha256, note: 'v1' },
      });
      expect(confirmed.status).toBe(200);
      const modified = await apiRequest(baseUrl, `${path}/draft`, { method: 'PUT', body: { sections: [thresholdSection(90)] } });
      expect(modified.status).toBe(200);
      const reqDetail = await apiRequest<RequirementsStatusResponse>(baseUrl, path);
      expect(reqDetail.status).toBe(200);
      expect(reqDetail.json?.versions.map((version) => version.version)).toEqual([confirmed.json?.version]);
      const snapshot = await apiRequest<RequirementsVersionResponse>(baseUrl, `${path}/versions/${confirmed.json?.version}`);
      expect(snapshot.status).toBe(200);
      expect(snapshot.json?.content).toContain('75%');
      expect(snapshot.json?.content).not.toContain('90%');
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
        const createdA = await apiRequest(baseUrl, `/api/projects/${pA.id}/feature-groups`, {
          method: 'POST',
          body: { name: { zh: '仅A可见', en: 'Only-A-Marker' }, order: 1 },
        });
        expect(createdA.status).toBe(201);
        const createdB = await apiRequest(baseUrl, `/api/projects/${pB.id}/feature-groups`, {
          method: 'POST',
          body: { name: { zh: '仅B可见', en: 'Only-B-Marker' }, order: 1 },
        });
        expect(createdB.status).toBe(201);
        await sseB.waitForFrame((frame) => frame.event === 'feature-groups-changed' && frame.json?.projectId === pB.id);
        expect(sseB.frames.some((frame) => frame.json?.projectId === pA.id)).toBe(false);
      } finally {
        sseB.close();
      }
    });
  });

  it('[Tier 2][P1] rejects confirming identical text a second time', async () => {
    await withToolsDevWorkbench({ name: 'f10-t2-double-confirm' }, async ({ baseUrl }) => {
      const project = await createDaemonProject(baseUrl, 'F10 Confirm Edge');
      const path = `/api/projects/${project.id}/requirements/confirm-edge`;
      await createDaemonRequirement(baseUrl, project.id, { id: 'confirm-edge', title: '重复确认', sections: [thresholdSection(75)] });
      const before = await apiRequest<RequirementsStatusResponse>(baseUrl, path);
      const request = { method: 'POST', body: { mode: 'direct', expectedContentSha256: before.json?.contentSha256 } };
      const first = await apiRequest(baseUrl, `${path}/confirm`, request);
      expect(first.status).toBe(200);
      const second = await apiRequest<{ error: { code: string } }>(baseUrl, `${path}/confirm`, request);
      expect(second.status).toBe(409);
      expect(second.json?.error.code).toBe('REQ_DOC_ALREADY_CONFIRMED');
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
