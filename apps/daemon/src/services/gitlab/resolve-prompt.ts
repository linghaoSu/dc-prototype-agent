// F14g §5.2 — the combine prompt (pure, unit-tested). Both recorded requests
// travel VERBATIM (`stripPromptMarkup` is NOT applied); the team version is the
// base on disk at `path`, the user's page sits beside it for reference only.

export interface CombinePromptSide {
  /** Verbatim recorded request, or null when no run is recorded for this side. */
  body: string | null;
  actor: string | null;
  /** Unix ms. */
  at: number | null;
}

export interface CombinePromptInput {
  path: string;
  mine: CombinePromptSide;
  theirs: CombinePromptSide;
  note: string | null;
  now: number;
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

export function formatPromptWhen(at: number | null, now: number): string {
  if (at === null || !Number.isFinite(at)) return 'earlier';
  const d = new Date(at);
  const n = new Date(now);
  if (d.getUTCFullYear() === n.getUTCFullYear() && d.getUTCMonth() === n.getUTCMonth() && d.getUTCDate() === n.getUTCDate()) return 'today';
  return `${MONTHS[d.getUTCMonth()]} ${d.getUTCDate()}`;
}

export const MINE_REFERENCE_DIR = '.od/resolve/mine';

function sideBlock(label: string, side: CombinePromptSide, referencePath: string | null, now: number): string {
  const who = side.actor ? `${side.actor}, ` : '';
  const head = `${label} (${who}${formatPromptWhen(side.at, now)}):`;
  if (side.body === null || side.body.trim() === '') {
    return `${head}\nNo request is recorded for this side; use the page at \`${referencePath ?? 'the file on disk'}\` as the source of truth for what it wanted.`;
  }
  return `${head}\n"""${side.body.replace(/\r\n?/gu, '\n').trim()}"""`;
}

export function composeCombinePrompt(input: CombinePromptInput): string {
  const p = input.path;
  const mineRef = `${MINE_REFERENCE_DIR}/${p}`;
  const lines = [
    `Redo \`${p}\` so it satisfies BOTH of the following requests. The file on disk at \`${p}\` is the`,
    `team version — treat it as the base and keep everything it does unless the second request needs otherwise.`,
    '',
    sideBlock('Request behind the team version', input.theirs, p, input.now),
    sideBlock("Request behind your teammate's work", input.mine, mineRef, input.now),
    '',
    `The page produced by the second request is at \`${mineRef}\` for reference only.`,
    `Write ONLY \`${p}\`. Do not create, rename or delete other files; do not ask questions (<question-form> is disabled).`,
  ];
  const note = input.note?.replace(/\r\n?/gu, '\n').trim();
  if (note) lines.push(`[Designer's note for this redo: ${note}]`);
  return `${lines.join('\n')}\n`;
}
