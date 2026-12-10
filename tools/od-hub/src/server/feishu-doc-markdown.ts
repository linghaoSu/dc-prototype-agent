import { createHash } from 'node:crypto';

/**
 * Feishu docx blocks ⇄ Markdown (specs/current/feishu-requirements.md §5–6).
 *
 * `blocksToMarkdown` is the read converter AND the fingerprint function: the
 * section writer renders both the document and the agent's converted output
 * with it, so equal content means equal fingerprints. Unknown blocks become a
 * visible placeholder line — never dropped silently.
 *
 * `markdownToBlocks` is the local converter: the fallback when Feishu's
 * `blocks/convert` is refused, and the shape the fake convert server uses in
 * tests. It emits the same shape `blocks/convert` answers:
 * `{ firstLevelBlockIds, blocks }` with temporary ids and table cells.
 *
 * Pure: no I/O, no clock.
 */

export interface FeishuBlock {
  block_id: string;
  block_type: number;
  parent_id?: string;
  children?: string[];
  [key: string]: unknown;
}

export const BLOCK = {
  page: 1,
  text: 2,
  heading1: 3,
  heading9: 11,
  bullet: 12,
  ordered: 13,
  code: 14,
  quote: 15,
  todo: 17,
  bitable: 18,
  callout: 19,
  diagram: 21,
  divider: 22,
  file: 23,
  grid: 24,
  gridColumn: 25,
  iframe: 26,
  image: 27,
  isv: 28,
  mindnote: 29,
  sheet: 30,
  table: 31,
  tableCell: 32,
  view: 33,
  quoteContainer: 34,
  task: 35,
  addOns: 40,
  board: 43,
} as const;

const KIND_NAMES: Record<number, string> = {
  18: '多维表格', 20: '群名片', 21: '流程图', 23: '文件', 26: '内嵌网页', 28: '第三方组件', 29: '思维笔记', 30: '电子表格', 33: '视图', 35: '任务', 36: 'OKR', 40: '文档小组件', 43: '画板',
};

/** The heading key in a block (`heading1` … `heading9`), or null. */
export function headingLevel(block: FeishuBlock): number | null {
  return block.block_type >= BLOCK.heading1 && block.block_type <= BLOCK.heading9 ? block.block_type - BLOCK.heading1 + 1 : null;
}

/** Feishu code-language enum (official docs, CodeLanguage); unknown → no tag. */
const CODE_LANGUAGES: Record<number, string> = {
  1: '', 7: 'bash', 8: 'csharp', 9: 'cpp', 10: 'c', 12: 'css', 18: 'dockerfile', 22: 'go', 24: 'html', 26: 'http', 28: 'json', 29: 'java', 30: 'javascript', 32: 'kotlin',
  38: 'makefile', 39: 'markdown', 40: 'nginx', 43: 'php', 49: 'python', 52: 'ruby', 53: 'rust', 56: 'sql', 57: 'scala', 60: 'shell', 61: 'swift', 63: 'typescript', 66: 'xml', 67: 'yaml',
};
const CODE_LANGUAGE_IDS: Record<string, number> = Object.fromEntries(
  Object.entries(CODE_LANGUAGES).filter(([, v]) => v).map(([k, v]) => [v, Number(k)]),
);
Object.assign(CODE_LANGUAGE_IDS, { sh: 60, js: 30, ts: 63, yml: 67, py: 49, 'c++': 9, md: 39 });

// ---------------------------------------------------------------------------------------
// Inline text
// ---------------------------------------------------------------------------------------

interface TextStyle {
  bold?: boolean;
  italic?: boolean;
  strikethrough?: boolean;
  underline?: boolean;
  inline_code?: boolean;
  link?: { url: string };
}

export interface TextElement {
  text_run?: { content: string; text_element_style?: TextStyle };
  mention_user?: { user_id: string; text_element_style?: TextStyle };
  mention_doc?: { token?: string; obj_type?: number; url?: string; title?: string; text_element_style?: TextStyle };
  equation?: { content: string; text_element_style?: TextStyle };
  [key: string]: unknown;
}

function escapeText(text: string): string {
  return text.replace(/([\\`*_[\]~$])/g, '\\$1');
}

function decodeUrl(url: string): string {
  try {
    return decodeURIComponent(url);
  } catch {
    return url;
  }
}

function styleWrap(text: string, style: TextStyle | undefined): string {
  if (!text) return '';
  let out = text;
  if (style?.inline_code) out = '`' + text.replace(/`/g, 'ˋ') + '`';
  if (style?.underline) out = `<u>${out}</u>`;
  if (style?.strikethrough) out = `~~${out}~~`;
  if (style?.italic) out = `*${out}*`;
  if (style?.bold) out = `**${out}**`;
  if (style?.link?.url) out = `[${out}](${decodeUrl(style.link.url)})`;
  return out;
}

export function renderInline(elements: unknown): string {
  if (!Array.isArray(elements)) return '';
  let out = '';
  for (const raw of elements as TextElement[]) {
    if (!raw || typeof raw !== 'object') continue;
    if (raw.text_run) {
      const content = typeof raw.text_run.content === 'string' ? raw.text_run.content : '';
      const style = raw.text_run.text_element_style;
      // Leading/trailing spaces outside the markers keep the Markdown valid.
      const m = /^(\s*)([\s\S]*?)(\s*)$/.exec(content)!;
      const inner = style?.inline_code ? m[2]! : escapeText(m[2]!);
      out += m[1] + styleWrap(inner, style) + m[3];
    } else if (raw.mention_user) {
      out += `[@用户](feishu-user:${raw.mention_user.user_id})`;
    } else if (raw.mention_doc) {
      const url = raw.mention_doc.url ? decodeUrl(raw.mention_doc.url) : `feishu-doc:${raw.mention_doc.token ?? ''}`;
      out += `[${escapeText(raw.mention_doc.title ?? '文档')}](${url})`;
    } else if (raw.equation) {
      out += `$${(raw.equation.content ?? '').trim()}$`;
    } else {
      const kind = Object.keys(raw).find((k) => k !== 'text_element_style') ?? 'unknown';
      out += `「飞书内容：${kind.replace(/_/g, ' ')} 未转换」`;
    }
  }
  return out;
}

function elementsOf(block: FeishuBlock): unknown {
  for (const key of ['text', 'bullet', 'ordered', 'code', 'quote', 'todo', ...Array.from({ length: 9 }, (_, i) => `heading${i + 1}`)]) {
    const payload = block[key] as { elements?: unknown } | undefined;
    if (payload && typeof payload === 'object') return payload.elements;
  }
  return [];
}

function plainText(block: FeishuBlock): string {
  const elements = elementsOf(block);
  if (!Array.isArray(elements)) return '';
  return (elements as TextElement[]).map((e) => e.text_run?.content ?? e.equation?.content ?? e.mention_doc?.title ?? '').join('');
}

// ---------------------------------------------------------------------------------------
// Blocks → Markdown
// ---------------------------------------------------------------------------------------

export type BlockIndex = ReadonlyMap<string, FeishuBlock>;

export function indexBlocks(blocks: readonly FeishuBlock[]): Map<string, FeishuBlock> {
  return new Map(blocks.map((b) => [b.block_id, b]));
}

function placeholder(block: FeishuBlock): string {
  return `> 「飞书内容：${KIND_NAMES[block.block_type] ?? `块类型 ${block.block_type}`} 未转换」`;
}

function cellText(index: BlockIndex, cellId: string): string {
  const cell = index.get(cellId);
  if (!cell) return '';
  const parts = (cell.children ?? []).map((id) => {
    const child = index.get(id);
    if (!child) return '';
    const level = headingLevel(child);
    if (child.block_type === BLOCK.text || level !== null || child.block_type === BLOCK.bullet || child.block_type === BLOCK.ordered) return renderInline(elementsOf(child));
    return renderBlocks(index, [id], '').replace(/\n+/g, ' ');
  });
  return parts.join('<br>').replace(/\|/g, '\\|');
}

function renderTable(index: BlockIndex, block: FeishuBlock): string {
  const property = (block.table as { property?: { row_size?: number; column_size?: number } } | undefined)?.property ?? {};
  const cells = (block.table as { cells?: string[] } | undefined)?.cells ?? block.children ?? [];
  const cols = Math.max(1, property.column_size ?? 1);
  const rows = Math.max(1, property.row_size ?? Math.ceil(cells.length / cols));
  const lines: string[] = [];
  for (let r = 0; r < rows; r += 1) {
    const row: string[] = [];
    for (let c = 0; c < cols; c += 1) row.push(cellText(index, cells[r * cols + c] ?? '') || ' ');
    lines.push(`| ${row.join(' | ')} |`);
    if (r === 0) lines.push(`|${' --- |'.repeat(cols)}`);
  }
  return lines.join('\n');
}

/** Render `ids` (siblings) and their subtrees; `indent` prefixes every line (nested lists). */
export function renderBlocks(index: BlockIndex, ids: readonly string[], indent = ''): string {
  const chunks: string[] = [];
  let ordinal = 0;
  for (const id of ids) {
    const block = index.get(id);
    if (!block) continue;
    if (block.block_type !== BLOCK.ordered) ordinal = 0;
    const children = block.children ?? [];
    const level = headingLevel(block);
    let text: string;
    if (level !== null) {
      text = `${'#'.repeat(Math.min(level, 6))}${level > 6 ? ` <!-- h${level} -->` : ''} ${renderInline(elementsOf(block))}`;
      if (children.length) text += '\n\n' + renderBlocks(index, children);
    } else {
      switch (block.block_type) {
        case BLOCK.page:
          text = renderBlocks(index, children);
          break;
        case BLOCK.text:
          text = renderInline(elementsOf(block));
          if (children.length) text += '\n\n' + renderBlocks(index, children, '  ');
          break;
        case BLOCK.bullet:
        case BLOCK.ordered:
        case BLOCK.todo: {
          let marker = '- ';
          if (block.block_type === BLOCK.ordered) {
            ordinal += 1;
            marker = `${ordinal}. `;
          } else if (block.block_type === BLOCK.todo) {
            const done = (block.todo as { style?: { done?: boolean } } | undefined)?.style?.done === true;
            marker = done ? '- [x] ' : '- [ ] ';
          }
          text = marker + renderInline(elementsOf(block));
          if (children.length) text += '\n' + renderBlocks(index, children, ' '.repeat(block.block_type === BLOCK.ordered ? 3 : 2)).replace(/\n\n/g, '\n');
          break;
        }
        case BLOCK.code: {
          const language = CODE_LANGUAGES[(block.code as { style?: { language?: number } } | undefined)?.style?.language ?? 1] ?? '';
          const body = plainText(block);
          const fence = body.includes('```') ? '~~~~' : '```';
          text = `${fence}${language}\n${body.replace(/\n$/, '')}\n${fence}`;
          break;
        }
        case BLOCK.quote:
          text = renderInline(elementsOf(block)).split('\n').map((l) => `> ${l}`).join('\n');
          break;
        case BLOCK.quoteContainer:
          text = renderBlocks(index, children).split('\n').map((l) => (l ? `> ${l}` : '>')).join('\n');
          break;
        case BLOCK.callout: {
          const emoji = (block.callout as { emoji_id?: string } | undefined)?.emoji_id ?? '';
          const body = renderBlocks(index, children);
          text = [`> [!callout]${emoji ? ` ${emoji}` : ''}`, ...body.split('\n').map((l) => (l ? `> ${l}` : '>'))].join('\n');
          break;
        }
        case BLOCK.divider:
          text = '---';
          break;
        case BLOCK.image: {
          const token = (block.image as { token?: string } | undefined)?.token ?? '';
          text = `![image](feishu-image:${token})`;
          break;
        }
        case BLOCK.table:
          text = renderTable(index, block);
          break;
        case BLOCK.tableCell:
          text = renderBlocks(index, children);
          break;
        case BLOCK.grid:
        case BLOCK.gridColumn:
          // Layout containers: their content is ordinary blocks.
          text = renderBlocks(index, children);
          break;
        default:
          text = placeholder(block);
      }
    }
    chunks.push(indent ? text.split('\n').map((l) => (l ? indent + l : l)).join('\n') : text);
  }
  return chunks.filter((c) => c.length > 0).join('\n\n');
}

/** A whole document (root = the page block, `block_id === docToken`). */
export function blocksToMarkdown(blocks: readonly FeishuBlock[], rootId?: string): string {
  const index = indexBlocks(blocks);
  const root = rootId ? index.get(rootId) : blocks.find((b) => b.block_type === BLOCK.page);
  if (!root) return renderBlocks(index, blocks.filter((b) => !b.parent_id).map((b) => b.block_id));
  return renderBlocks(index, root.children ?? []);
}

/** Normalized Markdown → `sha256:<hex>`. */
export function fingerprint(markdown: string): string {
  const normalized = markdown.normalize('NFC').split('\n').map((l) => l.replace(/\s+$/, '')).join('\n').replace(/\n{3,}/g, '\n\n').trim();
  return `sha256:${createHash('sha256').update(normalized, 'utf8').digest('hex')}`;
}

// ---------------------------------------------------------------------------------------
// Sections
// ---------------------------------------------------------------------------------------

export const PREAMBLE_KEY = '_preamble';
/** The system status callout's first line starts with this. */
export const STATUS_MARKER = '【Design Loom】';

export interface Section {
  /** Heading block id, or `_preamble` (blocks before the first heading). */
  key: string;
  headingBlockId: string | null;
  heading: string;
  level: number | null;
  /** Top-level block ids, heading first. */
  blockIds: string[];
  markdown: string;
  fp: string;
  /** Everything after the heading (the whole section for the preamble). */
  bodyFp: string;
  /**
   * The section holds content that does not survive Markdown (images, embedded
   * sheets/boards, layout grids, doc mentions, unknown blocks). The writer
   * never replaces or deletes such a section (review 2026-11-20, item 2).
   */
  lossy: boolean;
}

/** Normalized heading text used to match agent sections to document sections. */
export function headingMatchKey(text: string): string {
  return text.normalize('NFKC').replace(/[\s*_`~#]+/g, ' ').trim().toLowerCase();
}

/** Block types whose Markdown rendering converts back to the same block. */
const ROUND_TRIP_TYPES: ReadonlySet<number> = new Set([
  BLOCK.text, 3, 4, 5, 6, 7, 8, 9, 10, 11, BLOCK.bullet, BLOCK.ordered, BLOCK.code, BLOCK.quote, BLOCK.todo,
  BLOCK.callout, BLOCK.divider, BLOCK.table, BLOCK.tableCell, BLOCK.quoteContainer,
]);

function lossyInline(block: FeishuBlock): boolean {
  const elements = elementsOf(block);
  if (!Array.isArray(elements)) return false;
  return (elements as TextElement[]).some((e) => !(e && (e.text_run || e.equation || e.mention_user)));
}

/** Does this block, or anything under it, fail to survive a Markdown round trip? */
export function isLossy(index: BlockIndex, id: string): boolean {
  const block = index.get(id);
  if (!block) return true;
  if (!ROUND_TRIP_TYPES.has(block.block_type) && headingLevel(block) === null) return true;
  if (lossyInline(block)) return true;
  return (block.children ?? []).some((child) => isLossy(index, child));
}

/**
 * The system status callout: a top-level callout whose first non-empty line
 * starts with the marker (Feishu may prepend an empty paragraph inside callouts).
 */
export function isStatusCallout(index: BlockIndex, block: FeishuBlock | undefined): boolean {
  if (!block || block.block_type !== BLOCK.callout) return false;
  for (const childId of block.children ?? []) {
    const child = index.get(childId);
    if (!child) continue;
    const text = plainText(child).trim();
    if (!text) continue;
    return text.startsWith(STATUS_MARKER);
  }
  return false;
}

/** Split top-level ids into sections; leading status callout(s) at index 0..k-1 are skipped and reported. */
export function sectionize(
  index: BlockIndex,
  topIds: readonly string[],
): { sections: Section[]; statusId: string | null; duplicateStatusIds: string[] } {
  const sections: Section[] = [];
  let leadingStatusCount = 0;
  while (
    leadingStatusCount < topIds.length &&
    isStatusCallout(index, index.get(topIds[leadingStatusCount]!))
  ) {
    leadingStatusCount += 1;
  }
  const statusId = leadingStatusCount > 0 ? topIds[0]! : null;
  const duplicateStatusIds =
    leadingStatusCount > 1 ? topIds.slice(1, leadingStatusCount) : [];
  let current: Section | null = null;
  const finish = () => {
    if (!current) return;
    current.markdown = renderBlocks(index, current.blockIds);
    current.fp = fingerprint(current.markdown);
    current.bodyFp = fingerprint(renderBlocks(index, current.headingBlockId ? current.blockIds.slice(1) : current.blockIds));
    current.lossy = current.blockIds.some((id) => isLossy(index, id));
    sections.push(current);
  };
  for (const id of leadingStatusCount > 0 ? topIds.slice(leadingStatusCount) : topIds) {
    const block = index.get(id);
    if (!block) continue;
    const level = headingLevel(block);
    if (level !== null) {
      finish();
      current = { key: id, headingBlockId: id, heading: plainText(block), level, blockIds: [id], markdown: '', fp: '', bodyFp: '', lossy: false };
    } else {
      if (!current) current = { key: PREAMBLE_KEY, headingBlockId: null, heading: '', level: null, blockIds: [], markdown: '', fp: '', bodyFp: '', lossy: false };
      current.blockIds.push(id);
    }
  }
  finish();
  return { sections, statusId, duplicateStatusIds };
}

/** Fingerprint of a body slice (used to recognise a half-applied replace). */
export function bodyFingerprint(index: BlockIndex, ids: readonly string[]): string {
  return fingerprint(renderBlocks(index, ids));
}

// ---------------------------------------------------------------------------------------
// Markdown → blocks (local converter)
// ---------------------------------------------------------------------------------------

export interface ConvertedBlocks {
  firstLevelBlockIds: string[];
  blocks: FeishuBlock[];
}

interface InlineCtx {
  style: TextStyle;
}

function pushRun(out: TextElement[], content: string, style: TextStyle): void {
  if (!content) return;
  const clean: TextStyle = {};
  for (const [k, v] of Object.entries(style)) if (v) (clean as Record<string, unknown>)[k] = v;
  const last = out[out.length - 1];
  if (last?.text_run && JSON.stringify(last.text_run.text_element_style ?? {}) === JSON.stringify(clean)) {
    last.text_run.content += content;
    return;
  }
  out.push({ text_run: { content, ...(Object.keys(clean).length ? { text_element_style: clean } : {}) } });
}

/** Find the matching closing marker at the same nesting level, skipping escapes. */
function findClose(text: string, from: number, marker: string): number {
  for (let i = from; i <= text.length - marker.length; i += 1) {
    if (text[i] === '\\') {
      i += 1;
      continue;
    }
    if (text[i] === '`') {
      const end = text.indexOf('`', i + 1);
      if (end > i) {
        i = end;
        continue;
      }
    }
    if (text.startsWith(marker, i) && i > from) return i;
  }
  return -1;
}

function parseInlineInto(text: string, ctx: InlineCtx, out: TextElement[]): void {
  let buf = '';
  const flush = () => {
    pushRun(out, buf, ctx.style);
    buf = '';
  };
  let i = 0;
  while (i < text.length) {
    const ch = text[i]!;
    if (ch === '\\' && i + 1 < text.length) {
      buf += text[i + 1];
      i += 2;
      continue;
    }
    if (ch === '`') {
      const end = text.indexOf('`', i + 1);
      if (end > i) {
        flush();
        pushRun(out, text.slice(i + 1, end), { ...ctx.style, inline_code: true });
        i = end + 1;
        continue;
      }
    }
    if (ch === '$') {
      const end = findClose(text, i + 1, '$');
      if (end > i + 1) {
        flush();
        out.push({ equation: { content: text.slice(i + 1, end) } });
        i = end + 1;
        continue;
      }
    }
    if (ch === '[') {
      const close = findClose(text, i + 1, ']');
      if (close > i && text[close + 1] === '(') {
        const end = text.indexOf(')', close + 2);
        if (end > close) {
          const label = text.slice(i + 1, close);
          const url = text.slice(close + 2, end).trim();
          flush();
          if (url.startsWith('feishu-user:')) {
            out.push({ mention_user: { user_id: url.slice('feishu-user:'.length) } });
          } else {
            parseInlineInto(label, { style: { ...ctx.style, link: { url: encodeURIComponent(url) } } }, out);
          }
          i = end + 1;
          continue;
        }
      }
    }
    if (text.startsWith('<u>', i)) {
      const end = text.indexOf('</u>', i + 3);
      if (end > i) {
        flush();
        parseInlineInto(text.slice(i + 3, end), { style: { ...ctx.style, underline: true } }, out);
        i = end + 4;
        continue;
      }
    }
    const markers: Array<[string, keyof TextStyle]> = [['**', 'bold'], ['__', 'bold'], ['~~', 'strikethrough'], ['*', 'italic'], ['_', 'italic']];
    let matched = false;
    for (const [marker, key] of markers) {
      if (!text.startsWith(marker, i)) continue;
      const end = findClose(text, i + marker.length, marker);
      if (end !== -1) {
        flush();
        parseInlineInto(text.slice(i + marker.length, end), { style: { ...ctx.style, [key]: true } }, out);
        i = end + marker.length;
        matched = true;
      }
      break;
    }
    if (matched) continue;
    buf += ch;
    i += 1;
  }
  flush();
}

export function parseInline(text: string): TextElement[] {
  const out: TextElement[] = [];
  parseInlineInto(text, { style: {} }, out);
  return out;
}

class BlockBuilder {
  readonly blocks: FeishuBlock[] = [];
  private seq = 0;

  add(block: Omit<FeishuBlock, 'block_id'>, parent: FeishuBlock | null): FeishuBlock {
    this.seq += 1;
    const full = { block_id: `tmp_${this.seq}`, ...block } as FeishuBlock;
    if (parent) {
      full.parent_id = parent.block_id;
      (parent.children ??= []).push(full.block_id);
    }
    this.blocks.push(full);
    return full;
  }
}

const LIST_RE = /^(\s*)(?:([-*+])|(\d+)[.)])\s+(\[[ xX]\]\s+)?(.*)$/;

function textKey(type: number): string {
  if (type >= BLOCK.heading1 && type <= BLOCK.heading9) return `heading${type - BLOCK.heading1 + 1}`;
  return ({ [BLOCK.text]: 'text', [BLOCK.bullet]: 'bullet', [BLOCK.ordered]: 'ordered', [BLOCK.code]: 'code', [BLOCK.quote]: 'quote', [BLOCK.todo]: 'todo' } as Record<number, string>)[type] ?? 'text';
}

function splitRow(line: string): string[] {
  const cells: string[] = [];
  let buf = '';
  const body = line.trim().replace(/^\|/, '').replace(/\|$/, '');
  for (let i = 0; i < body.length; i += 1) {
    if (body[i] === '\\' && body[i + 1] === '|') {
      buf += '|';
      i += 1;
      continue;
    }
    if (body[i] === '|') {
      cells.push(buf.trim());
      buf = '';
      continue;
    }
    buf += body[i];
  }
  cells.push(buf.trim());
  return cells;
}

function parseLines(lines: string[], builder: BlockBuilder, parent: FeishuBlock | null, top: string[]): void {
  const emit = (block: Omit<FeishuBlock, 'block_id'>): FeishuBlock => {
    const created = builder.add(block, parent);
    if (!parent) top.push(created.block_id);
    return created;
  };
  const textBlock = (type: number, text: string, extra: Record<string, unknown> = {}) =>
    emit({ block_type: type, [textKey(type)]: { elements: parseInline(text), ...extra } });
  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    if (!line.trim()) {
      i += 1;
      continue;
    }
    const fence = /^(\s*)(```+|~~~+)\s*([\w+#.-]*)\s*$/.exec(line);
    if (fence) {
      const close = fence[2]!;
      const body: string[] = [];
      i += 1;
      while (i < lines.length && lines[i]!.trim() !== close) body.push(lines[i++]!);
      i += 1;
      const language = CODE_LANGUAGE_IDS[fence[3]!.toLowerCase()] ?? 1;
      emit({ block_type: BLOCK.code, code: { elements: [{ text_run: { content: body.join('\n') } }], style: { language } } });
      continue;
    }
    const heading = /^(#{1,6})\s+(?:<!-- h(\d) -->\s*)?(.*?)\s*#*\s*$/.exec(line);
    if (heading) {
      const level = heading[2] ? Number(heading[2]) : heading[1]!.length;
      textBlock(BLOCK.heading1 + Math.min(Math.max(level, 1), 9) - 1, heading[3]!);
      i += 1;
      continue;
    }
    if (/^\s*(?:---+|\*\*\*+|___+)\s*$/.test(line)) {
      emit({ block_type: BLOCK.divider, divider: {} });
      i += 1;
      continue;
    }
    if (/^\s*>/.test(line)) {
      const inner: string[] = [];
      while (i < lines.length && /^\s*>/.test(lines[i]!)) inner.push(lines[i++]!.replace(/^\s*> ?/, ''));
      const calloutHead = /^\[!callout\]\s*(\S*)\s*$/.exec(inner[0] ?? '');
      const container = calloutHead
        ? emit({ block_type: BLOCK.callout, callout: { background_color: 5, ...(calloutHead[1] ? { emoji_id: calloutHead[1] } : {}) } })
        : emit({ block_type: BLOCK.quoteContainer, quote_container: {} });
      parseLines(calloutHead ? inner.slice(1) : inner, builder, container, []);
      continue;
    }
    const image = /^\s*!\[([^\]]*)\]\(([^)]+)\)\s*$/.exec(line);
    if (image) {
      // Images cannot be created without an upload: keep a visible link.
      textBlock(BLOCK.text, `[图片：${image[1] || 'image'}](${image[2]})`);
      i += 1;
      continue;
    }
    if (/^\s*\|/.test(line) && i + 1 < lines.length && /^\s*\|?\s*:?-{3,}/.test(lines[i + 1]!)) {
      const header = splitRow(line);
      const rows: string[][] = [header];
      i += 2;
      while (i < lines.length && /^\s*\|/.test(lines[i]!)) rows.push(splitRow(lines[i++]!));
      const cols = header.length;
      const table = emit({ block_type: BLOCK.table, table: { property: { row_size: rows.length, column_size: cols } } });
      const cells: string[] = [];
      for (const row of rows) {
        for (let c = 0; c < cols; c += 1) {
          const cell = builder.add({ block_type: BLOCK.tableCell, table_cell: {} }, table);
          cells.push(cell.block_id);
          for (const part of (row[c] ?? '').split(/<br\s*\/?>/)) {
            builder.add({ block_type: BLOCK.text, text: { elements: parseInline(part.trim()) } }, cell);
          }
        }
      }
      (table.table as Record<string, unknown>).cells = cells;
      continue;
    }
    const list = LIST_RE.exec(line);
    if (list) {
      const indent = list[1]!.length;
      const type = list[4] ? BLOCK.todo : list[3] ? BLOCK.ordered : BLOCK.bullet;
      const extra = list[4] ? { style: { done: /x/i.test(list[4]) } } : {};
      const item = textBlock(type, list[5]!, extra);
      i += 1;
      const nested: string[] = [];
      while (i < lines.length && (lines[i]!.trim() === '' ? i + 1 < lines.length && /^\s+/.test(lines[i + 1]!) && lines[i + 1]!.search(/\S/) > indent : lines[i]!.search(/\S/) > indent)) {
        nested.push(lines[i++]!);
      }
      if (nested.length) {
        const cut = Math.min(...nested.filter((l) => l.trim()).map((l) => l.search(/\S/)));
        parseLines(nested.map((l) => l.slice(cut)), builder, item, []);
      }
      continue;
    }
    const para: string[] = [line.trim()];
    i += 1;
    while (i < lines.length && lines[i]!.trim() && !/^(\s*)(```|~~~|#{1,6}\s|>|\|)/.test(lines[i]!) && !LIST_RE.test(lines[i]!) && !/^\s*(?:---+|\*\*\*+)\s*$/.test(lines[i]!)) {
      para.push(lines[i++]!.trim());
    }
    textBlock(BLOCK.text, para.join('\n'));
  }
}

export function markdownToBlocks(markdown: string): ConvertedBlocks {
  const builder = new BlockBuilder();
  const top: string[] = [];
  parseLines(markdown.replace(/\r\n?/g, '\n').split('\n'), builder, null, top);
  return { firstLevelBlockIds: top, blocks: builder.blocks };
}

/**
 * Make converted/copied blocks insertable with `…/descendant`: drop read-only
 * fields, the table `merge_info` (research §J: insert fails with it) and the
 * computed `cells` list (the children carry the cells).
 */
export function insertable(block: FeishuBlock): FeishuBlock {
  const out: FeishuBlock = { block_id: block.block_id, block_type: block.block_type };
  if (block.children?.length) out.children = [...block.children];
  for (const [key, value] of Object.entries(block)) {
    if (['block_id', 'block_type', 'children', 'parent_id', 'comment_ids'].includes(key)) continue;
    out[key] = value && typeof value === 'object' ? JSON.parse(JSON.stringify(value)) : value;
  }
  const table = out.table as { property?: Record<string, unknown>; cells?: unknown } | undefined;
  if (table) {
    if (table.property) delete table.property.merge_info;
    delete table.cells;
  }
  return out;
}

/** Block types `…/descendant` can recreate from their payload (copy / snapshot). */
export const COPYABLE_TYPES: ReadonlySet<number> = new Set([
  BLOCK.text, 3, 4, 5, 6, 7, 8, 9, 10, 11, BLOCK.bullet, BLOCK.ordered, BLOCK.code, BLOCK.quote, BLOCK.todo, BLOCK.callout, BLOCK.divider,
  BLOCK.grid, BLOCK.gridColumn, BLOCK.table, BLOCK.tableCell, BLOCK.quoteContainer,
]);

export function placeholderTextBlock(block: FeishuBlock): FeishuBlock {
  return { block_id: block.block_id, block_type: BLOCK.text, text: { elements: [{ text_run: { content: `「未复制：${KIND_NAMES[block.block_type] ?? (block.block_type === BLOCK.image ? '图片' : `块类型 ${block.block_type}`)}」` } }] } };
}

export function textElements(text: string, style?: TextStyle): TextElement[] {
  return [{ text_run: { content: text, ...(style ? { text_element_style: style } : {}) } }];
}
