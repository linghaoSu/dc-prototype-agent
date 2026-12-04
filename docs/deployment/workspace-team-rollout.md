# Workspace Team 上线 Runbook

本手册用于发布和验收 Design Loom 的 Workspace Team。协作控制面是
Native Hub HTTP，GitLab 是用户、Group、成员权限和仓库的权威来源；
`od-hub` 负责会话、目录镜像、协作状态、公开快照和审计。

```text
Design Loom web / od
          │
          ▼
    Design Loom daemon ──Native Hub HTTP──▶ od-hub ──▶ GitLab
```

发布证据必须使用不可变标识（Git SHA、镜像 digest、精确包版本）。分支名
或 `latest` 不能单独证明已发布内容。

## 1. 角色与证据

发布前指定以下角色；一人可兼任，但每项必须有明确负责人。

| 角色 | 职责 |
| --- | --- |
| Release commander | 控制顺序、宣布 go/no-go、维护时间线与回滚点 |
| Hub owner | Hub 配置、数据库迁移、健康检查、备份与审计 |
| GitLab owner | OAuth 应用、Group 权限、仓库与受保护分支策略 |
| Design Loom owner | daemon/web 构建、部署和配置 |
| QA pair | 使用两个真实 GitLab 用户验证完整协作链路 |
| SRE on-call | 集群、告警、性能、probe 与回滚 |

在受限上线记录中维护证据表：

```text
environment | component | source SHA | image digest/package version
pipeline URL | deploy start/end | operator | validation evidence
rollback target | result | open issue/waiver
```

不要在仓库、截图或日志中记录 OAuth token、Cookie、数据库连接串或测试
账号密码。

## 2. 上线门禁

上线前必须同时满足：

1. 源代码提交、CI 结果、镜像 digest 与部署清单相互一致。
2. Hub 的 SQLite 备份和 blob 备份来自同一静止时间点，并已验证可读。
3. GitLab OAuth 应用包含 Hub callback；daemon 的公开 origin 在 Hub redirect
   allowlist 中。
4. GitLab OAuth scope 包含 `api`，因为直接成员授权和仓库生命周期操作使用
   当前操作者的 OAuth token。
5. Native Hub capability discovery 返回 `protocol: "design-loom-hub"`。
6. daemon 明确使用 `hub` 作为 Workspace、项目、协作和资源 transport。
7. 嵌套 Group 需要可见时，Hub 使用
   `GITLAB_WORKSPACE_GROUP_MODE=include-subgroups`。
8. 涉及 daemon/Hub 中断的步骤已有当前维护窗口确认，并且没有正在运行、
   保存或等待快照的用户任务。

客户端的关键配置应能在部署清单中直接审阅：

```dotenv
OD_HUB_URL=https://hub.example.com
OD_WORKSPACE_CONTEXT_SOURCE=hub
OD_TEAM_PROJECTS_TRANSPORT=hub
OD_COLLAB_TRANSPORT=hub
OD_RESOURCE_TRANSPORT=hub
```

不得用进程级共享凭据代替用户会话。每个操作都必须绑定当前登录用户，
并由 GitLab 对目标 Group 或 subgroup 重新裁决权限。

## 3. 发布顺序

每个环境使用相同顺序，上一步完成并留证后才进入下一步：

1. 冻结待发布 SHA、镜像 digest、运行配置和回滚目标。
2. 确认 `hub-data-v2` 为空并保留旧 Hub 镜像、卷、keyring 的离线配对；启动后校验
   `hub_schema_epoch=2`。禁止把旧 Hub SQLite/blob/keyring 复制进 v2 卷。
3. 更新 Hub image，等待旧 Pod 退出、新 Pod Ready，并验证目标 imageID。
4. 检查 Hub `/healthz` 与 `/api/v1/capabilities`。
5. 更新 Design Loom daemon/web；逐个确认目标 imageID、Ready、
   restart 和健康端点。
6. 验证 GitLab OAuth 登录、Workspace 目录和嵌套 Group 可见性。
7. 运行第 4 至第 8 节的真实功能验收。
8. 通过观察窗口后再推进到下一环境或发布渠道。

不要并行更新 Hub 和所有客户端后再寻找故障来源。Hub 先稳定，客户端后
切换；每一阶段都保留可独立回滚的健康组合。

## 4. Workspace 与成员授权

### 4.1 Workspace 目录

Hub 将 GitLab 身份映射为 Workspace：

- 个人 Workspace：`u<gitlabUserId>`；
- Group Workspace：`g<gitlabGroupId>`；
- Group 的名称、层级、可见性、成员和角色来自 GitLab 目录刷新；
- `include-subgroups` 模式必须显示当前用户有权限的嵌套 Group。

Group 或 repository 为 `public` 只代表 GitLab 可见性，不会绕过产品内的
Workspace 目录和权限判断。两个页面出现差异时，以当前用户的 GitLab API
结果和 Hub 目录刷新证据定位问题，不能在 Hub 中手工补一个并行成员。

### 4.2 直接成员授权

产品中的“添加团队成员”会把 GitLab 用户**立即加入目标 GitLab Group**。
操作者输入 GitLab username，并选择一个权限：

- Reporter (`20`)
- Developer (`30`)
- Maintainer (`40`)

Native Hub 使用 `POST /api/v1/workspaces/:workspaceId/members`。Hub 租用当前
操作者带 `api` scope 的 GitLab OAuth token，解析 username，让 GitLab 验证
该操作者是否为目标 Group 或 subgroup 的 Owner，然后写入成员并刷新目录。

成功结果应明确是 `added`、`updated` 或 `unchanged`。GitLab 写入失败时，
Hub 不得创建只存在于本地数据库的成员；写入成功但目录尚未确认时，应返回
可重试的同步状态并继续以 GitLab 为权威。

验收时至少覆盖：

1. Owner 把第二个真实用户依次设为 Reporter、Developer、Maintainer。
2. 每次操作后，GitLab Group 成员页与 Design Loom roster 显示同一权限。
3. 非 Owner、未知 username、被锁 Workspace 和 GitLab 暂时不可用时返回明确
   错误，且 roster 不产生幽灵成员。
4. subgroup Owner 只在其真实权限范围内操作，不能因上级 Group 可见而越权。

## 5. 项目生命周期与 Group 间操作

使用两个真实 Group（其中一个可为测试 subgroup）和两个真实用户完成：

1. 在 Workspace 中创建项目，等待 GitLab repository scaffold 进入 READY。
2. 核对 repository namespace、默认分支、受保护分支和 Design Loom
   `metadata.gitlab` 一致。
3. 当前用户首次打开时创建其隔离 clone；文件数、内容和最新提交与 GitLab
   一致。
4. 在个人工作线修改并同步，确认 Merge Request 进入目标 repository 的
   `main`，没有直接绕过受保护分支。
5. 把项目复制到另一个可写 Group，确认目标是新 repository、新生命周期，
   源项目保持可用且两者后续修改互不污染。
6. 把项目移动到另一个可写 Group，确认 GitLab namespace 与 Hub 目录最终
   一致，旧位置不再重复列出；失败时保留一个明确权威位置。
7. 对无权限、同名冲突、目标 Group 被锁、GitLab 超时分别验证失败恢复；
   重试不得创建重复 repository 或重复目录项。
8. 删除测试项目时验证 GitLab 与 Hub 生命周期一致；不要只删除本地目录来
   模拟远端成功。

复制与移动都必须由当前操作者的 GitLab 权限裁决。跨 Group 操作不允许用
Hub 管理员身份代替用户，也不允许在 GitLab 失败后只更新 Hub catalogue。

## 6. 设计体系分享

对一个真实 GitLab-backed design system 验证：

1. 创建或连接 repository，确认 catalogue、隐藏项目 metadata 和当前用户
   clone 指向同一 GitLab 项目。
2. 发布一个不可变版本 tag，并由另一用户从目标 Workspace 解析该版本。
3. 在 Workspace 内分享后，两名成员看到相同版本、文件清单和权限。
4. 创建公开快照，用未登录浏览器打开具体文件 URL；确认 `nosniff`、CSP、
   ETag 和内容类型正确。
5. 撤销公开快照后，匿名 URL 返回 404，审计记录仍保留。
6. 将 design system 复制或移动到测试 subgroup，重新验证 GitLab namespace、
   catalogue、版本 tag 和成员可见性；源/目标不能同时冒充当前权威副本。

GitLab repository 或 Group 的 `public` 可见性不等于 Design Loom 的公开分享。
匿名分享只通过显式创建的、可撤销的版本快照；不能把登录用户的 Hub 或
GitLab credential 暴露给匿名请求。

## 7. 协作与权限验收

使用两个隔离浏览器 profile 和两个真实 GitLab 用户。不要复用同一 Cookie、
daemon session 或 agent home 冒充双账号。

1. 两端 Workspace 列表、Group 层级和成员权限与 GitLab 一致。
2. Owner 创建、重命名、同步项目；另一成员无需手工刷新即可看到目录变化。
3. Reporter、Developer、Maintainer 的读写行为符合产品定义和 GitLab 约束。
4. 两端发表评论并验证新增、编辑、删除和实时计数；越权写入返回明确 403。
5. 两端打开同一项目，presence 在心跳窗口内出现；离开或权限移除后及时消失。
6. 删除或降低 GitLab 成员权限后，Hub 刷新目录并撤销不再拥有的操作能力。
7. GitLab 短暂不可用时返回可恢复错误，不注销仍有效的 Hub session，也不
   提升缓存权限。

每项记录时间、用户、Workspace/project id、trace id、HTTP 状态和预期/实际。
截图不得包含 Cookie 或 token。

## 8. 性能与 Kubernetes 稳定性

发布前后使用同一长会话和项目记录：

- 项目首开、文件树、预览、聊天输入和 Workspace 切换延迟；
- 浏览器 long task、DOM 节点数和输入延迟；
- daemon/Hub 健康请求的 p50/p95、CPU、内存和 restart；
- Kubernetes readiness/liveness/startup probe 数量、owner UID 与增长趋势；
- GitLab 目录刷新、clone/fetch/push/MR 的失败率和重试次数。

probe 必须由当前 daemon UID 持有并保持有界。持续增长、unknown owner、
重复 GitLab 写入、输入明显卡顿或健康延迟持续恶化均为 STOP。不要手工删除
活跃 probe 掩盖泄漏；修复部署应通过替换旧 daemon 让其 owned child 自然
退出，再确认新版本不复现。

## 9. 观察与停止条件

每个环境至少观察一个完整的成员授权、项目同步和设计体系分享周期。生产环境
的首次观察窗口不得少于 60 分钟。

任一条件触发立即停止推进：

- GitLab 与 Hub 显示不同成员、角色、Group 或 repository 权威位置；
- 非 Owner 可添加成员，或权限降低后仍可执行旧权限操作；
- 项目同步丢文件、重复 repository、错误 main 分支或越过 Merge Request；
- 匿名快照泄露未分享内容、credential 或其他 Workspace 数据；
- 跨用户 clone、评论、presence 或设计体系内容串线；
- daemon/Hub 5xx、延迟、CPU、内存、restart 或 probe 增长超出基线；
- 部署 imageID 与证据表不一致。

## 10. 回滚

1. Release commander 停止后续发布和新的破坏性操作。
2. 从证据表选择完整的健康组合。若回到旧 Hub，必须同时切回与其配对的旧镜像、
   旧卷和旧 keyring；若留在 v2，则继续使用 epoch-2 卷。
3. 用声明式部署恢复该组合，等待目标 Pod Ready/imageID/health 全部一致。
4. 禁止在新旧 Hub 数据库之间执行前滚、逆迁移、回放或合并。
5. 不删除 GitLab repository、Group、成员或公开快照来伪造回滚成功。
6. 回滚后重新运行 Workspace 目录、成员授权、项目同步、匿名快照和权限撤销
   的关键路径，并完成观察窗口。

## 11. Go/No-Go

只有以下全部为真才能宣布环境完成：

- [ ] 证据表中每个组件都有 SHA/digest/version、pipeline 和 operator。
- [ ] Hub `hub_schema_epoch=2`、health、capabilities 与空库初始化证据通过。
- [ ] daemon/web 运行目标 imageID，健康且 restart 无异常。
- [ ] 个人 Workspace、顶层 Group 和 subgroup 目录与 GitLab 一致。
- [ ] username + Reporter/Developer/Maintainer 直接授权完成。
- [ ] 项目创建、同步、MR、复制、移动和删除生命周期完成。
- [ ] design system 版本、成员分享、匿名快照和撤销完成。
- [ ] 双账号权限、评论、presence 和权限撤销完成。
- [ ] 长会话 UI、GitLab 同步和 Kubernetes probe 没有性能回退。
- [ ] 回滚目标、执行人和观察窗口已确认。

任何 waiver 必须写明风险、负责人、有效期和回收条件；口头“先上线再看”不
是有效签字。

## 12. 实现来源

- `tools/od-hub/README.md`
- `docs/deployment/self-hosted-hub.md`
- `docs/deployment/multi-user.md`
- `apps/daemon/src/services/gitlab/`
- `apps/daemon/src/collab/`
- `apps/daemon/src/services/design-systems/`
- `deploy/od-hub/`
