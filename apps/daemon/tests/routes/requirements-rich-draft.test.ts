import type http from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  REQUIREMENTS_LIMITS,
  requirementsContentSha,
  type RequirementSummary,
  type RequirementsConfirmResponse,
  type RequirementsListResponse,
  type RequirementsStatusResponse,
} from '@open-design/contracts';

import { startServer } from '../../src/server.js';

describe('requirements rich draft & metadata routes', () => {
  let server: http.Server;
  let baseUrl: string;

  beforeAll(async () => {
    const started = (await startServer({ port: 0, returnServer: true })) as { url: string; server: http.Server };
    baseUrl = started.url;
    server = started.server;
  });

  afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

  const json = async (resp: Response) => ({ status: resp.status, body: (await resp.json().catch(() => null)) as any });
  const req = (method: string, route: string, body?: unknown) =>
    fetch(`${baseUrl}${route}`, {
      method,
      headers: body !== undefined ? { 'content-type': 'application/json' } : {},
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    }).then(json);

  it('rejects an oversized rich draft without creating a requirement record', async () => {
    const id = `req-oversized-${Date.now()}`;
    const path = `/api/projects/${id}/requirements`;
    expect((await req('POST', '/api/projects', { id, name: 'Draft size test' })).status).toBe(200);
    const created = await req('POST', path, {
      id: 'oversized',
      title: 'Oversized approval',
      sections: [{
        id: 'scope',
        key: 'scope',
        title: { zh: '范围', en: 'Scope' },
        body: { zh: 'x'.repeat(REQUIREMENTS_LIMITS.maxBytes), en: '' },
      }],
    });
    expect(created.status).toBe(413);
    expect((await req('GET', `${path}/oversized`)).status).toBe(404);
  });

  it('persists rich metadata, draftSections, draftPrototypeData, feishuDoc, and enforces SHA-256 concurrency', async () => {
    const id = `req-rich-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    expect((await req('POST', '/api/projects', { id, name: 'Rich Draft Project' })).status).toBe(200);

    const sectionsV1 = [
      {
        id: 'sec-goal',
        key: 'goal',
        title: { zh: '业务目标', en: 'Business Goal' },
        body: { zh: '支持在线提交审批。', en: 'Support online approval submission.' },
        keywords: ['approval'],
      },
    ];

    // 1. Create with rich metadata & auto-synthesized markdown draft
    const created = await req('POST', `/api/projects/${id}/requirements`, {
      id: 'approval',
      title: 'Approval Flow',
      titleI18n: { zh: '审批流程', en: 'Approval Flow' },
      groupId: 'grp-core',
      sections: sectionsV1,
      draftPrototypeData: { 'screen-1': { status: 'draft' } },
      feishuDoc: {
        token: 'doccn_init',
        url: 'https://feishu.example.com/docx/doccn_init',
        title: 'Approval PRD',
        syncState: 'synced',
      },
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const createdSummary = created.body as RequirementSummary;
    expect(createdSummary.titleI18n).toEqual({ zh: '审批流程', en: 'Approval Flow' });
    expect(createdSummary.groupId).toBe('grp-core');
    expect(createdSummary.draftSections).toEqual(sectionsV1);
    expect(createdSummary.draftPrototypeData).toEqual({ 'screen-1': { status: 'draft' } });
    expect(createdSummary.contentSha256).toMatch(/^[0-9a-f]{64}$/);

    // 2. GET status preserves existing `sections: RequirementsSection[]` alongside `draftSections`
    const status1 = (await req('GET', `/api/projects/${id}/requirements/approval`)).body as RequirementsStatusResponse;
    expect(status1.status).toBe('draft');
    expect(status1.contentSha256).toBe(createdSummary.contentSha256);
    expect(status1.draftContent).toContain('支持在线提交审批。');
    expect(requirementsContentSha(status1.draftContent!)).toBe(status1.contentSha256);
    expect(createdSummary).not.toHaveProperty('draftContent');
    expect(status1.sections).toEqual([
      expect.objectContaining({ id: 'intro', title: '' }),
      expect.objectContaining({ title: '业务目标', sha: expect.stringMatching(/^[0-9a-f]{64}$/) }),
    ]);
    expect(status1.draftSections).toEqual(sectionsV1);

    // 3. PUT .../draft enforces expectedContentSha256 and returns updated SHA + status
    const staleSave = await req('PUT', `/api/projects/${id}/requirements/approval/draft`, {
      content: '# Changed',
      expectedContentSha256: '0'.repeat(64),
    });
    expect(staleSave.status).toBe(409);
    expect(staleSave.body.error.code).toBe('REQ_DOC_CHANGED');

    const sectionsV2 = [
      ...sectionsV1,
      {
        id: 'sec-rules',
        key: 'rules',
        title: { zh: '审批规则', en: 'Rules' },
        body: { zh: '金额超 5000 需二级审批。', en: 'Above 5000 requires level-2.' },
      },
    ];
    const saved = await req('PUT', `/api/projects/${id}/requirements/approval/draft`, {
      expectedContentSha256: status1.contentSha256,
      sections: sectionsV2,
      draftPrototypeData: { 'screen-1': { status: 'ready', limit: 5000 } },
      feishuDoc: {
        token: 'doccn_init',
        url: 'https://feishu.example.com/docx/doccn_init',
        syncState: 'drifted',
      },
    });
    expect(saved.status, JSON.stringify(saved.body)).toBe(200);
    const savedStatus = saved.body as RequirementsStatusResponse;
    expect(savedStatus.contentSha256).not.toBe(status1.contentSha256);
    expect(savedStatus.draftSections).toEqual(sectionsV2);
    expect(savedStatus.draftPrototypeData).toEqual({ 'screen-1': { status: 'ready', limit: 5000 } });
    expect(savedStatus.feishuDoc?.syncState).toBe('drifted');

    // 4. Confirm using the authoritative SHA returned by PUT .../draft
    const confirmed = await req('POST', `/api/projects/${id}/requirements/approval/confirm`, {
      mode: 'direct',
      expectedContentSha256: savedStatus.contentSha256,
    });
    expect(confirmed.status, JSON.stringify(confirmed.body)).toBe(200);
    expect((confirmed.body as RequirementsConfirmResponse).version).toBe(1);

    // 5. PATCH .../requirements/:reqId updates rich metadata & draft and checks SHA
    const updatedMd = '# 审批流程\n\n## 业务目标\n更新后目标。\n';
    const patched = await req('PATCH', `/api/projects/${id}/requirements/approval`, {
      expectedContentSha256: savedStatus.contentSha256,
      titleI18n: { zh: '审批流程 v2', en: 'Approval Flow v2' },
      groupId: null,
      content: updatedMd,
    });
    expect(patched.status).toBe(200);
    expect((patched.body as RequirementSummary).contentSha256).toBe(requirementsContentSha(updatedMd));
    expect((patched.body as RequirementSummary).titleI18n).toEqual({ zh: '审批流程 v2', en: 'Approval Flow v2' });

    // 6. POST .../draft preserves backward-compatible `fromVersion` restore AND attaches meta fields
    const restored = await req('POST', `/api/projects/${id}/requirements/approval/draft`, {
      fromVersion: 1,
      expectedContentSha256: (patched.body as RequirementSummary).contentSha256,
    });
    expect(restored.status).toBe(200);
    expect((restored.body as RequirementsStatusResponse).status).toBe('confirmed');
    expect((restored.body as RequirementsStatusResponse).titleI18n).toEqual({ zh: '审批流程 v2', en: 'Approval Flow v2' });

    // 7. POST .../draft without fromVersion also supports rich save
    const postRichSave = await req('POST', `/api/projects/${id}/requirements/approval/draft`, {
      content: '# 审批流程\n\n## 新增\n通过 POST 保存。\n',
      expectedContentSha256: (restored.body as RequirementsStatusResponse).contentSha256,
    });
    expect(postRichSave.status).toBe(200);
    expect((postRichSave.body as RequirementsStatusResponse).status).toBe('draft');

    // 8. Requirement `main` supports rich metadata via PUT .../main/draft and appears in list
    const mainDraft = await req('PUT', `/api/projects/${id}/requirements/main/draft`, {
      titleI18n: { zh: '主需求', en: 'Main Requirement' },
      content: '# 主需求\n\n## 范围\n主文档内容。\n',
    });
    expect(mainDraft.status).toBe(200);
    expect((mainDraft.body as RequirementsStatusResponse).titleI18n).toEqual({ zh: '主需求', en: 'Main Requirement' });

    const list = (await req('GET', `/api/projects/${id}/requirements`)).body as RequirementsListResponse;
    expect(list.requirements.map((r) => r.id)).toEqual(expect.arrayContaining(['approval', 'main']));
  });
});
