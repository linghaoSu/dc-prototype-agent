// F13e §3.2 — pure commit-message format/parse. Conventional-Commits subject,
// verbatim prompt body, "Changed files:" block, and `OD-*` trailers following
// the `git interpret-trailers` grammar (`Key: value`, last paragraph). No I/O.

export const PROJECT_VERSION_KINDS = ['run', 'edit', 'revert', 'restore', 'chore', 'import', 'bootstrap', 'merge', 'resolve', 'ds-version', 'ds-upgrade', 'connect'] as const;
export type CommitKind = (typeof PROJECT_VERSION_KINDS)[number];

export const COMMIT_TITLE_MAX = 72;
export const COMMIT_BODY_MAX_BYTES = 64 * 1024;

export type ChangeStatus = 'A' | 'M' | 'D' | 'R';

export interface ChangedFileLine {
  status: ChangeStatus;
  path: string;
  from?: string;
}

export type SkipReason = 'too-large' | 'nested-repo' | 'ignored' | 'symlink' | 'file-cap' | 'reserved';

export interface CommitMessageInput {
  type: 'feat' | 'fix' | 'refactor' | 'chore' | 'edit' | 'revert' | 'restore';
  scope?: string | null;
  title: string;
  /** Verbatim prompt or free body. LF-normalized, capped. */
  body?: string | null;
  changed?: ChangedFileLine[];
  kind: CommitKind;
  runId?: string | null;
  conversationId?: string | null;
  messageId?: string | null;
  agentId?: string | null;
  model?: string | null;
  actor: string; // hubUserId | 'local' | 'agent'
  designSystem?: { id: string; version: string; digest?: string | null } | null;
  taskId?: string | null;
  parentRunId?: string | null;
  contended?: boolean;
  skipped?: Array<{ path: string; reason: SkipReason }>;
  restoreOf?: string | null;
  restorePath?: string | null;
  restoreLabel?: string | null;
  /** F14e K4: slug of the work line a copy-page version took its bytes from (`OD-Restore-From-Work`). */
  restoreFromWork?: string | null;
  /** F14d G4: the work-line slug the version was recorded on (`OD-Work: main`). */
  work?: string | null;
  /** F14d §5.2: merge-base of a combine commit (`OD-Merge-Base`). */
  mergeBase?: string | null;
  /** F14g §6.2: resolution session id (`OD-Resolve-Session`). */
  resolveSession?: string | null;
  /** F14g §6.2: one `OD-Resolve-Pick: <path>=<pick>[:<runId>]` per clash (multi-valued). */
  resolvePicks?: ResolvePickTrailer[];
  /** F14g §6.2: clashes still unresolved in a staging commit (`OD-Resolve-Pending`); 0 on a resolution version. */
  resolvePending?: number | null;
  /** F14h §2.2: the version a `ds-version` commit proposes (`OD-DS-Version: 1.5.0`). */
  dsVersion?: string | null;
  /** F14h §5.1: `<dsId>@<from>→<to>` of a `ds-upgrade` commit (`OD-DS-Upgrade`). */
  dsUpgrade?: { id: string; from: string; to: string } | null;
  /** F14i M3: the managed head a `connect` commit sits on (`OD-Connect-From: <sha>`). */
  connectFrom?: string | null;
}

export interface ResolvePickTrailer {
  path: string;
  pick: 'mine' | 'theirs' | 'combined' | 'pending';
  runId?: string;
}

export interface ParsedCommitMessage {
  subject: string;
  type: string | null;
  scope: string | null;
  title: string;
  body: string | null;
  changed: ChangedFileLine[];
  kind: CommitKind;
  trailers: Record<string, string[]>;
  runId: string | null;
  conversationId: string | null;
  messageId: string | null;
  agentId: string | null;
  model: string | null;
  actor: string | null;
  designSystem: { id: string; version: string } | null;
  taskId: string | null;
  parentRunId: string | null;
  contended: boolean;
  skipped: Array<{ path: string; reason: SkipReason }>;
  restoreOf: string | null;
  restorePath: string | null;
  restoreFromWork: string | null;
  work: string | null;
  mergeBase: string | null;
  resolveSession: string | null;
  resolvePicks: ResolvePickTrailer[];
  resolvePending: number | null;
  dsVersion: string | null;
  dsUpgrade: { id: string; from: string; to: string } | null;
  connectFrom: string | null;
}

const TRAILER_ORDER = [
  'OD-Kind',
  'OD-Run-Id',
  'OD-Conversation-Id',
  'OD-Message-Id',
  'OD-Agent',
  'OD-Model',
  'OD-Actor',
  'OD-Design-System',
  'OD-Task-Id',
  'OD-Parent-Run',
  'OD-Restore-Of',
  'OD-Restore-Path',
  'OD-Restore-From-Work',
  'OD-Work',
  'OD-Merge-Base',
  'OD-Resolve-Session',
  'OD-Resolve-Pick',
  'OD-Resolve-Pending',
  'OD-DS-Version',
  'OD-DS-Upgrade',
  'OD-Connect-From',
  'OD-Contended',
  'OD-Skipped',
] as const;

function normalizeLf(text: string): string {
  return text.replace(/\r\n?/gu, '\n');
}

function collapseWs(text: string): string {
  return text.replace(/\s+/gu, ' ').trim();
}

/** Strips markdown decoration and `<question-form>` blocks; keeps prose. */
export function stripPromptMarkup(prompt: string): string {
  let text = normalizeLf(prompt);
  text = text.replace(/<question-form[\s\S]*?<\/question-form>/giu, ' ');
  text = text.replace(/<[^>]{1,200}>/gu, ' ');
  text = text.replace(/```[\s\S]*?```/gu, ' ');
  text = text.replace(/`([^`]*)`/gu, '$1');
  text = text.replace(/^\s{0,3}(?:[#>*+-]|\d+\.)\s+/gmu, '');
  text = text.replace(/[*_~]{1,3}([^*_~]+)[*_~]{1,3}/gu, '$1');
  text = text.replace(/!?\[([^\]]*)\]\([^)]*\)/gu, '$1');
  return collapseWs(text);
}

/** First sentence, word-boundary cut to `max` columns with `…`. */
export function firstSentence(text: string, max = COMMIT_TITLE_MAX): string {
  const clean = collapseWs(text);
  if (!clean) return '';
  // Latin terminators need trailing whitespace/end (so "v1.2" survives);
  // full-width CJK terminators end a sentence on their own.
  const match = /^(.+?(?:[.!?](?=\s|$)|[。！？]))/u.exec(clean);
  const sentence = (match?.[1] ?? clean).replace(/[.。！？!?]$/u, '');
  return truncateTitle(sentence, max);
}

export function truncateTitle(text: string, max = COMMIT_TITLE_MAX): string {
  const chars = Array.from(text);
  if (chars.length <= max) return text;
  const limit = max - 1;
  let cut = chars.slice(0, limit).join('');
  const lastSpace = cut.lastIndexOf(' ');
  if (lastSpace > limit / 2) cut = cut.slice(0, lastSpace);
  return `${cut.trimEnd()}…`;
}

export function inferType(changed: ChangedFileLine[], opts: { repair?: boolean } = {}): 'feat' | 'fix' | 'refactor' | 'chore' {
  if (opts.repair) return 'fix';
  if (changed.some((c) => c.status === 'A')) return 'feat';
  const isRenderDep = (p: string) => /\.(?:css|js|mjs|json|svg|png|jpe?g|gif|webp|avif|woff2?|ttf|otf)$/iu.test(p);
  if (changed.length > 0 && changed.every((c) => isRenderDep(c.path))) return 'refactor';
  return 'chore';
}

export function inferScope(changed: ChangedFileLine[]): string | null {
  const pages = changed.filter((c) => /\.html?$/iu.test(c.path)).map((c) => c.path);
  if (pages.length === 0) return null;
  if (pages.length > 1) return 'pages';
  const base = pages[0]!.split('/').pop() ?? pages[0]!;
  return base.replace(/\.html?$/iu, '');
}

export function pageScopeFor(filePath: string): string {
  const base = filePath.split('/').pop() ?? filePath;
  return base.replace(/\.[^.]+$/u, '');
}

function subjectFor(input: CommitMessageInput): string {
  const scope = input.scope ? `(${input.scope})` : '';
  const title = truncateTitle(collapseWs(input.title) || 'Update', Math.max(16, COMMIT_TITLE_MAX - input.type.length - scope.length - 2));
  return `${input.type}${scope}: ${title}`;
}

function capBody(body: string): string {
  const buf = Buffer.from(body, 'utf8');
  if (buf.byteLength <= COMMIT_BODY_MAX_BYTES) return body;
  return `${buf.subarray(0, COMMIT_BODY_MAX_BYTES).toString('utf8').replace(/�+$/u, '')}\n…[truncated]`;
}

export function sanitizeTrailerValue(value: string): string {
  return value.replace(/[\r\n]+/gu, ' ').trim();
}

/**
 * F14g §6.2 — `<path>=<pick>[:<runId>]`. The separator is the LAST `=` so a
 * path containing `=` round-trips; a `;`-joined single line is never written
 * and never parsed (judge F5).
 */
export function formatResolvePick(p: ResolvePickTrailer): string {
  // `:runId` belongs to `combined` only — the run that produced the blob.
  return `${p.path}=${p.pick}${p.pick === 'combined' && p.runId ? `:${p.runId}` : ''}`;
}

export function parseResolvePick(value: string): ResolvePickTrailer | null {
  const eq = value.lastIndexOf('=');
  if (eq <= 0) return null;
  const path = value.slice(0, eq);
  const rest = value.slice(eq + 1);
  const colon = rest.indexOf(':');
  const pick = colon >= 0 ? rest.slice(0, colon) : rest;
  const runId = colon >= 0 ? rest.slice(colon + 1) : '';
  if (pick !== 'mine' && pick !== 'theirs' && pick !== 'combined' && pick !== 'pending') return null;
  return runId ? { path, pick, runId } : { path, pick };
}

export function formatCommitMessage(input: CommitMessageInput): string {
  const lines: string[] = [subjectFor(input)];
  const body = typeof input.body === 'string' ? capBody(normalizeLf(input.body).trim()) : '';
  if (body) lines.push('', body);
  const changed = input.changed ?? [];
  if (changed.length > 0) {
    lines.push('', 'Changed files:');
    for (const c of changed) {
      lines.push(c.status === 'R' && c.from ? `- R ${c.from} → ${c.path}` : `- ${c.status} ${c.path}`);
    }
  }
  const trailers: Array<[string, string]> = [];
  trailers.push(['OD-Kind', input.kind]);
  if (input.runId) trailers.push(['OD-Run-Id', input.runId]);
  if (input.conversationId) trailers.push(['OD-Conversation-Id', input.conversationId]);
  if (input.messageId) trailers.push(['OD-Message-Id', input.messageId]);
  if (input.agentId) trailers.push(['OD-Agent', input.agentId]);
  if (input.model) trailers.push(['OD-Model', input.model]);
  trailers.push(['OD-Actor', input.actor || 'local']);
  if (input.designSystem) {
    const ds = input.designSystem;
    trailers.push(['OD-Design-System', `${ds.id}@${ds.version}${ds.digest ? ` (${ds.digest})` : ''}`]);
  }
  if (input.taskId) trailers.push(['OD-Task-Id', input.taskId]);
  if (input.parentRunId) trailers.push(['OD-Parent-Run', input.parentRunId]);
  if (input.restoreOf) trailers.push(['OD-Restore-Of', input.restoreOf]);
  if (input.restorePath) trailers.push(['OD-Restore-Path', input.restorePath]);
  if (input.restoreFromWork) trailers.push(['OD-Restore-From-Work', input.restoreFromWork]);
  if (input.work) trailers.push(['OD-Work', input.work]);
  if (input.mergeBase) trailers.push(['OD-Merge-Base', input.mergeBase]);
  if (input.resolveSession) trailers.push(['OD-Resolve-Session', input.resolveSession]);
  for (const p of input.resolvePicks ?? []) trailers.push(['OD-Resolve-Pick', formatResolvePick(p)]);
  if (typeof input.resolvePending === 'number' && Number.isFinite(input.resolvePending)) trailers.push(['OD-Resolve-Pending', String(Math.max(0, Math.floor(input.resolvePending)))]);
  if (input.dsVersion) trailers.push(['OD-DS-Version', input.dsVersion]);
  if (input.dsUpgrade) trailers.push(['OD-DS-Upgrade', `${input.dsUpgrade.id}@${input.dsUpgrade.from}→${input.dsUpgrade.to}`]);
  if (input.connectFrom) trailers.push(['OD-Connect-From', input.connectFrom]);
  if (input.contended) trailers.push(['OD-Contended', 'true']);
  for (const s of input.skipped ?? []) trailers.push(['OD-Skipped', `${s.path} (${s.reason})`]);
  const order = new Map<string, number>(TRAILER_ORDER.map((k, i) => [k, i]));
  trailers.sort((a, b) => (order.get(a[0]) ?? 99) - (order.get(b[0]) ?? 99));
  lines.push('');
  for (const [key, value] of trailers) lines.push(`${key}: ${sanitizeTrailerValue(value)}`);
  return `${lines.join('\n')}\n`;
}

const SUBJECT_RE = /^([a-z]+)(?:\(([^)]*)\))?!?:\s*(.*)$/u;
const TRAILER_RE = /^([A-Za-z][A-Za-z0-9-]*):\s*(.*)$/u;
const CHANGED_RE = /^- ([AMD]) (.+)$/u;
const RENAMED_RE = /^- R (.+?) → (.+)$/u;

export function parseCommitMessage(raw: string): ParsedCommitMessage {
  const text = normalizeLf(raw).replace(/\n+$/u, '');
  const paragraphs = text.split(/\n{2,}/u);
  const subject = (paragraphs.shift() ?? '').split('\n')[0] ?? '';
  const m = SUBJECT_RE.exec(subject);
  const type = m ? m[1]! : null;
  const scope = m && m[2] ? m[2] : null;
  const title = m ? m[3]! : subject;

  const trailers: Record<string, string[]> = {};
  let last = paragraphs[paragraphs.length - 1];
  if (last !== undefined) {
    const lines = last.split('\n');
    if (lines.length > 0 && lines.every((l) => TRAILER_RE.test(l))) {
      for (const l of lines) {
        const t = TRAILER_RE.exec(l)!;
        (trailers[t[1]!] ??= []).push(t[2]!);
      }
      paragraphs.pop();
    }
  }
  const changed: ChangedFileLine[] = [];
  const changedIdx = paragraphs.findIndex((p) => p.startsWith('Changed files:'));
  if (changedIdx >= 0) {
    const block = paragraphs.splice(changedIdx, 1)[0]!;
    for (const l of block.split('\n').slice(1)) {
      const r = RENAMED_RE.exec(l);
      if (r) { changed.push({ status: 'R', from: r[1]!, path: r[2]! }); continue; }
      const c = CHANGED_RE.exec(l);
      if (c) changed.push({ status: c[1] as ChangeStatus, path: c[2]! });
    }
  }
  const body = paragraphs.length > 0 ? paragraphs.join('\n\n').trim() || null : null;
  const one = (key: string) => trailers[key]?.[0] ?? null;
  const kindRaw = one('OD-Kind');
  const kind = (PROJECT_VERSION_KINDS as readonly string[]).includes(kindRaw ?? '') ? (kindRaw as CommitKind) : 'import';
  const ds = one('OD-Design-System');
  const dsMatch = ds ? /^(.+?)@([^\s]+)/u.exec(ds) : null;
  const upgrade = one('OD-DS-Upgrade');
  const upgradeMatch = upgrade ? /^(.+?)@([^\s@→]+)→([^\s]+)$/u.exec(upgrade) : null;
  const skipped = (trailers['OD-Skipped'] ?? []).flatMap((v) => {
    const s = /^(.+) \(([a-z-]+)\)$/u.exec(v);
    return s ? [{ path: s[1]!, reason: s[2] as SkipReason }] : [];
  });
  return {
    subject,
    type,
    scope,
    title,
    body,
    changed,
    kind,
    trailers,
    runId: one('OD-Run-Id'),
    conversationId: one('OD-Conversation-Id'),
    messageId: one('OD-Message-Id'),
    agentId: one('OD-Agent'),
    model: one('OD-Model'),
    actor: one('OD-Actor'),
    designSystem: dsMatch ? { id: dsMatch[1]!, version: dsMatch[2]! } : null,
    taskId: one('OD-Task-Id'),
    parentRunId: one('OD-Parent-Run'),
    contended: one('OD-Contended') === 'true',
    skipped,
    restoreOf: one('OD-Restore-Of'),
    restorePath: one('OD-Restore-Path'),
    restoreFromWork: one('OD-Restore-From-Work'),
    work: one('OD-Work'),
    mergeBase: one('OD-Merge-Base'),
    resolveSession: one('OD-Resolve-Session'),
    resolvePicks: (trailers['OD-Resolve-Pick'] ?? []).flatMap((v) => { const p = parseResolvePick(v); return p ? [p] : []; }),
    resolvePending: (() => { const raw = one('OD-Resolve-Pending'); if (raw === null) return null; const n = Number(raw); return Number.isInteger(n) && n >= 0 ? n : null; })(),
    dsVersion: one('OD-DS-Version'),
    dsUpgrade: upgradeMatch ? { id: upgradeMatch[1]!, from: upgradeMatch[2]!, to: upgradeMatch[3]! } : null,
    connectFrom: one('OD-Connect-From'),
  };
}

/** Title for a run version from its prompt; falls back to page/agent. */
export function runTitleFromPrompt(prompt: string | null | undefined, fallback: { page?: string | null; agentId?: string | null }): string {
  const sentence = prompt ? firstSentence(stripPromptMarkup(prompt)) : '';
  if (sentence) return sentence;
  if (fallback.page) return `Update ${fallback.page}`;
  return `run ${fallback.agentId ?? 'agent'}`;
}
