import { describe, expect, it } from 'vitest';
import type { ArtifactManifest, DesignConformanceIssue, ProjectFile } from '@open-design/contracts';

import {
  cachedConformanceSummary,
  conformanceBadgeState,
  conformanceRecordForFiles,
  conformanceRevealTarget,
  describeConformanceIssue,
  groupConformanceIssues,
} from '../../src/runtime/design-conformance';
import { zhCN } from '../../src/i18n/locales/zh-CN';
import type { Dict } from '../../src/i18n/types';

const t = (key: keyof Dict, vars?: Record<string, string | number>): string =>
  (zhCN[key] as string).replace(/\{(\w+)\}/g, (_, name: string) => String(vars?.[name] ?? `{${name}}`));

const issue = (over: Partial<DesignConformanceIssue>): DesignConformanceIssue => ({
  id: 'i1',
  kind: 'token.color',
  detail: 'literal',
  severity: 'error',
  actual: '#3A7BD5',
  message: 'en fallback',
  location: { kind: 'rule', selector: '.link', property: 'color', elements: [{ tag: 'a', selector: '[data-od-id="x"]', odId: 'x' }], elementCount: 2 },
  ...over,
});

const summary = (issueCount: number, errors = issueCount) => ({
  ok: errors === 0,
  issueCount,
  bySeverity: { error: errors, warning: issueCount - errors, info: 0 },
  byKind: {},
  coverage: { declarations: { checked: 10, tokenized: 8, ratio: 0.8 }, components: { recognized: 2, unknown: 0, byLib: {}, byComponent: {} } },
});

describe('conformanceBadgeState', () => {
  it('hides without a summary, ticks when clean, counts otherwise', () => {
    expect(conformanceBadgeState(null)).toEqual({ kind: 'hidden' });
    expect(conformanceBadgeState(summary(0))).toEqual({ kind: 'ok' });
    expect(conformanceBadgeState(summary(3, 1))).toEqual({ kind: 'issues', count: 3, errors: 1 });
  });
});

describe('cachedConformanceSummary', () => {
  const manifest = (metadata: Record<string, unknown>): ArtifactManifest =>
    ({ version: 1, kind: 'html', title: 't', entry: 'a.html', renderer: 'html', exports: [], metadata } as unknown as ArtifactManifest);

  const cached = { version: 1, designSystemId: 'default', designSystemDigest: 'd'.repeat(64), sourceSha256: 'a'.repeat(64), fileSize: 1024, fileMtime: 1710000000, checkedAt: 'now', summary: summary(2) };

  it('accepts the daemon cache shape and rejects anything else', () => {
    expect(cachedConformanceSummary(manifest({ designConformance: cached }))).toEqual(cached);
    expect(cachedConformanceSummary(manifest({}))).toBeNull();
    expect(cachedConformanceSummary(manifest({ designConformance: { version: 2 } }))).toBeNull();
    expect(cachedConformanceSummary(manifest({ designConformance: 'nope' }))).toBeNull();
    // An older sidecar without the file facts cannot be trusted either.
    const { fileSize: _s, fileMtime: _m, ...legacy } = cached;
    expect(cachedConformanceSummary(manifest({ designConformance: legacy }))).toBeNull();
    expect(cachedConformanceSummary(undefined)).toBeNull();
  });

  it('ignores a cache that no longer describes the file or the current design system', () => {
    const m = manifest({ designConformance: cached });
    expect(cachedConformanceSummary(m, { size: 1024, mtime: 1710000000 }, 'default')).toEqual(cached);
    expect(cachedConformanceSummary(m, { size: 2048, mtime: 1710000000 })).toBeNull();
    expect(cachedConformanceSummary(m, { size: 1024, mtime: 1710000999 })).toBeNull();
    expect(cachedConformanceSummary(m, { size: 1024, mtime: 1710000000 }, 'other-brand')).toBeNull();
  });
});

describe('describeConformanceIssue — designer wording, no selectors', () => {
  it('colour literal with the closest token', () => {
    const text = describeConformanceIssue(issue({ suggestion: { token: '--accent', value: '#226bdb', distance: 18 } }), t);
    expect(text).toEqual({ title: '颜色 #3A7BD5 不在设计系统里', hint: '最接近 accent #226bdb' });
    expect(`${text.title}${text.hint}`).not.toContain('.link');
  });

  it('spacing / radius / font size / family', () => {
    expect(describeConformanceIssue(issue({ kind: 'token.spacing', actual: '14px', suggestion: { token: '--space-3', value: '12px' } }), t).title).toBe('间距 14px 不是设计系统的间距档位');
    expect(describeConformanceIssue(issue({ kind: 'token.radius', actual: '6px' }), t)).toEqual({ title: '圆角 6px 不是设计系统的圆角档位' });
    expect(describeConformanceIssue(issue({ kind: 'token.typography', actual: '15px' }), t).title).toBe('字号 15px 不在设计系统的字号阶梯里');
    expect(describeConformanceIssue(issue({ kind: 'token.typography', detail: 'family', actual: 'inter', suggestion: { token: '--font-body' } }), t)).toEqual({ title: '字体「inter」不是设计系统的字体', hint: '建议使用 font body' });
  });

  it('contract issues and overrides', () => {
    expect(describeConformanceIssue(issue({ kind: 'contract.root-missing', detail: 'root-absent', actual: '' }), t).title).toBe('页面没有带上设计系统的基础变量');
    expect(describeConformanceIssue(issue({ kind: 'contract.root-missing', detail: 'root-incomplete', actual: '--accent, --space-3' }), t).title).toBe('页面缺少这些设计系统变量：accent、space 3');
    expect(describeConformanceIssue(issue({ kind: 'contract.root-missing', detail: 'undefined-token', actual: '--pad-x' }), t).title).toBe('用到了设计系统里没有的变量：pad x');
    expect(describeConformanceIssue(issue({ detail: 'overridden', actual: '#3a7bd5', suggestion: { token: '--accent', value: '#226bdb' } }), t).title).toBe('accent 被改成了 #3a7bd5，设计系统里是 #226bdb');
  });

  it('component issues name the element kind and the suggested component with its library', () => {
    const control = issue({
      kind: 'component.unknown', detail: 'unstyled-control', actual: 'button.cta',
      location: { kind: 'element', elements: [{ tag: 'button', selector: '[data-od-id="cta"]', odId: 'cta' }], elementCount: 1 },
      suggestion: { component: { name: 'button', lib: 'core', tag: 'dao-button', page: 'preview/components/core/button.html' } },
    });
    expect(describeConformanceIssue(control, t)).toEqual({ title: '这个按钮不是设计系统组件', hint: '可以使用 core 的「button」组件' });
    const custom = issue({ kind: 'component.unknown', detail: 'custom-element', actual: 'x-widget', location: { kind: 'element', elements: [{ tag: 'x-widget', selector: 'body > x-widget' }], elementCount: 1 } });
    // A tag name is a code identifier; the highlight on the page says which element it is.
    expect(describeConformanceIssue(custom, t).title).toBe('页面里有一个不是设计系统的自定义组件');
    expect(describeConformanceIssue(custom, t).title).not.toContain('x-widget');
    const annotated = issue({ kind: 'component.unknown', detail: 'unregistered-annotation', actual: 'div', location: { kind: 'element', elements: [{ tag: 'div', selector: 'body > div', component: 'core/nope' }], elementCount: 1 } });
    expect(describeConformanceIssue(annotated, t).title).toBe('标注的组件「core/nope」不在设计系统里');
  });
});

describe('grouping and reveal targets', () => {
  it('orders groups contract → components → colour → spacing → typography → radius', () => {
    const groups = groupConformanceIssues([
      issue({ id: 'a', kind: 'token.radius' }),
      issue({ id: 'b', kind: 'token.color' }),
      issue({ id: 'c', kind: 'component.unknown', detail: 'custom-element' }),
      issue({ id: 'd', kind: 'contract.root-missing', detail: 'root-absent' }),
      issue({ id: 'e', kind: 'token.color' }),
    ]);
    expect(groups.map((g) => [g.kind, g.issues.map((i) => i.id)])).toEqual([
      ['contract.root-missing', ['d']],
      ['component.unknown', ['c']],
      ['token.color', ['b', 'e']],
      ['token.radius', ['a']],
    ]);
  });

  it('reveals the first located element, preferring its data-od-id; page-level issues have no target', () => {
    expect(conformanceRevealTarget(issue({}))).toEqual({ issueId: 'i1', elementId: 'x', selector: '[data-od-id="x"]' });
    expect(conformanceRevealTarget(issue({ location: { kind: 'inline', elements: [{ tag: 'p', selector: 'body > p:nth-child(2)' }], elementCount: 1 } }))).toEqual({ issueId: 'i1', elementId: null, selector: 'body > p:nth-child(2)' });
    expect(conformanceRevealTarget(issue({ location: { kind: 'document', elements: [], elementCount: 0 } }))).toBeNull();
  });
});

describe('conformanceRecordForFiles', () => {
  const file = (name: string, metadata?: Record<string, unknown>): ProjectFile => ({
    name, path: name, type: 'file', size: 1, mtime: 1, kind: 'html', mime: 'text/html',
    artifactManifest: { version: 1, kind: 'html', title: name, entry: name, renderer: 'html', exports: ['html'], ...(metadata ? { metadata } : {}) } as unknown as ArtifactManifest,
  });
  const cached = (issueCount: number, errors = issueCount) => ({ designConformance: { version: 1, designSystemId: 'default', designSystemDigest: 'd', sourceSha256: 'a', fileSize: 1, fileMtime: 1, checkedAt: 'now', summary: summary(issueCount, errors) } });

  it('sums the cached summaries of produced pages and stays silent without any', () => {
    expect(conformanceRecordForFiles(undefined)).toBeNull();
    expect(conformanceRecordForFiles([file('a.html')])).toBeNull();
    expect(conformanceRecordForFiles([file('pages/a.html', cached(2)), file('b.html', cached(0)), file('c.md')])).toEqual({
      total: 2,
      ok: false,
      files: [
        { path: 'pages/a.html', label: 'a.html', count: 2, ok: false },
        { path: 'b.html', label: 'b.html', count: 0, ok: true },
      ],
    });
    expect(conformanceRecordForFiles([file('b.html', cached(0))])?.ok).toBe(true);
  });

  it('marks a page with warnings only as ok, like the report does', () => {
    const record = conformanceRecordForFiles([file('a.html', cached(3, 0))]);
    expect(record).toEqual({ total: 3, ok: true, files: [{ path: 'a.html', label: 'a.html', count: 3, ok: true }] });
  });

  it('prefers the live project listing over the produced-files snapshot', () => {
    const produced = [file('a.html')];
    const live = [file('a.html', cached(1)), file('other.html', cached(5))];
    expect(conformanceRecordForFiles(produced, live)).toEqual({ total: 1, ok: false, files: [{ path: 'a.html', label: 'a.html', count: 1, ok: false }] });
  });
});
