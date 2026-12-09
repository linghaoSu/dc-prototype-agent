import type {
  LocalizedText,
  RequirementSection,
  TurnDiffLine,
  TurnDiffSummary,
  TurnSectionDiff,
  WorkbenchLocale,
} from '../types';

const MAX_LINES_PER_SECTION = 24;
const MAX_LCS_LINES = 160;

function pickText(text: LocalizedText, locale: WorkbenchLocale): string {
  return locale === 'en' ? text.en : text.zh;
}

function splitMeaningfulLines(body: string): string[] {
  return body
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

function diffLines(beforeLines: readonly string[], afterLines: readonly string[]): TurnDiffLine[] {
  if (beforeLines.length === 0) {
    return afterLines.map((text) => ({ kind: 'add', text }));
  }
  if (afterLines.length === 0) {
    return beforeLines.map((text) => ({ kind: 'del', text }));
  }

  // Use exact LCS for normal-sized sections; fall back to frequency diff for very large tables.
  if (beforeLines.length <= MAX_LCS_LINES && afterLines.length <= MAX_LCS_LINES) {
    const m = beforeLines.length;
    const n = afterLines.length;
    const dp: number[][] = Array.from({ length: m + 1 }, () => new Array<number>(n + 1).fill(0));
    for (let i = m - 1; i >= 0; i -= 1) {
      for (let j = n - 1; j >= 0; j -= 1) {
        if (beforeLines[i] === afterLines[j]) {
          dp[i]![j] = dp[i + 1]![j + 1]! + 1;
        } else {
          dp[i]![j] = Math.max(dp[i + 1]![j]!, dp[i]![j + 1]!);
        }
      }
    }

    const out: TurnDiffLine[] = [];
    let i = 0;
    let j = 0;
    while (i < m && j < n) {
      if (beforeLines[i] === afterLines[j]) {
        i += 1;
        j += 1;
      } else if (dp[i + 1]![j]! >= dp[i]![j + 1]!) {
        out.push({ kind: 'del', text: beforeLines[i]! });
        i += 1;
      } else {
        out.push({ kind: 'add', text: afterLines[j]! });
        j += 1;
      }
    }
    while (i < m) {
      out.push({ kind: 'del', text: beforeLines[i]! });
      i += 1;
    }
    while (j < n) {
      out.push({ kind: 'add', text: afterLines[j]! });
      j += 1;
    }
    return out;
  }

  const afterCounts = new Map<string, number>();
  for (const line of afterLines) {
    afterCounts.set(line, (afterCounts.get(line) ?? 0) + 1);
  }
  const beforeCounts = new Map<string, number>();
  for (const line of beforeLines) {
    beforeCounts.set(line, (beforeCounts.get(line) ?? 0) + 1);
  }

  const out: TurnDiffLine[] = [];
  for (const line of beforeLines) {
    const remaining = afterCounts.get(line) ?? 0;
    if (remaining > 0) {
      afterCounts.set(line, remaining - 1);
    } else {
      out.push({ kind: 'del', text: line });
    }
  }
  for (const line of afterLines) {
    const remaining = beforeCounts.get(line) ?? 0;
    if (remaining > 0) {
      beforeCounts.set(line, remaining - 1);
    } else {
      out.push({ kind: 'add', text: line });
    }
  }
  return out;
}

function capLines(lines: TurnDiffLine[]): { lines: TurnDiffLine[]; truncatedLines?: number } {
  if (lines.length <= MAX_LINES_PER_SECTION) {
    return { lines };
  }
  return {
    lines: lines.slice(0, MAX_LINES_PER_SECTION),
    truncatedLines: lines.length - MAX_LINES_PER_SECTION,
  };
}

export function computeRequirementSectionDiff(
  before: readonly RequirementSection[],
  after: readonly RequirementSection[],
  locale: WorkbenchLocale = 'zh',
): TurnDiffSummary {
  const beforeById = new Map<string, RequirementSection>();
  const beforeByKey = new Map<string, RequirementSection>();
  for (const sec of before) {
    beforeById.set(sec.id, sec);
    if (sec.key) beforeByKey.set(sec.key, sec);
  }

  const matchedBeforeIds = new Set<string>();
  const sections: TurnSectionDiff[] = [];
  let added = 0;
  let updated = 0;
  let removed = 0;

  for (const nextSec of after) {
    const prevSec =
      beforeById.get(nextSec.id) ?? (nextSec.key ? beforeByKey.get(nextSec.key) : undefined);

    const nextTitle = pickText(nextSec.title, locale);
    const nextLines = splitMeaningfulLines(pickText(nextSec.body, locale));

    if (!prevSec) {
      added += 1;
      const capped = capLines(nextLines.map((text) => ({ kind: 'add', text })));
      sections.push({
        sectionId: nextSec.id,
        sectionKey: nextSec.key,
        title: nextTitle,
        status: 'added',
        lines: capped.lines,
        ...(capped.truncatedLines ? { truncatedLines: capped.truncatedLines } : {}),
      });
      continue;
    }

    matchedBeforeIds.add(prevSec.id);
    const prevTitle = pickText(prevSec.title, locale);
    const prevLines = splitMeaningfulLines(pickText(prevSec.body, locale));
    const lineDiff = diffLines(prevLines, nextLines);
    if (prevTitle !== nextTitle || lineDiff.length > 0) {
      updated += 1;
      const capped = capLines(lineDiff);
      sections.push({
        sectionId: nextSec.id,
        sectionKey: nextSec.key,
        title: nextTitle,
        status: 'updated',
        lines: capped.lines,
        ...(capped.truncatedLines ? { truncatedLines: capped.truncatedLines } : {}),
      });
    }
  }

  for (const prevSec of before) {
    if (matchedBeforeIds.has(prevSec.id)) continue;
    removed += 1;
    const prevLines = splitMeaningfulLines(pickText(prevSec.body, locale));
    const capped = capLines(prevLines.map((text) => ({ kind: 'del', text })));
    sections.push({
      sectionId: prevSec.id,
      sectionKey: prevSec.key,
      title: pickText(prevSec.title, locale),
      status: 'removed',
      lines: capped.lines,
      ...(capped.truncatedLines ? { truncatedLines: capped.truncatedLines } : {}),
    });
  }

  return { added, updated, removed, sections };
}
