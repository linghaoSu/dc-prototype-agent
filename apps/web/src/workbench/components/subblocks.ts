export type SectionGranularity = 'section' | 'subheading' | 'block';

export interface PrdSubblock {
  id: string;
  anchorCode: string;
  title: string | null;
  level: 0 | 3 | 4;
  body: string;
}

/**
 * Splits a section's Markdown body into sub-blocks according to the chosen
 * per-section granularity:
 * - `'section'`: keep the whole section intact (returns `[]`).
 * - `'subheading'`: split at `###` / `####` headings (default when present).
 * - `'block'`: split down to atomic Markdown blocks (subheadings, paragraphs,
 *   lists, HTML/GFM tables, code fences) so one requirement can mix granularities.
 */
export function splitSectionIntoSubblocks(
  body: string,
  sectionId: string,
  granularity: 'auto' | SectionGranularity = 'auto',
): PrdSubblock[] {
  if (granularity === 'section') return [];

  const normalized = body.replace(/\r\n?/g, '\n');
  const lines = normalized.split('\n');

  let inFence = false;
  let hasSubheading = false;
  for (const line of lines) {
    if (line.trim().startsWith('```')) {
      inFence = !inFence;
      continue;
    }
    if (!inFence && /^#{3,4}\s+\S/.test(line.trim())) {
      hasSubheading = true;
      break;
    }
  }

  const effectiveMode: SectionGranularity =
    granularity === 'auto' ? (hasSubheading ? 'subheading' : 'section') : granularity;

  if (effectiveMode === 'section') return [];

  if (effectiveMode === 'subheading') {
    if (!hasSubheading) return [];
    const blocks: PrdSubblock[] = [];
    let currentTitle: string | null = null;
    let currentLevel: 0 | 3 | 4 = 0;
    let currentLines: string[] = [];
    let subIndex = 0;

    const flush = () => {
      const content = currentLines.join('\n').trim();
      if (!currentTitle && !content) return;
      subIndex += 1;
      blocks.push({
        id: `${sectionId}::b${subIndex}`,
        anchorCode: `B${subIndex}`,
        title: currentTitle,
        level: currentLevel,
        body: content,
      });
    };

    inFence = false;
    for (const line of lines) {
      const trimmed = line.trim();
      if (trimmed.startsWith('```')) {
        inFence = !inFence;
        currentLines.push(line);
        continue;
      }
      if (!inFence) {
        const m = /^(#{3,4})\s+(.+?)\s*$/.exec(trimmed);
        if (m) {
          flush();
          currentLevel = m[1]!.length === 4 ? 4 : 3;
          currentTitle = m[2]!;
          currentLines = [];
          continue;
        }
      }
      currentLines.push(line);
    }
    flush();
    return blocks;
  }

  // 'block' mode: split into atomic blocks (headings attach to their immediate block;
  // blank lines, HTML tables, and fenced code blocks form discrete blocks).
  const blocks: PrdSubblock[] = [];
  let pendingHeading: { title: string; level: 3 | 4 } | null = null;
  let buf: string[] = [];
  let subIndex = 0;
  inFence = false;

  const flushBlock = () => {
    const content = buf.join('\n').trim();
    if (!content && !pendingHeading) return;
    subIndex += 1;
    blocks.push({
      id: `${sectionId}::b${subIndex}`,
      anchorCode: `B${subIndex}`,
      title: pendingHeading?.title ?? null,
      level: pendingHeading?.level ?? 0,
      body: content,
    });
    pendingHeading = null;
    buf = [];
  };

  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.startsWith('```')) {
      if (!inFence && buf.length > 0) flushBlock();
      inFence = !inFence;
      buf.push(line);
      if (!inFence) flushBlock();
      continue;
    }
    if (inFence) {
      buf.push(line);
      continue;
    }
    const headingMatch = /^(#{3,4})\s+(.+?)\s*$/.exec(trimmed);
    if (headingMatch) {
      flushBlock();
      pendingHeading = {
        level: headingMatch[1]!.length === 4 ? 4 : 3,
        title: headingMatch[2]!,
      };
      continue;
    }
    if (trimmed.startsWith('<table')) {
      if (buf.length > 0) flushBlock();
      buf.push(line);
      if (trimmed.includes('</table>')) flushBlock();
      continue;
    }
    if (trimmed === '') {
      if (buf.length > 0) flushBlock();
      continue;
    }
    buf.push(line);
  }
  flushBlock();

  return blocks.length > 1 ? blocks : [];
}
