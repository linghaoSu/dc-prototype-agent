import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Minimal HTML template renderer for the browser-facing console pages
 * (device authorization, errors, and the admin audit console). Templates live
 * under `<tool root>/templates/*.html` and are designed separately; this
 * module only guarantees two things about them:
 *
 *   - `{{name}}` substitutes the variable HTML-escaped. There is no raw output
 *     form on purpose: every value that reaches a page (user names, workspace
 *     names, GitLab hosts) is attacker-influenced somewhere upstream.
 *   - `{{#if name}}...{{else}}...{{/if}}` keeps the first block when the
 *     variable is truthy (non-empty string, `true`, non-zero number, non-empty
 *     array) and the optional `{{else}}` block otherwise. Blocks nest; an
 *     `{{else}}` binds to the innermost open `{{#if}}`.
 *   - `{{#each list}}...{{/each}}` renders the body once per item of an array
 *     variable, with the item's own `TemplateVars` as the only scope (nested
 *     `{{#if}}` and `{{name}}` inside resolve against the item). No index
 *     variables, no nested `{{#each}}`. Rendered items are spliced in after
 *     the outer pass so a value that happens to contain `{{` is never
 *     re-evaluated.
 *
 *   - `<!-- ... -->` comments are removed before anything else. The designed
 *     files carry designer notes (variable lists, state conventions) in their
 *     header; those must neither be evaluated as placeholders nor reach the
 *     browser.
 *
 * Unknown variables render as the empty string so a designed template can
 * reference a field the server has not learned about yet without breaking.
 */

export type TemplateValue = string | number | boolean | null | undefined;
export type TemplateVars = Record<string, TemplateValue | TemplateVars[]>;

/**
 * `=` is escaped alongside the usual five plus the backtick so an injected
 * value can never form a new `name=value` pair inside an unquoted attribute.
 */
const ESCAPES: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
  '`': '&#96;',
  '=': '&#61;',
};

/**
 * U+0000 is dropped rather than escaped: HTML has no legal use for it (the
 * parser turns it into U+FFFD), and the `{{#each}}` slot markers below are
 * NUL-delimited, so a substituted value can never spell a marker. This is what
 * keeps "item output is never re-evaluated by the outer pass and vice versa"
 * true for attacker-influenced values such as echoed filter params.
 */
export function escapeHtml(value: unknown): string {
  if (value === null || value === undefined || Array.isArray(value)) return '';
  return String(value).replace(/\u0000/g, '').replace(/[&<>"'`=]/g, (ch) => ESCAPES[ch] ?? ch);
}

function truthy(value: unknown): boolean {
  if (value === null || value === undefined || value === false) return false;
  if (typeof value === 'string') return value.length > 0;
  if (typeof value === 'number') return value !== 0;
  if (Array.isArray(value)) return value.length > 0;
  return true;
}

const IF_OPEN = /\{\{#if\s+([A-Za-z_][\w.-]*)\s*\}\}/g;

/**
 * Resolve `{{#if}}` blocks innermost-first so nesting works without a real
 * parser: repeatedly rewrite the first block whose body contains no other
 * `{{#if` until none are left. Unbalanced blocks throw at render time.
 */
function resolveConditionals(source: string, vars: TemplateVars): string {
  let out = source;
  for (let guard = 0; guard < 10_000; guard += 1) {
    IF_OPEN.lastIndex = 0;
    const open = IF_OPEN.exec(out);
    if (!open) return out;
    // Find the innermost: the LAST `{{#if` before the first `{{/if}}`.
    const firstClose = out.indexOf('{{/if}}');
    if (firstClose === -1) throw new Error(`template: unclosed {{#if ${open[1]}}}`);
    let innermost = open;
    for (;;) {
      IF_OPEN.lastIndex = innermost.index + innermost[0].length;
      const next = IF_OPEN.exec(out);
      if (!next || next.index > firstClose) break;
      innermost = next;
    }
    const body = out.slice(innermost.index + innermost[0].length, firstClose);
    // The innermost body contains no `{{#if`, so any `{{else}}` in it is ours.
    const elseAt = body.indexOf('{{else}}');
    if (elseAt !== -1 && body.indexOf('{{else}}', elseAt + '{{else}}'.length) !== -1) {
      throw new Error(`template: duplicate {{else}} in {{#if ${innermost[1]}}}`);
    }
    const thenBody = elseAt === -1 ? body : body.slice(0, elseAt);
    const elseBody = elseAt === -1 ? '' : body.slice(elseAt + '{{else}}'.length);
    const replacement = truthy(vars[innermost[1]!]) ? thenBody : elseBody;
    out = out.slice(0, innermost.index) + replacement + out.slice(firstClose + '{{/if}}'.length);
  }
  throw new Error('template: too many conditionals');
}

const HTML_COMMENT = /<!--[\s\S]*?-->/g;

/** Drop designer comments (and the whitespace-only lines they leave behind). */
export function stripComments(source: string): string {
  return source.replace(HTML_COMMENT, '').replace(/^[ \t]*\r?\n/gm, '');
}

const EACH_OPEN = /\{\{#each\s+([A-Za-z_][\w.-]*)\s*\}\}/g;
const EACH_CLOSE = '{{/each}}';
/**
 * Placeholder for an expanded `{{#each}}` block: NUL-delimited so it can never
 * collide with template text, and — because `escapeHtml` drops U+0000 — never
 * with a substituted value either. Only template-authored NUL could forge one,
 * so `renderTemplate` rejects a source containing U+0000 outright.
 */
const EACH_SLOT = (index: number) => `\u0000each:${index}\u0000`;
const EACH_SLOT_RE = /\u0000each:(\d+)\u0000/g;

/**
 * Cut every `{{#each}}` block out of `source`, render its items against the
 * item scope, and leave a slot marker. Markers survive the outer conditional
 * and substitution passes untouched and are spliced back at the end, so item
 * output is never re-evaluated by the outer pass (and vice versa).
 */
function expandEach(source: string): { source: string; slots: string[]; render: (vars: TemplateVars) => string[] } {
  const bodies: Array<{ name: string; body: string }> = [];
  let out = source;
  for (let guard = 0; guard < 10_000; guard += 1) {
    EACH_OPEN.lastIndex = 0;
    const open = EACH_OPEN.exec(out);
    if (!open) break;
    const close = out.indexOf(EACH_CLOSE, open.index + open[0].length);
    if (close === -1) throw new Error(`template: unclosed {{#each ${open[1]}}}`);
    const body = out.slice(open.index + open[0].length, close);
    if (EACH_OPEN.test(body)) throw new Error(`template: nested {{#each}} inside {{#each ${open[1]}}} is not supported`);
    bodies.push({ name: open[1]!, body });
    out = out.slice(0, open.index) + EACH_SLOT(bodies.length - 1) + out.slice(close + EACH_CLOSE.length);
  }
  if (out.includes(EACH_CLOSE)) throw new Error('template: stray {{/each}}');
  return {
    source: out,
    slots: bodies.map((_, i) => EACH_SLOT(i)),
    render: (vars) => bodies.map(({ name, body }) => {
      const list = vars[name];
      if (!Array.isArray(list)) return '';
      return list.map((item) => renderTemplate(body, item)).join('');
    }),
  };
}

export function renderTemplate(source: string, vars: TemplateVars): string {
  if (source.includes('\u0000')) throw new Error('template: source contains U+0000');
  const each = expandEach(stripComments(source));
  const withBlocks = resolveConditionals(each.source, vars);
  if (withBlocks.includes('{{/if}}')) throw new Error('template: stray {{/if}}');
  if (withBlocks.includes('{{else}}')) throw new Error('template: stray {{else}}');
  const out = withBlocks.replace(/\{\{\s*([A-Za-z_][\w.-]*)\s*\}\}/g, (_match, name: string) => escapeHtml(vars[name]));
  if (each.slots.length === 0) return out;
  // Splice every surviving slot in ONE pass over the substituted output so a
  // rendered item body is never itself scanned for markers. A slot inside an
  // untaken {{#if}} is gone already; only surviving slots are filled.
  const rendered = each.render(vars);
  return out.replace(EACH_SLOT_RE, (_m, index: string) => rendered[Number(index)] ?? '');
}

/**
 * Locate `templates/` relative to the running module, exactly like
 * `resolveMigrationsDir`: source runs from `src/server/`, the esbuild bundle
 * from `dist/`; both sit under the tool root.
 */
export function resolveTemplatesDir(fromUrl: string = import.meta.url): string {
  let dir = dirname(fileURLToPath(fromUrl));
  for (let depth = 0; depth < 4; depth += 1) {
    const candidate = join(dir, 'templates');
    if (existsSync(join(candidate, 'error.html'))) return candidate;
    dir = resolve(dir, '..');
  }
  throw new Error('templates directory not found');
}

export type TemplateName = 'device-authorized' | 'error' | 'admin-audit';

/** File-backed template set; sources are cached after the first read. */
export class Templates {
  private readonly cache = new Map<string, string>();

  constructor(private readonly dir: string = resolveTemplatesDir()) {}

  source(name: TemplateName): string {
    let src = this.cache.get(name);
    if (src === undefined) {
      src = readFileSync(join(this.dir, `${name}.html`), 'utf8');
      this.cache.set(name, src);
    }
    return src;
  }

  render(name: TemplateName, vars: TemplateVars): string {
    return renderTemplate(this.source(name), vars);
  }
}
