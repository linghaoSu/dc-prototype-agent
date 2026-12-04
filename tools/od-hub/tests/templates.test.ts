import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

import { escapeHtml, renderTemplate, resolveTemplatesDir, Templates } from '../src/server/templates.js';

describe('renderTemplate', () => {
  it('HTML-escapes every substitution, including an XSS attempt in userName', () => {
    const out = renderTemplate('<p>Hi {{userName}}</p>', { userName: '<script>alert(1)</script>"\'`&' });
    expect(out).toBe('<p>Hi &lt;script&gt;alert(1)&lt;/script&gt;&quot;&#39;&#96;&amp;</p>');
    expect(out).not.toContain('<script>');
  });

  it('escapes attribute contexts so a crafted URL cannot break out of href', () => {
    const out = renderTemplate('<a href="{{url}}">x</a>', { url: 'javascript:alert(1)" onmouseover="evil()' });
    expect(out).toBe('<a href="javascript:alert(1)&quot; onmouseover&#61;&quot;evil()">x</a>');
  });

  it('escapes `=` so a value in an unquoted attribute cannot start a new attribute', () => {
    expect(renderTemplate('<a data-x={{v}}>x</a>', { v: 'a onclick=alert(1)' })).toBe('<a data-x=a onclick&#61;alert(1)>x</a>');
    expect(escapeHtml('a=b')).toBe('a&#61;b');
  });

  it('{{#if}}...{{else}}...{{/if}} picks exactly one branch, also when nested', () => {
    const src = '{{#if a}}A{{else}}notA{{/if}}|{{#if b}}{{#if c}}BC{{else}}BnotC{{/if}}{{else}}notB{{/if}}';
    expect(renderTemplate(src, { a: true, b: true, c: true })).toBe('A|BC');
    expect(renderTemplate(src, { a: '', b: 1, c: 0 })).toBe('notA|BnotC');
    expect(renderTemplate(src, { a: 'x', b: false, c: true })).toBe('A|notB');
    // Variables inside the untaken branch are never evaluated.
    expect(renderTemplate('{{#if show}}{{secret}}{{else}}fallback{{/if}}', { show: false, secret: 'S' })).toBe('fallback');
    expect(renderTemplate('{{#if show}}shown{{else}}{{secret}}{{/if}}', { show: true, secret: 'S' })).toBe('shown');
  });

  it('rejects a stray or duplicate {{else}}', () => {
    expect(() => renderTemplate('x{{else}}y', {})).toThrow(/stray \{\{else\}\}/);
    expect(() => renderTemplate('{{#if a}}x{{else}}y{{else}}z{{/if}}', { a: true })).toThrow(/duplicate/);
  });

  it('renders unknown variables as empty and tolerates spaces inside the braces', () => {
    expect(renderTemplate('[{{ missing }}][{{name}}]', { name: 'n' })).toBe('[][n]');
  });

  it('{{#if}} keeps the block for truthy values and drops it otherwise, nested', () => {
    const src = 'a{{#if x}}X{{#if y}}Y{{/if}}{{/if}}b{{#if z}}Z{{/if}}';
    expect(renderTemplate(src, { x: true, y: 'yes', z: 0 })).toBe('aXYb');
    expect(renderTemplate(src, { x: 'v', y: '', z: 1 })).toBe('aXbZ');
    expect(renderTemplate(src, { x: null })).toBe('ab');
  });

  it('values inside a dropped block are never evaluated (no leakage)', () => {
    expect(renderTemplate('{{#if show}}{{secret}}{{/if}}', { show: false, secret: 'S' })).toBe('');
  });

  it('rejects unbalanced conditionals', () => {
    expect(() => renderTemplate('{{#if a}}x', { a: true })).toThrow(/unclosed/);
    expect(() => renderTemplate('x{{/if}}', {})).toThrow(/stray/);
  });

  it('strips HTML comments before substitution so designer notes never reach the browser or get evaluated', () => {
    const src = '<!--\nnotes: {{secret}} and {{#if x}}\n-->\n<p>{{name}}</p><!-- inline --><i>x</i>';
    const out = renderTemplate(src, { name: 'n', secret: 'S' });
    expect(out).toBe('<p>n</p><i>x</i>');
    expect(out).not.toContain('S');
  });

  it('T1 {{#each list}} renders the body once per item with the item as scope, escaped, nested {{#if}} works; unclosed throws', () => {
    const src = '<ul>{{#each rows}}<li>{{name}}{{#if admin}} (admin){{/if}}</li>{{/each}}</ul>{{outer}}';
    const out = renderTemplate(src, { outer: 'O', rows: [{ name: '<b>a</b>', admin: true }, { name: 'b', admin: false }, { name: 'c' }] });
    expect(out).toBe('<ul><li>&lt;b&gt;a&lt;/b&gt; (admin)</li><li>b</li><li>c</li></ul>O');
    // Empty or missing list renders nothing; a non-array is treated as empty.
    expect(renderTemplate('[{{#each rows}}x{{/each}}]', { rows: [] })).toBe('[]');
    expect(renderTemplate('[{{#each rows}}x{{/each}}]', {})).toBe('[]');
    expect(renderTemplate('[{{#each rows}}x{{/each}}]', { rows: 'nope' })).toBe('[]');
    // Item scope does not see outer vars and outer scope does not see item vars.
    expect(renderTemplate('{{#each rows}}[{{outer}}{{name}}]{{/each}}{{name}}', { outer: 'O', rows: [{ name: 'a' }] })).toBe('[a]');
    // {{#each}} inside an untaken {{#if}} is dropped entirely.
    expect(renderTemplate('{{#if show}}{{#each rows}}{{name}}{{/each}}{{/if}}', { show: false, rows: [{ name: 'S' }] })).toBe('');
    expect(renderTemplate('{{#if show}}{{#each rows}}{{name}}{{/each}}{{/if}}', { show: true, rows: [{ name: 'S' }] })).toBe('S');
    // An {{#if list}} on the array itself is truthy iff non-empty.
    expect(renderTemplate('{{#if rows}}has{{else}}none{{/if}}', { rows: [] })).toBe('none');
    expect(renderTemplate('{{#if rows}}has{{else}}none{{/if}}', { rows: [{}] })).toBe('has');
    expect(() => renderTemplate('{{#each rows}}x', { rows: [] })).toThrow(/unclosed \{\{#each rows\}\}/);
    expect(() => renderTemplate('x{{/each}}', {})).toThrow(/stray/);
  });

  it('T2 a value that mimics the {{#each}} slot marker is inert: never spliced with a rendered block, NUL never reaches the output', () => {
    const NUL = String.fromCharCode(0);
    const src = '<input value="{{actor}}">{{#each keys}}<tr><td class="mono">{{keyId}}</td></tr>{{/each}}';
    for (const forged of [`${NUL}each:0${NUL}`, `x${NUL}each:0${NUL}y`, `${NUL}each:1${NUL}`]) {
      const out = renderTemplate(src, { actor: forged, keys: [{ keyId: 'k1' }] });
      expect(out).toBe('<input value="xeach:0y">'.replace('xeach:0y', forged.replace(new RegExp(NUL, 'g'), '')) + '<tr><td class="mono">k1</td></tr>');
      expect(out).not.toContain(NUL);
      expect(out.indexOf('<tr>')).toBe(out.lastIndexOf('<tr>'));
    }
    // An item value echoing the marker is inert too, and a marker inside an {{#if}} branch value as well.
    expect(renderTemplate('{{#each keys}}[{{keyId}}]{{/each}}{{#each other}}<o>{{/each}}', { keys: [{ keyId: `${NUL}each:1${NUL}` }], other: [{}] })).toBe('[each:1]<o>');
    expect(renderTemplate('{{#if a}}{{a}}{{/if}}{{#each keys}}K{{/each}}', { a: `${NUL}each:0${NUL}`, keys: [{}] })).toBe('each:0K');
    expect(escapeHtml(`a${NUL}b`)).toBe('ab');
    expect(() => renderTemplate(`x${NUL}each:0${NUL}{{#each keys}}K{{/each}}`, { keys: [{}] })).toThrow(/U\+0000/);
  });

  it('escapeHtml handles null/undefined/number', () => {
    expect(escapeHtml(null)).toBe('');
    expect(escapeHtml(undefined)).toBe('');
    expect(escapeHtml(42)).toBe('42');
  });
});

describe('browser templates', () => {
  const dir = resolveTemplatesDir();
  const templates = new Templates(dir);

  it('ships the browser pages with their contracted variables', () => {
    const expectVars = (name: string, vars: string[]) => {
      const file = path.join(dir, `${name}.html`);
      expect(existsSync(file)).toBe(true);
      const src = readFileSync(file, 'utf8');
      for (const v of vars) expect(src).toContain(`{{${v}}}`);
    };
    expectVars('device-authorized', ['userName', 'userEmail', 'gitlabHost', 'deeplinkUrl']);
    expectVars('error', ['title', 'message', 'code', 'backUrl']);
  });

  it('device-authorized escapes a hostile user name', () => {
    const out = templates.render('device-authorized', { userName: '<img src=x onerror=alert(1)>', userEmail: 'a@b', gitlabHost: 'g', deeplinkUrl: '' });
    expect(out).toContain('&lt;img src&#61;x onerror&#61;alert(1)&gt;');
    expect(out).not.toContain('<img');
  });
});
