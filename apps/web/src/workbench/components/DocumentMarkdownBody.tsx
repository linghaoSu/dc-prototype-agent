import { Fragment, type ReactNode } from 'react';

interface ParsedHtmlCell {
  tag: 'th' | 'td';
  rowSpan?: number;
  colSpan?: number;
  text: string;
}

interface ParsedHtmlRow {
  section: 'thead' | 'tbody';
  cells: ParsedHtmlCell[];
}

function decodeHtmlEntities(raw: string): string {
  return raw
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'");
}

/** Render a cell's inline HTML subset (`<br>`, `<b>`, `<strong>`, `<code>`) safely as React nodes. */
function renderInlineHtmlCell(raw: string, keyPrefix: string): ReactNode[] {
  const parts = raw.split(/(<br\s*\/?>|<\/?(?:b|strong|code)>)/gi);
  const nodes: ReactNode[] = [];
  let bold = false;
  let code = false;
  let idx = 0;

  for (const part of parts) {
    if (!part) continue;
    const lower = part.toLowerCase();
    if (/^<br\s*\/?>$/.test(lower)) {
      nodes.push(<br key={`${keyPrefix}-br-${idx++}`} />);
      continue;
    }
    if (lower === '<b>' || lower === '<strong>') {
      bold = true;
      continue;
    }
    if (lower === '</b>' || lower === '</strong>') {
      bold = false;
      continue;
    }
    if (lower === '<code>') {
      code = true;
      continue;
    }
    if (lower === '</code>') {
      code = false;
      continue;
    }
    const clean = decodeHtmlEntities(part.replace(/<[^>]+>/g, ''));
    if (!clean) continue;
    if (code) {
      nodes.push(<code key={`${keyPrefix}-c-${idx++}`} className="wb-doc-inline-code">{clean}</code>);
    } else if (bold) {
      nodes.push(<strong key={`${keyPrefix}-b-${idx++}`}>{clean}</strong>);
    } else {
      nodes.push(<Fragment key={`${keyPrefix}-t-${idx++}`}>{renderInlineMarkdown(clean, `${keyPrefix}-m-${idx}`)}</Fragment>);
    }
  }
  return nodes;
}

/** Parse a Feishu HTML `<table>...</table>` block into structured rows preserving `rowspan`/`colspan`. */
function parseHtmlTable(tableHtml: string): ParsedHtmlRow[] {
  const rows: ParsedHtmlRow[] = [];
  const headMatch = /<thead[^>]*>([\s\S]*?)<\/thead>/i.exec(tableHtml);
  const bodyMatch = /<tbody[^>]*>([\s\S]*?)<\/tbody>/i.exec(tableHtml);

  const extractRows = (chunk: string, section: 'thead' | 'tbody') => {
    const trRe = /<tr[^>]*>([\s\S]*?)<\/tr>/gi;
    let trMatch: RegExpExecArray | null;
    while ((trMatch = trRe.exec(chunk)) !== null) {
      const cells: ParsedHtmlCell[] = [];
      const cellRe = /<(th|td)([^>]*)>([\s\S]*?)<\/\1>/gi;
      let cellMatch: RegExpExecArray | null;
      while ((cellMatch = cellRe.exec(trMatch[1] ?? '')) !== null) {
        const tag = cellMatch[1]!.toLowerCase() as 'th' | 'td';
        const attrs = cellMatch[2] ?? '';
        const rsMatch = /\browspan\s*=\s*["']?(\d+)["']?/i.exec(attrs);
        const csMatch = /\bcolspan\s*=\s*["']?(\d+)["']?/i.exec(attrs);
        const rowSpan = rsMatch ? Math.max(1, Number.parseInt(rsMatch[1]!, 10)) : undefined;
        const colSpan = csMatch ? Math.max(1, Number.parseInt(csMatch[1]!, 10)) : undefined;
        cells.push({
          tag,
          ...(rowSpan && rowSpan > 1 ? { rowSpan } : {}),
          ...(colSpan && colSpan > 1 ? { colSpan } : {}),
          text: (cellMatch[3] ?? '').trim(),
        });
      }
      if (cells.length > 0) rows.push({ section, cells });
    }
  };

  if (headMatch) extractRows(headMatch[1] ?? '', 'thead');
  if (bodyMatch) {
    extractRows(bodyMatch[1] ?? '', 'tbody');
  } else if (!headMatch) {
    extractRows(tableHtml, 'tbody');
  }
  return rows;
}

/** Render inline Markdown (`code`, **bold**, [label](https://...), bare https:// URLs) safely. */
export function renderInlineMarkdown(text: string, keyPrefix: string): ReactNode[] {
  const tokenRe = /(`[^`\n]+`|\*\*[^*\n]+\*\*|\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)|\[([^\]\n]+)\]\((\/[^\s)]+)\)|(https?:\/\/[^\s<>()]+))/g;
  const result: ReactNode[] = [];
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  let idx = 0;

  while ((match = tokenRe.exec(text)) !== null) {
    if (match.index > lastIndex) {
      result.push(text.slice(lastIndex, match.index));
    }
    const token = match[0];
    if (token.startsWith('`') && token.endsWith('`')) {
      result.push(
        <code key={`${keyPrefix}-code-${idx++}`} className="wb-doc-inline-code">
          {token.slice(1, -1)}
        </code>,
      );
    } else if (token.startsWith('**') && token.endsWith('**')) {
      result.push(
        <strong key={`${keyPrefix}-strong-${idx++}`}>
          {token.slice(2, -2)}
        </strong>,
      );
    } else if (match[2] && match[3]) {
      result.push(
        <a
          key={`${keyPrefix}-link-${idx++}`}
          className="wb-doc-link"
          href={match[3]}
          target="_blank"
          rel="noopener noreferrer"
          onClick={(event) => event.stopPropagation()}
        >
          {match[2]}
        </a>,
      );
    } else if (match[4] && match[5]) {
      result.push(
        <code key={`${keyPrefix}-wspath-${idx++}`} className="wb-doc-inline-code" title={match[5]}>
          {match[4]}
        </code>,
      );
    } else if (match[6]) {
      result.push(
        <a
          key={`${keyPrefix}-url-${idx++}`}
          className="wb-doc-link"
          href={match[6]}
          target="_blank"
          rel="noopener noreferrer"
          onClick={(event) => event.stopPropagation()}
        >
          {match[6]}
        </a>,
      );
    }
    lastIndex = match.index + token.length;
  }

  if (lastIndex < text.length) {
    result.push(text.slice(lastIndex));
  }
  return result.length > 0 ? result : [text];
}

function isPipeRow(line: string): boolean {
  const trimmed = line.trim();
  return trimmed.startsWith('|') && trimmed.endsWith('|') && trimmed.includes('|');
}

function isPipeSeparator(line: string): boolean {
  const trimmed = line.trim().replace(/^\|/, '').replace(/\|$/, '');
  if (!trimmed) return false;
  return trimmed.split('|').every((cell) => /^:?-+:?$/.test(cell.trim()));
}

function splitPipeRow(line: string): string[] {
  return line
    .trim()
    .replace(/^\|/, '')
    .replace(/\|$/, '')
    .split('|')
    .map((cell) => cell.trim());
}

/**
 * Safe pure-React renderer for requirement section bodies.
 * Supports Feishu HTML merged-cell `<table>`, GFM pipe tables, subheadings,
 * bullet/ordered lists, blockquotes, fenced code blocks, and inline formatting.
 */
export function DocumentMarkdownBody({
  content,
  sectionId,
}: {
  content: string;
  sectionId: string;
}) {
  const lines = content.replace(/\r\n/g, '\n').split('\n');
  const blocks: ReactNode[] = [];
  let i = 0;
  let blockIdx = 0;

  while (i < lines.length) {
    const rawLine = lines[i] ?? '';
    const trimmed = rawLine.trim();
    if (!trimmed) {
      i += 1;
      continue;
    }

    // 1. Fenced code block
    if (trimmed.startsWith('```')) {
      const codeLines: string[] = [];
      i += 1;
      while (i < lines.length && !(lines[i] ?? '').trim().startsWith('```')) {
        codeLines.push(lines[i] ?? '');
        i += 1;
      }
      if (i < lines.length) i += 1;
      blocks.push(
        <pre key={`${sectionId}-pre-${blockIdx++}`} className="wb-doc-code-block">
          <code>{codeLines.join('\n')}</code>
        </pre>,
      );
      continue;
    }

    // 2. Feishu HTML <table>...</table> block (single-line or multi-line)
    if (/^<table\b/i.test(trimmed)) {
      const tableLines: string[] = [rawLine];
      while (!/<\/table>/i.test(tableLines[tableLines.length - 1] ?? '') && i + 1 < lines.length) {
        i += 1;
        tableLines.push(lines[i] ?? '');
      }
      i += 1;
      const parsedRows = parseHtmlTable(tableLines.join('\n'));
      if (parsedRows.length > 0) {
        const headRows = parsedRows.filter((r) => r.section === 'thead');
        const bodyRows = parsedRows.filter((r) => r.section === 'tbody');
        const keyBase = `${sectionId}-htbl-${blockIdx++}`;
        blocks.push(
          <div key={keyBase} className="wb-table-wrap wb-doc-table-wrap">
            <table className="wb-table wb-doc-table">
              {headRows.length > 0 && (
                <thead>
                  {headRows.map((row, rIdx) => (
                    <tr key={`${keyBase}-hr-${rIdx}`}>
                      {row.cells.map((cell, cIdx) => (
                        <th key={`${keyBase}-hc-${rIdx}-${cIdx}`} rowSpan={cell.rowSpan} colSpan={cell.colSpan}>
                          {renderInlineHtmlCell(cell.text, `${keyBase}-hc-${rIdx}-${cIdx}`)}
                        </th>
                      ))}
                    </tr>
                  ))}
                </thead>
              )}
              {bodyRows.length > 0 && (
                <tbody>
                  {bodyRows.map((row, rIdx) => (
                    <tr key={`${keyBase}-br-${rIdx}`}>
                      {row.cells.map((cell, cIdx) => {
                        const CellTag = cell.tag;
                        return (
                          <CellTag key={`${keyBase}-bc-${rIdx}-${cIdx}`} rowSpan={cell.rowSpan} colSpan={cell.colSpan}>
                            {renderInlineHtmlCell(cell.text, `${keyBase}-bc-${rIdx}-${cIdx}`)}
                          </CellTag>
                        );
                      })}
                    </tr>
                  ))}
                </tbody>
              )}
            </table>
          </div>,
        );
        continue;
      }
    }

    // 3. GFM Markdown pipe table
    if (isPipeRow(trimmed) && i + 1 < lines.length && isPipeSeparator(lines[i + 1] ?? '')) {
      const headers = splitPipeRow(trimmed);
      i += 2;
      const bodyRows: string[][] = [];
      while (i < lines.length && isPipeRow(lines[i] ?? '')) {
        bodyRows.push(splitPipeRow(lines[i] ?? ''));
        i += 1;
      }
      const keyBase = `${sectionId}-mtbl-${blockIdx++}`;
      blocks.push(
        <div key={keyBase} className="wb-table-wrap wb-doc-table-wrap">
          <table className="wb-table wb-doc-table">
            <thead>
              <tr>
                {headers.map((h, hIdx) => (
                  <th key={`${keyBase}-mh-${hIdx}`}>{renderInlineMarkdown(h, `${keyBase}-mh-${hIdx}`)}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {bodyRows.map((row, rIdx) => (
                <tr key={`${keyBase}-mr-${rIdx}`}>
                  {row.map((cell, cIdx) => (
                    <td key={`${keyBase}-mc-${rIdx}-${cIdx}`}>{renderInlineMarkdown(cell, `${keyBase}-mc-${rIdx}-${cIdx}`)}</td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>,
      );
      continue;
    }

    // 4. Subheadings (### / #### / #####)
    const headingMatch = /^(#{1,6})\s+(.+)$/.exec(trimmed);
    if (headingMatch) {
      const level = headingMatch[1]!.length;
      const text = headingMatch[2]!.trim();
      const key = `${sectionId}-h-${blockIdx++}`;
      const cls = level <= 3 ? 'wb-doc-subheading wb-doc-subheading--lg' : 'wb-doc-subheading';
      blocks.push(
        <h4 key={key} className={cls}>
          {renderInlineMarkdown(text, key)}
        </h4>,
      );
      i += 1;
      continue;
    }

    // 5. Blockquote
    if (trimmed.startsWith('>')) {
      const quoteLines: string[] = [];
      while (i < lines.length && (lines[i] ?? '').trim().startsWith('>')) {
        quoteLines.push((lines[i] ?? '').trim().replace(/^>\s?/, ''));
        i += 1;
      }
      const key = `${sectionId}-q-${blockIdx++}`;
      blocks.push(
        <blockquote key={key} className="wb-doc-quote">
          {quoteLines.map((ql, qIdx) => (
            <p key={`${key}-${qIdx}`} className="wb-doc-paragraph">
              {renderInlineMarkdown(ql, `${key}-${qIdx}`)}
            </p>
          ))}
        </blockquote>,
      );
      continue;
    }

    // 6. Unordered list
    if (/^[-*+]\s+/.test(trimmed)) {
      const items: string[] = [];
      while (i < lines.length && /^[-*+]\s+/.test((lines[i] ?? '').trim())) {
        items.push((lines[i] ?? '').trim().replace(/^[-*+]\s+/, ''));
        i += 1;
      }
      const key = `${sectionId}-ul-${blockIdx++}`;
      blocks.push(
        <ul key={key} className="wb-doc-list">
          {items.map((item, itemIdx) => (
            <li key={`${key}-${itemIdx}`}>{renderInlineMarkdown(item, `${key}-${itemIdx}`)}</li>
          ))}
        </ul>,
      );
      continue;
    }

    // 7. Ordered list
    if (/^\d+\.\s+/.test(trimmed)) {
      const items: string[] = [];
      while (i < lines.length && /^\d+\.\s+/.test((lines[i] ?? '').trim())) {
        items.push((lines[i] ?? '').trim().replace(/^\d+\.\s+/, ''));
        i += 1;
      }
      const key = `${sectionId}-ol-${blockIdx++}`;
      blocks.push(
        <ol key={key} className="wb-doc-list wb-doc-list--ordered">
          {items.map((item, itemIdx) => (
            <li key={`${key}-${itemIdx}`}>{renderInlineMarkdown(item, `${key}-${itemIdx}`)}</li>
          ))}
        </ol>,
      );
      continue;
    }

    // 8. Normal paragraph
    const key = `${sectionId}-p-${blockIdx++}`;
    blocks.push(
      <p key={key} className="wb-doc-paragraph">
        {renderInlineMarkdown(trimmed, key)}
      </p>,
    );
    i += 1;
  }

  return <>{blocks}</>;
}
