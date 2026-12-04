// H3 — the pure parts of the template-page service: preview URLs, listing
// shape, and which touched pages a finished run attributes to its template.

import { describe, expect, it } from 'vitest';
import { summarizeDesignTemplateStructure, type DesignTemplatePage } from '@open-design/contracts';

import {
  designTemplatePreviewUrl,
  listDesignTemplatePages,
  planDesignTemplateBasedOn,
  designTemplatePromptContext,
} from '../../src/services/design-templates/index.js';

const template: DesignTemplatePage = {
  id: 'app-create', displayName: '创建命名空间', page: 'preview/app-create.html', kind: 'form', tags: [], source: 'inferred',
};
const templateHtml = '<html><body><header data-od-id="topbar"></header><main data-od-id="main"><form data-od-id="create-form"></form><footer data-od-id="form-footer"></footer></main></body></html>';
const context = { designSystemId: 'user:dce6', template, structure: summarizeDesignTemplateStructure(templateHtml) };
const now = () => new Date('2026-11-02T08:00:00.000Z');

describe('design template service', () => {
  it('builds the bare daemon preview URL per path segment', () => {
    expect(designTemplatePreviewUrl('user:dce6', 'preview/app-create.html')).toBe('/api/design-systems/user%3Adce6/static/preview/app-create.html');
  });

  it('lists templates with preview URLs and passes a missing package through as null', async () => {
    const listing = await listDesignTemplatePages({ listTemplatePages: async () => [template] }, 'user:dce6');
    expect(listing).toEqual({ designSystemId: 'user:dce6', templates: [{ ...template, previewUrl: '/api/design-systems/user%3Adce6/static/preview/app-create.html' }] });
    expect(await listDesignTemplatePages({ listTemplatePages: async () => null }, 'user:gone')).toBeNull();
  });

  it('turns a read template into its skeleton, never its html', () => {
    const resolved = designTemplatePromptContext('user:dce6', { template, html: templateHtml });
    expect(resolved.structure.regionIds).toEqual(['topbar', 'main', 'create-form', 'form-footer']);
    expect(JSON.stringify(resolved)).not.toContain('<html>');
  });

  it('attributes marked pages only when any page carries a marker', () => {
    const plan = planDesignTemplateBasedOn({
      context,
      runId: 'run-1',
      now,
      files: [
        { relPath: 'create.html', html: '<body data-od-template-page="app-create"><header data-od-id="topbar"></header><main data-od-id="main"></main></body>' },
        { relPath: 'other.html', html: '<body data-od-template-page="app-detail"></body>' },
        { relPath: 'notes.html', html: '<body></body>' },
      ],
    });
    expect(plan.map((entry) => entry.relPath)).toEqual(['create.html']);
    expect(plan[0]!.basedOn).toEqual({
      version: 1, designSystemId: 'user:dce6', templateId: 'app-create', templatePage: 'preview/app-create.html', displayName: '创建命名空间', at: '2026-11-02T08:00:00.000Z', runId: 'run-1',
    });
    expect(plan[0]!.missingRegions).toEqual(['create-form', 'form-footer']);
  });

  it('attributes every touched page when none carries a marker', () => {
    const plan = planDesignTemplateBasedOn({
      context,
      now,
      files: [{ relPath: 'a.html', html: '<body></body>' }, { relPath: 'b.html', html: '<body></body>' }],
    });
    expect(plan.map((entry) => entry.relPath)).toEqual(['a.html', 'b.html']);
    expect(plan[0]!.basedOn.runId).toBeUndefined();
  });
});
