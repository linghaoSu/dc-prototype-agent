/**
 * 执行记录:agent 调宿主 `od` 命令时画成什么(线上反馈,2026-11-04)。
 *
 * agent 通过 `"$OD_NODE_BIN" "$OD_BIN" tools …` 调 Design Loom 自己的工具。按普通 shell 画,
 * 标题是没展开的 `$OD_NODE_BIN` / `$OD_BIN`,展开后读回来的整份 tokens.css 倒在折叠区 ——
 * 读者是产品与设计师,他们要的是「读了哪个设计系统文件」,不是文件本身。
 *
 * 三件事,都是纯函数:
 *  · `hostCommandSummary`:整条命令**只是**一次宿主 `od` 调用时,认出子命令与关键参数。
 *    认得的家族画成一行摘要(读回来的内容不渲染);认不出的子命令 `action: 'other'`,
 *    行照旧是命令行,只是标题折叠、输出截断。混合命令(`ls; od …`)不认 —— 一行摘要
 *    说不清另外几段干了什么。
 *  · `compactHostInvocation`:把标题里的 `"$OD_NODE_BIN" "$OD_BIN"` / `node …/cli.js` 折成 `od`。
 *  · `commandFailureDetail`:失败的命令为什么失败 —— 退出码(agent 报了才有,不猜)、输出末尾几行、
 *    以及输出里明说不存在的文件(一串命令只有一段失败时,说清是哪一段)。
 *
 * 三种调用形态都认:`$OD_BIN`(可带 `$OD_NODE_BIN` 解释器)、裸 `od` / `designloom`、
 * `node …/cli.js`。裸 `od` 也是 Unix 的八进制 dump,所以它后面必须跟一个宿主子命令才算。
 * `gitlab` 不在这里:它有自己的行(`gitlab-read.ts`)。
 */
import { shellWords, splitTopLevel, unwrapShell } from './tool-kind';

export type HostCommandAction =
  | 'ds-read' | 'directions' | 'direction'
  | 'github-context' | 'ds-audit'
  | 'live-create' | 'live-update' | 'live-refresh' | 'live-list'
  | 'deliverable-check' | 'research' | 'skill'
  | 'media-wait' | 'media-scaffold' | 'media-generate'
  | 'doc-snapshots' | 'diagram' | 'export' | 'handoff'
  | 'help' | 'other';

export interface HostCommandSummary {
  action: HostCommandAction;
  /** 摘要里点名的对象(文件名、方向 id、连接器、查询词…);没有就是 null */
  target: string | null;
  /** 悬停时给的完整值(比如文件的完整路径) */
  detail: string | null;
  /** 折叠后的子命令,如 `od tools design-systems read` */
  command: string;
}

/** 宿主 CLI 的顶层子命令(`apps/daemon/src/cli.ts` 的 SUBCOMMAND_MAP + `tools`)。裸 `od` 只在后面是它们之一时才算。 */
const TOP_LEVEL = new Set([
  'tools', 'agent', 'artifacts', 'media', 'mcp', 'usage', 'prefs', 'provider', 'auth', 'comment', 'comments', 'collab',
  'message-center', 'research', 'gitlab', 'handoff', 'plugin', 'ui', 'marketplace', 'share', 'brand', 'brands', 'project',
  'page', 'strategy', 'workspace', 'automation', 'automations', 'memory', 'run', 'files', 'templates', 'conversation',
  'chat', 'deploy', 'daemon', 'atoms', 'skill', 'skills', 'design-systems', 'ds', 'resource', 'craft', 'diagnostics',
  'export', 'lint', 'doc', 'diagram', 'credential', 'config',
]);

const OD_BIN_WORD = /^\$\{?OD_BIN\}?$/u;
const NODE_WORD = /^(?:\$\{?OD_NODE_BIN\}?|node|.*[\\/]node)$/u;
const SCRIPT_WORD = /^.*[\\/](?:cli\.m?js|od\.mjs)$/u;
const NAMED_BIN = /^(?:.*[\\/])?(?:od|designloom)$/u;
/** 这些只说「先去哪」,不说干了什么;整条命令里可以和一次宿主调用并存 */
const NOISE = /^(?:cd|export|set|true|:)$/u;
/** 下游只截取 / 美化输出的管道仍然算「一次宿主调用」 */
const VIEW_PIPE = /^(?:head|tail|jq|cat|less|more)$/u;

const VALUE_FLAGS = new Set(['--path', '--design-system', '--id', '--label', '--input', '--artifact-id', '--query', '--max-sources', '--project', '--surface', '--out', '--daemon-url', '--name', '--format']);

/** 一段 simple command 是不是宿主调用;是就返回解释器 / 脚本之后的参数 */
function hostArgs(words: readonly string[]): string[] | null {
  let i = 0;
  while (i < words.length && /^\w+=/u.test(words[i] ?? '')) i += 1;
  const head = words[i] ?? '';
  if (NODE_WORD.test(head)) {
    const script = words[i + 1] ?? '';
    if (OD_BIN_WORD.test(script) || SCRIPT_WORD.test(script)) return words.slice(i + 2);
    return null;
  }
  if (OD_BIN_WORD.test(head) || SCRIPT_WORD.test(head)) return words.slice(i + 1);
  if (NAMED_BIN.test(head) && TOP_LEVEL.has(words[i + 1] ?? '')) return words.slice(i + 1);
  return null;
}

function parseArgs(args: readonly string[]): { positional: string[]; flags: Map<string, string>; help: boolean } {
  const positional: string[] = [];
  const flags = new Map<string, string>();
  let help = false;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i] ?? '';
    if (arg === '--help' || arg === '-h' || (arg === 'help' && positional.length <= 2)) { help = true; continue; }
    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      if (eq > 0) { flags.set(arg.slice(0, eq), arg.slice(eq + 1)); continue; }
      if (VALUE_FLAGS.has(arg)) { flags.set(arg, args[i + 1] ?? ''); i += 1; continue; }
      flags.set(arg, '');
      continue;
    }
    positional.push(arg);
  }
  return { positional, flags, help };
}

const basename = (p: string): string => p.split(/[\\/]/u).filter(Boolean).pop() ?? p;

function summarize(args: readonly string[]): HostCommandSummary | null {
  const { positional, flags, help } = parseArgs(args);
  const [top = '', second = '', third = ''] = positional;
  if (top === 'gitlab') return null;
  const flag = (name: string): string | null => flags.get(name) || null;
  const make = (action: HostCommandAction, words: readonly string[], target: string | null = null, detail: string | null = null): HostCommandSummary =>
    ({ action, target, detail, command: ['od', ...words.filter(Boolean)].join(' ') });

  if (help) return make('help', positional.slice(0, 3));
  if (top === 'tools') {
    if (second === 'design-systems' && third === 'read') {
      const path = flag('--path');
      return make('ds-read', [top, second, third], path ? basename(path) : null, path);
    }
    if (second === 'directions') {
      const id = flag('--id') ?? flag('--label');
      return id ? make('direction', [top, second], id) : make('directions', [top, second]);
    }
    // `connectors` is the pre-rename name of `design-intake` (hidden alias).
    if (second === 'design-intake' || second === 'connectors') {
      if (third === 'github-design-context') return make('github-context', [top, second, third]);
      if (third === 'design-system-package-audit') return make('ds-audit', [top, second, third]);
    }
    if (second === 'live-artifacts') {
      const id = flag('--artifact-id');
      if (third === 'create') return make('live-create', [top, second, third]);
      if (third === 'update') return make('live-update', [top, second, third], id);
      if (third === 'refresh') return make('live-refresh', [top, second, third], id);
      if (third === 'list') return make('live-list', [top, second, third]);
    }
    if (second === 'deliverable-syntax' && third === 'check') return make('deliverable-check', [top, second, third]);
  }
  if (top === 'research' && second === 'search') return make('research', [top, second], flag('--query'));
  if ((top === 'skill' || top === 'skills') && second === 'show') return make('skill', [top, second], third || null);
  if (top === 'media') {
    if (second === 'wait') return make('media-wait', [top, second]);
    if (second === 'scaffold') return make('media-scaffold', [top, second]);
    if (second === 'generate') return make('media-generate', [top, second], flag('--surface'));
  }
  if (top === 'doc' && second === 'snapshots') return make('doc-snapshots', [top, second, third]);
  if (top === 'diagram' && second === 'render') return make('diagram', [top, second]);
  if (top === 'export') return make('export', [top]);
  if (top === 'handoff' && second === 'bundle') return make('handoff', [top, second]);
  // 认不出的子命令:只给出「是哪条 od 命令」,只取前两个像子命令的词
  const verbs = positional.slice(0, 3).filter((word) => /^[a-z][a-z0-9-]*$/u.test(word)).slice(0, 2);
  return make('other', verbs.length ? verbs : [top]);
}

/**
 * 整条命令**只是**一次宿主 `od` 调用时给出摘要(前后可以有 `cd` / `export` 这类噪音,
 * 下游可以接 `head` / `jq` 截取输出)。重定向到文件、混了别的命令,都不认。
 */
export function hostCommandSummary(command: string): HostCommandSummary | null {
  const groups = splitTopLevel(unwrapShell(command), 'groups');
  let found: HostCommandSummary | null = null;
  for (const group of groups) {
    const pipeline = splitTopLevel(group, 'pipes');
    const first = shellWords(pipeline[0] ?? '');
    const args = hostArgs(first);
    if (!args) {
      if (pipeline.length === 1 && NOISE.test(first[0] ?? '')) continue;
      return null;
    }
    if (found) return null;
    if (/(?:^|[^0-9&>])>/u.test(pipeline[0] ?? '')) return null;
    if (pipeline.slice(1).some((part) => !VIEW_PIPE.test(shellWords(part)[0] ?? ''))) return null;
    found = summarize(args);
    if (!found) return null;
  }
  return found;
}

/** `"$OD_NODE_BIN" "$OD_BIN"`、`${OD_NODE_BIN} ${OD_BIN}`、单独的 `"$OD_BIN"`、`node …/cli.js` → `od` */
export function compactHostInvocation(text: string): string {
  const quoted = (name: string) => `(?:"\\$\\{?${name}\\}?"|'\\$\\{?${name}\\}?'|\\$\\{?${name}\\}?)(?![A-Za-z0-9_])`;
  return String(text ?? '')
    .replace(new RegExp(`${quoted('OD_NODE_BIN')}\\s+${quoted('OD_BIN')}`, 'gu'), 'od')
    .replace(new RegExp(quoted('OD_BIN'), 'gu'), 'od')
    .replace(/(?<![\w/.-])(?:node|\S*[\\/]node)\s+(?:"[^"\s]*[\\/](?:cli\.m?js|od\.mjs)"|[^\s"']*[\\/](?:cli\.m?js|od\.mjs))(?=\s|$)/gu, 'od');
}

export interface CommandFailureDetail {
  /** agent 报出来的退出码;输出里没有就是 null,不猜 */
  exitCode: number | null;
  /** 输出末尾几行(去掉退出码那一行) */
  tail: string[];
  /** 末尾之前省略了几行 */
  omittedLines: number;
  /**
   * 输出里明说「不存在」的文件(只留文件名,按出现顺序去重)。一串命令里只有一段失败时,
   * 「失败」两个字得说清是**哪一段**(#86):`rg: …/CardGrid.vue: No such file …` → `CardGrid.vue`。
   * 只认工具自己报的那几种固定句式,不从输出里猜;一个都没有就不带这个字段。
   */
  missingFiles?: string[];
}

const FAILURE_TAIL_LINES = 8;
const EXIT_CODE_RES = [
  /^(?:Error:\s*)?Exit code:?\s*(-?\d+)\s*$/iu,
  /^(?:Process |Command )?exited with (?:exit )?(?:code|status) (-?\d+)\.?\s*$/iu,
  /^exit (?:code|status):?\s*(-?\d+)\s*$/iu,
];
/**
 * 「文件不存在」的固定句式:
 *   `rg: <path>: No such file or directory (os error 2)` · `cat: <path>: No such file or directory`
 *   `sed: can't read <path>: …` · `ls: cannot access '<path>': …` · `head: cannot open '<path>' for reading: …`
 *   `zsh:1: no such file or directory: <path>`
 */
const MISSING_FILE_RES = [
  /^[\w.+-]+(?::\d+)?:\s+(?:can't read |cannot access |cannot open )?['"‘]?(.+?)['"’]?(?: for reading)?:\s+No such file or directory(?:\s*\(os error 2\))?$/u,
  /^(?:z|ba|da)?sh(?::\d+)?:\s+no such file or directory:\s+(.+)$/u,
];

function missingFileOf(line: string): string | null {
  for (const re of MISSING_FILE_RES) {
    const path = re.exec(line.trim())?.[1]?.trim();
    if (path) return basename(path);
  }
  return null;
}

/**
 * `tailLines` 默认只留末尾几行。一串命令里前几段成功、最后一段失败时,调用方传 `Infinity`
 * —— 成功那几段的输出也是这次调用的事实,不能只剩最后那句 stderr(#86)。
 */
export function commandFailureDetail(
  content: string | null | undefined,
  options: { tailLines?: number } = {},
): CommandFailureDetail {
  const lines = String(content ?? '').replace(/\r\n?/gu, '\n').split('\n');
  let exitCode: number | null = null;
  const body: string[] = [];
  const missing: string[] = [];
  for (const line of lines) {
    const match: RegExpExecArray | null = exitCode === null ? EXIT_CODE_RES.map((re) => re.exec(line.trim())).find((m): m is RegExpExecArray => m !== null) ?? null : null;
    if (match) {
      exitCode = Number(match[1]);
      continue;
    }
    const file = missingFileOf(line);
    if (file && !missing.includes(file)) missing.push(file);
    body.push(line);
  }
  while (body.length && !body[body.length - 1]!.trim()) body.pop();
  while (body.length && !body[0]!.trim()) body.shift();
  const keep = options.tailLines ?? FAILURE_TAIL_LINES;
  const tail = body.length > keep ? body.slice(-keep) : body;
  return { exitCode, tail, omittedLines: body.length - tail.length, ...(missing.length ? { missingFiles: missing } : {}) };
}

/** 认不出的 `od` 子命令的输出最多留几行 */
export const HOST_OUTPUT_MAX_LINES = 20;

export function truncateLines(text: string, max: number): { text: string; omitted: number } {
  const lines = text.split('\n');
  if (lines.length <= max) return { text, omitted: 0 };
  return { text: lines.slice(0, max).join('\n'), omitted: lines.length - max };
}
