/**
 * #27 G3 — 执行记录里的「agent 读了 GitLab 的什么」(specs/current/agent-gitlab-access.md §2.7)。
 *
 * 受众是产品与设计师:一行摘要只回答「哪个仓库、什么动作、哪个版本、几个文件」,
 * 失败时回答「哪个仓库、为什么读不了」。**文件内容、Issue / MR 正文、diff 一个字都不取**:
 * 入参只看仓库 / ref / 路径个数,响应只看顶层的 `repository.pathWithNamespace` /
 * `ref` / `sha` 和错误码。`build-turn-blocks` 认出这一行之后把终端输出与失败原文
 * 置空,所以执行记录**不渲染**代码。这不是脱敏:原始 tool_result 仍在 run 事件里
 * (事件 API、会话导出、SSE 回放都还带着),spec §2.7 管的只是面向读者的界面。
 *
 * 认两种调用:
 *  · 命令:`od gitlab …` / `designloom gitlab …` / `"$OD_NODE_BIN" "$OD_BIN" gitlab …`
 *    (可以包在 `zsh -lc '…'` 里、挂在 `&&` 链上);
 *  · MCP:`gitlab_*` 工具 —— 只认裸名和 Design Loom 自己的 server(`mcp__open-design__gitlab_*`,
 *    `od mcp install` 的默认名)。别家 GitLab MCP 同名工具照常显示,不替它藏输出。
 */
import { commandOf, isCommandTool, shellWords, splitTopLevel, unwrapShell } from './tool-kind';

export type GitLabReadAction = 'resolve' | 'search' | 'refs' | 'tree' | 'read' | 'clone' | 'issue' | 'issues' | 'mr' | 'mrs' | 'history' | 'config';
export type GitLabReadFailure = 'unavailable' | 'not-found' | 'ambiguous' | 'rate-limited' | 'not-configured' | 'disabled' | 'other';

export interface GitLabReadSummary {
  action: GitLabReadAction;
  /** 用户能认出的仓库路径(`group/proj`);认不出就是 null —— 不猜 */
  repo: string | null;
  /** 仓库搜索的关键词 */
  query: string | null;
  ref: string | null;
  /** 钉住的版本,7 位 */
  sha: string | null;
  /** 一次读了几个文件 */
  files: number | null;
  iid: number | null;
  failure: GitLabReadFailure | null;
}

const CLI_HEAD = /^(?:od|designloom|\$\{?OD_BIN\}?|.*[\\/](?:od|designloom|cli\.m?js))$/u;
const VALUE_FLAGS = new Set(['--search', '--cursor', '--type', '--ref', '--path', '--out', '--max-bytes', '--state', '--limit', '--url', '--source', '--daemon-url']);

const MCP_ACTIONS: Record<string, GitLabReadAction> = {
  resolve: 'resolve',
  search_repos: 'search',
  list_refs: 'refs',
  list_tree: 'tree',
  read_files: 'read',
  get_issue: 'issue',
  list_issues: 'issues',
  get_merge_request: 'mr',
  list_merge_requests: 'mrs',
};
const MCP_NAME = /^(?:mcp__open-design__)?gitlab_([a-z_]+)$/u;

type Call = Omit<GitLabReadSummary, 'failure' | 'sha'>;

function empty(action: GitLabReadAction): Call {
  return { action, repo: null, query: null, ref: null, files: null, iid: null };
}

/** `https://h/group/proj/-/tree/x`、`git@h:group/proj.git`、`group/proj#12` → `group/proj`;其它原样 */
export function displayGitLabRepo(raw: string): string {
  let value = raw.trim();
  const ssh = /^(?:ssh:\/\/)?git@[^:/]+(?::\d+)?[:/](.+)$/u.exec(value);
  if (ssh) value = ssh[1] ?? value;
  else if (/^https?:\/\//iu.test(value)) {
    try {
      value = decodeURIComponent(new URL(value).pathname).replace(/^\/+/u, '');
    } catch {
      return raw;
    }
  }
  value = value.split('/-/')[0] ?? value;
  return value.replace(/[#!]\d+$/u, '').replace(/\.git$/u, '').replace(/\/+$/u, '') || raw;
}

function positiveInt(value: unknown): number | null {
  const n = typeof value === 'number' ? value : typeof value === 'string' && /^\d{1,10}$/u.test(value) ? Number(value) : NaN;
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

function fromWords(words: readonly string[]): Call | null {
  const positional: string[] = [];
  const flags: Record<string, string> = {};
  for (let i = 0; i < words.length; i += 1) {
    const word = words[i] ?? '';
    if (VALUE_FLAGS.has(word)) {
      flags[word] = words[i + 1] ?? '';
      i += 1;
    } else if (!word.startsWith('--')) {
      positional.push(word);
    }
  }
  const [verb, ...rest] = positional;
  const repoAt = (index: number): string | null => (rest[index] ? displayGitLabRepo(rest[index]!) : null);
  const ref = flags['--ref'] || null;
  switch (verb) {
    case 'resolve': return { ...empty('resolve'), repo: rest[0] ? displayGitLabRepo(rest[0]) : null };
    case 'repos': return { ...empty('search'), query: flags['--search'] || null };
    case 'refs': return { ...empty('refs'), repo: repoAt(0) };
    case 'tree': return { ...empty('tree'), repo: repoAt(0), ref };
    case 'clone-ro': return { ...empty('clone'), repo: repoAt(0), ref };
    case 'read': {
      const paths = rest.slice(1);
      // `path@ref`:只有所有路径都指向同一个 ref 时才报这个 ref
      const refs = new Set(paths.map((p) => (p.lastIndexOf('@') > 0 ? p.slice(p.lastIndexOf('@') + 1) : '')));
      const inlineRef = refs.size === 1 ? [...refs][0] || null : null;
      return { ...empty('read'), repo: repoAt(0), ref: ref ?? (flags['--ref'] === undefined ? inlineRef : null), files: paths.length || null };
    }
    case 'issue':
    case 'mr': {
      if (rest[0] === 'list') return { ...empty(verb === 'issue' ? 'issues' : 'mrs'), repo: repoAt(1) };
      return { ...empty(verb), repo: repoAt(0), iid: positiveInt(rest[1]) };
    }
    case 'reads': return empty('history');
    case 'config': return empty('config');
    default: return null;
  }
}

function fromCommand(command: string): Call | null {
  for (const group of splitTopLevel(unwrapShell(command), 'groups')) {
    for (const part of splitTopLevel(group, 'pipes')) {
      const words = shellWords(part);
      const at = words.indexOf('gitlab');
      if (at < 1 || !CLI_HEAD.test(words[at - 1] ?? '')) continue;
      return fromWords(words.slice(at + 1));
    }
  }
  return null;
}

function fromMcp(toolName: string, input: unknown): Call | null {
  const match = MCP_NAME.exec(String(toolName ?? ''));
  const action = match ? MCP_ACTIONS[match[1] ?? ''] : undefined;
  if (!action) return null;
  const rec = input && typeof input === 'object' ? (input as Record<string, unknown>) : {};
  const str = (key: string): string | null => (typeof rec[key] === 'string' && rec[key] ? (rec[key] as string) : null);
  const repoRaw = str('repo') ?? (action === 'resolve' ? str('reference') : null);
  return {
    action,
    repo: repoRaw ? displayGitLabRepo(repoRaw) : null,
    query: action === 'search' ? str('search') : null,
    ref: str('ref'),
    files: action === 'read' && Array.isArray(rec.paths) ? rec.paths.length || null : null,
    iid: positiveInt(rec.iid),
  };
}

const CODE_RE = /\b(GITLAB_[A-Z_]+|TOOL_OPERATION_DENIED)\b/u;
/** `od gitlab` 的错误行:`<cli> gitlab: <message> (<CODE>)` —— 只认这一个形状,正文里碰巧出现的码不算 */
const CLI_ERROR_RE = /(?:^|\n)\S*\s?gitlab: [^\n]*\((GITLAB_[A-Z_]+|TOOL_OPERATION_DENIED)\)/u;

function failureOf(code: string | null): GitLabReadFailure {
  switch (code) {
    case 'GITLAB_REPO_UNAVAILABLE': return 'unavailable';
    case 'GITLAB_REF_NOT_FOUND': return 'not-found';
    case 'GITLAB_REF_AMBIGUOUS': return 'ambiguous';
    case 'GITLAB_READ_RATE_LIMITED': return 'rate-limited';
    case 'GITLAB_READ_DISABLED': return 'disabled';
    case 'GITLAB_READ_NOT_CONFIGURED':
    case 'GITLAB_HOST_NOT_CONFIGURED':
    case 'GITLAB_ACTOR_REQUIRED':
    case 'GITLAB_SESSION_REVOKED':
    case 'GITLAB_SCOPE_UPGRADE_REQUIRED':
    case 'GITLAB_READ_CONFIG_LOCAL_ONLY':
    case 'TOOL_OPERATION_DENIED':
      return 'not-configured';
    default: return 'other';
  }
}

/** 响应顶层的元数据;正文字段一个都不读 */
function metadataOf(content: string): { repo: string | null; ref: string | null; sha: string | null; files: number | null; code: string | null } | null {
  const text = content.trim();
  if (!text.startsWith('{')) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const rec = parsed as Record<string, unknown>;
  const error = rec.error && typeof rec.error === 'object' ? (rec.error as Record<string, unknown>) : null;
  const repository = rec.repository && typeof rec.repository === 'object' ? (rec.repository as Record<string, unknown>) : null;
  const sha = typeof rec.sha === 'string' && /^[0-9a-f]{7,40}$/iu.test(rec.sha) ? rec.sha.slice(0, 7) : null;
  return {
    repo: typeof repository?.pathWithNamespace === 'string' ? repository.pathWithNamespace : null,
    ref: typeof rec.ref === 'string' && rec.ref ? rec.ref : null,
    sha,
    files: Array.isArray(rec.files) ? rec.files.length : typeof rec.files === 'number' ? rec.files : null,
    code: typeof error?.code === 'string' ? error.code : null,
  };
}

/**
 * 这一次调用是不是一次 GitLab 读取;是就给出摘要,不是就 `null`。
 * `result` 缺席 = 还在跑:只有入参能给的那几格。
 */
export function gitLabReadSummary(
  toolName: string,
  input: unknown,
  result?: { content?: string | null; isError?: boolean } | null,
): GitLabReadSummary | null {
  const call = isCommandTool(toolName) ? fromCommand(commandOf(input)) : fromMcp(toolName, input);
  if (!call) return null;
  const summary: GitLabReadSummary = { ...call, sha: null, failure: null };
  const content = typeof result?.content === 'string' ? result.content : '';
  if (!result) return summary;
  const meta = metadataOf(content);
  const cliError = CLI_ERROR_RE.exec(content)?.[1] ?? null;
  if (result.isError || cliError || meta?.code) {
    summary.failure = failureOf(meta?.code ?? cliError ?? (result.isError ? CODE_RE.exec(content)?.[1] ?? null : null));
    return summary;
  }
  if (meta) {
    summary.repo = meta.repo ?? summary.repo;
    summary.ref = meta.ref ?? summary.ref;
    summary.sha = meta.sha;
    if (summary.action === 'read' || summary.action === 'clone') summary.files = meta.files ?? summary.files;
  }
  return summary;
}
