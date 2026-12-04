import { describe, expect, it } from 'vitest';
import {
  API_ERROR_CODES,
  WORKBENCH_PROJECT_EVENTS,
  decodeRequirementMeta,
  encodeRequirementMeta,
  isDraftPrototypeData,
  isLocalizedTextDto,
  isRequirementFeishuDocMetaDto,
  isRequirementMeta,
  isWorkbenchRequirementSectionDto,
  renderWorkbenchSectionsToMarkdown,
  type RequirementMeta,
} from '../src/index.js';

describe('workbench contracts', () => {
  it('defines the exact workbench SSE project event names', () => {
    expect(WORKBENCH_PROJECT_EVENTS).toEqual([
      'requirements-changed',
      'feature-groups-changed',
      'checkpoint-changed',
      'pin-changed',
      'share-link-changed',
    ]);
  });

  it('registers workbench domain error codes in API_ERROR_CODES', () => {
    for (const code of [
      'FEATURE_GROUP_NOT_FOUND',
      'WORKBENCH_CHECKPOINT_NOT_FOUND',
      'WORKBENCH_PIN_NOT_FOUND',
      'SHARE_LINK_NOT_FOUND',
      'SHARE_LINK_EXPIRED',
    ] as const) {
      expect(API_ERROR_CODES).toContain(code);
    }
  });

  it('validates localized text, workbench sections, prototype data, and feishuDoc metadata', () => {
    expect(isLocalizedTextDto({ zh: '订单列表', en: 'Order List' })).toBe(true);
    expect(isLocalizedTextDto({ zh: '订单列表' })).toBe(false);

    const section = {
      id: 'sec-1',
      key: 'overview',
      title: { zh: '概述', en: 'Overview' },
      body: { zh: '支持分页查询。', en: 'Supports pagination.' },
      keywords: ['list', 'pagination'],
    };
    expect(isWorkbenchRequirementSectionDto(section)).toBe(true);
    expect(isWorkbenchRequirementSectionDto({ ...section, id: '' })).toBe(false);

    expect(isDraftPrototypeData({ screen_1: { filter: 'all', rows: 10 } })).toBe(true);
    expect(isDraftPrototypeData({ screen_1: 'invalid' })).toBe(false);

    expect(
      isRequirementFeishuDocMetaDto({
        token: 'doccn123',
        url: 'https://feishu.example.com/docx/doccn123',
        title: 'PRD',
        syncState: 'synced',
      }),
    ).toBe(true);
    expect(
      isRequirementFeishuDocMetaDto({
        token: 'doccn123',
        url: 'https://feishu.example.com/docx/doccn123',
        syncState: 'unknown',
      }),
    ).toBe(false);
  });

  it('keeps RequirementMeta backward-compatible while validating optional workbench fields', () => {
    const legacy: RequirementMeta = {
      schema: 1,
      id: 'orders',
      title: 'Orders',
      order: 1,
      createdAt: '2026-12-01T00:00:00.000Z',
    };
    expect(isRequirementMeta(legacy, 'orders')).toBe(true);
    expect(decodeRequirementMeta(encodeRequirementMeta(legacy), 'orders')).toEqual(legacy);

    const rich: RequirementMeta = {
      ...legacy,
      titleI18n: { zh: '订单管理', en: 'Orders' },
      groupId: 'grp-core',
      sections: [
        {
          id: 's1',
          key: 'rules',
          title: { zh: '业务规则', en: 'Rules' },
          body: { zh: '规则内容', en: 'Rule body' },
        },
      ],
      draftPrototypeData: { 'screen-orders': { pageSize: 20 } },
      feishuDoc: {
        token: 'doxcnABC',
        url: 'https://feishu.example.com/docx/doxcnABC',
        syncState: 'synced',
      },
    };
    expect(isRequirementMeta(rich, 'orders')).toBe(true);
    expect(decodeRequirementMeta(encodeRequirementMeta(rich), 'orders')).toEqual(rich);

    expect(isRequirementMeta({ ...rich, titleI18n: { zh: 123, en: 'x' } }, 'orders')).toBe(false);
    expect(isRequirementMeta({ ...rich, sections: [{ bad: true }] }, 'orders')).toBe(false);
    expect(isRequirementMeta({ ...rich, feishuDoc: { token: '', url: 'x' } }, 'orders')).toBe(false);
  });

  it('renders workbench sections to normalized Markdown', () => {
    const md = renderWorkbenchSectionsToMarkdown('Order Approval', [
      {
        id: 's1',
        key: 'goal',
        title: { zh: '目标', en: 'Goal' },
        body: { zh: '实现在线审批。', en: 'Enable online approval.' },
      },
    ]);
    expect(md).toBe('# Order Approval\n\n## 目标\n实现在线审批。\n');
  });
});
