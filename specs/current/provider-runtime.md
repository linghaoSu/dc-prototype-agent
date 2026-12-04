# Provider 运行时（P2）：GitHub Copilot 与自定义 Provider

状态：已实现于 `apps/daemon/src/services/providers/`，契约在
`packages/contracts/src/api/providers.ts`。凭证实体、作用域绑定、路由解析属于 P1；
Web UI 属于 P3。模型源自 ci-agent（`apps/server/src/provider-auth.ts`、
`provider-config.ts`、`custom-provider.ts`、`http/provider-proxy.ts`），后者又源自 cc-switch。

## 1. 目标与边界

- 让 Codex 与 Claude Code 用一条 GitHub Copilot 凭证（设备码授权；企业/按 token 计费账号）
  或一个自定义 OpenAI Responses / Anthropic Messages 兼容网关运行。
- P2 只负责 provider 侧运行时：设备码流程、令牌交换与刷新、模型目录、透传代理、
  为一次 Run 产出 env/文件、验证、模型映射存取、HTTP + CLI。
- 不做：凭证实体、绑定、路由、`run-credentials.ts` 接入（P1）；Web UI（P3）；
  opencode / cursor 等其它 runner。

## 2. 模块

| 文件 | 职责 |
|---|---|
| `secret-store.ts` | `SecretStore` 接口（`put/get/delete`）。daemon 注入 P1 的 `createRoutedProviderSecretStore`（`services/credentials/provider-secrets.ts`）：长期密钥只在 hub 凭证行里，运行时经 vault ref（`vault_…`）读取；`put` 只进内存暂存区，由路由立即转成 hub 凭证。文件实现保留给单测/独立使用，daemon 不再落盘 |
| `copilot/constants.ts` | client id `Iv1.b507a08c87ecfe98`、`editor-version vscode/1.110.1`、`copilot-integration-id vscode-chat`、`user-agent GitHubCopilotChat/0.32.4`（与 ci-agent 一致）；`endpoints.api` 校验 |
| `copilot/device-flow.ts` | RFC 8628 设备码：`start(owner)` / `poll(owner, flowId)` |
| `copilot/sessions.ts` | `copilot_internal/v2/token` 交换、按 secretRef 缓存、刷新缓冲、并发去重；`/models` 目录（10 分钟缓存，失败缓存 60 秒） |
| `proxy.ts` | 一次性 token 注册表 + 透传 handler + 回环监听 |
| `custom.ts` | 端点规范化与 SSRF 防护、按协议读取模型目录 |
| `model-mapping.ts` | 槽位、建议值、目录校验、`provider_model_mappings` 表 |
| `runtime.ts` | `createProviderRuntime(deps)`（实现 `ProviderRuntime`）、`materializeProviderHandle` |
| `index.ts` | `createProviderServices(...)`：daemon 内的单例装配 |
| `routes/providers.ts`、`cli/providers.ts` | HTTP 与 `od provider …` |

## 3. Copilot 令牌生命周期

1. **设备码**：`POST /api/providers/copilot/device/start` → daemon 调 `github.com/login/device/code`，
   `device_code` 只留在 daemon 内存，按随机 `flowId` 索引并绑定发起人（hubUserId；单用户为 null）。
   返回 `userCode / verificationUri / expiresIn / interval`。
2. **轮询**：`POST …/device/poll {flowId}`。状态机：
   `authorization_pending → pending`；`slow_down → pending 且 interval += 5s`；
   `expired_token` 或过期 → `expired`；`access_denied → denied`；拿到 `access_token` → 写入
   `SecretStore`（kind `copilot-github-token`），返回 `{ status: 'authorized', secretRef, login, fingerprint }`。
   间隔未到或同一流程有请求在途时直接回 `pending`，不打 GitHub。别人的 `flowId` 一律 404。
3. **令牌交换**：`api.github.com/copilot_internal/v2/token`（`authorization: token <gh>`）→ ~30 分钟 bearer。
   缓存到 `expires_at - 60s`；并发调用共享同一次交换。401/403/404 → `PROVIDER_AUTH_FAILED`
   （撤销或无 Copilot 席位）；429/5xx/超时/连不上 → `PROVIDER_UNREACHABLE`（可重试，不是对凭证的判决）。
   同时读出账号属性：`sku`、`token_based_billing`、`chat_enabled`、`endpoints.api`（只接受
   `https://*.githubcopilot.com`，否则回落 `https://api.githubcopilot.com`——代理会把 bearer 发给它）。
4. **目录**：`GET <apiBase>/models`，只保留 chat 模型，带 `supported_endpoints`、`preview`、`billing.multiplier`。
5. **Run 内**：bearer 从不交给 CLI。CLI 拿到的是每个 Run 一个的一次性 token（`odp_…`，注册表里只存 sha256），
   代理每个请求都换取最新 bearer，所以 Run 可以长于 bearer 寿命。`release()` 吊销；注册表另有 24 小时硬上限。

## 4. 透传代理

- 允许的路由：`POST /v1/messages`、`/v1/messages/count_tokens`、`/chat/completions`、`/responses`，
  `GET /models`；其余 404。鉴权：`Authorization: Bearer <odp_…>` 或 `x-api-key`。
- 上游 = 账号的 `apiBase` + 原路径；注入 `authorization: Bearer <bearer>`、`editor-version`、
  `copilot-integration-id`、`user-agent`；透传 `anthropic-version`、`anthropic-beta`、`openai-beta`。
- 请求体原样转发（上限 64 MiB）；响应（含 SSE）用 Node stream 带背压原样回写；
  只对**响应头**设 120 秒期限，流式正文不受限；客户端断开即中止上游请求。
- 错误：撤销 → 401（并回调 `onCredentialRefused`，不带任何 token）；上游故障 → 503；
  超时 → 504。日志、错误体里都不出现 token/bearer/请求体。

### 隔离模式下的网络路径

| `OD_EXECUTION_ISOLATION` | 监听 | 子进程看到的 base |
|---|---|---|
| 单用户 / `process` | daemon 内独立监听 `127.0.0.1:<随机端口>` | `http://127.0.0.1:<port>` |
| ~~`uid`~~ | 已于 2026-11-13 退役（Q8），preflight 以 `ISOLATION_MODE_UNSUPPORTED` 拒绝 | — |
| `kubernetes` | 不另开端口；handler 挂在 daemon HTTP 服务的 `/provider-proxy/copilot`，注册在所有 body parser 与 `/api` 会话中间件之前 | `<OD_ISOLATION_DAEMON_URL>/provider-proxy/copilot` |

Kubernetes 的理由：Agent Pod 有自己的网络命名空间，daemon 的回环不可达；Pod 的出网走
`design-loom-egress` CONNECT 网关（只放行白名单 :443 主机），但 `agentEgressEnv` 已把
`OD_ISOLATION_DAEMON_URL` 的主机放进 `NO_PROXY`，`od` 子命令本来就经这条路回连 daemon，
`design-loom-agent-ingress` NetworkPolicy 只限制进入 Agent Pod 的流量，不限制 Pod 出到 daemon Service。
所以选这条已存在的路径，无需改 egress 白名单、Service 或 NetworkPolicy。该路径上唯一的鉴权
就是一次性 token（Pod 拿到的是只对本 Run 有效、Run 结束即吊销的 token）。

### 部署

- **daemon 出网**：令牌交换、设备码、模型目录、Copilot 代理上游都由 daemon 自己发起，目标是
  `github.com`、`api.github.com`、`api.githubcopilot.com` 与账号 `endpoints.api` 给出的
  `api.*.githubcopilot.com`（个人/business/enterprise 三个已知主机名）。Node 内置 `fetch` 不读
  `HTTPS_PROXY`，所以 daemon 用 `OD_PROVIDER_HTTPS_PROXY`（无凭证的 `http://host:port` CONNECT 代理；
  `services/providers/egress.ts`，undici `ProxyAgent`）；`OD_PROVIDER_NO_PROXY` 里精确列出的主机直连。
  未设置时用内置 fetch，行为不变。
- **deploy/k8s**：`base/runtime.yaml` 让 daemon 走同一个 `design-loom-egress` 网关
  （`OD_PROVIDER_HTTPS_PROXY: http://design-loom-egress:3128`），并把上述 GitHub/Copilot 主机加进网关的
  `EGRESS_ALLOWED_HOSTS`（精确主机名，无通配；企业席位若 `endpoints.api` 是其他 `*.githubcopilot.com`
  主机，需追加）。`egress-gateway.ts` 本身没有默认列表，列表只在 `runtime.yaml`。网关 Pod 没有入站
  NetworkPolicy，daemon 无需新增放行。
- **Agent Pod → Copilot**：走 `OD_ISOLATION_DAEMON_URL/provider-proxy/copilot`（已在 Pod 的 `NO_PROXY`），
  不经网关，无需改 Service / NetworkPolicy。
- **自定义 Provider**：CLI 直连网关。公网网关主机要加进 `EGRESS_ALLOWED_HOSTS`；内网网关加进
  `OD_AGENT_NO_PROXY`（Agent）与 `OD_PROVIDER_NO_PROXY`（daemon 读目录），并在 `runtime.yaml` 的
  `design-loom-agent-egress` NetworkPolicy 里加同一 IP 的 `ipBlock`（#27 G2 起 agent Pod 只能出站到
  daemon、网关、DNS 与这些 IP；`deploy/tests/k8s-runtime.test.ts` 校验两处一致）。

## 5. 每个 agent 的产出（`prepare`）

`ProviderRuntimeHandle` = `{ env, files?, release }`。`env` 的值可能含占位符
`PROVIDER_AGENT_HOME_PLACEHOLDER`（`{{OD_AGENT_HOME}}`）；`files[].path` 是相对 agent 配置目录的 POSIX 路径。

**Claude Code**（只用 env，env 优先于 settings.json，不碰用户目录）：

| | Copilot | 自定义 `anthropic-messages` |
|---|---|---|
| `ANTHROPIC_BASE_URL` | 代理 base | 端点去掉末尾 `/v1`（SDK 自己追加 `/v1/messages`） |
| 鉴权 | `ANTHROPIC_AUTH_TOKEN` = 一次性 token | `ANTHROPIC_API_KEY` = 网关 key |
| 模型 | `ANTHROPIC_MODEL`、`ANTHROPIC_DEFAULT_HAIKU_MODEL`、`ANTHROPIC_DEFAULT_SONNET_MODEL`、`ANTHROPIC_DEFAULT_OPUS_MODEL` | 同左；空槽位回落主模型 |
| 其它 | `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1` | 同左 |

env 名已对照 Claude Code 2.1.310 二进制核实。

**Codex**：Codex 0.166 没有指定 base URL 的环境变量，且已移除 `wire_api = "chat"`
（二进制内报错文案 "`wire_api = "chat"` is no longer supported"）。因此产出一个 provider 专用的
`CODEX_HOME`：

```
env:   CODEX_HOME = {{OD_AGENT_HOME}}/od-providers/<sha256(credentialId)[:16]>
       OD_PROVIDER_API_KEY = <一次性 token | 网关 key>
files: od-providers/<key>/config.toml
         model_provider = "od_copilot" | "od_custom"
         model = "<映射的 model>"
         [model_providers.<id>]
         base_url = "<代理 base | 网关端点>"
         env_key = "OD_PROVIDER_API_KEY"
         wire_api = "responses"
```

- 按凭证（而非按 Run）分目录：同一凭证的多轮对话能 `codex exec resume`；换凭证即新线程（与 ci-agent 一致）。
  该目录不继承用户自己的 `config.toml`。
- `config.toml` 不含任何 secret；token/key 只在 env。
- 自定义 `openai-chat` 对 Codex 直接 `PROVIDER_UNSUPPORTED`；对 Claude 也不支持（不做协议转换）。
  `openai-chat` 仍可用于「测试并获取模型」。

**Copilot 启动前校验**：令牌交换即认证预检（失败 → `PROVIDER_AUTH_FAILED`）；映射中每个实际注入的槽位
都必须在账号目录里，且目录给出 `supported_endpoints` 时必须包含 runner 用的端点（Codex `/responses`、
Claude `/v1/messages`），否则 `PROVIDER_MODEL_UNAVAILABLE` 并点名槽位与模型。目录读取失败
（`PROVIDER_UNREACHABLE`）时保留兼容启动；目录成功但为空同样拒绝。代理未运行 → `PROVIDER_UNREACHABLE`。

## 6. 模型映射

- 槽位：Codex `model`；Claude `ANTHROPIC_MODEL` + haiku / sonnet / opus（`PROVIDER_MODEL_SLOTS`）。
- Copilot 建议值：Codex `gpt-5`；Claude `claude-sonnet-4.5`、`claude-haiku-4.5`、`claude-sonnet-4.5`、`claude-opus-4.5`
  （Copilot 目录用点号形式）。未设的槽位取建议值。
- 自定义 Provider：主模型必填，空的家族槽位回落主模型，无建议值。
- 存储：映射就是 P1 绑定实体上的 `modelMapping`（hub `credential_bindings.model_mapping_json`）。
  `PUT …/model-mapping` 通过 hub `PATCH /api/v1/credential-bindings/:id` 原地替换（不改变绑定顺序），
  只有绑定创建者（即凭证所有者）或管理员可改；`provider_model_mappings` 表不再使用。
- `PUT` 时用凭证目录校验；目录读不到时允许手动保存并返回 `warning`。

## 7. 自定义 Provider

- 输入 `{ method, endpoint, apiKey }`；`method ∈ openai-responses | openai-chat | anthropic-messages`；
  `endpoint` 含版本路径；`apiKey` 只写不读（任何读路径都不返回）。存为一条 `custom-provider` secret。
- 端点防护：只允许 http(s) 源 + 路径，禁止 userinfo/query/hash；禁止 `localhost`、`*.localhost`、
  回环（127/8、::1）、未指定（0/8、::）、链路本地（169.254/16、fe80::/10）、IPv4 映射的上述地址
  （含 URL 解析后的 `::ffff:7f00:1` 形式）、云元数据主机名；daemon 自己取目录前再对 DNS 解析结果逐个复查。
- 目录：OpenAI 两种方法 `GET <endpoint>/models` + `Bearer`；Anthropic `GET <endpoint>/models`（即 `/v1/models`）
  + `x-api-key` + `anthropic-version: 2023-06-01`。响应上限 2 MiB。

## 8. 与 P1 的接入（已完成）

- **构造**：`server.ts` 先建 `credentialSecretVault` 与 `createRoutedProviderSecretStore(vault)`，再以
  `secrets` 传入 `createProviderServices`；P1 的 run seam 与凭证路由都用 `providerServices.runtime`
  （占位 runtime 只剩测试夹具）。
- **Run**（`run-credentials.ts`）：路由选中 `copilot`/`custom-provider` 凭证时，hub 揭示的值放进 vault
  （按凭证+值的稳定 ref，引用计数，Copilot bearer 缓存因此跨 Run 复用）→ `prepare` →
  `materializeProviderHandle(handle, { agentHome: 本用户的 CODEX_HOME | CLAUDE_CONFIG_DIR, ownFile })` →
  凭证名（`ANTHROPIC_AUTH_TOKEN`/`ANTHROPIC_API_KEY`…）进 secrets 并计入 C2 后置条件，其余（`ANTHROPIC_BASE_URL`、
  模型槽位、Codex 的按凭证 `CODEX_HOME`、`OD_PROVIDER_API_KEY`）经 `stripCredentialEnv` 后覆盖每用户 home 默认值；
  attempt 结束（finish / fail / 子进程关闭）`release()` 并归还 vault 引用。prepare 失败映射为同名
  `RunCredentialError`（`PROVIDER_*`，仅 `PROVIDER_UNREACHABLE` 可重试），且不留 lease。
- **隔离**：provider `CODEX_HOME` 位于每用户 `users/<id>/codex/od-providers/<key>`，正是 F13c 已挂载的子树：
  process 原样；（uid 模式已于 2026-11-13 退役（Q8），`ownFile` 钩子目前无任何模式提供）；kubernetes 的 `tryMap` 按挂载前缀映射到 Pod 内路径，无需新增挂载行。
- **模型**：provider 路由的 Run 不传 `--model`（Claude 与 Codex 都是），由映射决定；推理强度照常。
  Run 路径本就没有原生登录预检；provider 路由也跳过「无原生密钥即 SECRET_MISSING」检查。
- **HTTP**：`routes/providers.ts` 的凭证/绑定访问由 `services/credentials/provider-access.ts` 提供：
  目录 = 调用者自己的凭证（hub `odr_` 揭示 → vault → 用完即还）；设备码成功即为调用者创建 `kind:'copilot'`
  凭证、`POST /api/providers/custom` 创建 `kind:'custom-provider'` 凭证（hub 只存 API key，
  `method`/`endpoint` 作为非密 settings）；映射读写以 bindingId 为键落在绑定实体上。
- 删除凭证即删除其绑定；vault 里没有长期副本，无需额外清理。

## 9. HTTP / CLI

| HTTP | CLI |
|---|---|
| `POST /api/providers/copilot/device/start`、`…/poll {flowId, name?}` → `authorized` 时 `{credentialId, credential, login, fingerprint}` | `od provider copilot login [--name …] [--json]` |
| `GET /api/providers/:credentialId/models[?refresh=1]`（仅自己的凭证） | `od provider models <credentialId> [--refresh] [--json]` |
| `GET/PUT /api/providers/bindings/:bindingId/model-mapping`（`PUT {mapping}`；响应含 `runner, credentialId, canEdit, mapping, effective, suggested, warning?`） | `od provider map <bindingId> --model … [--haiku/--sonnet/--opus] [--show]` |
| `POST /api/providers/custom/test` | `od provider custom test --method … --endpoint … --key-file <path\|->` |
| `POST /api/providers/custom {…, name?}` → `{credentialId, credential, models, …}` | `od provider custom save … [--name …]` |

新凭证需绑定后才会被 Run 使用：`od credential bind <id> --scope … --runner codex|claude`
（或 `PUT /api/credential-bindings`，可直接带 `modelMapping`）。

多用户 daemon 上全部需要已登录用户（否则 403 `PRINCIPAL_REQUIRED`）。

## 10. 已知限制

- 未用真实 Copilot 账号做端到端验证；全部行为由本地 mock GitHub/Copilot 服务器的聚焦测试覆盖
  （`apps/daemon/tests/providers/`）。
- Copilot `x-initiator` 等计费相关请求头未设置（与 ci-agent 一致）。
- 设备码流程状态在 daemon 内存里；daemon 重启会让进行中的授权失效（重新发起即可）。
- Kubernetes 下代理路径与 daemon 主服务同端口，可被集群内任何能访问 daemon Service 的主体探测到；
  没有有效的一次性 token 只会得到 401。
