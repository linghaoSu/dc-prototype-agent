import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import { checkDesignConformance } from '../../../src/services/design-conformance/index.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const DESIGN_SYSTEMS_DIR = path.resolve(here, '../../../../../design-systems');
const DCE6_DIR = path.resolve(here, '../../fixtures/design-conformance/dce6');

const TOKENS = `
:root {
  --bg: #fafafa;
  --surface: #ffffff;
  --surface-warm: var(--surface);
  --fg: #1a1a1a;
  --accent: #226BDB;
  --accent-on: #ffffff;
  --border: #e4e7ed;
  --space-2: 8px;
  --space-3: 12px;
  --space-4: 1rem;
  --radius-sm: 4px;
  --radius-md: 8px;
  --radius-pill: 999px;
  --text-sm: 13px;
  --text-base: 14px;
  --font-body: "Nunito", "PingFang SC", sans-serif;
}
:root[lang="ja"] { --font-body: "Yu Mincho", serif; }
`;

const MANIFEST = JSON.stringify({
  schemaVersion: 1,
  brandId: 'test',
  groups: [
    { id: 'buttons', label: 'Buttons', present: true, selectors: ['.btn', '.btn-primary', '.btn:hover'], classes: ['btn', 'btn-primary'], elements: ['button'] },
    { id: 'inputs', label: 'Inputs', present: true, selectors: ['.field', '.field input'], classes: ['field'], elements: ['input'] },
  ],
  components: [
    { name: 'button', tag: 'dao-button', lib: 'core', page: 'preview/components/core/button.html' },
    { name: 'tag', tag: 'dao-tag', lib: 'core' },
  ],
});

const ROOT_BLOCK = TOKENS.slice(TOKENS.indexOf(':root {'), TOKENS.indexOf('}') + 1);

function page(body: string, css = '', opts: { root?: boolean } = {}): string {
  return `<!doctype html>
<html><head><style>
${opts.root === false ? '' : ROOT_BLOCK}
body { color: var(--fg); background: var(--bg); font-family: var(--font-body); }
.btn { padding: 0 var(--space-3); border-radius: var(--radius-sm); font-size: var(--text-sm); }
.btn-primary { background: var(--accent); color: var(--accent-on); }
${css}
</style></head>
<body>
${body}
</body></html>`;
}

const sources = { tokensCss: TOKENS, componentsManifestJson: MANIFEST };
const check = (html: string) => checkDesignConformance({ html, sources, designSystem: { id: 'test', title: 'Test' }, now: () => new Date('2026-11-01T00:00:00Z') });

describe('checkDesignConformance — tokens', () => {
  it('accepts tokens through var(), literal values equal to a token, and equivalent spellings', () => {
    const report = check(page(
      '<button class="btn btn-primary" data-od-id="go">Go</button>',
      `.a { color: #226bdb; } .b { color: rgb(34, 107, 219); } .c { border: 1px solid #E4E7ED; padding: 8px 16px; border-radius: 4px; font-size: 13px; }
       .d { padding: 0 1rem; margin: -8px; gap: 0; width: 37px; }`,
    ));
    expect(report.issues).toEqual([]);
    expect(report.summary.ok).toBe(true);
    expect(report.summary.coverage.declarations.checked).toBeGreaterThan(0);
    expect(report.summary.coverage.declarations.tokenized).toBeLessThan(report.summary.coverage.declarations.checked);
  });

  it('flags an off-palette colour, locates the elements and suggests the closest token', () => {
    const report = check(page(
      '<a class="link" href="#" data-od-id="first">A</a><a class="link" href="#">B</a>',
      '.link { color: #3A7BD5; }',
    ));
    expect(report.summary.byKind).toEqual({ 'token.color': 1 });
    const [issue] = report.issues;
    expect(issue).toMatchObject({
      kind: 'token.color',
      detail: 'literal',
      severity: 'error',
      actual: '#3A7BD5',
      suggestion: { token: '--accent', value: '#226bdb' },
      location: { kind: 'rule', selector: '.link', property: 'color', elementCount: 2 },
    });
    expect(issue!.suggestion?.distance).toBeGreaterThan(0);
    expect(issue!.location.elements[0]).toMatchObject({ odId: 'first', selector: '[data-od-id="first"]', tag: 'a' });
    // The second element has no data-od-id: a structural selector plus source position.
    expect(issue!.location.elements[1]!.selector).toMatch(/^body > a:nth-child\(2\)$/);
    expect(issue!.location.elements[1]!.source?.line).toBeGreaterThan(1);
    expect(issue!.location.source).toBeDefined();
  });

  it('flags inline styles and SVG presentation attributes on the element itself', () => {
    const report = check(page(
      '<p style="color: #ff0000" data-od-id="warn">x</p><svg><path fill="#00ff00" data-od-id="icon"/></svg>',
    ));
    expect(report.issues.map((i) => [i.location.kind, i.actual, i.location.elements[0]?.odId])).toEqual([
      ['inline', '#ff0000', 'warn'],
      ['attribute', '#00ff00', 'icon'],
    ]);
  });

  it('allows translucent tints of palette colours and neutral scrims, not other translucent colours', () => {
    const report = check(page('<div></div>', '.a { background: rgba(34,107,219,.12); } .b { background: rgba(0,0,0,.06); } .c { background: rgba(200, 30, 30, .4); }'));
    expect(report.issues.map((i) => i.actual)).toEqual(['rgba(200, 30, 30, .4)']);
  });

  it('flags spacing, radius and typography literals that match no token, with the nearest token', () => {
    const report = check(page('<div></div>', '.x { padding: 14px; border-radius: 6px; font-size: 15px; font-family: Inter, sans-serif; margin: 1px; border-radius: 50%; }'));
    expect(report.issues.map((i) => [i.kind, i.detail, i.actual, i.suggestion?.token])).toEqual([
      ['token.spacing', 'literal', '14px', '--space-3'],
      ['token.radius', 'literal', '6px', '--radius-sm'],
      ['token.typography', 'literal', '15px', '--text-base'],
      ['token.typography', 'family', 'inter', '--font-body'],
    ]);
    expect(report.issues.every((i) => i.severity === 'warning')).toBe(true);
  });

  it('reads the font shorthand for both size and family', () => {
    const report = check(page('<div></div>', '.x { font: 500 15px/1.4 "Inter", sans-serif; } .y { font: 400 13px/1.5 var(--font-body); }'));
    expect(report.issues.map((i) => [i.detail, i.actual])).toEqual([['literal', '15px'], ['family', 'inter']]);
  });
});

describe('checkDesignConformance — :root contract', () => {
  it('reports a page that references tokens without declaring the :root block', () => {
    const report = check(page('<div></div>', '', { root: false }));
    expect(report.issues).toHaveLength(1);
    expect(report.issues[0]).toMatchObject({ kind: 'contract.root-missing', detail: 'root-absent', severity: 'error', location: { kind: 'document' } });
  });

  it('reports referenced tokens missing from an otherwise present :root block, and undeclared custom properties', () => {
    const html = `<!doctype html><html><head><style>
:root { --bg: #fafafa; --fg: #1a1a1a; }
body { background: var(--bg); color: var(--fg); }
.x { color: var(--accent); padding: var(--space-3) var(--pad-x); }
.y { --local: 4px; padding: var(--local); }
</style></head><body><div class="x"></div></body></html>`;
    const report = check(html);
    expect(report.issues.map((i) => [i.detail, i.actual])).toEqual([
      ['root-incomplete', '--accent, --space-3'],
      ['undefined-token', '--pad-x'],
    ]);
  });

  it('reports a token redefined with another value, but not an equivalent one or a language variant', () => {
    const html = `<!doctype html><html><head><style>
:root { --bg: #FAFAFA; --fg: #1a1a1a; --accent: #3a7bd5; --space-2: 0.5rem; --surface-warm: #ffffff; }
:root[lang="ja"] { --font-body: "Yu Mincho", serif; }
body { background: var(--bg); color: var(--fg); }
</style></head><body></body></html>`;
    const report = check(html);
    expect(report.issues).toHaveLength(1);
    expect(report.issues[0]).toMatchObject({ kind: 'token.color', detail: 'overridden', actual: '#3a7bd5', suggestion: { token: '--accent', value: '#226bdb' } });
    expect(report.issues[0]!.location.source?.line).toBe(2);
  });

  it('stays silent on a page with no styles at all', () => {
    expect(check('<!doctype html><html><body><p>hello</p></body></html>').issues).toEqual([]);
  });
});

describe('checkDesignConformance — components', () => {
  it('recognises components by annotation, tag and distinctive class, grouping by lib', () => {
    const report = check(page(`
      <button class="btn btn-primary">a</button>
      <dao-tag>b</dao-tag>
      <span data-od-component="core/button">c</span>
      <div class="field"><input type="text"></div>
    `));
    expect(report.issues).toEqual([]);
    expect(report.summary.coverage.components).toEqual({
      recognized: 4,
      unknown: 0,
      byLib: { core: 2 },
      byComponent: { buttons: 1, 'core/tag': 1, 'core/button': 1, inputs: 1 },
    });
  });

  it('flags a bare control, an undeclared custom element and an unregistered annotation', () => {
    const report = check(page(`
      <button class="cta" data-od-id="cta">Create</button>
      <x-widget data-od-id="w"></x-widget>
      <div data-od-component="core/nope" data-od-id="n"></div>
      <input type="hidden" name="csrf">
    `));
    expect(report.issues.map((i) => [i.detail, i.severity, i.actual, i.location.elements[0]?.odId, i.suggestion?.component?.name])).toEqual([
      ['unstyled-control', 'error', 'button.cta', 'cta', 'button'],
      ['custom-element', 'warning', 'x-widget', 'w', undefined],
      ['unregistered-annotation', 'warning', 'div', 'n', undefined],
    ]);
    expect(report.summary.coverage.components.unknown).toBe(3);
  });

  it('does not report controls when the design system has no component catalogue', () => {
    const report = checkDesignConformance({ html: page('<button class="cta">x</button>'), sources: { tokensCss: TOKENS }, designSystem: { id: 't' } });
    expect(report.issues).toEqual([]);
    expect(report.summary.coverage.components.recognized).toBe(0);
  });
});

describe('checkDesignConformance — report shape', () => {
  it('produces stable ids, counts everything in the summary and caps the issue list', () => {
    const html = page('<div></div>', Array.from({ length: 5 }, (_, i) => `.c${i} { color: #ff00${i}${i}; }`).join('\n'));
    const full = checkDesignConformance({ html, sources, designSystem: { id: 't' } });
    const capped = checkDesignConformance({ html, sources, designSystem: { id: 't' }, maxIssues: 2 });
    expect(full.summary.issueCount).toBe(5);
    expect(capped.summary.issueCount).toBe(5);
    expect(capped.issues).toHaveLength(2);
    expect(capped.truncated).toBe(true);
    expect(capped.issues.map((i) => i.id)).toEqual(full.issues.slice(0, 2).map((i) => i.id));
    expect(full.sourceSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(full.designSystem).toEqual({ id: 't', digest: expect.stringMatching(/^[0-9a-f]{64}$/) });
  });
});

describe('checkDesignConformance — review fixes', () => {
  it('judges page-defined custom properties by their value, so var(--brand) cannot smuggle a colour in', () => {
    const report = check(page(
      '<a class="x" data-od-id="x">x</a><div class="y" data-od-id="y"></div>',
      ':root { --brand: #ff0000; } .x { color: var(--brand); } .y { --c: rgb(0, 200, 0); background: var(--c); --pad-x: 14px; padding: var(--pad-x); }',
    ));
    expect(report.issues.map((i) => [i.kind, i.detail, i.actual, i.location.property])).toEqual([
      ['token.color', 'literal', '#ff0000', '--brand'],
      ['token.color', 'literal', 'rgb(0, 200, 0)', '--c'],
      ['token.spacing', 'literal', '14px', '--pad-x'],
    ]);
    expect(report.issues[1]!.location.elements[0]?.odId).toBe('y');
  });

  it('lets the last :root declaration win, as the cascade does', () => {
    const report = check(page('<div></div>', ':root { --bg: #ff0000; }'));
    expect(report.issues.map((i) => [i.detail, i.actual])).toEqual([['overridden', '#ff0000']]);
  });

  it('treats colours within rounding distance as the same colour', () => {
    // hsl(216 22% 95%) ≈ #f1f3f6 but not byte-identical.
    const report = checkDesignConformance({
      html: page('<div></div>', '.a { background: hsl(216 22% 95%); } .b { color: #226bdc; }'),
      sources: { tokensCss: `${TOKENS}\n:root { --canvas: #F1F3F6; }` },
      designSystem: { id: 't' },
    });
    expect(report.issues.filter((i) => i.kind === 'token.color')).toEqual([]);
  });

  it('reads @layer / @supports blocks as the canonical contract, only @media as a variant', () => {
    const html = `<!doctype html><html><head><style>
@layer tokens { :root { --bg: #fafafa; --fg: #1a1a1a; --accent: #226BDB; } }
@media (prefers-color-scheme: dark) { :root { --bg: #000000; } }
body { background: var(--bg); color: var(--fg); }
</style></head><body></body></html>`;
    const report = check(html);
    expect(report.issues).toEqual([]);
  });

  it('uses the page root font size for rem and does not judge em', () => {
    const report = check(page('<div></div>', 'html { font-size: 62.5%; } .x { padding: 1.6rem 0.8rem; margin: 2em; }'));
    expect(report.issues).toEqual([]);
  });

  it('locates nested-CSS rules against their parent selector and reports var() fallbacks', () => {
    const report = check(page(
      '<div class="card" data-od-id="card"><a class="link" data-od-id="link">a</a></div>',
      '.card { & .link { color: var(--missing, #3a7bd5); } }',
    ));
    expect(report.issues.map((i) => [i.kind, i.actual, i.location.selector, i.location.elements[0]?.odId])).toContainEqual(['token.color', '#3a7bd5', '.card .link', 'link']);
  });

  it('only sanctions a fixture literal for the property the fixture uses it on', () => {
    const fixture = '<html><head><style>:root{--bg:#fafafa}.hero{background:#123456}</style></head><body><div class="hero"></div></body></html>';
    const sources = { tokensCss: TOKENS, componentsHtml: fixture };
    const sameProp = checkDesignConformance({ html: page('<div></div>', '.x { background: #123456; }'), sources, designSystem: { id: 't' } });
    const otherProp = checkDesignConformance({ html: page('<div></div>', '.x { color: #123456; }'), sources, designSystem: { id: 't' } });
    expect(sameProp.issues.filter((i) => i.kind === 'token.color')).toEqual([]);
    expect(otherProp.issues.map((i) => [i.kind, i.actual])).toContainEqual(['token.color', '#123456']);
  });

  it('points a :root custom-property issue at the elements that consume it', () => {
    const report = check(page(
      '<a class="x" data-od-id="x">x</a><p style="color: var(--brand)" data-od-id="p">p</p>',
      ':root { --brand: #ff0000; --unused: #00ff00; } .x { color: var(--brand); }',
    ));
    const brand = report.issues.find((i) => i.location.property === '--brand')!;
    expect(brand.location.elements.map((e) => e.odId).sort()).toEqual(['p', 'x']);
    expect(brand.location.elementCount).toBe(2);
    // A token nobody consumes still gets the document element, so the viewer can outline something.
    const unused = report.issues.find((i) => i.location.property === '--unused')!;
    expect(unused.location.elements.map((e) => e.tag)).toEqual(['html']);
  });

  it('does not report an override for a font stack that differs only in commas, spaces or quotes', () => {
    const report = checkDesignConformance({
      html: page('<div></div>', ':root { --font-body: Nunito,"PingFang SC",sans-serif; }'),
      sources: { tokensCss: TOKENS },
      designSystem: { id: 't' },
    });
    expect(report.issues.filter((i) => i.detail === 'overridden')).toEqual([]);
  });

  // Budgets are relative and in CPU time, not wall-clock milliseconds: on a
  // loaded CI Runner a 1 s wall budget measured the Runner, not the checker.
  // A 2x larger input must cost less than 3x the CPU (a quadratic regression
  // costs 4x, a cubic one 8x); each side is the best of three runs after a
  // warm-up, so a scheduler hiccup cannot fake a regression.
  const cpuMs = (fn: () => void): number => {
    fn();
    let best = Number.POSITIVE_INFINITY;
    for (let round = 0; round < 3; round += 1) {
      const started = process.cpuUsage();
      fn();
      const used = process.cpuUsage(started);
      best = Math.min(best, (used.user + used.system) / 1000);
    }
    return best;
  };
  const growth = (small: string, large: string): number => Math.max(cpuMs(() => check(large)), 1) / Math.max(cpuMs(() => check(small)), 1);
  const LINEAR_GROWTH_AT_2X = 3;

  it('skips a pathologically nested page on the depth cap, and the skip report is a fixed shape', () => {
    // 14k nested divs (290 kB): beyond the depth cap → skipped. The report for
    // such a page is part of the checker's output contract (sidecar caches and
    // the handoff read it), so it is pinned field by field: a budget change in
    // this file must never move it. Parsing the chain is what the skip costs —
    // the HTML parser's open-element stack grows with the depth — so the budget
    // is CPU time with room for a loaded Runner, not a wall clock.
    const deep = `<!doctype html><html><head><style>${ROOT_BLOCK} .d { color: var(--fg); }</style></head><body>${'<div class="d">'.repeat(14_000)}x${'</div>'.repeat(14_000)}</body></html>`;
    const deepReport = check(deep);
    expect(deepReport.skipped).toEqual({
      reason: 'too-deep',
      bytes: Buffer.byteLength(deep),
      elements: 14_003,
      depth: 14_001,
      maxBytes: 1_500_000,
      maxElements: 15_000,
      maxDepth: 256,
    });
    expect(deepReport.summary).toMatchObject({ ok: true, issueCount: 0 });
    expect(deepReport.issues).toEqual([]);
    expect(cpuMs(() => check(deep))).toBeLessThan(5_000);
  });

  it('stays linear on deep-but-allowed nesting and on reference counts', () => {
    // 200 deep with inline styles and components everywhere: within the caps.
    const nestedPage = (n: number) => `<!doctype html><html><head><style>${ROOT_BLOCK}</style></head><body>${Array.from({ length: n }, (_, i) => `<div class="w${i}" style="color:#${(i % 16).toString(16).repeat(6)}"><button class="cta${i}">b</button>`).join('')}${'</div>'.repeat(n)}</body></html>`;
    const nestedReport = check(nestedPage(200));
    expect(nestedReport.skipped).toBeUndefined();
    expect(nestedReport.summary.coverage.components.unknown).toBe(200);
    expect(growth(nestedPage(120), nestedPage(240))).toBeLessThan(LINEAR_GROWTH_AT_2X);

    // 40k references to undeclared custom properties.
    const refsPage = (n: number) => page('<div></div>', Array.from({ length: n }, (_, i) => `.u${i} { color: var(--nope-${i}); }`).join('\n'));
    const refReport = check(refsPage(40_000));
    expect(refReport.issues.find((i) => i.detail === 'undefined-token')?.actual.split(',').length).toBe(40_000);
    expect(growth(refsPage(20_000), refsPage(40_000))).toBeLessThan(LINEAR_GROWTH_AT_2X);
  });

  it('skips pages beyond the size caps instead of checking them, and checks a 1 MB page in linear time', () => {
    const tablePage = (n: number) => {
      const rows = Array.from({ length: n }, (_, i) => `<tr class="r${i % 50}"><td class="c" style="color:#${(i % 16).toString(16).repeat(6)}">cell ${i}</td><td>${'x'.repeat(180)}</td></tr>`).join('\n');
      const rules = Array.from({ length: Math.max(4, n / 10) }, (_, i) => `.r${i} td { padding: ${i % 7}px; color: #${((i * 7919) % 0xffffff).toString(16).padStart(6, '0')}; }`).join('\n');
      return page(`<table>${rows}</table>`, rules);
    };
    const big = tablePage(4000);
    expect(Buffer.byteLength(big)).toBeGreaterThan(1_000_000);
    const report = check(big);
    expect(report.skipped).toBeUndefined();
    expect(report.summary.issueCount).toBeGreaterThan(0);
    expect(growth(tablePage(2000), big)).toBeLessThan(LINEAR_GROWTH_AT_2X);

    const capped = checkDesignConformance({ html: big, sources, designSystem: { id: 't' }, maxBytes: 100_000 });
    expect(capped.skipped).toMatchObject({ reason: 'too-large', maxBytes: 100_000 });
    expect(capped.summary).toMatchObject({ ok: true, issueCount: 0 });
    const fewElements = checkDesignConformance({ html: big, sources, designSystem: { id: 't' }, maxElements: 100 });
    expect(fewElements.skipped).toMatchObject({ reason: 'too-large', maxElements: 100, elements: expect.any(Number) });
  });
});

describe('checkDesignConformance — bundled design systems self-check', () => {
  const brands = readdirSync(DESIGN_SYSTEMS_DIR)
    .filter((d) => !d.startsWith('_') && existsSync(path.join(DESIGN_SYSTEMS_DIR, d, 'components.html')) && existsSync(path.join(DESIGN_SYSTEMS_DIR, d, 'tokens.css')))
    .sort();
  // The two hand-authored reference brands plus a spread of derived ones.
  const sample = ['default', 'kami', ...brands.filter((b) => b !== 'default' && b !== 'kami').filter((_, i) => i % 15 === 0)].slice(0, 12);

  it.each(sample)('%s: components.html reports no deviation against its own package', (brand) => {
    const read = (f: string) => (existsSync(path.join(DESIGN_SYSTEMS_DIR, brand, f)) ? readFileSync(path.join(DESIGN_SYSTEMS_DIR, brand, f), 'utf8') : undefined);
    const html = read('components.html')!;
    const designTokensJson = read('design-tokens.json');
    const componentsManifestJson = read('components.manifest.json');
    const report = checkDesignConformance({
      html,
      sources: {
        tokensCss: read('tokens.css')!,
        ...(designTokensJson !== undefined ? { designTokensJson } : {}),
        ...(componentsManifestJson !== undefined ? { componentsManifestJson } : {}),
        componentsHtml: html,
      },
      designSystem: { id: brand },
    });
    expect(report.issues).toEqual([]);
    expect(report.summary.coverage.components.recognized).toBeGreaterThan(0);
  });
});

describe('checkDesignConformance — dce6 cloud console fixture', () => {
  const read = (f: string) => readFileSync(path.join(DCE6_DIR, f), 'utf8');
  const dce6 = {
    tokensCss: read('tokens.css'),
    designTokensJson: read('design-tokens.json'),
    componentsManifestJson: read('components.manifest.json'),
    componentsHtml: read('components.html'),
  };

  it('its own components.html is clean and every instance maps to a core-lib component', () => {
    const report = checkDesignConformance({ html: dce6.componentsHtml, sources: dce6, designSystem: { id: 'dce6' } });
    expect(report.issues).toEqual([]);
    expect(report.summary.coverage.components.unknown).toBe(0);
    expect(report.summary.coverage.components.byLib).toEqual({ core: expect.any(Number) });
    expect(report.summary.coverage.components.byComponent['core/button']).toBe(1);
  });

  it('a page with two planted deviations reports exactly those, located and with suggestions', () => {
    const report = checkDesignConformance({ html: read('page-with-deviations.html'), sources: dce6, designSystem: { id: 'dce6' }, file: 'clusters.html' });
    expect(report.file).toBe('clusters.html');
    expect(report.summary.issueCount).toBe(2);
    expect(report.summary.ok).toBe(false);
    const [color, component] = report.issues;
    expect(color).toMatchObject({ kind: 'token.color', actual: '#3A7BD5', location: { selector: '.status-link', elementCount: 2 } });
    expect(color!.suggestion?.token).toMatch(/^--/);
    expect(color!.location.elements.map((e) => e.odId)).toEqual(['cluster-a', 'cluster-b']);
    expect(component).toMatchObject({
      kind: 'component.unknown',
      detail: 'unstyled-control',
      actual: 'button.cta-create',
      suggestion: { component: { name: 'button', lib: 'core', tag: 'dao-button', page: 'preview/components/core/button.html' } },
    });
    expect(component!.location.elements[0]?.odId).toBe('create');
    // Everything the design system does provide is recognised: table, tags, the three real buttons.
    expect(report.summary.coverage.components.byComponent).toMatchObject({ 'core/button': 3, 'core/table': 2, 'core/tag': 2 });
  });
});
