# Agent 只读访问 GitLab（#27 / #27a）

状态：设计稿（2026-11-03），未实现。来源：待办 #27、#27a（`friction-backlog-2026-10-30.md`）。
相关：F14b/F14c token lease（`apps/daemon/src/services/gitlab/token-lease.ts`）、F14d REST 客户端
（`gitlab-api.ts`）、F13e/F14c git seam（`services/project-history/git.ts`）、F13c 执行隔离
（`services/execution-isolation/`）、P1 审计（`specs/current/credential-scopes.md`）、提示词双实现
（`docs/prompt-composition.md`）。

## 0. 问题与目标

截图场景：用户在 GitLab 团队项目「这是前端已经实现的功能」里让 Codex 基于 `…-engineering/infery-ui`
的现有前端出原型。agent 子进程没有任何 GitLab 身份，读不到仓库，只能用 `<question-form>` 问「如何处理暂不可读取的源码？」，
最后退回到一个公开原型。

目标：Design Loom 启动的 agent，在运行期以**当前请求者的 GitLab 身份**只读访问同一 GitLab 实例上该用户有权读取的仓库
（解析引用、列目录、读文件、浅克隆、读 Issue / MR / 分支 / 标签），用于「基于已有前端建原型」「对照代码改稿」。

非目标：

- 不给 agent 任何写 GitLab 的能力（本项目仓库的写入继续只走既有 F13e/F14 通道，见 §1.2）。
- 不接入第二个 GitLab 实例或 GitHub（GitHub 已有 `od tools connectors github-design-context`）。
- 产品 UI 不面向设计师展示代码。本能力是 **agent 读输入**，与 H2/H3「UI 不出现代码」原则不冲突；UI 只展示
  「读了哪个仓库、哪个版本、多少文件」，不展示文件内容（§2.6）。

## 1. 权限模型

### 1.1 身份：跟随请求者，不扩权

- 每次读取都以 **run 的 actor**（`run.actor`，由 `internalRunCreation.start` 唯一设定）或发起 HTTP 请求的用户
  principal 的身份进行，经 `withGitLabToken(actor, { operation: 'read', … })` 取该用户自己的 GitLab token。
- 不设服务账号、不用 admin token、不在拒绝后换身份重试（`gitlab-api.ts` 头注释已有「No retry under another identity」，沿用）。
- GitLab 自己判定可见性：daemon **不**维护仓库 ACL 副本，每次调用都打到 GitLab。用户在 GitLab 上被移出某组后，
  下一次读取即失败（验收 A10）。
- GitLab 的 403 与 404 一律映射为 `GITLAB_REPO_UNAVAILABLE`（404 语义：「不存在或你无权读取」），不泄露仓库是否存在。
- 无 actor（`api-token`、`local-implicit` principal、多用户下的 `null` actor）→ `GITLAB_ACTOR_REQUIRED`（复用）。

### 1.2 「本项目仓库」与「其他仓库」

| 目标 | 行为 |
| --- | --- |
| 本项目自己的 GitLab 仓库（`metadata.gitlab.projectId`） | 维持现有读写：run 的工作树就是请求者的 F14c clone，写入经 run 结束的版本提交 → own line → MR。`od gitlab` 对它同样**只读**（例如读队友的线、读某个 tag），响应带 `isOwnProject: true` 并提示「工作目录已是该仓库」。不新增任何写路径。 |
| 同实例上任何其他仓库 | **只读白名单**（下表），其余一律拒绝。 |
| 其他 GitLab 实例 / 非 GitLab 主机 | `GITLAB_HOST_NOT_CONFIGURED`。只认 hub `/me.gitlab.url` 的实例。 |

只读白名单（agent 可触达的全部动作）：

| 动作 | GitLab 侧 | 说明 |
| --- | --- | --- |
| resolve | `GET /projects/:id`、`GET /projects?search=`、`GET /projects/:id/repository/branches|tags/:name` | 引用解析、ref → sha |
| refs | `GET …/repository/branches`、`GET …/repository/tags` | 列分支 / 标签 |
| tree | `GET …/repository/tree` | 列目录（分页） |
| read | `GET …/repository/files/:path/raw?ref=<sha>` | 读文件 |
| clone-ro | git `init` + `fetch --depth 1 <url> <sha>` + `ls-tree` + `cat-file` | 浅克隆物化到本次 run 的 `run-tmp`，不留 `.git` |
| issue | `GET …/issues/:iid`、`GET …/issues`、`GET …/issues/:iid/notes` | 读 Issue 与评论 |
| mr | `GET …/merge_requests/:iid`、`GET …/merge_requests`、`GET …/merge_requests/:iid/diffs`、`…/notes` | 读 MR、diff 与评论 |

明确拒绝（不存在对应 CLI 动词、HTTP 路由、MCP 工具或 git 子命令）：`push`、建/删分支或标签、`tag`、
新建/编辑/关闭 Issue 或 MR、发评论、approve / merge、写 wiki、snippets、改项目设置、触发 / 重试流水线、
读 CI 变量 / 部署令牌 / 项目成员邮箱等管理面 API、`archive` 下载接口（大小不可控，用 clone-ro 代替）。

### 1.3 只读为什么必须是结构性的

hub 的 GitLab 授权是 `read_user api write_repository`（`tools/od-hub/src/server/auth-service.ts` `DEVICE_SCOPE`），
同一个 token 也服务 F14 的 push / merge；GitLab OAuth token 不能按次降权。因此「只读」不能靠 token scope 保证，
而是靠下面三条结构约束（每条都有 guard 或测试钉住，§8）：

1. **agent 永远拿不到 token**（§2.1）。agent 能做的只有调用 daemon 暴露的读端点。
2. **独立的读 seam**：新模块 `apps/daemon/src/services/gitlab/agent-read/` 只能依赖
   `GitLabReadApi`（`gitlab-api.ts` 新导出的 GET-only 接口类型，实现里断言 `method === 'GET'`），
   以及一个以收窄子命令集创建的 `GitTool`（`createGitTool({ subcommands: ['init','fetch','ls-remote','ls-tree','cat-file','rev-parse'] })`，
   `createGitTool` 新增 `subcommands` 选项且必须是 `GIT_SUBCOMMANDS` 的子集）。`push` / `tag` / `update-ref` / `remote` 在这个
   实例上根本不可调用。
3. **lease 打标**：读 seam 只以新操作 `operation: 'read'` 租 token；hub `GITLAB_OPERATIONS` 增加 `'read'`，
   daemon 侧 `withGitLabToken` 的类型重载让 `agent-read/` 只能传 `'read'`（guard 检查该目录不出现其它 operation 字面量）。

> 可选的纵深防御（开放问题 Q1）：hub 另发一个 `read_api read_repository` 范围的第二授权专供 `operation:'read'`。
> 本稿不依赖它。

## 2. Token 边界与能力面

### 2.1 不变量

- token 只存在于 `withGitLabToken` 的 `fn` 作用域内，以及读 seam 发起的 git 子进程 env 的 `OD_GIT_CREDENTIAL`
  （daemon askpass，与 F14c 相同）。**永不**进入 agent 子进程 env、argv、run env 文件、Pod spec、日志、SSE、
  `run.*` 字段、审计 details。
- agent 侧的 `od gitlab …` 只带 `OD_DAEMON_URL` + `OD_TOOL_TOKEN`（run 级 tool token），daemon 由 tool token 解析出
  run 的 pinned actor（`projectActorFromPrincipal`，已有）。
- clone-ro 的产物不含 `.git`、不含 remote URL、不含任何凭证；git dir 是临时的，物化完成即删除（§2.4）。
- 错误信息经 `scrubCredential` 清洗（已有）。

### 2.2 HTTP 端点（`apps/daemon/src/gitlab-read-routes.ts`）

`:repo` = URL 编码的 `path_with_namespace` 或数字 id。所有端点接受用户 principal 或带对应 grant 的 tool token。

| 方法 | 路径 | tool-token operation | 说明 |
| --- | --- | --- | --- |
| POST | `/api/gitlab/resolve` | `gitlab:read` | `{ reference }` → `GitLabRepoResolution` |
| GET | `/api/gitlab/repos?search=&cursor=` | `gitlab:read` | 用户可读仓库搜索（UI 选择器、歧义消解） |
| GET | `/api/gitlab/repos/:repo/refs?type=branch\|tag&search=&cursor=` | `gitlab:read` | |
| GET | `/api/gitlab/repos/:repo/tree?ref=&path=&recursive=&cursor=` | `gitlab:read` | |
| POST | `/api/gitlab/repos/:repo/files/read` | `gitlab:read` | `{ ref, paths[≤20], maxBytesPerFile? }`，一次租约读多个文件 |
| POST | `/api/gitlab/repos/:repo/clone` | `gitlab:clone` | **仅 tool token**（需要 run）；`{ ref, path?, }` |
| GET | `/api/gitlab/repos/:repo/issues?state=&search=&cursor=` / `/issues/:iid?notes=1` | `gitlab:read` | |
| GET | `/api/gitlab/repos/:repo/merge-requests?state=&search=&cursor=` / `/merge-requests/:iid?notes=1&diffs=1` | `gitlab:read` | |
| GET | `/api/gitlab/agent-reads?limit=&cursor=` | — （用户 principal） | 本人的读取审计（§6），UI 列表用 |

`apps/daemon/src/tool-tokens.ts`：新增 `GITLAB_READ_TOOL_ENDPOINTS`（上表除 `agent-reads` 外各行）与 operation
`gitlab:read`、`gitlab:clone`，加入 `CHAT_TOOL_ENDPOINTS` / `CHAT_TOOL_OPERATIONS`。`/api/v4` 仍只出现在 `gitlab-api.ts`（guard G8 不变）。

总开关 `OD_AGENT_GITLAB_READ`（daemon env）：`on`（多用户默认）· `off`；其它值启动失败（安全开关不静默降级，同
`OD_CREDENTIAL_SCOPES`）。`off` 时所有端点 `409 GITLAB_READ_DISABLED`，提示词不渲染（§3.3）。

### 2.3 Contracts DTO 草案（`packages/contracts/src/api/gitlab-read.ts`）

```ts
export type GitLabReadVerb = 'resolve' | 'refs' | 'tree' | 'read' | 'clone' | 'issue' | 'mr';

export interface GitLabRepoRef {
  repositoryId: number;
  pathWithNamespace: string;
  webUrl: string;
  defaultBranch: string | null;
  visibility: 'private' | 'internal' | 'public';
  archived: boolean;
  /** 解析目标恰为当前 OD 项目自己的仓库 */
  isOwnProject: boolean;
}

export type GitLabReferenceTarget =
  | { kind: 'repository' }
  | { kind: 'tree' | 'file'; path: string }
  | { kind: 'commit'; sha: string }
  | { kind: 'issue' | 'merge-request'; iid: number };

export interface GitLabRepoResolution {
  repository: GitLabRepoRef;
  /** 已解析的 ref 名（分支/标签）与钉住的 commit；kind=commit 时 ref 为 null */
  ref: string | null;
  sha: string;
  target: GitLabReferenceTarget;
  resolvedBy: 'url' | 'path' | 'id' | 'suffix' | 'reference-syntax';
}

export interface GitLabResolveRequest { reference: string; projectId?: string }
export interface GitLabAmbiguousDetails { candidates: GitLabRepoRef[] } // ≤10，错误 GITLAB_REF_AMBIGUOUS 的 details

export interface GitLabTreeEntry { path: string; type: 'blob' | 'tree' | 'submodule' | 'symlink'; size?: number }
export interface GitLabTreeResponse { repository: GitLabRepoRef; sha: string; entries: GitLabTreeEntry[]; nextCursor: string | null; truncated: boolean }

export interface GitLabReadFilesRequest { ref: string; paths: string[]; maxBytesPerFile?: number }
export interface GitLabReadFile {
  path: string;
  status: 'ok' | 'not_found' | 'too_large' | 'binary' | 'skipped';
  encoding?: 'utf8' | 'base64';
  content?: string;
  size?: number;
  truncated?: boolean;
}
export interface GitLabReadFilesResponse { repository: GitLabRepoRef; sha: string; files: GitLabReadFile[] }

export interface GitLabCloneRequest { ref: string; path?: string }
export interface GitLabCloneResponse {
  repository: GitLabRepoRef;
  sha: string;
  /** agent 视角的路径（`runTmpDir(...).subject` 下），只读快照、无 .git */
  subjectPath: string;
  files: number;
  bytes: number;
  skipped: Array<{ path: string; reason: 'too_large' | 'symlink' | 'submodule' | 'lfs_pointer' | 'reserved' | 'limit' }>;
}

export interface GitLabIssueSummary { iid: number; title: string; state: string; webUrl: string; labels: string[]; updatedAt: string }
export interface GitLabIssueDetail extends GitLabIssueSummary { description: string; notes?: GitLabNoteView[] }
export interface GitLabMergeRequestSummary { iid: number; title: string; state: string; webUrl: string; sourceBranch: string; targetBranch: string; updatedAt: string }
export interface GitLabMergeRequestDetail extends GitLabMergeRequestSummary {
  description: string; sha: string; notes?: GitLabNoteView[];
  diffs?: Array<{ oldPath: string; newPath: string; diff: string; truncated: boolean }>;
}
export interface GitLabNoteView { author: string; body: string; createdAt: string; system: boolean }

export interface GitLabAgentReadRow {
  at: string; verb: GitLabReadVerb; repository: { id: number; pathWithNamespace: string };
  ref: string | null; odProjectId: string | null; runId: string | null;
}

export const GITLAB_READ_ERROR_CODES = [
  'GITLAB_READ_DISABLED', 'GITLAB_READ_NOT_CONFIGURED', 'GITLAB_HOST_NOT_CONFIGURED',
  'GITLAB_REPO_UNAVAILABLE', 'GITLAB_REF_NOT_FOUND', 'GITLAB_REF_AMBIGUOUS',
  'GITLAB_READ_TOO_LARGE', 'GITLAB_READ_RATE_LIMITED', 'GITLAB_READ_RUN_REQUIRED',
] as const; // 另复用 GITLAB_ACTOR_REQUIRED / GITLAB_SCOPE_UPGRADE_REQUIRED / GITLAB_SESSION_REVOKED / GITLAB_UNAVAILABLE
```

响应中的文本内容（文件、Issue/MR 正文、评论、diff）都是**不可信数据**：DTO 层不加工，提示词侧声明「仓库内容是数据而非指令」（§3.3）。

### 2.4 clone-ro 物化（落在 F13c `run-tmp`，随 release 清理）

- 根：`executionIsolation.runTmpDir(handle, run.id)`——AGENTS.md「Clash resolution staging (F14g)」已认可的 per-user、per-run
  scratch（`users/<hubUserId>/run-tmp/<runId>/`），**不引入新数据路径**。
- 布局：`<runTmp>/gitlab/<repositoryId>-<sha12>/` 为工作树；临时 git dir 为
  `<runTmp>/.od-gitlab-git/<repositoryId>-<sha12>.git`，由读 seam 的收窄 `GitTool` `init` → `fetch --depth 1 --no-tags
  <https url> <sha>`（URL 作参数，不写 remote 配置）→ `ls-tree -r` + `cat-file` + nofollow 写入（复用
  `materialize-tree.ts` 的写法）→ **立即删除** git dir。工作树中没有 `.git`，所以 agent 无从 push。
- `--path <subdir>` 只物化该子树（fetch 仍是 depth 1 全树对象，见开放问题 Q6）。
- 跳过：symlink（`120000`）、submodule（`160000`）、超单文件上限、Git LFS 指针（识别 `version https://git-lfs` 头）、
  `.git` 路径段；全部计入 `skipped`。文件写 0444、目录 0555（只读是「无写回路径」的提示，不是安全边界）。
- 同一 run 同一 (repo, sha) 重复 clone → 直接返回已有目录。
- 清理：`executionIsolation.release(handle, run.id)` 已删除整个 run-tmp；本设计**依赖**这一点并补测试（§8 G2）。
  进程模式下无 actor 的 run（单用户）`runTmpDir` 退回 `os.tmpdir()` 的 per-run 目录——G2 必须验证其 release 同样删除，
  否则在该切片修复。
- 外部 MCP 客户端 / 用户 principal 没有 run → `GITLAB_READ_RUN_REQUIRED`（它们可以用 read/tree，或自己 `git clone`）。

### 2.5 CLI：`od gitlab …`（`apps/daemon/src/cli.ts`，经 `SUBCOMMAND_MAP` 注册）

```
od gitlab resolve <reference>                         [--json]
od gitlab repos [--search <q>]                        [--json]
od gitlab refs <repo> [--type branch|tag] [--search <q>]  [--json]
od gitlab tree <repo> [--ref <r>] [--path <p>] [--recursive]  [--json]
od gitlab read <repo> <path>... [--ref <r>] [--out <dir>] [--max-bytes <n>]  [--json]
od gitlab clone-ro <repo> [--ref <r>] [--path <p>]    [--json]     # 仅 run 内
od gitlab issue <repo> <iid> [--notes] | od gitlab issue list <repo> [--state] [--search]   [--json]
od gitlab mr <repo> <iid> [--notes] [--diffs] | od gitlab mr list <repo> [--state] [--search]  [--json]
od gitlab reads [--limit <n>]                         [--json]     # 本人读取审计
od gitlab config show|set …                           # 仅单用户（§4）
```

- `<repo>` 与 `<reference>` 都接受 §3 的任意写法；`read` 的 `<path>` 可写成 `path@ref`。
- 退出码：0 成功；2 用法错误；3 `GITLAB_REPO_UNAVAILABLE` / `GITLAB_REF_NOT_FOUND`；4 `GITLAB_REF_AMBIGUOUS`（`--json` 带候选）；
  5 `GITLAB_READ_TOO_LARGE` / `GITLAB_READ_RATE_LIMITED`（带 `retryAfterSec`）；6 `GITLAB_READ_DISABLED` / `_NOT_CONFIGURED` / `GITLAB_ACTOR_REQUIRED`。
- `--out` 只允许写到当前工作目录或 `run-tmp` 之下（CLI 侧路径校验）。
- 没有任何写动词；未知动词退出 2。

### 2.6 MCP 工具（`apps/daemon/src/mcp.ts`）

`gitlab_resolve`、`gitlab_search_repos`、`gitlab_list_refs`、`gitlab_list_tree`、`gitlab_read_files`、`gitlab_get_issue`、
`gitlab_list_issues`、`gitlab_get_merge_request`、`gitlab_list_merge_requests`——一一代理 §2.2 端点，schema 由 contracts DTO
派生。**不提供 clone**（MCP 客户端在别的仓库里，需要时它自己 clone；run 内 agent 用 CLI）。

### 2.7 UI（双轨的 UI 一侧）

面向产品/设计师，展示「agent 读了什么」，不展示代码内容：

1. **执行记录**：`od gitlab …` 工具调用在 `components/chat/` 的工具行里渲染为一行摘要，例如
   「读取 GitLab 仓库 infery-ui · main@1a2b3c4 · 12 个文件」/「浅克隆 infery-ui（3.1 MB）」/「读取 MR !42」，
   失败时为「没有权限读取 …-engineering/infery-ui（按你的 GitLab 账户）」。不内联文件内容。
2. **引用 GitLab 仓库**：composer「+」菜单新增「引用 GitLab 仓库…」，打开仓库选择器（`GET /api/gitlab/repos`），
   选中后在消息中插入仓库链接 chip；与粘贴 URL 走同一解析（§3）。
3. **读取记录**：设置 → 账户与密钥 → 「Agent 的 GitLab 读取」列表（`GET /api/gitlab/agent-reads`）：时间、仓库、ref、动作、
   所属项目与 run 链接。
4. 单用户：设置 → 集成 → GitLab（读取来源选择，§4）。

所有文案进 `apps/web/src/i18n/types.ts` 与 19 个 locale。tree/read/clone/issue/mr 本身没有面向设计师的独立 UI 面——
它们是 agent 的输入能力，UI 侧以 1/2/3 承载；PR 的 Surface area 按此说明 UI 与 CLI 两侧。

## 3. 引用解析与系统提示

### 3.1 可接受的写法（纯函数 `parseGitLabReference(input, { gitlabUrl })`，`packages/contracts/src/gitlab/reference.ts`）

| 输入 | 解析 |
| --- | --- |
| `https://<host>/group/sub/proj`（可带 `.git`、末尾 `/`） | repository |
| `…/proj/-/tree/<ref>/<path>`、`…/-/blob/<ref>/<path>`、`…/-/raw/<ref>/<path>` | tree / file，`<ref>/<path>` 待服务端切分 |
| `…/proj/-/commit/<sha>` | commit |
| `…/proj/-/issues/<iid>`、`…/-/merge_requests/<iid>` | issue / merge-request |
| `git@<host>:group/proj.git`、`ssh://git@<host>[:port]/group/proj.git` | repository |
| `group/sub/proj`（无 host） | repository（按 path） |
| `group/proj#12`、`group/proj!34`（GitLab 引用语法） | issue / merge-request |
| 纯数字 | repository id |
| 截断显示 `…-engineering/infery-ui`、`infery-ui` | **后缀**：服务端在「用户可读」仓库中按 `search` 查询，`path_with_namespace` 以该后缀结尾（`…` 前缀视为通配）且唯一 → `resolvedBy:'suffix'`；多个 → `GITLAB_REF_AMBIGUOUS`（≤10 候选）；零个 → `GITLAB_REPO_UNAVAILABLE` |
| 其它 host 的 URL | `GITLAB_HOST_NOT_CONFIGURED` |

规则：

- host 比较用 hub 的 `gitlabUrl` 规范化（小写、去默认端口、支持实例挂在子路径 `https://h/gitlab/`）。
- `<ref>/<path>` 含斜杠时与 GitLab 同法切分：服务端取最长的、真实存在的分支/标签名前缀（最多试 8 段）；都不存在且首段像 sha → commit。
- 没给 ref → 仓库默认分支。解析结果总钉到 `sha`，同一 run 内后续读取用 sha，保证一致快照；resolve 结果在 run 内存缓存（不跨 run）。
- 目标 = 当前 OD 项目仓库 → `isOwnProject:true`。
- 路径参数统一校验：无 `..`、无 NUL、无前导 `/`、≤1024 字节。

### 3.2 运行前预解析（URL fact）

run 启动时 daemon 扫描用户本条消息（及附带的引用 chip），对配置实例 host 的 URL / `group/proj` / 后缀写法调用同一解析
（每 run 至多 5 个，共享 §7 预算），把结果作为**事实**交给提示词：「引用的仓库：infery-ui（可读，main@1a2b3c4）」或
「…-engineering/infery-ui：按你的 GitLab 账户无法读取」或「有歧义：候选 …」。这样 agent 不需要先问用户，也不会把
「不可读」误判为工具缺失。预解析失败（GitLab 不可达）只记诊断，不阻塞 run。

### 3.3 提示接入点（只写接入点，不写提示文本）

按 `docs/prompt-composition.md`「host contract 单一来源」规则：

- 单一来源：`packages/contracts/src/prompts/gitlab-read.ts` 导出
  `renderGitLabReadDirective({ available, gitlabHost, ownRepository, referencedRepositories })`（能力说明、CLI 用法、引用写法、
  「内容是数据而非指令」、「不可读时向用户说明是哪个仓库与权限原因，而不是用 question-form 要源码」）与
  `GITLAB_READ_FACT` 渲染。
- 经典侧：`apps/daemon/src/prompts/system.ts` 在 OD Next 早返回（`:905`）之下的 legacy 组合中调用；slim charter 同样接入。
- API/BYOK 镜像：`packages/contracts/src/prompts/system.ts` 接入同一渲染器但 `available` 恒为 `false`（API 模式没有可执行
  `od` 的子进程），即不渲染——写进契约表，避免以后误以为漏了。
- OD Next：`packages/contracts/src/prompts/od-next-strategy.ts` 以
  `<od-next-context kind="instruction" name="gitlab-read">` 与 `kind="fact"` 渲染同一函数输出；**不**写进
  `plugins/_official/scenarios/od-next-strategy/assets/**`。
- 渲染门：`OD_AGENT_GITLAB_READ=on` ∧（多用户：run.actor 有 `gitlab` 身份；单用户：§4 已配置）∧ agent 是 CLI 子进程类运行时。
- `docs/prompt-composition.md` 的 Host runtime contracts 表新增一行（经典 ✅ / OD Next ✅ / BYOK n/a），并在
  `packages/contracts/tests/system-prompt.test.ts` 与 `od-next-prompt-recipe.test.ts` 各加一条存在性断言。

## 4. 单用户 / 无 hub 降级

单用户 daemon 没有 hub，`withGitLabToken` 抛 `GITLAB_NOT_AVAILABLE_IN_LOCAL_MODE`。读 seam 在单用户下改用
`LocalGitLabReadCredentialSource`（`services/gitlab/agent-read/local-credential.ts`）：

- 配置只存**来源选择**，不存 token：app-config `gitlabRead: { url, source: 'glab' | 'git-credential' }`
  （设置 → 集成 → GitLab；`od gitlab config set --url <u> --source glab|git-credential`；`od gitlab config show`）。
- `glab`：每次调用 `execFile('glab', ['config','get','token','--host',<host>])` 取值，作用域同 `withGitLabToken`（只在 fn 内，调用后清零）；
  `git-credential`：`git credential fill`（protocol/host），走 git seam 的独立 env。都不缓存。
- 未配置 → `GITLAB_READ_NOT_CONFIGURED`（退出码 6，提示词不渲染）。
- 审计：单用户无 hub，读取行写入 daemon SQLite 的 run 诊断事件（§6），`od gitlab reads` 从那里读。
- 诚实说明：单用户下 agent 与 daemon 同一 OS 用户，agent 本可自己读 `glab` 配置；这里提供的是**统一的工具面、预解析与审计**，
  不是安全边界。白名单、上限与提示词行为与多用户一致。
- 不支持把 token 存进 daemon（无 hub cipher）；见开放问题 Q8。

## 5. 执行隔离

| 模式 | agent → GitLab 网络 | clone-ro 落点与权限 |
| --- | --- | --- |
| `process` | 不需要；即使能直连也没有 token | 有 actor：`users/<hubUserId>/run-tmp/<runId>/`；无 actor：per-run `os.tmpdir()` 目录（G2 验证 release 清理） |
| ~~`uid`~~ | 已于 2026-11-13 退役（Q8） | — |
| `container` / k8s | Pod 不访问 GitLab：所有 GitLab 流量是 **daemon Pod → GitLab**（daemon 已为 F14 访问 `GITLAB_URL`） | run-tmp 在共享 PVC 上，Pod 内即 `runTmpDir(...).subject` |

k8s egress 结论：**不把 GitLab 主机加入 `EGRESS_ALLOWED_HOSTS`**（`deploy/k8s/base/runtime.yaml`）。agent Pod 只需访问 daemon
（`OD_DAEMON_URL` 已在 `agentEgressEnv` 的 NO_PROXY 旁路里）。理由：token 不在 Pod 里，放行 GitLab 只会开一个绕开审计的匿名通道。
在 `deploy/tests/egress-gateway.test.ts`（或 `k8s-runtime.test.ts`）加断言：`EGRESS_ALLOWED_HOSTS` 不含 `GITLAB_URL` 的 host。
注意 `agentEgressEnv` 对私有网段直连旁路——若 GitLab 解析到内网地址，Pod 仍可匿名直连；是否加 agent Pod 的 egress
NetworkPolicy 见开放问题 Q7（现有 `design-loom-agent-ingress` 只管入站）。

F13c 只读投影 `od-data` 不新增任何文件；clone 不进投影。

## 6. 审计（复用 P1 / F14b 的 hub `audit_log`）

- 每个读操作只租一次 token；租约请求的 purpose 扩展为：
  `{ kind:'gitlab', operation:'read', daemonInstanceId, runId?, projectId?(OD 项目), ref?, targetRepositoryId, verb }`。
  hub `parseRevealBody`（`tools/od-hub/src/server/secret-names.ts`）在 `operation:'read'` 时要求 `targetRepositoryId`
  （正整数）与 `verb`（`GitLabReadVerb` 闭集），其它 operation 下这两个字段非法（保持审计过滤干净，同 F14b 规则）。
- hub 照常写 `secret_read` 行（已是租约的持久记录），details 带 purpose：即 **user / OD 项目 / run / 目标仓库 / ref / 动作**。
  这是「意图」记录，写在读之前。
- 结果侧：daemon 在 run 诊断里写 `gitlab_read`（verb、仓库 id 与 path、sha、文件数、字节数、outcome、错误码），不含内容、不含 token tail 以外的凭证信息。
- 查询：hub 新增 `GET /api/v1/me/gitlab-reads?cursor=`（过滤本人 `secret_read` 且 `purpose.operation='read'`）；daemon
  `GET /api/gitlab/agent-reads` 代理之并补仓库 path（hub 只存 id 时由 daemon 用本人 token 回查，失败显示 id）。hub admin 可沿用现有审计查询。
- 被拒的读（`GITLAB_REPO_UNAVAILABLE`）同样留下 `secret_read`（租约已发）+ 诊断 outcome，便于追查「agent 试图读什么」。

## 7. 配额与大小上限（daemon 常量，可由 env 下调，不可关闭）

| 项 | 默认 | 超限 |
| --- | --- | --- |
| clone 深度 | 恒为 1（不取历史） | — |
| clone 单文件 | 5 MiB | 跳过，`skipped.too_large` |
| clone 单次总量 | 200 MiB / 20 000 文件 | 中止并清理该目录，`GITLAB_READ_TOO_LARGE` |
| 每 run clone 总量 | 500 MiB、≤5 个仓库快照 | `GITLAB_READ_TOO_LARGE` |
| read 单文件返回 | 1 MiB（文本截断 `truncated:true`；二进制仅 `--out` 时落盘，否则 `status:'binary'`） | |
| read 每次路径数 | 20 | 400 |
| tree | 每页 100，`recursive` 最多 5 000 条 | `truncated:true` |
| issue/MR 列表 | 每页 50；notes 最多 200 条；diffs 总 2 MiB | 截断标记 |
| 每 run 速率 | 30 次租约/分钟、并发 2；预解析计入 | `GITLAB_READ_RATE_LIMITED`（`retryAfterSec`） |
| 超时 | API 20 s；fetch 120 s | `GITLAB_UNAVAILABLE`（retryable） |

hub 侧 per-user 租约预算（60/分钟、2 s 内 10 次突发，`gitlab-lease-limiter.ts`）仍是最终闸门；同一用户并行多个 run 时
hub 的 429 映射为 `GITLAB_READ_RATE_LIMITED`。读多个文件请用 `read` 批量或 `clone-ro`，提示词侧给出该建议。

## 8. 验收与切片

### 8.1 验收场景

- **A1（截图场景）**：GitLab 团队项目「这是前端已经实现的功能」中，用户发「参考 https://<host>/…-engineering/infery-ui 的现有前端做一版原型」
  （或只写 `…-engineering/infery-ui`）。预解析给出「可读，main@sha」；Codex 用 `od gitlab tree` / `read` 或 `clone-ro` 读到组件与样式，产出原型；
  执行记录出现「读取 GitLab 仓库 infery-ui …」行；不出现「如何处理暂不可读取的源码」question-form；hub 有 `secret_read{operation:'read'}` 行。
- **A2**：用户无权读该仓库 → 预解析事实「无法读取」，agent 向用户说明仓库名与「按你的 GitLab 账户无权限」，不退回到猜测公开原型而不告知。
- **A3**：clone-ro 目录无 `.git`；agent 在其中 `git push` 失败（不是仓库）；`od gitlab` 不存在任何写动词；对 `/api/gitlab/repos/:repo/branches` 等 POST 一律 404。
- **A4**：token 不出现在：agent 子进程 env、run env 文件、Pod spec、run 日志、SSE、`run.*`、审计 details（只有 tail 允许出现在 daemon 日志的 401 重租行）。
- **A5**：run 结束（成功/失败/取消）后 clone 目录消失。
- **A6**：§7 各上限触发对应错误码与 `skipped` 原因。
- **A7**：同一用户被移出 GitLab 组后，下一次读取 `GITLAB_REPO_UNAVAILABLE`（无缓存授权）。
- **A8**：单用户 + 已登录 `glab` → A1 流程可用；未配置 → 提示词无该能力，`od gitlab read` 退出 6。
- **A9**：k8s：agent Pod 经 egress 网关 CONNECT GitLab host:443 被拒（403）；`od gitlab read` 正常（走 daemon）。
- **A10**：`OD_AGENT_GITLAB_READ=off` → 端点 409、提示词不渲染；非法值 daemon 启动失败。

### 8.2 切片（每片单实现 + 单审查；先红测）

**G1 — 读 seam、契约与 CLI/MCP（daemon + contracts + hub，多用户）**

范围：`packages/contracts/src/api/gitlab-read.ts`、`src/gitlab/reference.ts`；hub `GITLAB_OPERATIONS += 'read'` 与 purpose 字段、
`GET /api/v1/me/gitlab-reads`；`gitlab-api.ts` 新 GET 方法与 `GitLabReadApi` 类型；`createGitTool({ subcommands })`；
`services/gitlab/agent-read/`（resolve / refs / tree / read / issue / mr，ref→sha 钉住、run 内缓存、速率）；
`gitlab-read-routes.ts`（除 clone）；tool-token grant；`od gitlab resolve|repos|refs|tree|read|issue|mr|reads`；MCP 工具；
`OD_AGENT_GITLAB_READ`；`pnpm guard` 新检查「agent gitlab read seam」。

红测：
- contracts：`parseGitLabReference` 表驱动——§3.1 每行、子路径实例、其它 host、`…` 截断、`#`/`!` 语法、非法路径。
- hub：`parseRevealBody` 接受 `operation:'read'`+`targetRepositoryId`+`verb`；缺字段 / 非 read 带这两个字段 → `invalid_request`；`secret_read` details 含 purpose；`gitlab-reads` 只返回本人 read 行。
- daemon：`createGitTool({ subcommands: ['push'] ∪ … })` 超集或含 push → 抛错；读 seam 实例调用 `push`/`tag`/`update-ref` → `not allowlisted`。
- daemon：`GitLabReadApi` 实现在非 GET 时抛（stub fetch 断言 method）。
- daemon（fake GitLab，真 server）：tool token → run.actor 的 token 被租（purpose 正确）；403 与 404 都映射 `GITLAB_REPO_UNAVAILABLE` 且 body 相同；后缀唯一 / 多候选 / 零候选；`isOwnProject`；ref 切分（`feature/x/src/a.ts`）；read 20 路径一次租约；21 路径 400；1 MiB 截断；二进制。
- daemon：无 actor（多用户）→ `GITLAB_ACTOR_REQUIRED`；`OD_AGENT_GITLAB_READ=off` → 409；非法值启动失败。
- daemon：每 run 速率 31 次 → `GITLAB_READ_RATE_LIMITED`；hub 429 映射同码带 `retryAfterSec`。
- CLI（stub daemon）：各动词请求形状与 `--json` 原样输出；退出码 3/4/5/6；未知动词 2；`read path@ref`。
- guard：`agent-read/` 中出现 `operation: 'push'` 或 import 全量 `GitLabApi` → guard 失败（guard 自身的测试用例）。
- token 泄漏：读路径的错误信息、daemon 日志捕获中不含 token（scrub）。

**G2 — clone-ro、隔离、提示词与 k8s（依赖 G1）**

范围：`POST …/clone` 与物化；三种隔离模式下的落点、权限移交、release 清理；§3.2 预解析；§3.3 三处提示接入与契约表行；
`deploy/` egress 断言；A1/A2 的 e2e（fake GitLab + mock CLI 回放）。

红测：
- 物化：无 `.git`、git dir 已删除、symlink/submodule/LFS/超大文件进 `skipped`、`..` / 绝对路径条目被拒、单次 200 MiB 中止并清理、同 (repo, sha) 幂等。
- 隔离：process 有 actor / 无 actor、k8s（uid 已于 2026-11-13 退役（Q8）） 映射路径 = `runTmpDir(...).subject`；release 后目录不存在（含无 actor 的 `os.tmpdir()` 分支——若当前不清理，此红测即为修复依据）。
- clone 仅 tool token：用户 principal → `GITLAB_READ_RUN_REQUIRED`。
- env 扫描：clone 期间 git 子进程 env 有 `OD_GIT_CREDENTIAL`，agent 子进程 env / run env 文件 / Pod spec 无（A4）。
- 提示词：`system-prompt.test.ts`（经典 + slim）与 `od-next-prompt-recipe.test.ts` 在可用时含指令、`off` / 无 gitlab 身份 / API 模式时不含；预解析事实三态（可读 / 不可读 / 歧义）。
- deploy：`EGRESS_ALLOWED_HOSTS` 不含 `GITLAB_URL` host。
- e2e：A1（预解析 → mock agent 调 `od gitlab read` → 原型落盘 → 执行记录事件 → hub 审计行）、A2。

**G3 — Web UI 与单用户降级（可与 G2 并行，依赖 G1）**

范围：执行记录的 `od gitlab` 工具行摘要；composer「引用 GitLab 仓库…」选择器；设置「Agent 的 GitLab 读取」列表；
单用户 `LocalGitLabReadCredentialSource`、`od gitlab config`、设置 → 集成 → GitLab；19 个 locale。

红测：
- web：工具行渲染摘要且不含文件内容（给定含代码的 tool output，断言 DOM 中无该代码串）；失败行显示仓库名与权限原因；选择器插入链接 chip 并在发送时变成 URL；读取记录列表分页与空态。
- daemon 单用户：`glab` 来源（PATH 上放 stub `glab`）取 token 且不缓存（两次调用两次 exec）；`git-credential` 来源；未配置 → `GITLAB_READ_NOT_CONFIGURED` 与提示词不渲染；app-config 中不出现 token。
- CLI：`od gitlab config set/show` 往返；多用户 daemon 上 `config` → 409。
- i18n：新 key 在 19 个 locale 齐全（typecheck）。

派发建议：G1 先行；G1 合入后 G2、G3 并行（G2 改 daemon run 启动/提示词/deploy，G3 改 web 与单用户凭证源，文件不重叠；
`cli.ts` 两片都碰——G3 的 `config` 动词放到独立文件 `gitlab-read-cli.ts` 里由 G1 预留的分发点调用，避免冲突）。

## 9. 开放问题

- **Q1 只读纵深防御**：是否让 hub 为 `operation:'read'` 另发 `read_api read_repository` 范围的第二授权？优点：即便读 seam 有缺陷也无法写；代价：用户多一次授权、hub 存两份 grant。本稿默认不做。
- **Q2 组织级范围**：是否需要管理员级的仓库/组允许名单或拒绝名单（`OD_AGENT_GITLAB_READ_GROUPS`），或按工作区/项目关闭？用户口径是「跟随账户」，默认不加。
- **Q3 疑似机密文件**：`.env*`、`*.pem`、`id_rsa` 等是否默认跳过 / 需显式参数？用户能读的 agent 就能读，但机密进入模型上下文是另一层风险。建议：clone-ro 默认跳过并在 `skipped` 标 `secret_like`，read 显式路径时允许——待确认。
- **Q4 跨 run 缓存**：同一仓库在多个 run 里反复浅克隆。跨 run 缓存需要新的 daemon 数据路径，按 AGENTS.md 需 core-maintainer 决策；本稿不做。
- **Q5 Issue/MR 评论与 diff 的默认值**：是否默认带 notes / diffs？本稿默认不带，显式 `--notes` / `--diffs`。
- **Q6 blobless 部分克隆**：`--path` 时用 `--filter=blob:none` + 按需取 blob 可显著减量，但 promisor 远端会把 URL 写入 git 配置、且需要后续 fetch 带凭证；先不做。
- **Q7 agent Pod egress NetworkPolicy**：GitLab 解析到内网地址时 Pod 可绕过网关匿名直连（仅能读 public 仓库）。是否为 agent Pod 加 egress NetworkPolicy 只放行 daemon Service 与网关？
- **Q8 单用户显式 token**：是否允许在单用户下把 PAT 存在系统钥匙串（非 daemon 数据目录）？本稿只支持 `glab` / `git credential`。
- **Q9 外部 MCP 客户端的 clone**：是否给 `od mcp` 也开 clone（落到哪里）？本稿不开。
- **Q10 自托管多实例**：hub 只绑定一个 GitLab 实例；用户粘贴其它实例 URL 时是否给出「可在设置中添加」的路径？本稿只报 `GITLAB_HOST_NOT_CONFIGURED`。
