# Design Loom：self-host 重构与持续交付

更新时间：2026-10-16。当前状态：Design Loom 品牌、JSX/GenUI 退役及本地文档/交互/流程图能力已有实现与历史验证记录；最近核查的上游集成为 main `3449fa6ffdc1`，保留 116 个 fork 提交。Kubernetes 执行与 GitLab-only 镜像构建已在工作区收口，跨 Hub 相关定点回归 69 项通过。Flow Reader 的当前 main/public 完整浏览器验收仍未通过；140 集群部署、数据迁移及 120 清理尚未发生，不以历史镜像或已删除收据替代本轮验收。

证据保留状态：用户已清理历史 `.tmp/` 临时产物，包括 `.tmp/selfhost-rebase/` 的历史日志、截图、源码归档和验收收据。下文过去时的「保留」描述只记录当轮处理，不代表原始文件现在仍可读取；文中的摘要与提交引用是历史记录，不能替代当前输入的重新验收。140 部署、数据迁移和完成后清理 120 均尚未发生。

本文是本轮完整需求、实现边界和验收记录的持续入口。具体实现交给 sub agent；集成负责人维护状态、证据和部署结论。已确认范围无需再次需求审批，新增范围应单独记录。

当前按用户要求优先交付功能：项目编辑器本地也必须直接切换文档、交互、流程图三种视图，无需先公开分享。复用已有业务文档、原型预览与状态画布，保留当前访问权限、命名状态和视口；缺少文档时提供生成入口。完整项目分享的三模式验收不替代此项本地验收。没有阻塞功能实现或验证的构建、下载及部署环境问题先留存记录，后续交付时再处理。

## 目标与约束

移除 JSX/TSX **设计产物编译与执行**、GenUI 产品能力；保留 React/TSX 应用源码、HTML/CSS/JS 原型、独立 Vue SFC 工作流、聊天澄清表单、原生 GitLab 评审及可读历史。

画板先交付选中、拖动、缩放元素、文字和样式的直接编辑，并完成保存、撤销、重载与 GitLab 发布闭环；随后交付截图状态流转图、分享总览与有权页面切换。文档模式持续使用同一原型、状态、截图和历史。

需要视觉设计时，直接使用已授权的 OpenDesign `od` 生成设计再实现 UI。pen.dev/Figma 参考映射为 HTML layers、画布 pan/zoom、组件、吸附、快捷键和导出，按实际任务逐片交付；第一优先级始终是直接元素编辑。

## 状态、顺序与通用交付标准

状态词：**已实现**＝当前代码存在；**待验收**＝有实现或局部测试，尚缺集成/目标环境证明；**待实现**＝明确缺口；**已退役**＝旧入口已删除或明确拒绝，且不存在兼容读取或迁移分支。代码存在不能直接视为需求完成。

| 顺序 | 主组 | 当前结论 |
| --- | --- | --- |
| 1 | self-host 基线、上游集成与安全 | rebase、本地集成与三项独立修复已通过；退役片收口后补全类型检查和远端验收 |
| 2 | Design Loom 品牌与官方信息移除 | 桌面、打包、公开指南和Web入口已提交；官方遥测实际delivery门禁已补齐，内容、独立CLI安装及作者指南已提交，目标环境继续验收 |
| 3 | JSX/GenUI 退役与原生评审保留 | 本地退役回归通过；精确保留 Vue、历史权限和原生评审，目标环境待验收 |
| 4 | 自建 Hub、用量与资源 | 原生协议与共享资源客户端已提交并通过实际镜像验收；设备登录、用量、个人记忆及其余替代能力正在实施 |
| 5 | 直接元素编辑闭环 | 八向resize、可靠手势、Inspector、命名状态及Layers父级选择已提交；源码浏览器保存/撤销/重载和实测Fit通过，持久隐藏/锁定已通过本地浏览器验收，目标环境继续推进 |
| 6 | 截图状态流转图 | 原生图发现、PNG单画布、选择性刷新与真实导航观测已有本地证据；动态依赖与目标环境待验收 |
| 7 | GitLab 可见性分享与匿名读取 | GitLab 仓库 visibility 是唯一分享权威；匿名读取每次 fresh 校验 public、namespace 绑定和 provider 状态；旧 capability/snapshot 链已退役且旧 URL 固定 404 |
| 8 | 文档模式持续推进 | 预览续期、实时/定格对照与选择性同步已有本地证据；生成、动态依赖、状态图联动及目标环境待验收 |
| 9 | 本地项目三视图 | 编辑器直接切换文档、交互、流程图，无需分享；保留文件、命名状态及视口，文档保存后导航并尊重后续选择。组件、类型与完整真实浏览器验收通过，目标环境待验收 |

基础安全和数据兼容先闭环；Hub 与文档的独立工作可并行。第五组按用户确认优先；其余已确认需求均保留在交付列表。每片同时落地 HTTP、web UI、公开的`designloom` CLI，并支持机器 JSON 输出；接受长提示的命令支持 `--prompt-file <path|->`。内部进程健康检查不适用 UI/CLI。

表中的 **拟** API/命令是新增契约建议，实施时先在 `packages/contracts` 固定 DTO，再同步 daemon、web、CLI。沿用现有 principal → run actor → GitLab lease → project authority 链，禁止从请求 body 的用户标识选择其他人的 clone。

每片记录同一份机器结果与远端 witness：目标环境中所用 commit、用户/授权角色、触发动作、响应与 revision/digest、重启结果。可公开证据保留去敏日志、截图或视频；不得收集凭据。下面 `W-*` 指相应行最后一列的目标环境操作。

## 1. 基线、上游集成与安全

完整基线为 `feat/selfhosted-hub@78b0ed8ad1`，tree `ffdc3da2e26376e3187a0831679d86a8d344da77`，与审计时 `gitlab/main` tree 相同。审计 upstream 为 `origin/main@53231d40b7`，merge-base `d82385309f`。

在新 `codex/selfhost-refactor` 以完整 tree 快照 `59cc2d786f21f26019552ade978728f2992e3fee` rebase 到 upstream，原分支历史保留。该快照覆盖两次 merge 带入的 self-host 能力；集成 checkpoint 与部署就绪分别验收。

集成结果为 `65295026bc886fd32ec79b998d33641ce2b1f1ec`，直接父提交为 `origin/main@53231d40b7`。77处冲突已语义解决；原 `feat/selfhosted-hub` 的提交与 tree 保持不变。Node 24 下 bootstrap 全目标构建、完整 workspace 类型检查和 guard 通过。

| 片 / 状态 | 入口 / API / CLI | 数据兼容 | 机器验收 | 部署 witness |
| --- | --- | --- | --- | --- |
| A0 上游集成，待验收 | 现有 UI/daemon/`designloom`；现有路由不另造分叉 | GitLab metadata、每用户 clone、分支、历史、document snapshot 完整保留 | unresolved=0；guard、包级 build/typecheck、相关语义回归通过；upstream 与 self-host 能力逐项对照 | W-A0：远端运行本集成 commit，A/B 用户登录、读取原项目与历史，重启后仍一致 |
| A1 新工具 actor，已实现待验收 | deliverable syntax tool；现有 tool token endpoint | grant.runId/projectId 与 run.actor 一致；无凭据投影到 wire | A token 只检查 A clone；grant/run 项目错配403；GitLab 缺 actor403且 resolver 不调用 | W-A1：不同用户同项目不同工作字节；交叉 token 和缺 actor 请求均拒绝 |
| P1-R 进程组记录，已实现待验收 | daemon 启动 reaper；内部入口 | 新记录可附 Linux boot identity；旧记录继续时间/进程组身份校验 | leader 已退出、group 尚存且无法核实归属时 retained+unverifiable；不盲 signal；健康 owner/PID复用/不同 boot 不误杀 | W-R：受控测试进程残存后重启，记录保留并报告管理员处理；正常可核实 orphan 回收 |
| P1-C 登录容器归属，已实现待验收 | container preflight / agent-login；现有登录 UI/CLI | 沿用 Docker role/instance/daemon-url 标签；旧标签不推定失效 | 同主机 B 启动保留健康 A login；超时/非2xx/未知network保留并报告；明确拒绝连接沿端点不可用策略清理；地址仅 metadata | W-C：双 daemon 同 Docker，A 登录不中断；B 重启不删 A 容器；不改用户 home |
| U1 Hub fixture，本地验收通过 | 仅 Hub tests；现有 workspace API/CLI | 生产 retention 与 POST 创建语义不改 | store/server 共用固定 clock；removed 七天内可见但无权、第八天隐藏；PATCH405、无效POST400、有效create/adopt正确 | W-U1：近期撤权即时拒绝；合法 GitLab group create/adopt 成功，不依赖测试日历日期 |

安全证据：A1 focused syntax 9 tests 已通过，actor/isolation/Codex 8 suites 共99 tests及源码/测试类型检查通过。真实 server 一轮63 tests中61通过；两个失败用例分别修复后定点通过，保留冻结权限、重启恢复与 exactly-once 断言。CLI完整44 tests通过，包括中间修复运行回放和越权映射拒绝；仍缺远端 witness。

两个旧测试在 logical task completed 后过早断言 physical run 结束；self-host 的异步历史提交使该竞速可见，测试改为等待真实终态。随后发现并修复了 CLI 回放跳过中间物理运行的回归。历史提交或 GitLab push 失败仍产生 diagnostic；logical task completed 不承诺远端 push 成功。

P1-R 已经由真实 `spawnAgentProcess` → leader 退出 → 同组 child 存活 →真实 reaper 复现：旧行为删除 record、返回 `gone`，但 child 仍活。仓库回归保留同一真实进程链，验证修复后 retained 与管理员诊断。

P1-C 已由两个真实 isolation factory 共用 fake Docker 复现：A 的真实 start-login 标签缺 daemon-url；B preflight 无健康探测即 `rm -f` A 活跃 login。修复后的仓库回归保留双 factory 路径，并验证真实 HTTP 的超时、503、socket reset 和拒绝连接。

P1-R已提交 `a260da9ceb`，真实leaderless回归红→绿，process/uid相关3文件31 tests通过。P1-C已提交 `969beee516`，两factory回归及实际HTTP超时/503/socket reset/关闭listener测试共32 tests通过。负向依据只证明记录端点当次拒绝连接，不证明OS进程死亡；超时与未知网络异常均保留。最终probe版本已随daemon source/tests类型检查补验通过；整个workspace在产品退役收口后再核验。

U1 基线 Hub 与原 self-host tree 内容/文件模式完全一致；完整888 tests中884通过、2跳过、2旧测试失败。失败来自 fixture store 固定9月8日而 HTTP 用真实日历，以及空 POST 错期待405。受控实验已证明生产七天 retention、Bearer-only、GitLab POST 语义正确。

U1已提交 `683e73afb0`，只改两项测试文件，Hub生产源码保持不变。修复后完整44文件889 tests中887通过、2跳过；Hub source/tests类型检查通过。

## 2. Design Loom 品牌与官方依赖移除

| 片 / 状态 | 用户入口 / API / CLI | 数据兼容 | 机器验收 | 部署 witness |
| --- | --- | --- | --- | --- |
| B0 产品信息，部分已实现待验收 | 首页、账户、设置、帮助、错误文案、`designloom --help`、README、桌面图标 | 保留第三方许可证/版权；内部旧标识仅在兼容边界保留 | fresh profile 显示 Design Loom；无官方广告或托管商业入口；CLI/help/i18n/desktop一致 | W-B0：目标站新用户浏览入口与帮助，截图包含发现入口 |
| B1 默认网络/发布配置，部分已实现待验收 | 提供商、资源、analytics、deploy、更新设置及对应 CLI | 旧官方配置字段不读取、不迁移；官方默认 endpoint 不自动继续使用 | 网络 trace 无必需官方 API/analytics；未配置服务明确 disabled；运营者可配置 native 地址 | W-B1：阻断官方后端后登录、原型生成、协作、导出仍可完成 |

清理依据是依赖盘点与实际网络证据。数据协议中的 `od-state`、snapshot 属性、GitLab 工作分支、CSS namespace 和包依赖名具有兼容职责，按迁移方案处理，不作为宣传词机械替换。

桌面/打包/公开指南切片已提交 `3754e4a8a3`：渠道使用独立 Design Loom 名称与 bundle ID，保留既有 namespace 数据；未配置更新源时 disabled，无官方 feed 兜底；崩溃恢复只提供本 fork issue 与本地日志；catalog 的托管预览需运营者显式配置。桌面全套495 passed、1 skipped，packaged363、release172、发布契约15、pack身份66与launcher10 tests通过；相关包类型检查及文档链接检查通过。当前Windows/Linux打包代码仍为未启用的历史参考，不将名称清理当作支持新平台。web和daemon剩余默认网络与公开文案仍在各自切片内验收。

Web B0已提交 `4b670a6654`（精确204路径）：19个locale和可见入口使用Design Loom，移除官方托管账户与商业推广入口、官方CDN/社区推广及上游投稿动作；保留本地/BYOK选择、原生GitLab账户与成员管理权限、用户自有仓库发布和可读历史。测试阶段进一步硬切删除原托管账户服务与执行适配器的全部路由、配置和UI，不保留typed兼容门禁或历史读取。最终同轮105文件2071 passed、1 existing skipped，Web类型检查通过。此前失败轮保留，最终green来自实际effect和期望修复；迁移说明及目标网络witness仍待完成。

B0内容与作者指南补片已提交 `80006f405d`（精确135路径）：活跃plugin spec使用原生question/connector合同与自有仓库发布，旧GenUI/JSX authoring示例不再引导执行；官方活动宣传撤除，landing示例改为虚构Atelier Zero studio。保留上游作者、许可证和内部manifest/schema兼容标识。Node24实际重新生成两份相同HTML；最终7个变更HTML的本地资源与fragment检查通过，14个实际CLI plugin validate目录exit0，guard与plugin-runtime类型检查通过。单独运行CLI时仍可有既存context/capability warnings，未将它们声称为零诊断。

B1遥测切片已提交 `f40a7713c0`（精确26路径）：移除官方云端默认 completion/feedback/object 上传和 terminal 命令。保留本地冻结证据、历史报告及旧 receipt；显式运营者 relay/Langfuse 与原有 consent 继续生效。默认 terminal 报告首轮标为 `official_service_disabled`，SQLite 实际关闭重开后不再 exec。统一11文件393 tests通过，随后仅显式fixture data-root修正的最终terminal三文件55 tests通过；两轮分别记录，不相加。contracts明确8组prompt96 tests通过（其选择包含OD Next，与旧68记录不是同组增量）；daemon source types与build通过。根guard通过；H1仍在实施的测试类型错误等待其收口，本片不宣告整个workspace ready。目标环境仍待验收。

B1显式遗留endpoint补片已提交 `f83f07007d`（精确11路径）：已保存或环境继承的官方relay、Langfuse、object和diagnostic地址在配置及实际delivery入口被拒绝，不迁到另一个官方host，不回退其他sink。官方域名大小写与尾点规范化，运营者自己的域名仍可使用；网络请求拒绝redirect。当前硬切进一步删除旧配置读取、迁移事实响应和对应Web说明；GET telemetry只返回当前运营者配置。completion、feedback、旧queued config、objects与diagnostics的官方fetch/attempt均为零，operator和consent回归保留。

## 3. JSX / GenUI 退役与原生评审

| 片 / 状态 | 用户入口 / API / CLI | 数据兼容 | 机器验收 | 部署 witness |
| --- | --- | --- | --- | --- |
| G0 JSX产物退役，已实现待验收 | FileWorkspace/FileViewer；结构化设计运行时 UI、CLI 与 HTTP 路由已移除 | 已有 JSX/TSX 设计文件仅 inert source/download；DS目录、tokens与F14h版本发布/升级保留；HTML/CSS/JS保留 | 新任务不创建 JSX 设计产物；旧产物无编译执行入口；HTML编辑/预览/导出通过 | W-G0：打开旧 JSX 项目可读源码；新 HTML 项目生成、手改、导出成功 |
| G1 GenUI产品退役，已实现待验收 | surface生成/execute/respond/prefill/inbox与 `designloom ui` | 历史记录保留；新写/执行返回共享 typed retired 状态 | UI/CLI均不可创建或执行新surface；历史安全可读；原生澄清表单仍可提交 | W-G1：旧消息不执行脚本；新用户找不到GenUI入口，直接API也拒绝 |
| G2 原生GitLab评审，已有待回归验收 | ReviewView；`/api/projects/:id/reviews[/:iid]`及actions；`designloom project review/approve/request-changes/merge` | 原生呈现与GenUI独立；沿用GitLab MR、HEAD、审批、成员 | rendered before/after、comment、approve、merge可用；自审批/人数不足/HEAD移动/无权限拒绝 | W-G2：两个真实GitLab角色完成发布与评审，撤权后列表/动作拒绝 |
| G3 遗留插件入口，本地退役待远端验收 | plugin列表/apply/pinned dispatch/share；现有plugin API与CLI | 旧record/snapshot保留可读；独立Vue、HTML与普通TSX来源输入保留 | JSX export不再可选/执行；官方catalog投稿typed409；旧JSX generation不自动修复重放 | W-G3：读取旧plugin历史后直接请求退役入口均拒绝，自有仓库发布继续可用 |

结构化设计运行时后续已移除：不再注入生成指令、生成认证报告或创建自动修复运行；通用交付检查保留。以下退役片记录描述当时的实现与验收。

退役片已提交 `5425450ca6`，包含共享 `CAPABILITY_RETIRED` 410契约、HTTP与内部执行门禁、真实JSON CLI、web源码降级、运行时与旧生成入口移除。新JSX/TSX generation target写入拒绝；历史GET保持，生成指令只投影有效目标。授权先于退役响应；畸形compile请求返回参数错误，跨项目snapshot读取拒绝。GenUI历史不返回可执行spec，native QuestionForm与GitLab ReviewView保留。

daemon统一一轮72文件914 tests全部通过，覆盖Vue编译/预览/发布、真实CLI、plugin历史、native handoff、HTML/live artifacts与双prompt实现；daemon source/tests类型和contracts build通过。web重点回归包含源码降级、Vue frame与保存接缝，五文件163 passed、9 skipped；此前相关renderer/provider用例也已通过。workspace types与guard在收口前通过，最后局部源码用对应types/tests补验；完整目标仍需浏览器与远端witness。

G3已提交 `102aa47715`（精确16路径）：统一门禁覆盖列表、新选择、固定旧snapshot和内部pipeline，官方投稿动作在project授权后、创建草稿或子进程前拒绝；普通本地与自有仓库动作保留。Figma迁移使用原生Connectors及QuestionForm，历史JSX generation要求重新选择有效目标而不自动重放。统一8文件86 tests通过，随后仅修正retirement测试类型并定点5 tests通过；源码build原轮通过，同期最终全daemon检查的device合同错误另行补验。

## 4. 自建控制面、模型、用量与资源

Hub 身份、API keys、device/browser OAuth、目录、presence、comments、review events、secret/settings 已实现，仍需整体验收。自建 transport 继续承接这些数据，GitLab 是团队和资源访问权真相。

| 片 / 状态 | 用户入口 / API / CLI | 数据兼容 | 机器验收 | 部署 witness |
| --- | --- | --- | --- | --- |
| H0 原生Hub transport，本地验收通过、远端待验收 | 账户/工作区；现有Hub `/api/v1/*`与daemon auth；`designloom auth/workspace/keys` | 仅接受全新 schema epoch 2 数据库；旧邀请、旧共享/CAS 与旧数据库均不迁移、不兼容读取；统一为 Native Hub HTTP/SSE 与 Design Loom headers | 无官方二进制仍可登录；A/B隔离；撤销、reconsent、5xx重试正确 | W-H0：浏览器与终端各登录，再撤key/成员验证立即失权 |
| H2 真实用量，账本/API/CLI/UI本地通过、远端待验收 | usage页面；`/api/usage`及budget/prices；`designloom usage`（personal/当前GitLab项目） | 复用run identity；provider reported tokens/cost，缺证据为unknown；新增可迁移ledger | 移除伪造权益；结算幂等；A只看自身，团队汇总依GitLab权限 | W-H2：带usage与无usage两次run；重试不重复计数，重启汇总相同 |
| H3 协作/通知本地revision，已有待替代 | presence/comments/inbox；现有SSE/目录API；现有collab/通知CLI | 保留recipient、audit与事件序号；旧商业事件转真实usage revision | 撤成员清presence与权限；SSE/poll一致；通知recipient由GitLab目录决定 | W-H3：两用户实时协作、离线补拉、撤权，再核对review通知 |
| H4a GitLab设计系统，部分已有待完成 | DS连接/发布；现有DS/GitLab API及 `designloom design-systems` / `designloom ds` | 既有版本label/notes保留；GitLab annotated `v<semver>` tag与pin digest沿根AGENTS及当前服务合同，不将旧numeric显示标识当成tag规则 | 同digest发布幂等；移动/删除tag标retracted；actor正确读取/恢复 | W-H4a：真实repo连接、发布、安装固定版本、撤tag后核对 |
| H4b 资源visibility，待实现 | DS/plugin/skill目录与可见性展示；同资源API/CLI | private/internal/public来自repo；unlinked固定Private；无新page ACL表 | 无GitLab read则列表/预览/下载全拒绝；权限TTL与撤权复验 | W-H4b：public/internal/private三repo，A/B角色逐项读与撤权 |
| H4c GitLab插件/skill，待实现 | 资源目录/安装；现有资源catalog扩展与 `designloom plugin/skill`相应命令 | 复用manifest、本地安装、pin版本；GitLab发布/导入 | 无repo权限不可安装；固定版本可复现；tag变动同DS；不经公开CAS绕权 | W-H4c：GitLab发布、安装、重启继续用，撤权后新安装拒绝 |
| H5 library/community，待实现 | 本地/管理员/GitLab目录、search/import/preview；现有资源API/CLI | 保留模板/skill导入；来源有明确权限与刷新策略 | 离线本地可浏览导入；无官方community必需调用；外URL不扩大团队权限 | W-H5：断外网导入本地资源，随后合法GitLab刷新 |
| H6 automation/task，已有待替代 | automations/task；`/api/routines`及现有task API；`designloom automation` | 复用owner、run、task-store/resume，后台任务继承owner actor | 失权停止；重启resume不借当前用户；取消/重试不重复claim或越权 | W-H6：owner任务重启续跑，登录另用户不改变归属，撤权后停止 |
| H6m 个人记忆，模块/生产接线/Web本地通过，目标待验收 | Memory设置、profile/extraction；现有`/api/memory/*`及CLI | 复用根AGENTS定义的每用户HOME、原Run.actor与sealed BYOK；不采用未归属的旧全局记忆 | store/config/ring/SSE按owner；延迟A结果不进B；HTTP裸control不获CLI执行；模型选择不传secret | W-H6m：两用户读写、后台抽取、切账户与重启，来源与归属一致 |
| H7 自建部署/更新，已有待替代 | 分享/GitLab Pages/运营者update配置；现有publish API/CLI与pack工具 | 发布revision、artifact校验、channel身份与回滚保留 | 官方deploy/update默认依赖移除；配置feed验证；未配置update禁用 | W-H7：测试发布→更新→回滚；记录目标revision与health |

原生Hub切片已提交 `22401d3450`：共享 `@design-loom/hub-client` 提取并复用既有CAS/manifest/安全materialization；daemon与Hub CLI使用显式endpoint、principal和workspace的原生HTTP能力发现，协作与资源不再经过外部子进程。保留GitLab IAM；已退役的外部执行shim和官方endpoint均不作为回退。会话缓存按authority代次隔离，撤销或超时在最终目录替换前拒绝，后台操作不借用当前登录用户。Hub47文件880 tests、daemon统一22文件361 tests、共享SDK2文件47 tests均通过；相关源码/测试类型与build通过。最终冻结源码构建的实际Linux arm64镜像12/12验收通过、无跳过，验证SDK导出、SQLite、资源publish/head/pull字节、跨workspace403、Design Loom模板及生产密钥限制；镜像 `sha256:a3222bd8abd633cd381a6fe56ab50dc535cb0f768d5caf5aad2aa44cb4296a89`，Node24.21、UID1001。此证据不覆盖目标服务器部署、amd64镜像或尚待H1/B1退役的官方执行/遥测入口。

设备登录已提交 `645b01b310`（精确17路径）：`designloom auth login --device --session-file`用同源opaque nonce获取独立会话，随后whoami/logout复用正常HTTP权限；Hub device code与key不出CLI输出。会话文件校验owner、0600及同源，原子写失败撤销未保存会话；匿名、service、失效或撤销会话不借用其他用户。最终6 suites40 tests、另组prompt/tool环境36 tests、真实四组CLI help与daemon source/tests types通过。

H7 CLI共存已提交 `2743a22ec3`：公开安装只注册`designloom`，内部`od` wire与受控子进程调用继续兼容。真实隔离npm全局安装（包含force情形）保留既有`od` sentinel，`designloom --help`退出0；packaged数据合同8与updater9 tests通过。作者指南补片 `6f864550ab`（精确8路径）同步公开命令及内部兼容边界，归档spec不再作为当前行为依据。Docker目录补片已提交`31b3205fa9`（精确2路径）：构建与runtime均携带design-templates，Web构建单独使用4GB Node heap。原2GB OOM与临时网络失败日志保留；最终实际镜像`sha256:c5e782b297d83702b7dfee3eed0066e4bd4c2245208944f47e70ee9f171d811d`构建退出0，Linux arm64、Node24.21、UID1001，在无网络容器中用生产parser读取125个catalog条目、114个父模板；747文件inventory摘要与源码一致。目录定点3 tests通过。该工作区包装smoke不等于目标amd64同commit部署证明。

H7活跃部署入口补片已提交 `f260d45f61`（精确18路径）：Compose、installer/update/uninstall与systemd固定独立Design Loom项目身份，忽略旧ambient Compose身份，保留fork项目内的既有volume key；镜像必须由操作者明确提供，默认官方拉取和发布namespace已移除，官方bare/tag/digest引用拒绝。Azure发行资源前缀也独立，内部参数兼容保留。Node24真实脚本录制夹具25 passed、5 skipped：两个Bicep CLI不可用检查及三个需要显式live image的部署测试未执行；bash语法检查和注入旧身份的真实Compose base/linux config通过。未进行Azure部署、数据迁移或live installer更新。



Flow发现/存储/history基础已提交 `b4e3962120`（精确8路径）：从现授权clone HTML的静态href/action/导航调用、od-state读取和文档ref解析状态/viewport/边，动态分支留待observed/manual记录，不执行源码或外部请求。od-flow保留树默认不进入普通文件列表/归档/Run harvest；只有本进程唯一Symbol可显式读写flow.json及64位小写hex PNG，并经同requester own-line、原锁/私有index/ref CAS/actor trailer进入history；JSON不能制造能力。五文件24项、source build/test types/guard退出0，静态发现、保留目录、可信history的原RED均保留；真实symlink越界拒绝和受控GitLab own-line diff/main不动/B clone不获图通过。当前为helper/file/history基础，Flow实际HTTP权限、截图service、live refresh与产品端整合继续实施，不视为Flow已交付。

Flow Web基础已提交 `6ccb7aa1ee`（精确36路径）：复用现有持久工作区tab，在同一pan/zoom世界坐标内显示PNG节点与SVG边，Fit扣除实际侧栏/Inspector；稀疏numeric layout CAS与opaque revision保存布局，取消或readonly不写入。metadata/PNG沿原project authority及verified账户代次读取，旧actor响应丢弃、Blob按签名复用并清理，PNG403清空图。命名状态跳转携带准确od-state/viewport；修复same-file路由回声抹去状态的实际缺陷。命名状态目前只读，E6编辑继续实现。最终六文件50项、Web/E2E types退出0；ReactDoctor实际退出0、零error/十项已分类warning，无suppression。真实daemon共享capturer生成50张命名状态PNG，浏览器验证50节点/49边、选择性重截一张、pan/drag/reload位置及实际960×640 iframe状态。最终浏览器一项通过，metadata/layout/sync使用明确的provider fixture，不宣称原生Flow路由或目标部署完成；早期状态丢失RED与修复后证据均保留。manual/observed/live、分享与文档仍继续实施。

原生Flow runtime已提交 `244fe171a5`（精确11路径）：实际GET、layout CAS、manual/observed edge、selective sync与PNG API复用文档capture的固定requester/Run actor和strict fresh GitLab authority，GET不写入或截图。多用户capture事实用既有session key域分离HMAC绑定project/actor/tuple/digest/PNG，签名不授予权限；单用户无稳定key时重启截图标stale，layout/edge保留。unique Symbol grouped conditional writer与own-line history沿既有合同，缓存PNG改写可CAS修复；已删state保持broken与布局，最终merged节点超过既有256上限返回typed BAD_REQUEST。公开flow CLI与Run工具消费同一API。最终六文件58项通过，随后新增merged-cap回归的完整service15项通过（与前轮重叠，不相加）；最终source build、daemon test types、guard退出0。实际native-shaped HTTP验证device session、固定原Run actor、warm GET/PNG fresh503/403、mid-capture撤权不发布及raw保留树拒绝；Hub/GitLab为受控fixture。真正Chromium捕获drawer390×844得到780×1688、14853字节PNG并视觉核对，restart status/image通过。computed/CDP依赖、live UI、分享/文档和目标用户clone仍待后续验收。

冷启动SDK闭包修复已提交 `83c2d63c1c`（精确8路径）：postinstall与GitHub同一targets包含native Hub SDK，pack缓存source/输出、schema12及三个carrier均携带index/compat/protocol/manifest的JS与声明。真实无dist sandbox执行已安装的pnpm/tsx/esbuild/tsc并编译、运行消费者，全部SDK入口解析到新sandbox产物；复用外部依赖与Node types，不冒称fresh依赖安装或目标镜像。pack三文件24项、完整postinstall18项无skip、相关types/guard退出0；已有mac打包测试仍错误要求退役JSX成功，该旧oracle将独立修复。之前target daemon SDK dist缺失RED保留，待从同一已提交checkpoint重建amd64镜像验证。

原生Flow manual/live Web已提交 `d6a7e3ab03`（精确15路径）：可见闲置画布每2秒读同authority metadata，以350ms debounce选择性capture；hidden/readonly/gesture/pending不截图，同failed digest不反复请求，new digest可重试，409等待新opaque revision，401/403终止本session而不影响新actor。手动连线消费同tuple API，显式刷新选中节点force重截；viewport变体标尺寸，SVG边带方向及来源。最终七文件45项、source/test/E2E types、guard与Doctor退出0（零error、四项已分类warning，无suppress）。最终真实browser一项通过：实际Flow全部GET/PUT/POST/PNG未替换，50 PNG、48 inferred加一条GUI manual、layout CAS/reload、改独立status页仅重捕一张且Orders Blob复用、准确960×640命名状态iframe。此轮为本地implicit actor，不宣称目标multi-user/GitLab。前一轮首次sync timeout后出现Loading shell的RED原因尚未证明；保留日志与artifact，未增加timeout或mockFlow，最终加入mounted readiness与诊断后通过，不描述为已消除flakiness。observed桥、computed/CDP依赖及分享/文档继续实施。

observed导航桥已提交 `bd359a325c`（精确16路径）：只接受当前active iframe，按实际file/state/viewport规范化tuple，删除来源URL及scope/token/hash等非合同信息；并发与已成功记录去重，旧project/actor请求中止，readonly不写，403停止原session。query-only链接按实际当前文档解析；普通URL与srcdoc共用绑定目录边界。工作区延迟tab hydration保留用户在等待期间作出的Flow选择或关闭操作，旧project/member结果丢弃。最终六文件118项、daemon实际route/JSDOM18项各自通过，Web/daemon源码及测试/E2E types、guard退出0；Doctor变更scope零error、六项已分类warning。真正native浏览器一项通过，嵌套页状态0→1记录准确tuple、实际脚本标题与960×640 viewport，未替换Flow API、增加预算或掩盖启动条件。保留query-base与hydration因果RED；先前Loading shell原因仍未证明，E6命名状态编辑另片推进。

multi-user与独立Hub Compose身份已提交 `3583bcdd32`（精确8路径）：使用明确Design Loom project、原生派生container/volume名与必填operator-owned daemon/Hub image，去掉固定旧公共container_name；内部DNS与volume key保持兼容。实际Compose配置注入旧ambient身份、配置有无.env、缺image拒绝等通过，multi-user9项与Hub11项各自无skip退出0；本轮明示不选择原image-build case，早期误选后的credential-helper失败保留。指南按included multi-user与standalone Hub明确不同-p namespace，并使用已有designloom命令；未启动服务或采用旧OpenDesign卷。

执行容器独立身份已提交 `8526703865`（精确6路径）：从已验证storage identity派生稳定安装scope，container/probe/login使用规范Design Loom前缀与完整product/scope labels；registry与wire继续兼容，旧或foreign subject只保留，不自动采用、启动或删除。所有后续Docker动作绑定inspect确认的immutable ID，取消核验run/attempt进程frame；exec故障时仅已知当前active Run且无更高attempt可停止整个subject，restart或ghost/stale token不能升级。五suite63项、source/e2e types退出0；真实SQLite reopen与实际本机Docker两个scope独立exec/stop通过，原engine-error red保留。daemon test types当前轮exit1仅来自并行Flow四处新fixture类型、容器错误0，前一轮完整test types退出0，未冒称当前整仓全绿；Docker-gated代理e2e一项未开启，不能当作通过。实际engine为受控arm64 carrier挂载最终production bundle，目标部署仍待验收。

目标部署准备已核对现有daemon/Hub的immutable容器ID、镜像与动态mount/data-root，实时预检额外container writers、未归属rw fd及writable mmap均为0；该扫描仅证明检查时已知写入者，不构成阻止未来host写入的锁。备份/恢复脚本已在目标Linux隔离fixture验证实际全树metadata/symlink复制、committed WAL归一化、两树staged restore、copy失败后原服务重启与空snapshot拒绝；Docker控制使用明示fixture，不当作真实服务停服或live rollback证明。实际服务尚未停止、数据尚未备份。已提交源码`60e5842918`的tracked git archive SHA256为`8a84813c500d3cac927594fdfc3041a9e282a936f8270a0cc22d9e08f09be35e`，目标原生amd64 daemon/Hub已在专用owned builder构建；首轮build DNS失败保留，host-network daemon实际exit1（缺少新Hub SDK dist，bootstrap依赖闭包正在修复），Hub实际exit0且revision/amd64核验。Hub镜像`sha256:1938ed86177582ca10f9e74cba39a6d42f1626a829da8f27f6c878d6aea6ed89`在隔离目标trial的12项均通过且无skip，Node24/UID1001、SQLite、共享SDK资源字节往返与跨workspace403、生产key gate均实际验证；trial无GitLab，不能证明真实权限。旧服务无切换；仅对已确认terminal的专用owned builder回收idle cache，未清理共享cache或原images。此checkpoint尚不含后续container identity/Flow/Compose切片，正式切换必须使用最终同commit镜像并完成全部witness。

目标Linux备份helper补验退出0：第一个服务重启失败时仍尝试第二个，并报告未完整恢复；真实共享writable mmap在原fd关闭后仍被预检拒绝。两树restore核对包含根目录mode/UID/GID。验证使用隔离真实Linux文件/SQLite及受控Docker命令，实际服务未停止或恢复，不能替代正式备份/rollback witness。

目标机原生amd64包装checkpoint：从已提交 `cc5d2702dc` 的git archive构建Hub，archive SHA256为`0f8f0b2d82e93d56cd31903b021bb63cc49debc4cccf7ae735217c4e3e96bda2`，镜像`sha256:a02cecd5b2efb881a9a8de9ee592ed869e5466c7f710f543a7fedacfd4f9258e`，revision label与commit相同。目标机独立trial容器中的12项包装检查全部通过，Node24.21、UID1001、SQLite、共享SDK实际CAS字节往返/跨workspace拒绝和生产密钥要求均验证；使用原部署测试的prebuilt-image/SSH-loopback适配，不改变应用源码。此镜像尚未包含后续严格权限接口、个人编辑epoch等在建代码；trial未配置GitLab，不能证明真实GitLab权限或daemon部署完成。原服务保持原镜像且健康。

目标数据只读预检从现有环境和mount解析根，daemon主库、各用户工具库和Hub库共15个SQLite均通过quick_check；备份范围包含它们及整个对应数据树，仍按根AGENTS数据合同执行。追加只读核验未发现其他运行中容器挂载这些数据根，两个原服务仍healthy；Docker分区当次剩余约10GiB，不执行全局prune。迁移前的一致性备份与正式切换尚未执行。本地amd64模拟构建保留Corepack网络失败记录；显式proxy模拟尝试取消后，原生目标构建退出0。

集成检查在H2新增模块前通过完整workspace类型检查（退出0，记录HEAD `2743a22ec3`）；device补片随后通过其最终源码/测试类型检查，Web通过最终类型检查。root guard曾拒绝绕过 Native Hub authority 的直接 context 读取，已改走现有singleton authority后退出0，未弱化guard。2026-10-04再次读取原始GitHub main仍为`53231d40b7`，与本次rebase父提交一致。目标机只做只读health复核：旧daemon0.21.6与Hub仍运行，Hub原生capabilities返回501，尚未切换为本分支版本。


H2账本模块已提交 `8efd657c8d`（精确12路径），真实daemon/CLI薄接缝已提交 `d83c32ae2d`（精确3路径）：同一SQLite按run/attempt保存actor、project与运行时workspace，重复provider request幂等，重试/手工resume分开。个人查询只看本人；显式项目汇总复验当前GitLab读取权限、team目录与project binding，并过滤旧workspace的记录。历史未采集用量为unknown，reported zero保留；Codex只使用独立turn证据，后续失效保持partial；同attempt混用模型保留reported数据、禁用整段单模型报价。operator quote与reported bill分开并冻结，有限数值/安全token校验防止JSON输出伪known；月预算只作advisory，缺失或汇总overflow为unknown。

H2模块最终统一6文件152 tests、contracts build及daemon source/tests types退出0。真实startServer另轮1文件3 tests通过：opaque个人会话与CLI、实际Run终态unknown、SQLite重启、fresh撤权/重bind、observe/settle真实故障和原本地terminal report继续收尾。失败事件恢复后幸存请求汇总为partial；完整显式run aggregate才可恢复采集完整性，永久turn失效与mixed-model标志不清。故障诊断只含固定code/message，不回显异常内容。薄hook最终source/tests types与guard退出0；当时在建T/D helper另有CSS鲜度红用例，不能把H2原轮检查当作新T/D代码或最新完整workspace通过。后续T/D与Web用量验收见各自独立checkpoint，目标环境仍待验收。

严格原生权限与文档capture补片已提交 `fb8b921655`（精确20路径）。`GET /api/v1/workspaces?fresh=required`等待旧inflight后重新读取GitLab，绕过TTL且outage返回503；普通目录镜像兼容保持。daemon使用原runtime或control key，并在目录await前后验证同一用户；当前团队用量与截图均复用该边界，不虚构principal。最终daemon纯服务三文件29、真实startServer一文件5、Hub两文件22分别通过，共六文件56项；source/tests类型与guard退出0。测试走实际原生Hub/device/key与受控GitLab HTTP，尚未证明目标GitLab实例权限。

同一补片递归追踪静态本地HTML/CSS/JS/image依赖，按actor/clone指纹判断鲜度。PNG、lock与document在既有writer中一起暂存，最后fresh authority之后同步核对依赖字节、原doc/lock和generation，再执行文件组rename；验证失败不发布这些文件，后续rename失败回滚已完成的写入并清理临时文件，单次PNG暂存上限64MiB。保留CSS和writer边界红→绿、实际staged PNG缺失的回滚见证。该保证限于进程内条件发布与失败回滚，不宣称断电或任意外部OS writer下的全局事务；动态/CDP依赖、Flow服务和实际浏览器PNG仍待后续切片。

H2 Web已提交 `1ee604ab8d`（精确31路径）：个人与显式当前GitLab项目范围、reported/estimated/unknown分别呈现，预算只作提醒，operator报价按attempt冻结。设置入口复用同账户代次的既有返回项目上下文；旧read/PUT/finally不回灌新身份或新scope。最终四文件65项与Web/E2E types退出0；真实daemon加fake Claude executable的本地浏览器一项通过，auth/usage/budget/prices/Run API未替换。实际截图确认reported零、未报告total/cache为unknown、budget25重载保留、当前报价9与历史报价3分开；DTO attempt0仅在显示时转为序数1，月份显示UTC账本边界。先前Settings三文件220项单独记录，日文parity红后20项复核通过。ReactDoctor包括新文件为零error、13项已分类warning，未suppress；目标用户/GitLab浏览器待验收。

个人记忆模块已提交 `eddd4e1e80`（精确13路径）：HTTP store/config/index/profile/system-prompt与extraction/verify ring、SSE复用原owner HOME；后台调用固定Run.actor和sealed profile/revision/model，multi-user不接受raw provider或ambient media fallback。实际Node child验证既有spawnAgent参数确实传递；brand后台在first await前捕获owner，延迟回流仍归A。11文件115项通过，最后canonical connector文案另轮16项通过，contracts/source/tests类型退出0；并发启动旧memory-config超时日志保留，独立九项及最终两worker轮均通过，未提高其timeout。此为真实Express/filesystem/SSE配合注入owner的模块证据；production server/tool-grant接线与Web代次处理、native选择UI已在下面的独立切片通过；目标环境仍待验收，不视为整个个人记忆已交付。

个人记忆Web已提交 `c3be4abf68`（精确37路径）：Settings与Toast复用既有auth epoch重挂载，拒绝冷身份、旧SSE/请求/轮询/写入结果和旧finally；connector在prepare、connect及授权跳转的每个异步边界核验同一身份，取消只关闭它自己的popup。原生memory model沿用账户保存的默认profile/model与既有CAS，明确提示更改也作用于聊天；不另建memory profile、不传raw provider或secret，native Run不重复浏览器pre-extract。十文件325项通过；最后新增定时器归属回归一文件19项、已有artifact/toast三文件23项分别记录，source/tests types退出0。React Doctor实际exit1，唯一effect-needs-cleanup诊断经代码清理路径和真实mounted A→B timer回归核实为误报，16项warning分类保留，无suppression；不描述为Doctor全绿。该切片为实际mounted UI与受控HTTP边界证据，真实目标浏览器仍待验收。


个人记忆生产接线与Chromium运行时已原子提交 `fe48527edf`（精确7路径，其中server/actual-server test两路径与browser/deploy五路径）：multi-user HTTP与实际tool grant从request actor或持久Run.actor固定owner，不接纳无归属的control身份；启动不采用旧全局记忆。pre/post/verify在first await前捕获原owner与sealed profile/revision/model，native适配器消费sealed model，修复opaque profile启动实际child时错误要求客户端raw model的问题。五文件53项、最终actual-server一文件5项、daemon source/tests types与build/guard分别退出0；实际HTTP create/delete与tool、后台落盘、延迟terminal verify和真正spawned child/provider均验证。早期实际child的BYOK_PROVIDER_REQUIRED及错误name oracle失败日志保留，最终通过；受控提供商与terminal事实不当作LLM生成证据，目标机仍待验证。

同一提交的Chromium部分只为multi-user镜像安装浏览器，单用户默认运行时保持原有外部浏览器配置接缝。生产browser session使用daemon解析的数据根派生独立0700临时profile，并把Linux XDG config/cache置于该profile；关闭或启动失败均清理。真实Linux arm64、UID1001执行生产withCapturer（没有capture替身）获得1280×960、35750字节PNG，SHA256为`e946ba6d56a21eec92faaa140bf2dddf97f64e0b1f1332ec5774771a804c6abb`，三次fresh-authority核验和scope撤销/profile清理通过；初轮crashpad失败保留，最终退出0。browser unit 3项、真实Compose配置9项无skip及types/build退出0。该carrier仅用已有arm64镜像加精确multi-user尾部并挂载已核验的production bundle，不描述为整个新commit镜像、目标amd64或正式部署完成。

H7身份补片已提交 `54a1e82b11`（精确8路径）：所有合法exact-name渠道复用既有验证与显示标签，独立Design Loom app ID/name保持一致，非法渠道拒绝；开发工具和Closure描述消费规范品牌。release两文件29 tests、tools-dev diagnostics七项、相关build/types及实际built help退出0；built release metadata验证nightly身份，锁文件仅增加tools/dev的三行workspace importer。

用量只表达实际成本、来源可信度与可配置执行预算。F16的DS、visibility、plugin/skill各片独立验收，重构不能关闭已有GitLab发布能力。

H1追加优先修复已提交 `c8d8da9197`（精确12路径）：multi-user Compose传播既有OD_LOGIN_FILES并默认on，explicit off在交互登录service与五个HTTP入口返回LOGIN_DISABLED，Hub个人文件API保持原合同。成功登录按原账户代次安装metadata、等待旧settings read、清除旧login/run-origin及未存储key的健康诊断；独立已存BYOK错误保留。原dialog的start/catch/input/SSE/cancel均固定原账户，旧A回调不能取消B或污染其结果。最终daemon四套68、Web三套39、实际Compose九项均无skip且退出0；daemon source/tests types、Web types和guard退出0。实际native Hub HTTP及真正子进程验证A的OAuth存储、strict materialization与无API key环境，B返回LOGIN_MISSING且无A文件；provider设备授权使用fixture，不冒称真实OAuth交换或模型请求。实际本地Codex0.159.2能从合成合法形状的OAuth文件读取ChatGPT登录，也仅证明文件读取。Local CLI选择/测试源码没有key前置门禁，沿sealed request actor调用strict resolver；目标旧daemon已on，只有部分用户具备Hub登录行，因此配置缺口不足以解释所有实际提示，真实用户入口/mode/失败POST及目标新镜像仍待验收。不自动导入ambient文件、借用其他账户或改写自选provider。ReactDoctor整分支运行仍有其他切片诊断；本片唯一cleanup诊断已用实际mounted资源清理与A→B回归核查，未suppress，不能称全分支Doctor通过。

目标现用agent immutable image中的真实Codex0.159.2追加验证通过：新建本任务独占、UID1001、read-only root与network none容器，只在临时内存目录写入合成ChatGPT文件，无API key环境；缺文件时status退出1且报告未登录，写入后退出0且报告ChatGPT登录，文件mode/hash保持，最后删除该独占容器。未采用目标任何用户文件，未进行OAuth交换、网络/模型请求或替换服务。第一轮fixture忘建CODEX_HOME、提前断言失败的记录保留，不视作产品RED。此证据仅确认目标CLI读取合同，不能替代daemon隔离materialization或真实失败入口验收。

mac打包旧JSX oracle已独立提交 `2ba7e99863`（精确一条测试路径）：真实split daemon chunk在隔离installed runtime closure中运行，React component/design preview均必须410/CAPABILITY_RETIRED；Vue仍真正产生bundle/CSS与来源证据。移除React不恢复产品preview，随后移除Vue必须拒绝且不借checkout依赖。最终该文件15项无skip、pack test types退出0；先前45套360通过/八skip/一条旧oracle失败保留，不将定向修复当作完整pack复跑或installer验收。

## 5. 第一优先级：直接元素编辑

真实复用点：`edit-mode/bridge.ts`、`ManualEditPanel`、FileViewer与`source-patches.ts`。已有单选/hover/测量、拖动transform、inline文字、样式/宽高输入、pending save、会话undo/redo和manual版本；本次已将八个resize点接入真实手势及同一保存链。Board团队Kanban和批注不等于设计画布；dsh是agent runtime。

| 片 / 状态 | 用户入口 / API / CLI | 数据兼容 | 机器验收 | 部署 witness |
| --- | --- | --- | --- | --- |
| E0 现有编辑闭环，待验收 | 文件预览Edit/Inspector/Save；现有files/history API；`designloom files read/write/version-*`、project work/publish | 源文件patch与manual parentVersion保留；按actor写用户clone | 选择只改目标；pending明确；Save/raw/reload同字节；GitLab提交含编辑 | W-E0：从入口选中→拖动→改字/样式→保存→重载→publish，A/B不串clone |
| E1 drag生命周期，已实现待验收 | 现有bridge gesture与同files API/CLI | authored rotate/scale/transform保留；每次gesture一次历史 | 50/100/200%坐标正确；连续drag累积；Esc/cancel/跨iframe释放安全 | W-E1：真实pointer视频覆盖缩放、拖出边界与取消；保存后尺寸/位置一致 |
| E2 八向resize，已实现待验收 | 可交互handle/Inspector；同style patch API/CLI | width/height与layout不另建产物格式 | 角/边、Shift比例、最小尺寸正确；无负值/NaN；save/undo/redo/reload一致 | W-E2：角与边resize后发布原型，重载/撤销核对盒模型 |
| E3 文字/样式连续编辑，已有待增强 | inline text/Inspector；同files API/CLI | 嵌套节点、链接、token与源文本结构保留 | Enter提交/Esc撤销；错误值反馈；原型按键不抢编辑；失权save不装成功 | W-E3：嵌套文本与颜色/font/spacing；切页未保存提示，撤权保存拒绝 |
| E4 undo/历史，已有待增强 | undo/redo/history；files versions/restore API；`designloom files version-*` | 会话栈与durable版本分工；跨reload恢复版本引用，不复制HTML栈 | 外部/AI更新不被旧undo覆盖；重试不重复版本；manual版本可恢复 | W-E4：编辑→AI/外部更新→撤销防覆盖；重启后恢复前手动版本 |
| E5 设计画布viewport，单artboard本地通过、多页待实现 | 单画布pan/zoom/fit、HTML artboard；拟layout API/CLI | 复用原型文件与小型viewport/layout状态 | artboard与overlay同变换；zoom/fit/reset一致，位置reload稳定 | W-E5：多页单画布移动缩放，重启后布局一致，供状态图复用 |
| E6 layers，层树/父级选择及持久隐藏/锁定本地通过，新增补片待提交、目标待验收 | 层列表/parent选择及隐藏/锁定；既有manual files/history API | 以既有DOM目标定位，源文件属性沿parentVersion CAS保存 | 隐藏/显示恢复原display及priority；父级锁定阻止子元素编辑，保留普通原型交互；Save/Undo/Redo/Reload一致 | W-E6：本地真实原型已通过；GitLab发布和目标重载仍待验收 |
| E7 multi-select/align/snap，待实现后续 | 画布多选与对齐；拟批量patch API/CLI | 复用source patch/history；整组一次revision | 框选/加选、align/snap可取消；批量原子保存；无部分成功覆盖 | W-E7：多元素对齐→撤销→重载，读取源字节与布局核对 |
| E8 component/token/export，部分已有待增强 | HTML组件/token复用、Download；现有export及拟复用API；`designloom export`及对应复用命令 | HTML/CSS/JS与DS token保持；不恢复JSX编译 | 复用实例/源关联清楚；导出依赖完整；离线打开原型正确 | W-E8：复用组件后编辑/导出，下载结果脱离登录仍按授权包含完整资源 |

先完成E0–E4，再按任务推进E5–E8。现有测试文件包含单选、保存、导航与history场景，仍须本次真实浏览器和目标环境通过才能改状态为已验收。

元素编辑已提交 `d5a7a36f91`：八向resize与Shift比例、primary pointer与capture生命周期、取消时恢复原style、保留transform顺序、显式Save进入既有manual history。Inspector可移动、Pin和折叠，保留草稿、错误与保存状态；失去写权限取消待保存编辑，并在异步等待后再次核验写权限。6文件193 tests一轮通过，web类型检查通过；含畸形/非有限尺寸、跨frame/非选中目标拒绝、保存失败重试、撤销和源码往返。独立源码浏览器验收已完成八向handle、缩放比例和保存历史；权限撤销、真实并发写入与目标服务器仍待验收。

真实浏览器发现并修复flex布局回缩及父工具栏保留焦点导致Esc失效，补片提交 `7717fb62a1`。仅对正在改变flex主轴尺寸的选中元素固定flex sizing，取消时恢复原shorthand/longhand及priority；普通未缩放元素的样式保存不写入computed flex。5文件178 tests统一通过，normalizer额外检查43 tests通过，web类型检查通过。源码实例在50%/100%/200%时20屏幕像素分别改变40/20/10 CSS像素，北/西保持另一边固定；八向连续缩放、Shift比例、Esc/真实失焦、折叠保留未保存状态、A草稿切换B、Save→Undo→Redo→Reload与CLI源摘要均通过。撤销恢复flex `0 1 auto`，重做/重载为 `0 0 auto`；最终保存和CLI读取摘要相同。此为本地未绑定GitLab的隔离夹具，不能替代GitLab发布或目标部署witness；权限撤销与并发冲突目前只有组件guards证据。

E5单artboard基础已提交 `4a806dc531`（精确32路径）：平移、缩放、Fit、Reset与按用户/daemon origin/项目/文件恢复视图，HTML与编辑overlay使用同一变换。Fit扣除Inspector实际占用，服务端Flow layout/revision继续作为节点位置真相。修复拖动后选择抑制、取消时flex恢复和Inspector几何回放，工具栏实际SVG图标经过浏览器验证。Web测试覆盖11文件464项，来自七文件436和四文件28的两次完整命令；后续glyph/ref/mode修正另轮六文件124项通过。完整指针/模型浏览器两项通过，最终工具栏/模型浏览器另轮两项通过；Web/E2E types退出0，ReactDoctor零错误、七项既有warning保留。个人A→B源码与异步Save身份边界已在下述独立切片完成本地验收；多页画布和目标部署仍待验收。

E0个人身份补片已提交 `27a148ef04`（精确5路径）：源码/preview capability、编辑草稿与history按auth代次清理，Save/Undo/Redo每个异步边界及写入前后复验原身份，旧A的finally不能清B的busy。完整关联14文件405 tests通过；新增真实LoginGate冷启动/旧local cache与A cleanup/reset后B同file的接缝另轮两文件23 tests通过。Web与追加测试最终types退出0，ReactDoctor零error、六项warning保留；旧夹具改为完整AuthMe，红日志保留。生产App先经LoginGate核验身份才mount，唯一FileWorkspace调用者不传liveHtml；独立无认证fixture继续原local兼容。该证据使用真实mounted viewer/store与受控HTTP，尚未替代目标浏览器A/B cookie验收。

E6命名状态编辑基础已提交 `46d9a0afb2`（精确31路径）：普通URL预览与srcdoc复用contracts内纯字符串编辑桥，保留实际状态URL和视口，源码定位在作者脚本执行前标注；脚本改写的文字只开放样式编辑并显示说明。保存沿既有manual parentVersion CAS，不把预览标注或运行时文字写回源码。可选prototypeStates沿既有tabs state保存规范化file/state/viewport，不新建表或命名空间；原账户/项目代次隔离，首次路由由hydrate处理，资源scope未就绪时不消费route echo，显式普通打开恢复默认。最后一轮十个Web文件452 passed/三个既有feature-flag skip，daemon两文件23和contracts17各自通过；Web/contracts/daemon源码与测试/e2e types、guard退出0。Doctor零error/七warning，无抑制。最终第八轮真实浏览器一项通过（58.68秒suite、18.3秒test），没有拦截Flow/files/tabs/edit路由；编辑与重载均为state-1、实际960×640，GET tabs tuple与保存文字/font-size52一致，PNG已复核。早期reload、pending scope和fixture失败均保留因果记录。宽视口在双列shell仍会裁切，fit/pan、Layers/parent、持久隐藏/锁定、E7/E8及GitLab/目标验收继续推进，不能据此宣称完整画板完成。

旧React preview frame的两项无引用残留已独立清理 `1690553361`；Vue helper及对应回归继续保留。

已用 OpenDesign 生成编辑器、流转图和分享总览设计稿并实际浏览审阅。实现复用当前应用字体、44px chrome 和现有侧栏，不照搬设计稿的外层 shell。八向 handle 必须真实交互；Inspector 可移动和折叠，不能遮住操作点。设计稿里的 iframe 卡片仅为演示，生产流转图必须使用 actor-scoped PNG 截图；Fit 应扣除侧栏与详情面板的实际占用。分享页中的原型内部跳转必须更新父页的文件、状态、标题和历史，文档与 Flow 也留在同一授权分享 shell 内。上述设计约束尚不等于对应产品实现完成。

## 6. 原型截图状态流转图

| 片 / 状态 | 用户入口 / API / CLI | 数据兼容 | 机器验收 | 部署 witness |
| --- | --- | --- | --- | --- |
| T0 状态/跳转发现，原生服务本地通过、observed桥/目标待验收 | 原型Flow入口；project flow API与 `designloom project flow` | node=(file,named state,viewport)，edge标inferred/observed/manual；复用`od-state`和导航桥 | 3页/2state确定节点边；id稳定、环/重复去重；traversal拒绝；动态未知可补边 | W-T0：真实原型点击跳转后图能标来源、返回环和未知分支 |
| T1 scoped截图，原生API/实际PNG本地通过、目标待验收 | 节点thumbnail/status；flow capture；同flow CLI | 复用spec-snapshots capturer与actor preview scope；绑定digest/revision | 正确drawer/page状态；B不能截A clone；超时typed error；取消/旧generation不覆盖；finally撤scope | W-T1：同项目不同用户字节分别capture；state截图与实际原型对比 |
| T2 单画布，Web基础本地通过、原生整合待验收 | Flow截图节点+SVG边、fit/zoom/reset；拟layout/export API与flow CLI | 位置存同project authority；图片节点不挂N个活iframe | 节点/边同一变换；点击到file/state；reload布局稳定；50state可操作 | W-T2：全图pan/zoom、节点打开原型、刷新与重载保留布局 |
| T3 live刷新，静态依赖本地通过、动态/目标待验收 | Flow状态/刷新提示；file事件与flow revision；flow CLI读同API | source/dependency hash驱动选择性失效；generation guard保布局 | HTML/CSS/image更新仅刷新相关node；10次保存收敛最新；删除state标missing；断线补scan | W-T3：编辑和AI更新后一个有效capture周期内截图更新，旧任务不能覆盖 |

共享Flow纯契约已提交 `8e4c79da7e`（精确3路径）：file/state/viewport稳定tuple统一原型、文档、截图与发布地址；包含截图状态/digest、节点位置revision、边来源和选择性sync。16项契约测试与contracts build通过，拒绝隐藏/编码/逃逸路径和非法viewport，不持久化preview-scope token。该提交仅定义合同，服务、PNG状态节点和多页UI仍在实现。

静态分析对本地href/hash/query/named state提供确定发现；任意JavaScript跳转通过导航观察、显式state或人工补边完成。截图按项目与请求actor读取，外部网站只标外部目标。刷新结果必须显示captured/source revision与错误状态。

## 7. GitLab 可见性分享与匿名读取

测试阶段采用硬切合同：项目与设计系统是否可匿名读取，仅由对应 GitLab 仓库当前的 `visibility` 决定。公开入口统一为 `/api/public/gitlab/projects/:projectId` 及其文件子路径；Design Loom 不再创建公开快照、capability handle、批准 manifest、稳定指针或独立撤销记录。旧公开链接、旧发布 API 和旧 CLI 命令固定返回 `404`，不迁移、不双读，也不从历史数据恢复。

每次匿名请求都重新向 GitLab 做无凭据查询。远端仓库为 `public` 且 immutable project id、provider origin、namespace kind/id 与本地授权绑定一致时才返回只读内容；仓库改为 `private`、被删除或被外部转移到未绑定 namespace 时立即 `404`。外部 transfer 不在匿名读取中自动重绑，须由有权用户通过 Design Loom 的受控 move/relocate 完成原子 rebind。GitLab 无法建立 fresh 结论时返回 `503`，禁止缓存结果或沿旧本地 metadata fail-open。响应保持 `Cache-Control: no-store` 与匿名 rate limit。

分享链接默认对所有人可见，页面和仓库文件不要求登录。评论是账户能力：匿名页面只显示登录入口且不得发起评论列表请求；评论列表、创建、编辑和删除都要求当前 Native Hub 用户。每一次评论请求仍须重新验证 GitLab 仓库为 `public` 且 immutable project id、provider 与 namespace 绑定一致，不能因为用户已登录或评论已经存在而沿用旧授权。评论只返回安全投影，作者只能编辑或删除自己的评论；账号切换会清空前一账号的评论、草稿和进行中的响应。

| 状态 | 机器验收 | 部署 witness |
| --- | --- | --- |
| 已实现、目标环境待验收 | public 可读；匿名零评论请求；登录后评论增删改查；账号切换不串评论；同 URL 改 private 时文件与评论即时 404；provider outage 503；外部 namespace transfer mismatch 404；受控 relocate 后新绑定可读；旧 capability/snapshot URL 与写 API 404 | 用匿名浏览器读取 public 项目及设计系统并确认无评论请求；登录后完成评论生命周期；切 private/迁移 namespace 后立即复验文件与评论；确认匿名请求无 Hub/GitLab 用户凭据、无公开快照行或 blob |

页面内文档、交互和流程图仍是仓库中的项目文件与当前 Git 历史；分享层不另造版本模型。需要冻结发布物时由 Git tag/release 或仓库内容本身表达，不能恢复独立匿名快照数据面。

## 8. 文档模式持续推进

| 片 / 状态 | 用户入口 / API / CLI | 数据兼容 | 机器验收 | 部署 witness |
| --- | --- | --- | --- | --- |
| D0 snapshot鲜度/续期，静态依赖与条件发布本地通过、其余待增强 | SpecSnapshotBar/FileViewer；`/api/projects/:id/spec-snapshots`与`/sync`；`designloom doc snapshots` | `data-od-snapshot`、`od-state`、`od-snapshots`兼容；新增dependency digest可渐进读取 | HTML/CSS/JS/image变化正确stale；selective sync；missing/broken区分；TTL/scope续期隔离；capture不可用仍读frozen | W-D0：改共享CSS与图片，文档只标相关引用stale；跨用户/TTL无旧scope串读 |
| D1 状态图联动/导出，部分已有待实现 | Spec doc与flow引用；现有doc生成/拟flow引用API；`designloom doc generate`与 `designloom export` | 复用T0 state id/T1截图；Archify旧文档保持可读；Live/Frozen与version明确 | doc点击到正确state；live随T3、frozen直到sync；分享/下载依赖完整；UI/CLI同endpoint | W-D1：从原型生成文档→改原型→live刷新/frozen对照→导出/分享→重启读取 |

静态快照鲜度已覆盖HTML和递归本地CSS/JS/image依赖，并在统一PNG/lock/doc条件发布边界复核；computed/CDP实际观测依赖、Flow选择性live刷新和目标环境scope续期仍待验收，继续复用现有授权生命周期。文档里的历史完成描述须与真实文件、实现和测试对照，不能替代验收。

D0/T1共用capturer生命周期补片已提交 `e4bf3d6cbd`（精确2路径）：preview scope mint后，启动浏览器及建立WebSocket均进入同一清理边界；连接失败关闭已获得的socket/browser，browser close失败仍撤scope；attachment失败逆序关闭target。真实服务接缝RED 3 failed/3 passed后最终8/8通过，daemon源码类型检查通过。这仅完成异常资源与权限清理，状态发现、依赖hash、截图鲜度和状态图本身仍待实现。

## 验证、部署与持续记录

环境基线：Node `~24`，Corepack选择`pnpm@10.33.2`。包级build/test保持各包职责；跨app契约放e2e/tests，浏览器操作放e2e/ui。每片先确定性机器检查，再UI/CLI闭环，最后目标环境witness。

2026-10-04本轮整workspace `pnpm typecheck`实际退出0（含daemon tests、Web、SDK、工具与scripts），纳入冻结Codex/S0及当前observed桥源码；此轮通过不替代后续新增切片或目标镜像验收。一次本地磁盘耗尽影响浏览器/Doctor记录，失败证据保留；仅清理已结束的owned测试编译缓存，未触碰目标旧服务或未知共享数据。

H6后台边界补片：`6842b85b59`（精确两路径）在analytics、registry和child前校验持久Run owner；真实ChatRunService落盘再hydrate后，B或null不能启动A，A轮换runtime key可用，key不落盘；最终两套22项/types/guard退出0。`c32edb68bb`（精确两路径）新增routine选择模块：多用户固定原owner，fresh读取其agent/default BYOK profile及revision，无全局appConfig/native探测回退，strict reveal使用purpose routine；真正native HTTP与sealed resolver15项/types/guard退出0，生产handler接线仍是后续片。`8ccdc78d56`（精确四路径）把packet/proposal/template及crystallize沿既有memory owner目录隔离，旧无归属global在多用户模式不采用；await后的原scope复验阻止晚响应。六套54项、源码/测试types与guard退出0；native用户HTTP与trusted Run principal接缝分别记录，后者不冒称完整生产OD_TOOL_TOKEN路径。现有mutator内多次await写入未实现事务撤销；Run取消/resume授权缺口与冷启动资格合同仍待处理，未引入自动checkpoint重试。

routine生产handler已提交 `aa60e4876b`（精确两路径），沿固定owner选择model/reasoning/tier与sealed BYOK revision，CLI/BYOK共享captured credentialPurpose；实际native Hub、daemon paired cookies、HTTP manual routine和真正capturing OpenCode child验证A/B同work profile各自model/key-match且succeeded，reveal purpose为routine，选择后revision变化失败且无reveal/child。最终五套62项无skip、build/test types/guard退出0；selection-only purpose RED和constant范围错误的真实HTTP RED分别保留。`7b164c59bb`（精确server一条路径）把个人automation与routine route接到既有memory owner scope，三套20项及build/test types/guard退出0；实际timer、完整OD_TOOL_TOKEN及目标任务仍待验收。`7613662fdf`（精确两路径）使BYOK provider公开名称消费canonical Design Loom identity，27项/types/guard退出0，wire id/env保持兼容。

H6 Run准备已提交 `0e2b8cbc28`（精确四路径）：恢复或复用持久Run时，原actor与durable owner必须在assistant claim、restart和消息写入前匹配；同用户轮换key仍可运行。真实SQLite/Run关闭重开与native HTTP回归四套39项无skip、build/test types/guard退出0；旧service因果RED虽然最终403，已改Run和assistant，修复后字节保持。Run取消消费者 `b6136c711c`（精确两路径）与生产callback `b6524c52c1`（精确两路径）固定原principal、项目绑定和每个Run tuple，续跑重定向及真实SQLite CAS重试的新Run复验fresh原权限；用户control与tool runtime key沿各自目录链，共享GitLab writer能力保留，local offline兼容。消费者四套35项与生产联合三套59项分别通过且不合计重叠，build/完整daemon test types/guard退出0；真实Hub、cookie、middleware和tool-token registry覆盖撤权、503、logout、绑定漂移与实际grant。旧route在真实GitLab撤权/503或CAS期间control key撤销后仍200/canceled的因果RED保留。没有创建自动冷启动checkpoint/replay合同，也不承诺授权边界后已发生取消的事务撤销。

native amd64 daemon的tracked `dbf2c978ef`构建已实际完成冷install、daemon/Next构建和production deploy，证明SDK bootstrap闭包可在目标构建，但在最后递归chown触及2GiB磁盘保护下限而取消，未导出镜像、未切换原服务。`79071b8bb0`（精确Dockerfile一条路径）保留COPY的既有ownership，只为创建的数据目录设置owner，避免重复应用层；实际Compose九项无skip通过，真正UID/写入/PNG验证须待重新构建。缓存回收只操作本任务独占且已停止的builder；旧服务和回滚镜像保留。此记录不宣称同commit双镜像或目标Codex症状已修复。

构建下载补片 `51fb65e931`（精确Dockerfile一条路径）在build stage跳过Electron二进制和额外CUDA下载，CPU库的bundled文件保留，flags不进入独立runtime stage；实际vendor安装逻辑、Compose九项与guard通过。tracked archive `ac8de7f318b1` 的目标native构建实际完成SDK bootstrap、daemon/Next构建、production deploy和runtime复制，但multi-user Chromium安装仍触2GiB磁盘下限，1861.99秒后退出-2且未导出镜像。旧服务与配置仍运行未切换，CPU推理/新镜像真实运行尚无证明。

构建层优化已提交 `51c83568f8`（精确Dockerfile及现有Compose测试两路径）：安装、原SDK bootstrap、daemon/Next构建、production deploy与临时依赖清理在同一RUN，保留deployed依赖和static out，runtime/multi-user部分与前版字节相同。Compose十项无skip、独立测试types、guard及diff检查退出0；真实pnpm10.33.2 offline workspace部署后删除构建依赖，真正Node child仍能加载deployed workspace包，fixture已清理。这个小fixture不替代完整native闭包和磁盘峰值验证。只在本任务builder已无build进程后停止/重启并回收其缓存，实际prune退出0后目标可用7,683,870,720字节，原服务ID、镜像、配置摘要和running状态一致；首次停止后未bootstrap的prune失败未执行回收，记录保留。新的完整镜像仍须build及runtime trial，不降低磁盘下限或回收未知共享缓存来强行部署。

已记录：bootstrap全目标build、workspace typecheck、guard通过；GitLab/document/history契约5文件21tests、snapshot fixture7tests通过；Hub修复后887通过、2跳过。daemon actor/isolation/finalizer/cleanup99 tests、syntax9 tests、CLI44 tests通过。真实server的61/63一轮结果与最后两项定点通过分别保留，不将组合证据描述为一轮63/63。产品退役与品牌切片的workspace typecheck和guard也已通过；最终收口后的局部改动继续补验。

可复用验证入口：`corepack pnpm guard`；相关包`build/typecheck`；daemon `tests/runtimes/agent-process.test.ts`、`tests/execution-isolation/container.test.ts`、syntax actor suites；Hub `tests/server.test.ts`、directory/browser-login/GitLab group suites；`e2e/ui/app-manual-edit.test.ts`与新增flow/share场景。

安全修复保留仓库内红→绿spec、运行命令、去敏结果摘要。临时实验转入对应app/tool tests，最终交付证据不依赖个人机器绝对路径或被忽略的临时日志。归档结果必须记录被测commit和实际case数量；未执行、失败、跳过分别说明。

目标环境最终验收包含：health与版本；浏览器/CLI身份；A/B clone隔离；原生model run；用量unknown/幂等；GitLab工作/发布/评审/撤权；元素编辑保存与reload；状态图更新；分享总览/授权/republish；文档Live/Frozen；daemon重启与持久历史；官方网络阻断后核心能力；可执行回滚。

部署先保留当前revision与运行配置，确认备份/恢复边界；发布同一已验证commit，分别记录迁移前后revision、健康和核心用户流程。失败回到上一可用版本并保留原因，未验收需求继续保留为待实现/待验收，不提前写完成。

按切片分工：后端子代理负责模型、auth/device、daemon路由及状态图/文档/分享后端；运行时子代理负责遥测退役、运行时门禁、遗留JSX修复、用量与发行共存；Web子代理负责Web品牌、模型设置、编辑/flow/share/document UI与浏览器回归。负责人统一契约、文档、集成和目标环境部署验收。同一FileViewer或shared DTO同时只交给一个owner修改。

后续更新使用固定记录：`片ID｜日期｜commit｜状态变化｜UI/API/CLI入口｜数据处理｜机器结果｜目标witness｜剩余问题`。全部八组及各片验收、退役路径拒绝、目标部署通过后，才完成整个目标。

| 片 | 日期 / commit | 状态变化 | 验证与剩余事项 |
| --- | --- | --- | --- |
| A0 | 2026-10-04 / `65295026bc` | rebase及本地集成checkpoint通过；目标验收待完成 | 77冲突解决，main为直接父提交，完整self-host原分支保留；全目标build/types/guard通过；P1-R/P1-C/U1及远端witness仍待完成 |
| P1-R | 2026-10-04 / `a260da9ceb` | 本地修复完成，远端待验收 | 真实进程seam红→绿；3文件31tests与source/tests types通过；保留不可核实组，Linux boot ID兼容读取 |
| U1 | 2026-10-04 / `683e73afb0` | 本地验收通过 | Hub全套887 passed、2 skipped；source/tests types通过，生产源码未改 |
| P1-C | 2026-10-04 / `969beee516` | 本地修复与类型补验完成，远端待验收 | 两daemon实际factory红→绿，默认fetch真实HTTP边界32tests通过；unknown保留；daemon source/tests types通过 |
| B0/B1 桌面及指南 | 2026-10-04 / `3754e4a8a3` | 本地完成，web/daemon与远端仍待验收 | desktop495+1skip、packaged363、release172、发布契约15、pack66+launcher10 green；独立渠道身份、无官方默认更新/支持邮箱，source types与文档链接通过 |
| G0/G1 | 2026-10-04 / `5425450ca6` | 本地退役回归通过，远端待验收 | daemon统一72文件914 pass；真实JSON CLI共享410；新JSX targets拒绝、历史源码可读、Vue独立工作流与HTML保留，原生QuestionForm/评审不退役 |
| H0 | 2026-10-04 / `22401d3450` | 原生transport本地与实际镜像验收通过，远端待验收 | Hub880、daemon361、SDK47各自统一轮通过；冻结Linux arm64镜像12/12、Node24.21/UID1001；旧官方执行/遥测由H1/B1继续收口，模型与用量未提前宣告完成 |
| E0–E4 浏览器补片 | 2026-10-04 / `7717fb62a1` | flex缩放和焦点修复、本地浏览器闭环通过；远端与部分权限场景待验收 | 八向实际尺寸、50/100/200%、Shift、取消、普通style与Save/Undo/Redo/Reload/CLI摘要通过；5文件178pass、normalizer43pass及webtypes0；GitLab发布/撤权/并发待目标witness |
| B1 遥测与历史terminal报告 | 2026-10-04 / `f40a7713c0` | 官方默认网络/命令退役与本地报告保全已提交；远端待验收 | 统一11文件393、后续最终terminal三文件55、contracts8组96分别green；default首轮终止与SQLite重启零exec，source types/build及root guard通过；workspace最终类型检查待H1同步完成 |
| B0 Web入口 | 2026-10-04 / `4b670a6654` | 品牌与官方Cloud入口已提交，新模型UI与目标witness待完成 | 精确204路径；最终105文件2071 pass/1 existing skip，Web类型检查通过；已退役执行栈不再触发官方登录/model恢复，自有仓库与GitLab成员管理保留 |
| G3 插件退役 | 2026-10-04 / `102aa47715` | 历史可读、执行门禁与独立Vue/HTML回归通过；远端待验收 | 精确16路径；统一8文件86 pass，类型修正后定点5 pass；新/旧snapshot和内部pipeline不可绕过，官方投稿不创建子进程 |
| B1 遗留endpoint | 2026-10-04 / `f83f07007d` | 官方显式配置的delivery拒绝已提交，迁移说明UI待接入 | 精确11路径；统一6文件153 pass、contracts build通过；所有官方fetch/attempt零，运营者relay与consent保留；同期device合同导致全daemon检查失败，待补验 |
| D0/T1 capturer生命周期 | 2026-10-04 / `e4bf3d6cbd` | 浏览器异常资源/权限清理已提交，依赖鲜度与图谱继续实施 | 精确2路径；RED3/6→GREEN8/8，daemon源码types通过；launch/socket/attach/browser close失败不留scope，不宣告T0图发现完成 |
| B0 内容与作者指南 | 2026-10-04 / `80006f405d` | 作者合同与虚构示例本地收口，发行CLI及目标UI继续验收 | 精确135路径；14个实际CLI validate目录exit0（保留既存warning），7HTML资源/fragment与双生成字节一致；guard和plugin-runtime types通过 |
| H7 CLI共存与指南 | 2026-10-04 / `2743a22ec3`、`6f864550ab` | 公开安装与内部wire分工已提交；远端待验收 | 实际隔离force npm install保留既有od，designloom help0；packaged数据8/updater9各自green；Docker目录与同commit部署仍继续 |
| H1 设备会话 | 2026-10-04 / `645b01b310` | 正常终端登录、探测与撤销本地通过；远端待验收 | 精确17路径；6 suites40 tests、prompt/tool环境36及四组真实CLI help分别通过；source/tests types通过；opaque/0600/同源与失效撤销不泄露凭据 |
| H1 Web账户/模型 | 2026-10-04 / `c933f19d4f` | 模型picker与账户切换隔离本地通过；模型浏览器通过、远端待验收 | 精确45路径；14文件408 tests与webtypes0；旧A响应/PUT/Run不进入B，native无客户端secret；ReactDoctor4项既存warning保留 |
| A0 集成补验 | 2026-10-04 / 检查记录HEAD `2743a22ec3` | workspace类型补验通过，最新在建模块仍需各片冻结验证 | workspace typecheck0；guard直接context读取失败后走既有authority修正为0；GitHub main仍53231d40b7；远端旧daemon0.21.6与Hub capabilities501未升级 |
| H7 Docker内容目录 | 2026-10-04 / `31b3205fa9` | 生产模板目录与构建heap已提交；目标部署待验收 | 精确2路径、3 tests；实际Linux arm64镜像exit0、生产parser125条目/114父模板/747文件摘要一致、离线UID1001；保留OOM/网络失败记录，尚非amd64同commit部署 |
| H2账本/API/CLI | 2026-10-04 / `8efd657c8d`、`d83c32ae2d` | 个人/当前GitLab项目用量本地checkpoint通过；UI/远端待验收 | 精确12+3路径；模块6文件152与真实startServer另轮1文件3分别green，contracts/source/test types/guard0；SQLite reopen、重试/duplicate、撤权/rebind与故障partial，operator估计/advisory不伪装商业结算；新T/D及完整workspace另验 |
| E5单artboard/H1浏览器 | 2026-10-04 / `4a806dc531` | viewport与完整指针本地通过；个人编辑epoch见独立片，多页与远端待验收 | 精确32路径；11文件464来自两次命令，最终六文件124、浏览器2+2分别green；Web/E2E types0，ReactDoctor零error/七warning；实际SVG及Fit避让Inspector已审阅 |
| H7 exact-name发行身份 | 2026-10-04 / `54a1e82b11` | 渠道身份与开发品牌本地通过，远端待验收 | 精确8路径；release29、diagnostics7与build/types/help0；nightly独立app ID、invalid渠道拒绝，lock importer只增三行 |
| T0共享Flow合同 | 2026-10-04 / `8e4c79da7e` | 稳定状态tuple合同通过，服务/UI继续实施 | 精确3路径、16 tests和contracts build0；source/capture/layout分离，无scope token持久化；不宣告PNG图谱完成 |
| H7部署默认/共存 | 2026-10-04 / `f260d45f61` | 显式镜像与独立部署身份本地通过，live更新待验收 | 精确18路径；脚本25 pass/5skip，bash0及实际Compose旧身份注入仍解析fork项目；无upstream namespace默认，不prune旧镜像 |
| H7目标amd64 Hub包装 | 2026-10-04 / 源码 `cc5d2702dc` | 原生目标image/trial通过，正式服务未切换 | git archive/OCI revision一致，image a02cecd5b2，12/12不跳过；trial无GitLab，旧服务保持健康；后续权限/daemon与一致备份仍待验收 |
| E0个人source/Save身份 | 2026-10-04 / `27a148ef04` | 本地mounted与生产cold gate接缝通过，目标浏览器待验收 | 精确5路径；关联405、另轮cold23、types0及ReactDoctor零error；Save/Undo/Redo旧A await→B零POST、旧finally不清Bbusy，生产caller/gate适用边界明确 |
| H0/H2/D0严格authority与capture | 2026-10-04 / `fb8b921655` | 本地native HTTP与条件发布通过，Flow/目标待验收 | 精确20路径；六文件56项由29+5+22三轮组成，source/tests types与guard0；outage闭合、key前后复验、PNG/lock/doc并发guard及实际rename失败回滚；不夸大crash/外部OS事务 |
| H2用量页面 | 2026-10-04 / `1ee604ab8d` | 本地真实daemon浏览器通过，GitLab/目标待验收 | 精确31路径；最终65、Settings220分别记录、types0和浏览器1/1；reported0/unknown、budget25重载、current9/history3冻结，Doctor零error/13warning未suppress |
| H6m个人记忆模块 | 2026-10-04 / `eddd4e1e80` | 模块owner与sealed provider通过，生产接线/Web另片通过，目标待验收 | 精确13路径；115项与最后connector16项分别记录，contracts/source/tests types0；own filesystem/ring/SSE、late A、跨owner dedupe、实际child/brand固定归属；生产thin/Web证据见后续独立提交，不宣告目标验收完成 |
| H6m个人记忆Web | 2026-10-04 / `c3be4abf68` | verified identity与sealed选择本地通过，生产thin另片通过，目标待验收 | 精确37路径；325项、最终19项和23项各自记录，source/tests types0；Doctor实际exit1，唯一已核实cleanup误报及16 warning保留，无suppress；native default沿用chat账户CAS |
| H6m个人记忆生产接线 | 2026-10-04 / `fe48527edf` | actor/tool/Run与sealed child本地通过，目标待验收 | 同一原子7路径中两路径；五文件53项与最终actual一文件5项各自记录，source/tests/build/guard0；真正spawned child与受控provider，保留原失败，未冒称目标或生成LLM事实 |
| H7 Chromium生产捕获 | 2026-10-04 / `fe48527edf` | 实际生产capture与profile清理通过，目标amd64整镜像待验收 | 同一原子7路径中五路径；真实arm64 UID1001 PNG1280×960/35750bytes、三fresh核验；browser3/Compose9无skip/types/build0；carrier与bundle来源明确，初轮crashpad red保留 |
| H7执行容器共存 | 2026-10-04 / `8526703865` | full scope/immutable Id与当前attempt本地通过，目标待验收 | 精确6路径；五suite63、source/e2e types0，实际arm64 Docker两root exec/stop与SQLite reopen；当前test-types只报并行Flow4处，代理e2e1skip；原engine-error red保留 |
| T0/T1存储与history基础 | 2026-10-04 / `b4e3962120` | 静态发现/保留树/own-line基础本地通过，service与Flow整合继续 | 精确8路径；五文件24项/source build/test types/guard0；实际symlink及受控GitLab own-line，保留RED；未冒称实际HTTP/capture/live完成 |
| H7多用户/Hub Compose | 2026-10-04 / `3583bcdd32` | 明确项目身份与显式镜像实际config通过，部署待验收 | 精确8路径；multi9/Hub11各自无skip；image case明示未选择，早期credential-helper失败保留；兼容DNS/volume key，无服务或卷变更 |
| H7目标新Hub checkpoint | 2026-10-04 / 源码 `60e5842918` | native amd64 Hub镜像/12项trial通过，daemon构建仍待修复 | tracked archive 8a84813c、image1938ed8617、revision一致；daemon actual SDK dist缺失RED，不称同commit双服务；trial无GitLab，原服务健康/无切换 |
| T2 Flow Web基础 | 2026-10-04 / `6ccb7aa1ee` | 本地50截图单画布与状态跳转通过，原生/目标整合待验收 | 精确36路径；最终六文件50项/Web/E2E types0/Doctor零error十warning；最终浏览器一项含真实PNG与960×640状态iframe，Flow metadata/layout/sync为provider fixture；manual/observed/live继续 |
| T0/T1原生Flow runtime | 2026-10-04 / `244fe171a5` | 实际HTTP/CLI/PNG本地通过，动态依赖/分享/目标待验收 | 精确11路径；完整58与最后service15各自记录，build/test types/guard0；真实drawer PNG与restart，受控Hub/native-shaped HTTP fresh/Run actor/rawguard；257节点RED后typed256上限 |
| H7冷启动Hub SDK闭包 | 2026-10-04 / `83c2d63c1c` | 冷source bootstrap/cache/carrier本地通过，native目标重建待验收 | 精确8路径；pack24/postinstall18无skip/types/guard0，真实无workspace dist消费者；旧mac JSX oracle另片处理，不冒称pack full suite全绿 |
| T3 manual/live Web | 2026-10-04 / `d6a7e3ab03` | 真正native API/50 PNG与单页live本地通过，目标/动态待验收 | 精确15路径；七文件45项/types/guard/Doctor零error四warning；最终浏览器一项无Flow mock，GUI edge/CAS/force/单页capture；Loading shell先前RED原因未明，证据保留 |
| H1 Codex交互登录 | 2026-10-04 / `c8d8da9197` | 登录配置与旧诊断修复本地通过，实际目标症状待验收 | 精确12路径；daemon68/Web39/Compose9各自无skip/types/guard0；真实Hub/child A+B，合成OAuth非真实交换；目标原开关已on，不自动采用runtime文件 |
| S0批准分享后端 | 2026-10-04 / `1d0558d0f7` | 批准manifest/匿名字节边界本地通过，Web/fresh GitLab/目标待验收 | 精确八路径；132与CLI25各自通过/build/test types/guard0；默认不含私有同项目页，旧链接保持；S1/S2/S3继续实施 |
| JSX打包旧oracle | 2026-10-04 / `2ba7e99863` | React产品preview退休与Vue隔离回归通过 | 精确测试一条路径；15项无skip/pack test types0；实际split chunk和独立runtime，不称全部打包验收 |
| T3 observed导航与tab hydration | 2026-10-04 / `bd359a325c` | 原生浏览器tuple与加载竞态通过，E6/目标继续 | 精确16路径；118与route18分别通过/types/guard0；真正浏览器一项无Flow替换，query-only实际命名状态/viewport；Doctor scope零error六warning |
| S3出版authority | 2026-10-04 / `f531aba073` | 原主体/fresh政策/提交前检查通过，稳定指针与provenance待实现 | 精确五路径；最终119与较早168分别记录/types/build/guard0；native HTTP六项、保留RED；missing-row跨项目DELETE缺口待补 |
| H6持久Run owner gate | 2026-10-04 / `6842b85b59` | 真正落盘hydrate启动归属通过，cancel/resume另片 | 精确两路径；两套22项/types/guard0，轮换key不落盘，本地模式兼容 |
| H6 routine选择模块 | 2026-10-04 / `c32edb68bb` | fresh owner选择与routine目的通过，生产handler待接 | 精确两路径；15项/types/guard0，native HTTP、sealed profile revision与missing secret失败关闭 |
| H6个人自动化产物 | 2026-10-04 / `8ccdc78d56` | 私有owner scope与晚响应通过，生产接线/事务撤销另片 | 精确四路径；六套54项/types/guard0，trusted tool principal不等同完整OD_TOOL_TOKEN，保留内部多await限制 |
| H7 runtime ownership构建修复 | 2026-10-04 / `79071b8bb0` | Compose通过，native镜像重建/实际权限待验收 | 精确Dockerfile一条路径；九项无skip，前次磁盘保护取消及SDK真实冷build证据保留 |
| H6 routine生产handler | 2026-10-04 / `aa60e4876b` | 真实native HTTP/child owner选择与purpose通过，timer/目标待验收 | 精确两路径；五套62项无skip/build/test types/guard0；A/B succeeded、revision race无reveal/child，RED保留 |
| H6个人automation生产接线 | 2026-10-04 / `7b164c59bb` | 既有owner directory接线通过，OD_TOOL_TOKEN/目标待验收 | 精确server一条路径；三套20项无skip/build/test types/guard0，复用memory scope |
| B1 BYOK provider公开名称 | 2026-10-04 / `7613662fdf` | canonical名称回归通过 | 精确两路径；27项无skip/types/guard0，内部wire/env保持兼容 |

## 2026-10-05 收口与当前优先项

E6补片 `9a35b2c8d1`（精确12路径）已提交：层树和单击选择共用作者DOM的父级快照，保留隐藏元素，跳过运行时标注；Layers支持键盘和父级选择。切换目标前收束文字/样式编辑，await后复验原账户、项目、编辑权限与当前目标。首次进入没有已保存视图时，Fit使用实测Layers和Inspector占用区域；已保存的账户级画布视图仍可重载。最终六个Web文件149项无skip通过，Web/contracts源码与测试、E2E types、build、guard及diff检查退出0。真实浏览器一项通过、retries为0（74.04秒suite、23.3秒test），未替换Flow/files/tabs/edit路由；实际父级选择、文字和font-size52保存、state-1的960×640重载与账户级视图恢复均有证据。最终PNG已复核整板可见，Doctor零error、一个继承的HtmlViewer复杂度warning。早期父级缺失和点击快照的RED、磁盘耗尽导致的未执行浏览器记录保留。持久隐藏/锁定、HTTP/CLI编辑工具、E7/E8及目标用户验收仍待完成。

S3持久指针 `09b636fb46`（精确两路径）与生产路由 `36e4888579`（精确八路径）已提交：沿既有SQLite/IAM scope记录稳定handle、不可变snapshot、generation及可信来源；必须先reserve，完整构建及fresh原主体授权通过后，才原子提交publication与当前指针。旧generation、复制失败或撤权不覆盖旧版；撤销对已知版本留下tombstone。匿名和评审读取一次捕获物理版本；稳定raw/doc/resource通过307固定到该版本并保留query，评审iframe固定同一物理snapshot。历史版本可读，评论仅当前版；GET/POST/PATCH带snapshot前提，旧shell不能在新版本上悄悄写评论。最终本地五suite164项，以及真实Hub/device/cookie/requester clone与SQLite重启的原生十项均无skip通过；source/test types、build、guard及diff检查退出0。原先链接变化、pending返回200和旧版本评论成功的RED保留。总览导航shell、Flow/doc bundle、自动重新发布策略UI及目标视觉/权限验收仍待完成。

目标构建 `1616e89815` 的tracked archive摘要为 `1eeae54f4796f2a2bf9b1c86e9e0bc101d7cd46135b7011e7e157a52128f9c81`。原生amd64日志实际完成安装、SDK bootstrap、daemon/Next构建及production deploy；独占BuildKit缓存也存在完整Chromium层。SSH RPC随后报Broken pipe，原wrapper/process已不存在、builder实际idle，没有镜像或终态build结果；这些日志不能当作export/load成功。构建改为先将镜像导出到本地，再核验config、全部layer digest及源码字节，最后装载目标；导出/装载helper的受控验证已完成，原生闭环仍待完成。daemon/Hub必须来自同一最终tracked commit，禁止把局部源码挂载当作完整生产镜像。目标2GiB磁盘保护继续保留；仅回收本任务确认idle的builder缓存。为恢复本地空间，已逐字节核对并删除两个更早的自有源码展开树及tar，保留提交、摘要、日志与当前source，不清理用户缓存或运行数据。

后续 `85b3d44eb4` tracked archive摘要为 `7632a9497d56f80bb34c0421684f5f0267e5b2787720b7ee125b0d7c04efd8cc`，14154个tracked路径的源码字节核验通过。此次export实际537.23秒后失败，build退出-2；安装、SDK bootstrap和Next编译完成，Next类型检查随后取消。旧helper把SSH测量失败与低磁盘合并处理，未保留实际df样本，因此不能反推本次真正触及磁盘下限。新的观测helper分别记录实际目标/本地字节、SSH失败、超时与解析失败；保留原2GiB/1GiB下限及启动6GiB/4GiB要求，最多三次短观测失败后按unknown取消。14个观测fixture和6个child退出/race fixture分别实际退出0，不替代真实构建。fresh原服务全配置、image与running一致、builder history/top确认idle后，仅stop/bootstrap同一个自有builder，实际释放2.973GB取消构建的mutable snapshot，目标可用字节从4,207,849,472回到7,180,431,360；未prune、删镜像或触碰运行数据。最后同commit双镜像、实际装载和目标流程仍待执行。

一致性备份v2 helper（最终脚本摘要 `7fd972640005`）在目标Linux隔离fixture退出0：真实文件/SQLite与受控Docker命令覆盖15个记录阶段，包括WAL归一化、metadata/symlink、保持原服务静止、两树先完整staging再交换、复制失败恢复、SIGKILL后恢复、第二服务启动失败后的独立重试，以及持久ENOSPC时仍尝试启动全部原服务。整个事务持有同一root-owned pair lock；恢复保留交换后的数据供追查，重试不覆盖先启动服务的新写入。immutable读取只用于已归一化的验证副本，live备份读取仍包含已提交WAL。另一次真正Docker的自有internal网络DNS试验退出0：旧别名从旧容器切到新容器后又回到旧容器，原服务的ID、镜像、配置摘要和running前后相同；试验不挂载原数据、不暴露端口，声明的image volume用试验tmpfs覆盖。原daemon具有额外CA信任配置，Python默认TLS失败不能推断daemon信任失效。这些证据均不替代实际在线一致备份、服务切换或用户流程；实际旧服务尚未切换。

部署manager的最后受控八场景退出0；随后在目标真正Unix Docker API 1.52试验中，两角色各64个HostConfig字段与必要runtime Config匹配，私有UID1001、readonly/no-new-privileges、tmpfs及多网络配置实际验证，原服务不变且自有试验资源已清理。第一次实际试验因OomKillDisable:null被Engine规范化为false失败；仅在新容器payload显式写相同的OOM-killer-enabled默认值后重跑通过，原配置及显式true保持原样。试验carrier为旧完整Hub镜像，daemon角色使用numeric UID，不能证明最终新daemon镜像的用户名兼容、实际数据备份或停服切换；正式manifest尚未具备完整产品acceptance证据。

最新用户反馈将“关联远程仓库”实际显示为“移动到团队”，并以“仅自己 · 直接发布”作为位置，缺少可理解的仓库目标。该入口现已明确为新建GitLab仓库语义，显示个人/Group目的空间、完整路径、权限说明、进度与错误；不能把新建仓库描述成关联任意已有仓库。GitLab IAM、历史、每用户clone与发布评审数据模型继续沿既有合同。

目的空间修复 `7cf36a1423`（精确12路径）已提交：真正native Hub、device登录、daemon与外部GitLab smart-HTTP fixture先复现connect READY只更新metadata而不迁SQLite绑定，以及create Group/personal保留请求来源绑定的三个错误。目的空间现在从原主体的fresh目录解析，个人源项目不再被独立的CAS“移动到团队”规则误拒绝。READY前再次验证密封actor的来源及目的权限；项目metadata、持久绑定和scaffold READY同处SQLite事务。最后一项写入失败时三者回滚，真实数据库关闭、重开后HTTP重试通过；不同空间及同空间换工作目录时，旧SSE不再收到新归属的READY，watcher随响应结束卸载。最终原生12项、connect回归18项、scaffold/routes回归22项分别通过（七个不同文件共52项），官方daemon源码/测试types、build、guard及diff检查均退出0，冻结与提交字节逐项核验。远程bootstrap push仍是外部操作，不能由SQLite撤销。旧pending输入若缺少新权限快照会拒绝恢复，既有错误READY绑定尚未自动迁移；未读取或修改目标运行数据。

Web局部回归与types已有通过证据；包含App的较广六suite一轮123项中115通过、8失败，完整27个所属生产文件的HEAD只读baseline映射复跑仍是同八个旧App执行路由失败，因此不能声称全部Web通过。这些旧测试已随执行栈硬切删除。真实仓库浏览器189.85秒与201.95秒两轮均退出1、前两个native用例通过，第三分别在仓库入口出现前因菜单定位竞速、active/inactive iframe选择器不精确失败，未发connect。随后223.18秒一轮退出1、个人创建通过，Group用例在独立旧授权页面的登录driver失败，现有项目connect则真实收到202并推进至create_repo，但界面仍显示verify_access：pending status接口只返scaffold，前端却先要求projectId并读取尚不存在的gitlab metadata。该产品缺陷随后以scaffold-only setup DTO及独立读取路径修复；没有提前写入GitLab metadata或弱化进度断言。桌面表单超出弹窗内边界的宽度也已修正，最终桌面及430像素窄屏实际PNG见下述同轮验证。此前stale登录按钮导致480秒超时、磁盘压力导致退出130的记录保留，不能作为产品登录失败或通过的证据。该轮验证时，刷新或新页面恢复pending/failed关联状态尚未交付；后续独立补片见下文。

pending status修复 `4ff28b3f59`（精确4路径）已提交：原空间授权的scaffold-only响应现在返回 `{projectId, scaffold}`，独立setup union明确READY前没有gitlab metadata。两原生HTTP用例验证外部create请求挂起时三秒内读到create_repo、目的空间仍403，以及失败保留原绑定、READY后原空间403/目的空间可读；纯Express阶梯确认verify/create/failed读取不进入clone、scope或statusExtras。纠正fixture的安全projection误断言后，三项缺projectId的因果RED均真实重现，随后三项通过；另三文件14项状态/CLI回归、官方daemon类型检查、build和guard通过。原目的空间修复的其余11文件及新联合15文件已逐字节核对；未把早期fixture失败算作生产回归。

Web专用setup读取路径的五文件48项及源码/测试types通过。随后单例浏览器63.97秒退出1，已经验证中文目标路径、桌面/窄屏按钮、create_repo进度、目的READY、原空间403及目标身份的history请求；远程当前文件正确，最后祖先断言误读不存在的 `versions.id`，得到两个undefined。实际合同使用 `versionId`；只读核对本地与远程四个提交父链完全一致，两个保存提交的远程祖先检查均退出0，SQLite的existing来源、priorHead、bootstrapSha及connectedFrom相符，因此无需修改生产历史链。测试随后改用真实 `ProjectHistoryResponse` 及40位版本标识校验，再完成下述原三完整用例重跑。原63.97秒失败及首次SQLite读锁失败仍保留，不作为全浏览器通过证据。

最终原三浏览器用例同轮181.67秒退出0、全部通过（workers=1、retries=0、原480秒预算）：Group及个人创建、独立旧权限用户4502的重新授权提示、个人源项目连接Group并保留两个Git保存版本。精确原生主体4501/4502、真实Hub/daemon OAuth及工作目录授权均被验证，外部GitLab为fixture，产品API不拦截。当前文件、两个远程祖先、main/个人工作线同head、main只初始化推送一次、READY前目的403/后来源403及目标history请求头均有实际证据。中文桌面及430像素窄屏PNG已审阅，桌面字段位于弹窗内边界且按钮可点击。34个Web/E2E文件与联合15个后台文件运行前后字节稳定。此前150.32秒一轮两个通过、首项因新增诊断在导航时碰到Execution context退役而失败；只让该明确退役情况作为原轮询的未就绪重试，未扩大登录预算、放宽UI条件或省略精确身份校验。原失败记录持续保留。

Web/E2E最终 `a035998d7f`（精确34路径：28生产Web、3Web测试、3E2E）已提交，冻结的34文件、七份最终gate、16个浏览器artifact及提交字节逐项核验。组件五文件48项、官方Web源码/测试types、E2E types、guard、diff及上述原三浏览器均退出0。ReactDoctor扫描26个变更tracked文件、退出0且报告issues为空；两个新增生产模块由源码审阅、组件及原生浏览器覆盖，不声称这次Doctor已扫描未跟踪文件。当时尚缺刷新后恢复pending/failed；该缺口已由下述独立补片覆盖。现有远程仓库选择、旧CAS云版本迁移及八项既有App失败仍未完成；全Web和完整目标未标记green。

刷新恢复补片 `bebac4c468`（精确11路径）已提交。当前账号读取 daemon 的 pending hint 后，先获取来源与目标空间的最新成员关系，再沿来源权限读取真实 setup DTO；hint本身不授予权限、不补造仓库路径或READY。账号切换、路由卸载及过期权限结果均丢弃。失败重试发送空body，由后台使用保存的原始namespace和slug。真实native Hub四用例同轮326.28秒、workers1/retries0全部通过：包含原三创建/历史用例、创建中真正刷新、失败后冷页面刷新和真实重试202，验证来源/目标权限交接、文件与Git历史保留。组件六suite59项、官方Web源码/测试types、E2E types、guard及diff退出0；ReactDoctor的改动与新增文件扫描退出0，独立新hook扫描退出0。guarded-after-await警告经主体代次、退休检查及账号切换/卸载测试审阅，未压制规则；整文件扫描的23项既有App错误保留，不作为全Web通过。四个运行namespace已结束，浏览器前后897个参与后端文件的字节一致。这一补片不包含在已导出的 `95e52dd482` 镜像中。

已只回收确认结束且无打开句柄的本任务Next生成缓存，保留日志、PNG、运行数据与失败记录；另在完整源码校验、进程及句柄检查后移除已失败85b导出的生成源码目录和tar，保留全部JSON、校验和、导出及恢复证据。daemon导出、独立镜像加载及Hub导出的执行闭包绑定builder完整容器ID，并通过资源观测、身份与终止夹具。后续只在该builder闲置且缓存均为私有可回收时执行本任务缓存回收，原服务、镜像与配置保持一致。

完整生产镜像使用同一个 tracked-only `95e52dd482c65b53c33286956fc93b3b2524f18f` 源码切片，源码archive摘要为 `14734c8802dd612a02e023b54d19163b4c045ffe09e5e5b5a59f3bcb58b35e98`。daemon实际导出退出0，包含生产安装、SDK bootstrap、Next构建、Chromium和字体，镜像 `sha256:a26fbd353de6c6d38d5c633a5a23b57a79e2a92f76d8b6d2771baf489c7acdfa`；Hub实际导出退出0，镜像 `sha256:3bd8141511eb3b7ae275156cc27727e5f96a953b2f4cfb1efe85f5743be67553`。两者均为linux/amd64，revision及层摘要验证通过，无源码挂载；独立loader默认dry通过，随后两镜像均实际加载成功。Hub镜像的独立UID1001探测及清理通过；原服务ID、镜像、配置和运行状态保持一致。镜像加载不等于完整验收或目标服务切换。

同95e52完整daemon/Hub的Codex原生HTTP验收实际退出0：原生Hub两主体、用户settings选择Local CLI、加密存储与按用户materialization、0600/UID1001登录文件、B的LOGIN_MISSING隔离、A原生Codex ChatGPT登录状态及无需API key的执行入口均通过。交互登录的start/query/cancel与跨主体404通过；生成请求因隔离网络及合成凭据预期超时。该验收只使用新空私有数据，不等于真实OAuth完成、模型生成或既有用户UI已通过。

随后原生CPU/PNG验收实际退出1：health0.23.1、Node24、UID1001、runtime无下载flags与Flow发现通过，但保留的ONNX CPU库加载报ERR_DLOPEN_FAILED，Alpine缺少`ld-linux-x86-64.so.2`。私有截图fixture的named-state声明也需修正，尚未产生通过的PNG；旧oracle失败和实际runtime失败均保留。清理通过且原服务保持运行，未执行一致备份、停机或切换。运行时补片与仓库刷新恢复及S1将一起进入新的固定源码切片，完整重建、加载并重新验收后部署，不继承95e52通过记录为新镜像证明。

运行时补片 `48b0b54d91`（精确3路径）已提交：构建与运行阶段统一Node24 Trixie slim，拒绝不同base引用，SQLite等native模块在同glibc环境编译；CPU依赖安装脚本保留，仅跳过额外CUDA与Electron下载。既有UID/GID1001、`/sbin/tini`入口及多用户Chromium路径保持，明确安装Liberation与Noto CJK字体。最终部署契约11项通过、1项Docker Compose检查明确跳过，类型检查与diff通过；guard在后续仅字体包名/说明改变前通过，未将其声明为字体实机验证。CPU加载旧镜像实际RED保留。新的完整镜像仍须实际CPU Identity推理、SQLite关闭重开、中文PNG及原生HTTP/重启验收。

后续固定切片 `6e2b535f6994` 包含运行时补片、仓库刷新恢复与S1。daemon与Hub完整导出及独立加载均实际退出0，source archive为 `2a7e655c70126cd792fb50fd15c43d8310ed020bac77dccd40c83ca68a491572`；原服务仍运行且ID、镜像和配置未变。旧95镜像的两个无引用缓存已精确回收，完整归档和真实RED记录保留。新镜像实际CPU Identity float32推理输出 `[1.25,-2.5]`，session release通过；SQLite写入、关闭、只读重开与quick_check通过。Flow发现的三个状态/视口节点有效，但首次截图HTTP400，尚无PNG，所以该切片仍不可部署。

相同新镜像的隔离Chromium因果探针已确认：生产参数启动实际退出1并报告“No usable sandbox!”；显式追加原先预期的三个容器参数后，真实CDP能读取about:blank。Debian启动器未消费既有CHROMIUM_USER_FLAGS，多用户Docker载体现通过启动器配置目录补齐，并保留既有Debian参数；不改通用桌面浏览器或部署容器策略。新增实际POSIX shell测试覆盖默认、自定义、空、未设置和含命令替换字面量的环境值，旧Dockerfile因果RED保留；最终部署契约12项通过、1项Docker Compose检查明确跳过，guard与全工作区typecheck实际退出0。这些检查不代表并行R3代码已完成冻结或新镜像截图通过。修复后重新固定源码并完成真实PNG、Codex和七项原生HTTP验收，再执行一致备份与可回滚切换。只读存量数据见证已通过24项离线验证，实际部署后比较仍未执行。

2026-10-05重新核对GitHub main仍为 `53231d40b778d88eba23f35547bf99485d3ae9fc`。全部A/B/G/H/E/T/S/D未完成项持续保留。


### R3a：关联已有仓库与限流恢复的本地交付

项目菜单提供“关联已有 GitLab 仓库”：选择个人空间或已关联 Group、搜索仓库，先检查本地和远端的文件与版本，再确认关联。当前范围为兼容 main 发布设置且没有文件冲突的非空仓库；空仓库、自定义流水线和不兼容设置明确拒绝。关联提交以本地旧 head 为第一 parent、远端 main 为第二 parent，双方 Git 历史可达；写入新建的个人工作线，远端 main、原工作线和仓库设置保持。测试阶段不承接既有云 CAS/共享项目：此类项目直接返回 `GITLAB_CONNECT_HISTORY_INVALID`，必须从全新 managed project 开始。

后台机器验收覆盖写入前的权限复验、仓库归属的并发抢占、个人线首次创建的 expected-absence 约束、dirty dotfile/执行位拒绝，以及旧 CAS 16 版本读取保全。API/CLI/UI沿用同一绑定、每用户 clone 和发布评审模型，不增加数据根、权限表或通用强推入口。限流错误保留合法等待秒数；History 提供人工刷新，Publish 提供明确重试。Publish 重试只重新预检并保留标题/说明，必须再次确认才提交；账号、工作空间和项目切换后拒绝迟到结果。

最终单次真实浏览器用例 124.67 秒退出 0（原 480 秒、workers=1、retries=0）。真实 Hub/daemon 与主体 4501/4502，外部 GitLab 为 fixture，产品 API 无拦截。已验证冲突后的实际重命名、检查/确认、失败后的冷恢复与新版本再确认、READY 前后源/目的权限、双方 Git 历史与文件、旧工作线和 main 保全。History 实际 429 后等待 2 秒人工刷新得到 200；Publish 首次预检 200，首次提交实际 429 后等待 1 秒，点击界面重试仅得到预检 200、观察到发布 POST 为 0，再次显式确认后提交 200/in_review，远端只有一条 opened review。该用例没有第二用户批准或合并，没有实际用户 OAuth 或模型生成，也不是目标环境部署。

关联提交 `80d1efff4a7c` 的后台 24 路径与 Web/E2E 28 路径分别冻结，运行前后 2186 个生产输入及 Web 28 字节稳定。针对 Publish/History 的 34 个组件、相关后台与原生边界测试、Web/E2E 类型、guard 和 Doctor 通过；全工作区 typecheck 89.57 秒退出 0。先前的真实 RED 和未记录 HTTP status 的第五轮限流证据保留。当时文档续期的独立测试有 3 个候选缺口 RED，未纳入 R3a 提交；后续修复与验收见 D1a。测试环境仍运行旧服务，R3a 需要后续完整源码切片重建和部署。

### 完整镜像与文档的下一验收边界

固定 4bc7a48342a8 切片的 daemon/Hub 完整镜像已导出并加载；实际 CPU Identity 推理、SQLite 写入/关闭重开、中文 PNG、重启后画布布局及 Codex 合成账户 43 项原生 HTTP 检查通过。早期完整业务验收曾遇到文档响应 200 后被取消、尚未请求外部 CSS/JS 的失败，原因未证明。后续单次验收实际通过命名状态发现、Flow 的三张 PNG、布局保存及权限控制，随后在仓库关联的复合响应断言失败；当轮未保存原始响应，不能断言是可选 workspaceId 缺失。已修正本地验收合同，改用必需的空间项目摘要检查归属，并保留旧失败记录。未再次运行旧切片；下一轮须重新固定包含 R3a、D1a、团队权限修复及分享审核的版本。未执行目标服务的一致备份、停机或切换。

文档 Live 的普通文件更新已由既有 transport identity 刷新链覆盖，撤回原缺口推断。独立文档 preview scope 未随正式 scope 续期/丢失重取，在真实 FileViewer 与生产桥的组件模拟中有 3 个因果 RED，控制与既有续期案例通过；没有自然等待一小时的原生过期验收。D1a 随后复用正式续期链，保留作者 base 与现有身份/权限合同，Frozen 继续仅显式 sync，验收边界如下。


### D1a：文档正式预览续期与选择性快照同步

提交 `5b05fdfaa27d`（精确 4 路径）将文档嵌入原型接入正式预览的获取、续期与授权丢失重取流程。成功续期沿用同一地址，丢失重取后更新嵌入地址；保留作者 base、身份/权限边界、命名状态及引用视口。Frozen 保留已保存 PNG，只有显式同步才更新。普通文件变化的 Live 更新原已由 transport identity 链覆盖，本片没有新增轮询或更改该机制。

同一份组件测试保留原 3 个因果 RED 和 1 个控制通过；修复后 4 个通过，另有 5 个正式预览控制和 11 个权限控制通过。Web source/test 类型、最终 E2E 类型、guard、diff 检查通过；Doctor 新增问题为 0，既有 276 个 baseline 诊断保留。续期与重取的时间边界来自组件受控 timer，没有缩短产品 TTL 或自然等待一小时。

最终本地真实 Hub/daemon/Chromium 单例在原 480 秒、workers=1、retries=0 下以 104.81 秒退出 0。精确主体 4501 在原 30 秒登录期限内通过 API 与可见账户检查，外部 GitLab/OAuth 为 fixture，产品 API 未拦截。实际观察两个嵌入原型与文档共用正式 scope，命名状态与内部视口为 960×640；HTML/CSS 修改后 Live 刷新，文档、PNG 和 lock 不自动改变。界面只同步一个勾选引用，另一张 PNG/lock 字节保持，重载后仍可读取保存结果。精确 4 路径与运行的 2186 个输入前后稳定；集成负责人实际查看 5 张 UI 截图及 3 张原始 PNG。曾疑似缺字的选中快照，其抽屉内部 629000 个 RGB 像素与原快照完全相同，该推断已撤回；不据此宣称全部命名状态或文字均已自动验证。

第一轮因登录观察器读取尚未存在的 body 退出 1，未进入文档步骤。原始失败保留；驱动仅在同一页、原登录期限内把缺 documentElement/body 视为未就绪，没有扩大异常捕获或成功条件。第二轮官方 tools-dev 状态为 not-running，namespace 无存活进程，记录的 Hub/web 端口无 listener；daemon 端口未独立记录。未验收自然一小时过期、目标部署、完整文档生成/状态图联动、导出或分享。

独立原生预览诊断使用固定 4bc7a48342a8 完整 daemon 镜像，在新的单用户私有容器比较 loopback/自有 Docker hostname 的顶层及真实 URL iframe。四种路径的 HTML/CSS/JS、命名状态和 PNG 780×1688 均通过，安全清理与原服务配置保留通过；只保存实际 PNG 字节摘要和尺寸，没有保留原图。该诊断的容器与 CDP 观测方式不同于此前多用户完整验收，不能证明其旧失败原因或替代七项业务门禁，也未覆盖 R3a/D1a 新提交。后续自有浏览器容器提高进程上限的验收仍保留实际失败，不据此推定旧导航中断原因；目标服务仍未切换。

### 团队项目：请求者权限、目录与创建者保留

提交 `f12b30f66b94`（精确 8 路径）修复个人项目移动到团队时的原生 Hub 请求者授权，以及团队目录的读取、发布和成员查找。授权在请求的首个异步步骤前捕获，并在命令等待与缓存读取前后确认会话仍有效；多用户目录使用已验证的请求者，不使用机器身份替代。创建者只在空间、团队、资源绑定完全一致且与远端所有者一致时保留，其他成员的编辑或管理权限不会变成创建者权限。

真实成员浏览目录曾清除本地创建者，导致原创建者无法取消共享。有限路由测试用旧源码复现创建者清除和 403，并验证外来项目与过期创建者声明仍被拒绝。原完整 HTTP 第三轮只记录取消共享 403，未保存错误码；有限测试的错误码不作为旧完整响应的追溯证据。

第四轮沿用原 60 秒、retries=0 的真实 Native Hub、daemon、SQLite 与文件树用例，15.15 秒退出 0：保存 16 个各不相同的 HTML 版本，移动成功，Hub 目录及发布头可读，另一位成员能发现项目，创建者取消共享成功。项目在移动、取消共享及 daemon 重启后仍保留全部 16 个版本与内容；重启后仍归创建者个人空间，另一位成员读取返回 403。没有用直接写数据库或替代产品适配器制造通过结果。

源码与测试类型、guard、既有缓存及补偿回归、精确提交范围和凭据扫描通过。原始失败与后续因果测试保留。此验收没有重启 Hub、迁移旧云历史到 GitLab或切换测试服务器；逐次发送前的资源传输会话检查与临时资源清理由下述 C2 补片完成。


### 旧批准快照分享已退役（2026-10-16）

本节原有的作者批准 manifest、公开快照、稳定 capability 链接与撤销记录属于已删除实现，其历史本地验收不再代表当前产品合同。测试阶段不保留兼容数据：相关存储、路由、CLI、UI 与测试已移除，旧 URL 固定 `404`。当前匿名分享只执行第 7 节的 GitLab visibility fresh 校验。


### C2：资源传输在发送前复验会话

提交 `b32163388f4d`（精确 3 路径）在每次带身份的 JSON、下载和上传请求实际发送前复验捕获的授权。检查失败或取消时保留原始错误与取消原因，不发送后续 manifest、blob、上传或发布请求；已经发送的请求无法撤回。下载失败清理本次临时目录，上传结束销毁本次打开的文件流。既有不带会话检查器的调用和设备登录接口继续兼容。

客户端 21 项、原生请求者权限 7 项及设备登录 1 项均通过，源码/测试类型、构建、guard、差异及精确范围凭据扫描通过。旧实现发送后续请求的因果失败保留；最终 617 个测试输入逐字节核对一致。此片没有重跑浏览器、完整 CAS 流程或目标部署，下一步与 S2a 一起进入新的 amd64 完整版本验收。

### D1b：从文档引用打开当前原型状态

提交 `1709dbd0888c`（精确 29 路径）为作者当前文档的 Live 与 Frozen 引用增加“打开当前原型”。宿主从当前正文解析引用，复验预览身份、主体、空间和文档，再读取一次当前 Flow，打开准确的文件、命名状态与视口；保留文档标签及原有工作区持久化。引用失效或权限不足会显示错误。等待期间切换账号、文档、历史版本或工作线会取消跳转；手工编辑仍须经过既有保存或放弃流程。Frozen 图片继续通过显式同步更新。

Contracts 22 项、Web 83 项定点测试通过，最后的历史工作线修正又通过原 Workspace 18 项；这些重叠轮次分别记录。源码与测试类型、contracts 构建、guard、差异及 29 路径凭据扫描通过。Doctor 首轮保留 269 个既有诊断，本片新增的渲染期间历史引用赋值改为提交阶段更新，并复验等待期间的真实工作线切换。旧源码的生产桥点击因果失败与首轮属性匹配失败保留。本片已完成本地组件与桥验证，真实作者界面浏览器验收和测试服务器部署继续推进；分享状态图属于后续 S2f。

### 旧分享总览状态投影已退役（2026-10-16）

已保存文档状态不再复制到匿名快照 manifest。匿名读取直接来自当前 GitLab-public 仓库；仓库失去 public visibility 或 namespace 绑定不匹配时立即不可读。此前针对旧 manifest 版本、快照图片和撤销状态的验收仅是历史记录，不构成兼容承诺。

### D1b 浏览器会话清理补片

提交 `23abe80c3756`（精确 2 路径）修复截图结束时浏览器子进程尚在写入、会话目录已开始删除的问题。POSIX 浏览器使用独立进程组，关闭时等待组终止和子进程关闭后再删除目录；并发关闭共用同一次清理。进程仍存活或目录删除失败会保留失败与会话，调用方不会收到虚假的清理成功。

旧实现的真实子进程测试确认删除时 writer 仍存活，修复后的快照服务与生命周期首轮 31 项通过，最终生命周期 11 项独立通过；重叠轮次不合并计数。官方源码/测试类型、构建、guard、差异、精确范围凭据扫描和提交字节核验通过。D1b 两轮浏览器失败仍保留：首次测试过早读取 iframe 地址，第二次在初始截图遇到目录清理失败，均未完成全部导航断言。后续原时限、单 worker、零重试的真实浏览器验收继续推进，尚未部署服务器。

### 2026-10-08：功能验收进展

E6 持久隐藏/锁定补片本地验收通过，仍在工作区、尚未提交或部署。最终七文件 167 项回归通过；真实浏览器沿原 120 秒时限、单 worker、零重试完成一项验收（test 42.292 秒、suite 99.22359 秒）。隐藏、撤销、重做与重载一致；显示后恢复原有 display priority 与其他样式。锁定父层阻止子元素的选择、文字、拖动和缩放，普通原型跳转仍可用；重载后锁定保留，解除后恢复编辑。root 已逐字节核对最终源文件、49 个证据引用与 16 项浏览器产物，并查看截图。首轮真实失败与命名状态 URL 刷新缺口的因果回归保留，不能用本地结果替代 GitLab 或测试服务器验收。

D1b 第三轮真实浏览器暴露测试把原型 raw 地址误认作文档 preview 地址，修正为实际传输后，第四轮仍失败：文档引用进入准确状态并返回文档成功，但第二次进入后重载退回 Design Files。第四轮沿原 480 秒时限、单 worker、零重试运行，实际退出 1、116.147 秒，69 项源码输入前后一致；root 已阅读日志并查看失败截图。当前调查发现恢复期间的空标签状态覆盖了持久标签，修复与原场景复验进行中。该导航功能的完整浏览器验收尚未完成。

完整项目三模式分享、业务文档生成入口与不可变 Flow 发布底座已在工作区实现。下文保留逐轮失败与后续修复；第六轮完成作者全量批准、截图同步及匿名三模式、历史和撤销验收。业务文档生成的提交成功仅表示任务已接受，实际生成完成须从当前文件确认；真实 agent 生成与真实流程图嵌入仍单独验证。非阻塞的镜像与部署环境问题按用户要求暂缓，目标现用服务未切换。

分享首轮原生浏览器实际退出 1（约 2.9 分钟，原 480 秒时限、单 worker、零重试）：真实登录、文件读取、文档截图及独立四个原型状态 tuple 已验证，点击完整项目分享后确认弹窗消失，界面转到业务文档。root 已阅读日志与点击 trace，并查看失败截图。正在修复父界面自动打开覆盖当前操作的接缝；已移除状态的历史 capture 与当前节点也须明确区分后才能完成完整分享验收。原项目 main 于 2026-10-08 再次只读核查仍为 `53231d40b778`，已是当前 HEAD 的祖先；本次未改分支或推送远端。

分享第二轮实际退出 1（122.809 秒）：作者确认、完整选集、截图同步、重新审阅和首版发布成功，随后 PNG 尺寸断言把 CSS 视口误当作物理图片尺寸。产品截图原本使用 DPR 2，测试现按此校验图片尺寸，仍独立验证命名状态与实际 960×640 CSS 视口，未修改产品 DPR。第三轮实际退出 1（79.907 秒）：文档、交互、Flow 三模式切换、pan/zoom/Fit、精确状态、前进后退、430px 窄屏、同 handle 第二版及历史 PNG 字节均通过；后续状态移除后的同步失败。trace 确认全局 fetch 包装丢失 JSON 及工作区请求头，Express 未解析选集而处理了全部节点。最小请求头修复和真实 403/409 无副作用验收进行中。三轮均保留原 480 秒时限、单 worker、零重试；root 已读取第三轮日志、wire 和实际文档/Flow/窄屏截图，未把部分通过写成完整验收成功。

文档第五轮仍实际退出 1（486.983 秒，用例原 480 秒超时，外部 540 秒监督期限未超时），尚未进入重载断言：点击“设计文件”后又显示 spec.html，文件行点击一直等待。74 个运行输入前后相同，九项产物及最终六项定点源码已由 root 逐字节核对，自有 web/daemon/Hub 进程清理通过。该现象不能反证此前重载修复，也不能证明已启动的异步首页操作是根因；owner 正在定位具体标签、路由和工作区时序后再改。最终文档与标签有限回归 69 项通过，完整浏览器仍未通过。

业务文档的分享验收使用已保存、skill 标记的业务说明与流程图 fixture，尚未证明真实 agent 任务生成业务文档完成。自托管发布按项目 bundle scope 维护同 handle；固定 `.project` 入口的真实 HTTP 回归和更换、删除原入口后的第六轮完整浏览器验收均通过。该补片不新增 GitLab 数据模型。

分享第四轮实际退出 1（123.941 秒），初次批准窗口先禁用后被业务文档覆盖，尚未进入新的 JSON/工作区头及 403/409 控制。52 个源码输入和六项产物由 root 独立核对，fixture 保留、自有进程收尾完成。真实 wire 显示同一 principal 的 owner→member 角色更新触发第二次空标签恢复，随后仅写回 business.html；四个组件因果测试分别复现同 principal 恢复覆盖根页面/关闭全部/新文件，以及等待权限的旧 route echo 覆盖更新操作。最小补片只保留同项目、同 principal、同账号 generation、同资源权限的新标签选择，同时重新读取当前 scope；换账号、换成员或权限变化清除旧选择。旧 route echo 仅在真实安全退出并提交新选择后废弃，后续新 route 请求保持有效。最后六文件 79 项通过，浏览器仍须重新验收。

稳定项目入口现已作为 `.project` 补片实现，原 `.overview` JSON 与具体文件 404 契约保留。`projectUrl` 从当前不可变批准版本即时计算，不新增 SQL 或 GitLab metadata。后端三文件 40 项、Web 两文件 27 项通过；真实 HTTP 流程验证新增更早 HTML、删除旧入口后同 handle/同项目地址、历史原始 HTML 字节、403/409 和整组撤销。CLI 解析真实批准页面并携带 snapshot 前置条件。root 已核对 13 个最终源码指纹；官方类型检查与扩展的真实浏览器验收继续，尚未部署。

当前联合门已完成：daemon 官方类型入口包含依赖构建、源码和测试类型，Web 与 E2E 类型、guard 和差异检查均实际退出 0。Web 初次失败仅为两处新增 personal scope 测试缺少必填 visibility，补齐后该文件 27 项及类型复验通过，原失败日志保留。“选择全部 HTML”改为仅选当前页面，缺失历史页面仍列出但不会被重新勾选；因果旧失败与修复后两文件 26 项回归保留。75 个候选路径的新增行凭据扫描退出 0，原生运行前 86 个定点输入已重新逐文件取指纹。联合门后的第五轮完整项目浏览器沿同一未提交候选执行，保持 HEAD 和源码不动、未并行构建；结果见下。

分享第五轮实际退出 1（118.123079 秒）：三模式、pan/zoom/Fit、精确状态与窄屏、真实 `Headers` 的成员 403 和旧 revision 409 且状态不变、已移除状态明确确认均已通过。失败位于迁移测试错误地要求 files API 首个 HTML 必为按字母排序的 `aaa.html`，真实返回为 `docs/project.spec.html`；实际 UI 与测试都按当前 files 的首个 HTML 选择入口，该 API 没有全局字母顺序契约。root 已阅读原始失败与实现、查看文档/状态图/失败截图、直接核对前后 86 输入和 15 产物，并从 trace 独立确认 JSON/工作区头及 200/403/409/200 响应。固定地址迁移和撤销尾部尚未执行，不标记整项通过。自有进程为空后窗口交给第六轮文档验收；分享测试前提修正仅只读准备，运行期间源码保持不动。

业务文档生成的只读审查确认两个功能接缝待修：明确生成按钮仍继承 Plan/Ask 会话模式，可能只产出计划而非 HTML；真实 `od diagram render` 的独立 HTML 没有产物语义登记，可能误入原型状态和交互页面。标准 `docs/project.spec.html` 已能由固定文档合同识别，不能把缺少 ad-hoc sourceSkill 标记误报为该文件不可识别。最小修复与真实 CLI/files/Flow/批准链路回归在准备，不在当前原生窗口改源码，也不把 fixture 当作真实模型生成证明。

分享第六轮完整原生浏览器验收通过，实际退出 0、146.739863 秒，原 480 秒时限、单 worker、零重试。真实作者全量批准和截图同步，匿名文档/交互/Flow 三模式、精确状态和视口、pan/zoom/Fit、430px 窄屏、旧版保持到显式更新、原首页删除后同 `.project` URL 重开与刷新均通过。第四版入口与文档为 `docs/project.spec.html`；第一版四张 PNG 字节及业务说明 A 重载不变。真实 JSON/双工作区头的五次同步状态为 200/403/409/200/200，拒绝不改变 Flow，成功只捕获选定的 4/2/1 节点。整组撤销使各 handle/snapshot 的 `.project`、`.overview`、文档/原型/PNG 请求均为 404，并清空访客 iframe 和图；匿名写入为零。root 独立核验 86 输入前后、14 产物与实际 trace，查看迁移重载和撤销截图；自有进程及运行目录已清理。本地分享功能验收完成，仍未提交或部署；业务文档来自明确标注的保存样本，不代表真实模型生成已通过。

文档第六轮实际退出 1、142.542 秒，准确 `drawer-open`/960×640、文档返回零写入、重载及显式选定同步后的重载全部越过，前后 daemon tabs 完全相同。历史预览测试找错 iframe id：实际 viewer 为 `project-version-frame`；页面空白另有单子容器误设两行 grid 的源代码证据。最小补片改为单轨，并修正 iframe 定位、增加实际历史文件字节/HTTP 200、正尺寸与被动 DOM 记录，保留历史无导航和跨成员拒绝断言。旧布局高度仅为源码推断，未宣称实测。五项既有 sandbox/history-pin 与 E2E 类型通过；原 86 清单保留，新定点 89 加入历史 viewer、CSS 和实际 URL provider，第七轮原场景继续验收。

文档第七轮实际退出 1、87.787 秒，原时限、单 worker、零重试不变，89 输入和 HEAD 前后相同，25 产物已由 root 核验，自有进程与运行目录已清理。失败在显式同步后旧 iframe 的图片节点脱离 DOM，历史预览尚未到达。同步会重载预览，HTTP 200 与新 lock 不代表新 iframe 已就绪。自动失败截图上的 fresh-authority 503 可能产生于 test finally 同时关闭外部 GitLab 和 daemon 的清理阶段，现有日志不能证明它发生在首次失败之前；旧 PNG 的无 Cookie 请求也不能证明新 PNG 失权。最小测试修复等待新 lock 完整资源路径、当前 Frozen 预览和实际加载尺寸，并在清理前保留网络时序与截图；authority 错误必须为零。历史字节按该版本实际提交的原始文档校验，不误用其后插入 PNG 的正文。

真实业务文档生成接缝已建立旧功能失败，并在九个生产路径实现：按钮仅本次使用 Design，不改变会话存储模式；真实 Archify workflow/lifecycle HTML 登记 diagram 语义并保留作者元数据；旧推断 HTML/deck 可只读识别，显式作者 metadata 保留。diagram 继续是已批准文档依赖，不能成为主业务文档或交互原型；旧截图保留为退休节点且不会被强制重捕。生成提示排除退休节点及其边。最后渲染的 diagram 成为物理分享入口时，实际 HTTP 复现其 CSP 阻挡文档的 opaque iframe 祖先；修复只允许实际批准业务文档及冻结 Flow 的非原型依赖使用既有嵌套 sandbox，外壳、显式 review、原型入口、旧 graphless 分享及 document:null 的入口仍保持原保护。最终 daemon 六文件 37 项与 Web 三文件 23 项实际通过，包含真实 CLI、实际生成 POST/会话 GET、原始快照字节、撤销和匿名零写入；原始失败日志保留，初轮计数不与最终轮相加。源码与测试类型经下述联合门完成，真实 opaque 嵌入的完整浏览器验收继续。该轮不使用或复制用户模型凭据，不代表 live agent 内容质量验收。


文档第八轮完整原生浏览器验收通过，实际退出 0、101.888 秒，原 480 秒时限、单 worker、零重试不变。准确 drawer-open/960×640、文档返回零写入、标签重载一致、选定截图同步后重载、新 Frozen PNG 完整路径和实际 1920×1280 尺寸、未选截图保持、历史原始正文 HTTP 200 与字节一致、历史导航禁用及跨成员 403 均通过。清理前四次 Frozen 就绪记录全部加载成功且观察到的资源响应均为 200。root 独立核验前后 99 输入、37 产物、网络和语义记录，查看实际同步及历史截图；历史 iframe 正尺寸为 630×73，来自展开历史面板后剩余空间，不描述为全屏预览。自有进程组为空、运行目录已清理。此前失败证据保留；本地文档导航与历史验收完成，尚未提交或部署。

真实流程图候选联合门完成：初次 daemon 官方入口的依赖构建成功，随后五处新测试类型错误只在三个测试文件做透明适配；九个生产文件指纹不变。最终相关三文件 18 项与 daemon 源码/测试类型均退出 0，Web/E2E 类型、guard 和差异检查退出 0；84 候选路径新增行凭据扫描退出 0。Doctor 实际退出 1，全局保留 23 errors/250 warnings；当前改动行交集为零 error、五个已审阅 warning，未抑制。最终输入为同一 99 路径候选，依赖构建、初轮类型失败与最终分项成功分别保存，不把初轮失败改写成成功。

分享第七轮真实流程图扩展实际退出 1、52.672 秒，在首次 Files 保存和 CLI 渲染之前结束：新建项目只建立元数据，第一次写文件前不存在项目物理目录，测试提前 realpath 导致 ENOENT。99 输入前后稳定、七份产物已由 root 核验，自有进程组为空，失败运行目录保留；本轮没有证明新增流程图分享行为，分享第六轮完整通过结果保留。修正仅作用于该 E2E：通过实际 Files API 保存并回读流程图 JSON，在测试自有目录运行真实 CLI，携带真实 sidecar 经已授权 Files API 保存 HTML，并精确核对 raw 字节。原三模式、完整批准、403/409 无副作用、旧 HTML/PNG 字节、迁移、撤销和匿名零写入断言及原时限保持；E2E 类型和差异检查通过，完整浏览器复验继续。此边界为真实 renderer 与 Files/Flow/Share 传输，不代表 live agent 生成或 Run harvest 验收。


正常批准阶段新增显式“重新检查批准范围”，复用现有授权 review 路径读取当前文件、批准版本与 Flow。生成尚未保存时可再次检查，旧页面、节点和文档选择保留；新文档及新状态不自动批准，后续完整选择并确认才使用新 revision 和快照前置条件。检查不自动同步截图或发布，working/forbidden 保持原控制。真实旧实现缺少该入口的组件失败保留；最小一生产路径及现有 Publication 测试补片后两文件 29 项、官方 Web 类型及差异检查通过，无新 API、数据模型或语言 key。

分享第八轮实际退出 1、71.959589 秒：两次真实 CLI workflow/lifecycle 输出、真实 sidecar、认证 Files/raw 字节及仅原型的 Flow 选集已通过，随后 option 禁用断言失败。实际 DOM 为 disabled option，但安装的 Playwright matcher 经 label 将目标转为已启用的 select；测试仅改为读取 option 自身的 disabled boolean，其余字节与断言保持，官方 E2E 类型通过。99 输入稳定、13 产物和自有进程清理由 root 独立核验，失败 fixture 保留；本轮未达到匿名嵌套流程图，既有分享第六轮与文档第八轮完整通过结果保留。该修正与显式 review 入口一起进入新的完整分享候选，原时限、单 worker、零重试保持。


分享第九轮完整真实浏览器验收通过，实际退出 0、106.443542 秒，用例 103.535 秒，原 480 秒时限、单 worker、零重试不变。四次真实 CLI 渲染 workflow/lifecycle 的 A/D 版本，原 v1 sidecar 经实际认证 Files API 保存，raw 与产物字节完全相同；两张真实流程图在初版、历史版、当前重开/重载及显式更新共六次文档查看中均显示实际标题、SVG 和 reader contract，路径固定到该版物理快照，没有第二层三模式外壳。Flow 与交互页面继续只有原型状态；精确视口、三模式、pan/zoom/Fit、窄屏、403/409 无副作用、退役确认和旧 PNG 均通过。删除原 business.html 后物理入口变为 workflow.html，业务文档为 docs/project.spec.html，同 .project 地址重开、重载及更新到第四版仍可用；旧 A HTML 和图片保持，整组撤销使全部历史版本、文档、原型、图及依赖返回 404，匿名写入为零。root 独立核验前后 99 输入与 25 产物、四份真实不可变 HTML 字节，查看实际文档、分支图和窄屏新入口截图，自有进程为空、运行目录清理通过。

本次本地功能检查点合并已验收的 E6 隐藏/锁定、D1b 当前文档状态跳转与重载/历史，以及完整项目三模式分享和显式生成结果审阅。所有 84 个变更路径纳入精确范围，文档在浏览器窗口释放后更新，其余生产与测试输入保持。业务说明为保存样本，真实 CLI renderer 与 Files/Flow/Share 链路已验证，live agent 内容生成与 Run harvest 尚未验证；镜像和测试服务器部署继续后置。04:31 UTC 只读发现原项目 main 已从此前核查的 53231d40b778 前进到 3449fa6ffdc1，当前功能基线仍保留前版上游，继续集成新 main，不将此前的祖先核查冒称为最新集成结果。


最新 main 集成复核：功能检查点 bf88287e60f1 已保存在独立备份分支，rebase 实际退出 0，当前基线 7c27ba3c7c47 以 3449fa6ffdc1 为祖先；116 个 fork 提交全部保留，无未解决冲突或残留 rebase 状态。root 核对三模式功能的 84 个文件在已提交树和工作区中字节均保持，备份到 rebase 树只差 13 个上游路径。聊天保持 fork 的逻辑 turn、文档生成状态和错误归属，加入后继 queued/running Run 必须出现自身 done_key 才合并的上游守卫。

新 pi 配置目录在多用户 strict 模式下固定到当前用户的已有 HOME，并通过既有 container/uid 路径映射；不新增运行数据根、凭据树或 GitLab 模型。单用户保存、启动和 ~ 展开保留。五项真实旧失败经最小三生产路径补片后通过；最终使用已有 Node 24 执行 daemon 五文件 272 项和 Web 五文件 51 项均通过，模板发现一项及相关源码/测试类型检查通过。默认 Node 与原生 SQLite ABI 不匹配的失败日志保留，只复用已有运行时，未重新安装或修复环境。

两个 Web 旧期望在只读加载 bf882 检查点时亦失败：空 events 的规范化与已退役官方升级卡。只在测试中对齐实际 fork 契约，继续精确检查原输入不变、历史状态与运行归属、专用错误文案和重试入口；未为旧期望更改生产行为。新增 Aster Atelier 使用原纯 HTML 模板，公开品牌适配为 Design Loom，许可证、素材来源及内部兼容清单保留。完整分享的第九轮和 D1 第八轮是 rebase 前证据，当前 main 的真实浏览器验收将单独记录，不能用历史通过替代。


rebase 后当前 main 的完整分享第十轮验收通过：官方 daemon 构建单独退出 0、13.906 秒；真实浏览器实际退出 0、110.800268 秒，用例 108.115 秒，原 480 秒、单 worker、零重试保持。新增上游和 strict 环境路径纳入完整 133 项焦点输入，构建及浏览器前后与当前 HEAD 7c27ba3c7c47 均稳定。root 独立核对 25 份产物，重新计算 trace 中 157 个实际响应正文的长度和 SHA，四份 A/D workflow/lifecycle 不可变 HTML 与真实 CLI witness 相同；六次文档查看的两种图均完成标题、SVG、reader metadata 和无第二层分享外壳检查，共 48 次。真实同步状态 200/403/409/200/200，拒绝前后 Flow 正文不变；固定 .project 链接在原入口删除后迁移到 workflow.html，仍打开 docs/project.spec.html 的第四版，匿名写入为空。整组撤销的 36 个实际响应全部 404。实际查看文档、分支画布和窄屏新入口三张截图，核对自有进程组与命名运行进程为空、临时运行目录清理。业务说明保存样本和 live agent/Run harvest 未证边界继续保留。

当前 main 联合检查：daemon 五文件 272 项、Web 五文件 51 项、Aster 模板发现一项及相关类型通过，guard 与差异检查通过，工作区及上游新增行凭据扫描各为零。Doctor 实际退出 1，全局 23 errors/255 warnings；相对已保存 bf882 功能检查点的本轮改动行没有诊断，未抑制或开展无关清理。测试服务器的只读核查显示仍运行旧 Hub/daemon；公开 Hub capabilities 返回 501，目标 daemon 缺少本轮固定项目链接、真实图分类和 pi 隔离代码，尚未部署本次结果。后续交付需同时更新 Hub 和 daemon，保持既有数据与可回滚镜像；没有在本轮浏览器窗口执行服务器变更。


文档真实 Run 收获补证完成：仅在既有 run-terminal-produced-files-association 测试增加一例，不改生产。真实 per-turn Design 请求返回 202，继承原 OD_NODE_BIN/OD_BIN 的实际 agent 子进程写业务 HTML、workflow/lifecycle JSON，并执行两次真实 diagram CLI，均退出 0；由 daemon 终态自动识别三份 HTML、关联 assistant producedFiles，并形成同一 Run 历史版本。当前 Files 的八份 HTML/JSON/sidecar raw 字节 SHA 与子进程报告一致，三份历史 HTML 与当前 raw 字节一致；原 chat 会话模式保留、消息为 Design，没有客户端 Files 写回或 producedFiles 补写，产品路由未 mock。新例首次通过，最终相关三文件 11 项实际退出 0、26.13 秒，新例 5.145 秒；源码与测试 noEmit、差异检查通过，原 40 秒预算不变。自有项目 DELETE 200，报告子进程已退出。root 核对源和全部日志指纹、实际 diff 与协议断言后接受；这是执行、保存、收获和历史链路证明，不代表真实模型的业务解释质量，也不新增截图同步、多用户或 GitLab Run 证明。

测试交付的只读空间检查发现目标机可用约 1.81 GiB，低于现有受控构建入口的 6 GiB admission 及 export 2 GiB 门槛；未开始构建、加载或切换服务。仅继续核查本 goal 的已退出 builder 与可恢复旧临时产物，未进行全局 prune、删除用户数据或无关环境修复。新 Hub/daemon 必须来自同一最终冻结 commit 的 fresh amd64 archive、真实 whole-image 与 DNS/事务前置证明；旧硬编码 cut 的 prepare 或验收文件不能改名复用。独立只读审查还要求在执行前验证两棵数据树和事务目录同文件系统、没有第三方重叠 writer，并将新 DNS 证据逐项绑定当前原容器/配置；旧 DNS alias 通过不代表其外部 TLS 探测通过。原镜像与原容器 ID 保留。

### Flow Reader：统一原型分支视图（2026-10-09，未部署）

本地与完整项目分享现共用生成业务流程的真实 Archify Reader，vendor 保持不变。按文件、状态及退休标记合并不同 viewport 的展示卡片，全部 canonical tuple、原跳转与尺寸仍可访问；拓扑六列折行、正交连线绕卡片，按准确 tuple 打开原型，拖动沿既有布局 CAS 保存。私有 PNG 经当前 actor/scope/epoch 授权后传入 opaque frame，保留 source/channel/member 校验与撤销清理；公开只读冻结批准范围。PNG 内嵌 SVG，导出可离线显示，不新增权限或 GitLab 数据模型。

组件 25 项、纯展示投影 7 项及相关后端测试通过，全工作区 typecheck 与 guard 已有退出 0 记录。真实浏览器桥接用例通过，覆盖当前成员、错误来源/过期 channel/错误 tuple 拒绝，以及离线 SVG 的图片摘要和像素检查。main 第三轮实际捕获 50 张 PNG、展示 49 组和 48 条边，随后相机检查达到原 240 秒时限，整例仍 RED；后续首次 sync 的 generic 400 根因未明。public 第三轮因写验收附件的 ENOSPC 遮盖首次错误，不能判为产品通过或已确认的产品失败。旧 RED 保留，新的 main/public 完整浏览器验收及新版本部署均 PENDING。

当时浏览器记录与 `production-89c-delivery-accepted-20261009.json` 收据位于 `.tmp/selfhost-rebase/`；用户清理后这些原始文件已删除，不能再宣称保留验收产物。`89c81ba25321` 是历史线上验收版本，本文未重新确认当前线上内容；本轮 Reader 尚未完成新目标部署，历史通过不替代新功能验收。


用户补充的旧业务文档可见性与每日截图限制已实现：正式 `docs/<页面名>.spec.html` 及实际有效快照文档通过共同 Files 分类进入文档模式，旧 inferred 侧车可补入既有分类提示，显式作者分类与 Archify diagram 保留优先级；读取不写回，不新增 DTO、数据库或 GitLab 模型。语义扫描按同一文件句柄的实际大小分配，最多 2 MiB。自动截图沿当前 origin/actor/scope/project 偏好键保存尝试时间，与当前授权 Flow 的最近 capturedAt 共同形成 24 小时冷却；已有 PNG 复用，手动更新不受限，失败与 403/409 不冒充截图成功。针对性后端 71 项、最终内存收口后 5 项、前端四文件 70 项、每日调度 13 项均实际退出 0；daemon 与 web 源码及测试 typecheck、最终 guard 和差异检查退出 0。public 第四轮真实登录、业务生成与文档准备通过，原审批截图 sync 返回 generic 400，整例仍 RED；当时原始收据 `flow-reader-final-public-4/` 已随用户清理删除，记录中的失败根因仍未确认。新的既有 50 节点 fixture 界面验收与同 cut 镜像部署待验证。


### Kubernetes 与跨 Hub 收口（2026-10-09，目标部署待验收）

执行契约、factory、登录、probe、registry、API DTO、账号 UI 和 fixture 已切换为 `kubernetes`；Docker 执行后端与 Compose 部署入口已移除。ownership 持久化 Pod UID，旧 Docker ownership/registry 不推定为新 Pod；创建、执行及删除均按已登记归属核验。GitLab 每用户 work tree、daemon-only sibling git dir、credential lease、只读 projection 与 login-files 仍沿根数据契约，未新增身份或 GitLab 数据模型。登录取消/超时等待创建与清理完成，部署环境和 Pod 身份不会进入 agent env。

Flow 缓存与访问已按 Hub origin 和当前 actor 隔离，单用户 provenance key 持久保存在 daemon 已解析的数据根内。跨 Hub 与相关定点回归共 69 项通过；这是本地源码回归，不替代当前版本的完整浏览器、多用户集群或真实 GitLab 验收。

GitHub OCI workflow 及 stable 发布调用已删除；GitLab `main` 构建三镜像并生成同 commit/pipeline 的 digest 收据，单 job 清理其自有 builder 与凭据目录。scope 13 项、相关 workflow topology 5 项、YAML 解析与 handoff 自检通过，没有扩大 planner omission。缺失 workspace 模块曾阻断收尾；重新链接依赖并构建 17 个 packages 后，本轮完整 `pnpm typecheck`（29 个 workspace 与 scripts）及 guard 均实际退出 0。后端文档/Flow/provenance/viewer 七文件 62 项通过，native runtime 等八文件 121 项通过、Linux fd 竞态一项在 macOS 跳过；该项由 GitLab Linux validate 必须执行。部署静态测试 19 项通过，实际 GitLab CI lint valid，errors/warnings 为空。React Doctor 47 个改动文件无 error，保留 FlowSnapshot 两项 warning：异步结果有 active/current 授权守卫，稳定捕获 signature 和 liveNode 摘要另作核验，未抑制诊断。缺失的历史临时收据不能复用为本轮绿色证明。

F15 login-files/writeback 两文件补跑 18 项通过。最终 staged 凭据扫描三处匹配均为已确认的测试占位值（两处）或 Kubernetes Secret 名称引用（一处），没有实际凭据；扫描器退出 1 代表命中，不改写成零命中。所有冻结差异检查通过。

140 集群已创建 Design Loom 专用 namespace、142 节点上的两块 Retain PV，以及核验一致的 daemon/Hub/registry Secrets；尚无新应用 Pod、数据备份或切换。120 的整包数据含 14 项目、修改后的 dce6-cloud-console、3 用户、12 key 与 6 工作区；功能文件 833 个中没有旧服务绝对地址引用。目标副本仅需迁移五条分享 URL 的 origin，不能批量重写历史或签名；24 条旧 Flow 缓存随 Hub 地址变更自然失效，布局/连线/PNG 保留，后续重新同步。浏览器需重新登录，公开 Hub 地址和 GitLab OAuth 新 callback 必须配对。

140 上的部署、恢复、登录/agent exec、文档/Flow/完整项目分享及 GitLab fetch/history 必须使用同一最终版本重新验收。140 尚未验收，120 清理尚未执行。
