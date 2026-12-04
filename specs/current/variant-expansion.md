# 正交状态展开（Variant Expansion, H5）— 设计

状态：设计稿，未实现。基线 `integrate/gitlab-line` = `9d7c596d4a`（含 H1 规范检查、H2 组件标注、H3 样板页、H4 需求说明 2.0、H6 开发交付包）。
来源：`.tmp/plans/design-handoff-plan-2026-11-01.md` §1 H5，以及产品诉求「对页面/组件一键按枚举值/开关做正交展开并排渲染，每个变体过规范检查，wireframe → 高保真固定走 DS 模板」。
受众：产品与设计师。UI 文案不出现选择器、属性名、文件名等代码概念（与 H2/H3 同一条规矩）。

## 0. 一句话

把一张页面在 N 个初始状态下并排渲染出来——「空列表 / 有数据 / 加载中」×「只读 / 可编辑」——每张小图带一个规范徽标，看哪一格缺稿、哪一格违规。能用页面自己切换出来的状态直接在浏览器里切；切不出来的（视觉状态不是 DOM 开关）让 agent 补一张。

## 1. 已有的事实（设计必须沿用，不另起炉灶）

这一节是调研结论，决定了下面每个选择。

| 已有机制 | 位置 | 对 H5 的意义 |
|---|---|---|
| **页面命名状态 `?od-state=<name>`** | `packages/contracts/src/runtime/spec-snapshots.ts:37`（`SPEC_SNAPSHOT_STATE_PARAM`）；页面侧约定见 `skills/prototype-spec-doc/SKILL.md` §Prototype states（页面在 load 时读 `URLSearchParams.get('od-state')` 切到该状态，默认行为不变） | **变体的身份已经存在**：一个变体 = 页面的一个命名状态。H5 不定义第二套「状态」。 |
| **`PrototypeStateReference`** `{file, state, viewport}` → id `page=…&state=…&viewport=WxH` | `packages/contracts/src/api/project-flow.ts:7-31` | Flow 节点、需求说明快照、H6 截图都用它寻址。H5 的变体 id 复用它。 |
| **Flow 画布已有「变体」** `FlowPage.variants[]`（每个命名状态一个变体）+「展开变体 / 收起变体」菜单 | `apps/web/src/runtime/project-flow-graph.ts:16-30`，`components/flow/FlowNodes.tsx`，i18n `flow.canvas.expandVariants` | 产品里「变体」这个词已经指「命名状态」。H5 的网格是同一概念的另一种视图，命名、徽标要与之对齐。 |
| **状态发现** | `project-flow-discovery.ts:229-233` 从 `[data-od-state]` 属性与内联脚本里 `.get('od-state')` 的分支收集状态名 | 这是「轴来源 A1」的现成实现；H5 只需把结果结构化。 |
| **命名状态只能 URL-load** | `FileViewer.tsx` `namedStatePreviewOnly`（L6878）：有 `od-state` 的预览走 URL 加载，不能注入 srcDoc 桥；需要桥时显示 `prototype-state-transport-blocked` | **这是 H5 必须打破的限制**（见 §3.1）：网格里每格既要是某个状态，又要有规范高亮/组件徽标等桥。 |
| **常驻休眠桥的形态** | `runtime/component-marks-bridge.ts`（`od:component-marks` 开关、`MutationObserver`、`HOST_NODES` 互不干扰）、`srcdoc.ts:4417-4435` 注入顺序、`file-viewer-render-mode.ts` 的 `UrlLoadDecision` 禁用项 | 新桥 `od:variant-apply` 照这个模具做。 |
| **规范检查可对任意 HTML 字符串跑** | `services/design-conformance/check.ts:72,309` `checkDesignConformance({html, sources|prepared, …})`；`prepareDesignConformanceSources` 一次准备、多页复用（H6 已这样用） | 每个变体的 DOM 快照可以直接送检，不必落盘。 |
| **需求说明的状态机与引用** | `api/project-spec.ts:146` `stateMachine{states[{id,label,…}],events,transitions[{from,event,to,guard?}]}`；`SourceRef.state`、`SpecSnapshotRef.state`、`OutdatedReason: 'state-missing'` | 「轴来源 A2」与「状态覆盖率」(§6) 的数据已在；缺的是 state-machine `states[].id` ↔ 页面 `od-state` 名的对应关系（见 §2.2）。 |
| **组件 manifest 没有 variant/prop 结构** | dce6 `components[]` 只有 `{name, tag, lib, fixture, page}`；`spec?` 是自由文本 | 「轴来源 A3」首期只能从 `components.html` fixture 区块里枚举变体（`data-od-id="fx-…"` 内的同类根元素及其修饰类），精度有限 → 放到 V3，先用 A1/A2/A4。 |
| **sidecar 元数据** `*.html.artifact.json#metadata` 16KB 上限 | `apps/daemon/src/artifacts/manifest.ts:12`；写入走 `patchArtifactManifestMetadata` | `variantOf` / `variants` 记录必须很小（§7）。 |
| **截图能力** | Flow 捕获 `od-flow/images/<sha>.png`（按 `(file,state,viewport)`）；需求说明快照 `od-snapshots/<doc>/*.png`（`services/spec-snapshots.ts` 的 `capture(url, ref)` seam） | 「把变体截图进需求说明」= 在页面里加 `data-od-snapshot` 引用该状态，不新造截图管线。 |
| **H6 交付包** | `DevHandoffBundle.pages[]` 只取默认状态截图（`dev-handoff/index.ts:255-265` 跳过 `state !== null`） | §6 要把变体清单加进去。 |

结论性的设计决定：

- **D1 变体 = 页面命名状态。** 一个变体由 `(file, state)` 唯一确定；`state` 名由轴值拼成（§2.4）。URL 形式 `page.html?od-state=<state>` 是对外契约；没有第二种寻址。
- **D2 两种实现路径按「页面能否自己切」分，不按来源分。** 页面读了 `od-state` 并能渲染这个状态 → 纯前端；否则 → agent 补状态到**同一个页面**里（不是生成一堆副本文件）。副本文件（`pages/<page>.variants/…html`）只在「页面不是我们生成的、不能改」时作为降级（§3.3）。
- **D3 不新造「展开结果」持久对象。** 网格是一个视图；持久的是页面里的状态、需求说明里的引用、sidecar 里一小条 `variants` 索引（§7）。关掉再打开可从这三处重建。

## 2. 轴（axis）与值

### 2.1 词汇

- **轴**：一个可独立取值的维度，如「数据量」「权限」「步骤」「主题」。
- **值**：轴上的一个取值，如「空」「少量」「分页」。
- **变体**：每个参与轴各取一值的组合。
- 面向用户的词：**状态**（单轴单值，和 Flow 一致）、**变体**（组合）、**展开状态**（动作）。不出现 axis/enum/prop。

### 2.2 轴的四个来源

**A1 页面控件（DOM 静态可枚举）** — 自动，默认参与。

从页面 HTML（`<style>`/`<script>` 剥掉后）静态扫描：

| 控件 | 轴名 | 值 |
|---|---|---|
| `<select>` | 关联 `<label>` 文本 → `aria-label` → `name`/`id` | 每个 `<option>` 的文本（≤4，见 §2.5） |
| `role="tablist"` / DS 的 Tab 组件（`data-od-component` 命中 catalog 里名字含 tab 的条目） | 「标签页」或 tablist 的 `aria-label` | 每个 `role="tab"` 文本 |
| `input[type=checkbox]`、`role="switch"`、DS switch 组件 | label 文本 | 「开 / 关」 |
| `input[type=radio]` 同 `name` 组 | 组 label / fieldset legend | 每个 radio 的 label |
| 页面已声明的 `data-od-state` / `od-state` 分支（Flow 发现器已算好） | 「页面状态」 | 发现的状态名 |

A1 控件轴的「应用」方式是 DOM 操作（§3.1），**不需要页面自己支持 `od-state`**；这是纯前端路径能覆盖大多数表单/列表页的原因。

**A2 需求说明的屏状态机** — 自动，页面有对应 `screen` 且该 screen 有 `stateMachine` 节时参与。

- 轴名 = `stateMachine.entity`（如「订单」）；值 = `states[].label`；值 id = `states[].id`。
- 与页面状态的对应：优先 `SourceRef.state`（该节生成时引用的页面状态）与 `AnnotationsBody.snapshot.state`；其次名字规范化后相等（`states[].id` ↔ `od-state` 名，NFKC + 小写 + 非字母数字→`-`）；再无对应 → 标为「还没有稿」（§6），展开时走 agent 路径。
- **决定 D4**：spec state 与页面 state 的显式映射写回需求说明的 `stateMachine.states[].pageState?: string`（新增可选字段，schema 版本不变——`strict()` 对象要加字段，属于 contracts 变更，V3 做；V1/V2 先用名字规范化匹配）。

**A3 组件变体（manifest / fixture）** — V3。

- 来源：`components.html` 里 `data-od-id="fx-<name>"` 区块内，同一根选择器的多个实例所带的修饰类（`btn--primary / btn--danger`）、`disabled`、`aria-pressed` 等，归并为「样式 / 状态」两条轴。
- 适用对象是**组件**不是页面：对页面里某个 `data-od-component` 实例展开其组件变体，渲染的是该实例的局部（§3.1 的 `scope`）。

**A4 用户手动补轴** — 总是可用。

- 选轴面板里「添加状态…」：输入值列表，选择应用方式：(a) 页面已有的 `od-state` 名；(b) 对某个元素（用评论模式同款的选取桥 `od:comment-target` 选中）设置属性/类/文本/显示隐藏；(c) 「让 AI 做出这个状态」→ agent 路径。
- 手动轴随页面保存到 sidecar `variants.manualAxes`（§7），不进 HTML。

### 2.3 轴的来源标识与可信度

每条轴带 `source: 'controls' | 'page-state' | 'spec' | 'component' | 'manual'` 与 `apply: 'dom' | 'od-state' | 'agent'`。网格格子的角标按 `apply` 区分：纯前端切出来的 / 页面自带状态 / AI 补的稿，让设计师知道哪些格是「真的」。

### 2.4 变体命名

- 变体 `state` 名 = 参与轴按轴 id 排序后 `<axisId>=<valueId>` 以 `,` 连接，做 `od-state` 合法化（`[A-Za-z0-9][A-Za-z0-9._:-]{0,63}`：`,`→`.`，`=`→`:`；超 64 字符时取前缀 + 8 位 sha 后缀）。例：`data:empty.perm:readonly`。
- 单轴、且值本身就是页面已有 `od-state` 名时，直接用那个名（不重命名已有状态）。
- 这个名就是 Flow 节点 id 里的 `state=`、需求说明 `data-state`、`?od-state=` 的值——**三处一致**。

### 2.5 上限与裁剪（笛卡尔积）

默认：**每轴 ≤4 值，参与轴 ≤3，总变体 ≤24**。超出时不默默截断：

1. 候选值多于 4：自动取前 4（`<select>` 的 option 顺序、状态机的 states 顺序、tab 顺序），面板上显示「还有 N 个，点击选择」。
2. 轴多于 3：按来源优先级 `page-state > spec > controls(select/tab) > controls(toggle) > manual` 默认勾选前 3 条，其余列出未勾选。
3. 组合仍 >24：面板提示「将生成 N 张，建议分组」，提供两种一键方案：
   - **分组**：固定一条轴的一个值，其余轴展开 → 多个 ≤24 的页签（例「权限=只读」一组、「权限=可编辑」一组）。
   - **抽样**：每条轴保留首/末值 + 一个中间值（pairwise 不做，首期不值得）。
4. 硬上限 **64**（含分组所有页签之和），超出禁用「展开」按钮并说明。
5. agent 路径的变体另有上限：单次 run **≤8** 个需要 AI 补的状态（§3.3）；更多则分批、按用户勾选。

这些数字进 contracts 常量 `VARIANT_EXPANSION_LIMITS`，CLI/MCP/UI 同一份。

## 3. 渲染

### 3.1 纯前端路径（首选）

**原理**：同一份页面 HTML，`buildSrcdoc` 走和主预览一样的注入链，多一个常驻休眠桥 `variant-apply`；宿主在每个 iframe `load` 后 `postMessage({type:'od:variant-apply', variant})`，桥把状态应用上去，再回 `od:variant-applied {ok, applied[], failed[]}`。

**为什么是 srcDoc 而不是 URL-load + `?od-state`**：网格里每格都要有规范高亮（`od:conformance-reveal`）、组件徽标、尺寸上报（`od:preview-content-size`）这些桥；URL-load 无法注入。这同时解掉 §1 里「命名状态只能 URL-load」的限制——**V1 顺手让主查看器也能用 srcDoc 渲染命名状态**：`UrlLoadDecision` 加禁用项 `variantApply`（有待应用的 state 即为真），`namedStatePreviewOnly` 退役。主查看器收益是「看某个状态时也能开规范侧栏」，这是 H1 当时记下的遗憾。

**桥的工作**（`runtime/variant-apply-bridge.ts`，形态照 `component-marks-bridge.ts`）：

1. 收到 `od:variant-apply {state, ops[]}`：
   - 若页面声明支持 `od-state`（宿主从发现结果知道）：先把 `location.search` 里的 `od-state` 置为 `state` 并**重新触发页面自己的状态逻辑**。页面脚本在 load 时读了一次 URL，不会再读；所以桥在 `<head>` 最前（`injectAtDocumentStart`）用 `history.replaceState` 把 `?od-state=` 写进 URL——这发生在页面任何脚本之前，页面照常读到。**这是全部魔法**：不改页面脚本，不 eval。
   - 对 `ops[]`（A1 控件轴、A4 手动轴）逐条执行：`select`（设 `value`，派发 `input`+`change`）、`check`（设 `checked`，派发 `change`）、`tab`（`click()` 该 tab）、`radio`、`attr`/`class`/`text`/`hidden`（手动轴 b）。全部用标准事件，让页面自己的监听器跑。
   - 应用后等一帧，再回 `od:variant-applied`，并像 component-marks 一样把自己注入的节点标 `HOST_NODES`。
2. 宿主拿到 `applied` 后：(a) 请求 `od:snapshot` 得到当前 DOM 的 `outerHTML` 文本（已有桥，L897）→ 送 `POST /api/artifacts/lint`（已有，接受内联 HTML）得到该变体的规范报告；(b) 读 `od:preview-content-size` 调整格子高度。
3. 把变体 DOM 快照送检时用的 `file` 名写成 `page.html?od-state=<state>`，这样报告里的元素定位与 Flow/需求说明一致。

**判定「页面能不能自己切出这个值」**（决定一格走前端还是 agent）：

- A1 控件轴：总能切（它就是控件）；但 `select` 的值被切后页面可能没监听 → 画面不变。桥回 `applied` 时附带「切换前后 `body` 文本/结构 hash 是否变化」；没变化的格标「这个状态页面没有反应」，并提供「让 AI 做出这个状态」。
- 页面状态轴：发现器列出的名字 → 能切；没有的 → agent。
- spec 轴：按 §2.2 映射；未映射 → agent。

**性能**：网格 ≤24 格，每格一个 `allow-scripts` iframe，照 `DeckThumbnailRail` 的做法：虚拟化、`MOUNTED_THUMBNAIL_CAP`（首期 12）、`freezeMotion: true`、`loading="lazy"`、离屏卸载保留截图位图（`od:snapshot` 已能给 PNG）。规范检查每格一次，去抖，缓存键 = 变体 DOM 的 sha256。

### 3.2 变体的持久形态（纯前端路径）

纯前端路径**不写文件**。「提升为页面状态」（§4）时才落地：对页面注入/扩展 `od-state` 分支——这是对用户 HTML 的改动，走 agent 路径的「小改」子类型（§3.3 的 `mode: 'add-state'`），或者 A1 控件轴可以由宿主确定性地生成一段 `<script data-od-variant-states>`（读 `od-state`，按 ops 复放），不走 agent。后者是 V1 的「提升」实现：确定性、可回退、不花 token。

### 3.3 agent 路径

触发：用户对标「需要 AI 补稿」的格子点「生成」，或 spec 轴里「还没有稿」的状态。

一个 run（走 `POST /api/runs`，与 `designTemplate` 同一条 `ChatRequest` 扩展）带：

```ts
variantExpansion: {
  file: string;                       // 页面
  mode: 'add-state' | 'copy-page';    // 见下
  states: Array<{ state: string; label: string; axes: Record<string,string>; hint?: string }>;  // ≤8
}
```

- **`add-state`（默认）**：让 agent 在**同一页面**里为每个状态加 `od-state` 分支（样例数据、确定性、默认行为不变——正是 `prototype-spec-doc` 技能已经写好的规矩）。提示注入一段共享指令（contracts `prompts/variant-expansion.ts`，三条路径同源，与 H3 `design-template-page.ts` 同模具）：列出要补的状态名、各自含义（来自 spec `states[].meaning` 或用户 hint）、要求 `data-od-state` 声明（让发现器能看到），并禁止改动默认态。run 结束钩子：重新跑发现器，确认每个请求的状态都出现了；缺的发 `variant_state_missing` 诊断；sidecar `variants.states[]` 更新（§7）。
- **`copy-page`（降级）**：页面是导入文件夹项目里的、或用户选「不要改原页」时，产出 `pages/<page>.variants/<state>.html`（目录名固定，`.variants` 不是隐藏目录——导入项目拒绝隐藏段），每份 sidecar 写 `metadata.variantOf = { file, state, axes, at, runId }`；原页 sidecar `variants.copies[]` 指回。这些副本在文件列表里归到原页下（web 用 `variantOf` 折叠显示），需求说明/Flow 把它们当作原页的状态（`PrototypeStateReference{file: 原页, state}` → 渲染时由 daemon 重定向到副本：`GET /raw/<page>?od-state=<s>` 若原页不支持该状态而副本存在，则返回副本——这一条让三处寻址继续一致）。

agent 路径同样过规范检查：run 结束钩子对每个新状态渲染 DOM（纯前端桥在 headless 页里同样能用——复用 `FlowProbePage`）→ `checkDesignConformance` → 结果进 sidecar 缓存（按状态分键，§7）。

#### 3.3.1 V2 实现记录（2026-11-04）

- **入口只有一个**：`POST /api/projects/:id/files/<file>/variants/expand`（body `VariantExpandRequest`：`states[]` ≤8、`mode`、`conversationId?`、`model?`、`agentId?`）。`POST /api/chat` / `POST /api/runs` 带 `variantExpansion` 一律 400——同 H4 `deliveryIntent` 的规则：请求必须在页面上校验（已有的状态、上限、导入文件夹）。网格「让 AI 生成这张」、`od page expand --generate [--copy] [--states]`、MCP `expand_variants` 都调它。
- **提示**：`packages/contracts/src/prompts/variant-expansion.ts` 的 `renderVariantExpansionDirective`（三路注入，`docs/prompt-composition.md` 第四行）+ `buildVariantExpansionMessage`（用户行）。run 记录带 `variantExpansion`，composer 从 run 读，不从请求文本读。
- **钩子** `recordVariantStatesBeforeSuccess`（`runtimes/run-end-hooks.ts`，链位在 basedOn 之后）：`add-state` 用 `discoverPageStates` 读回页面；`copy-page` 读 `variantCopyFile()` 处的副本（`<dir>/<page>.variants/<state 的文件名安全形式>.html`，`data-od-variant-of` 标记是归属证据但不是必要条件——副本落在约定路径即算）。找到的进 sidecar `variants.states[]`（`source:'agent'`、`runId`、`conformance`/`checkedAt`），副本另写 `variantOf`、原页 `copies[]`；没找到的每个发 `variant_state_missing`。
- **送检是静态的，且按「文档」不按「状态」**：钩子通过 `designConformance.checker()`（一次 run 只加载/准备一次设计系统）对读回的 HTML 跑检查，不开 headless 浏览器。`add-state` 的分支是 JS，静态页面只有一份文档 → 只检一次，写到每个状态上并标 `conformanceScope:'page'`（这是默认页的页面级计数，不是该状态的裁决——逐状态裁决由网格的实时徽标给出）；`copy-page` 每个副本是独立文档，各检一次，标 `'copy'`。摘要存在 `variants.states[].conformance`（不是规格里写的 `designConformance.byState`——`refreshProjectFile` 整体覆盖 `designConformance` 键，会把 `byState` 冲掉）。按渲染后 DOM 送检留给后续。
- **副本文件名**：`variantCopyFile()` 丢字符时追加 6 位 hash（`tabs:t2.pick:all` → `tabs-t2-pick-all-xxxxxx.html`），`a:b.c` 与 `a-b-c` 不再同名。`/raw` 重定向与级联删除都只认 `variantCopiesDir(page)/` 目录内的 `copies[]` 条目（sidecar 可被 agent 写）。
- **重定向**：`GET /raw/<page>?od-state=<s>`，页面本身不声明 `s` 且 sidecar `copies[]` 里有 → 返回副本字节，并注入以副本目录为准的 `<base>`（非预览桥路径）；预览桥路径把副本路径交给既有的 base 注入。
- **级联（Q5）**：`DELETE /files/:name` 与 `DELETE /raw/*` 先读 `copies[]` 再删页，再删每个副本（版本库标记、聊天产物墓碑同步）。
- **CLI 退出码**：`--generate` 无可生成状态 0 并说明；需要的 >8 退出 3；`--states` 名字不在计划里退出 2；daemon 409（导入文件夹要 `--copy`、状态已存在、有 run 在写）退出 4。

#### 3.3.2 V3 实现记录（2026-11-05）

- **A2 spec 轴与覆盖率**：`packages/contracts/src/api/variant-axes-sources.ts`。`computeSpecCoverage(screen, pageStates)`：显式 `states[].pageState`（D4）> 规范化名字匹配（页面状态全名；仅单对 `axis:value` 名字另取值部分——多对组合名 `a:x.b:y` 只认全名）vs spec state 的 id / label（NFKC + 小写 + 去非字母数字）> 缺。同名多候选优先 `source:'promoted'|'agent'` 且单轴的状态（路由把 sidecar 索引里的 source/axes 一并传入）。`specVariantAxis(coverage)`：覆盖的值 `apply:'od-state'`、**value.id = 页面状态名**（网格 shim 直接用它，单轴时变体名就是页面状态名）；缺的 `apply:'agent'`、value.id = spec state id、`hint` = meaning（进 `VariantRef.hint`，给 agent brief）。轴 id 固定 `spec`，排在 page-state 之后、controls 之前；有缺态时默认选中。`VariantAxesResponse.specCoverage` / `VariantsIndexResponse.specCoverage`（`od page variants --json` 自带）。daemon 侧 `projectSpecService.stateMachineForFile(ctx, file)`（非 retired 的同文件 screen）。
- **D4**：`StateMachineBody.states[].pageState?`（可选，ITEM_ID_RE）与 `states[].snapshot?`（`SpecSnapshotRef`），schema 版本不变；`patchSpecState(ctx, {screenId, stateId, pageState?, snapshot?})` 走与 `patchQuestion` 相同的手动编辑路径（重算 section 指纹、`writeEdited`、保留图）。写回点：promote 路由（`states[].axes.spec` 为 spec state id 时）与 run 结束钩子（agent 建出的状态同理，`variant_states_recorded.specStates`）。
- **截图进需求说明**：`POST …/files/<page>/variants/snapshots` body `{states:[{state, specStateId?}], viewport?}`：为 spec state 写 `snapshot = {id: specStateSnapshotId(screenId, stateId) = 'state-<screenSlug>-<stateId>'（>64 截断加 hash）, src: page, state, selector:null, viewport}` + `pageState`，整批一次 `patchSpecStates` 写入（快照 id 与 annotations 同一命名空间，撞另一所有者 409），然后调 `specSnapshots.sync(doc=docs/project.spec.html, ids)`。`specStateId` 必填，除非 spec 已显式 `pageState` 映射该页面状态——名字启发式永不固化为显式映射（400 `SPEC_STATE_REQUIRED`）。三面：网格格子按钮、`od page snapshot <p> <f> --state <s> --spec-state <id> [--viewport WxH] [--json]`、MCP `attach_variant_snapshot`。`renderStateMachine` 为带 snapshot 的 state 输出 `<figure data-od-snapshot … data-od-spec-state>`，与 annotations 的快照同一套 lock / `od-snapshots/` 存储。页面不能按名显示的状态 409 `VARIANT_STATE_NOT_ADDRESSABLE`。网格格子「截图进需求说明」（可寻址且对应 spec state 的格子）。
- **H6**：`DevHandoffPage.variants?: DevHandoffPageVariant[]`（state/label/axes/apply page|copy/source/file/conformance/conformanceScope/screenshot；md 里 `scope:'page'` 写成 "page-level check (shared by the page's states)"，不冒充该状态的裁决），`GET /dev-handoff?variants=none|indexed|all`（默认 `indexed`，开放问题 6 取 indexed），`od handoff bundle --variants`，MCP `get_handoff {includeVariants}`（默认 false → none）。索引来自文件列表自带的 sidecar（零额外读）；`all` 用扫描页面时已在手的 HTML 跑 `discoverPageStates`；截图只取 Flow 已有的状态节点捕获，不触发捕获。`DESIGN-HANDOFF.md` 新增「## Page states」小节，`DESIGN-MANIFEST.json` `pageFacts[].states`。
- **A3**：`fixtureModifierClasses(fixtureHtml, 'fx-…')` 从 `.row`（按深度截取，行内嵌套 div 不会提前截断）下主标签根元素枚举修饰类（最常见非 `is-*` 类为 base，同 base 的根上非全员类为修饰），再**按前缀分家族**（`b-*` 一组、无前缀的 `sm`/`auto` 一组，≥2 个才成轴）；`discoverComponentVariantAxes({html, fixtureHtml, manifest})` 对页面 `data-od-component="lib/name"` 且 manifest 有 `fixture` 的实例每个家族各出一条 `confidence:'low'`、`selectedByDefault:false` 的 `component` 轴（`class` op 换修饰类，≤6 条）。manifest 日后有 `components[].variants[]` 时在此函数换来源。route 只在页面含 `data-od-component=` 时读 DS 包。
- **V2 复审 8/9**：用户行与会话标题改为产品措辞 `buildVariantExpansionSummary`（中文，同 H4 summary 模式），模型消息不再提 "system prompt"；`od page expand --states` 接受 label。

### 3.4 wireframe → 高保真

与 H3 衔接而不是 H5 自己的事：高保真化走「基于样板页」（`designTemplate`）的 run；H5 只保证展开时**变体继承原页的 `basedOn`**（不另写），并在网格里显示同一枚样板页芯片。不在本规格扩展。

## 4. UI

入口（两处，同一动作）：

1. **页面查看器工具栏**：在「组件标注」开关旁加「展开状态」按钮（图标 `layout-grid-line`），HTML 页且非 deck 时显示。
2. **页面标签右键菜单**：目前不存在页面级右键菜单（只有 Flow 节点有）；V1 **不新增**右键菜单，改为在 Flow 节点菜单已有的「展开变体」旁加「在网格里查看…」跳到同一视图。右键菜单留作开放问题（§8）。

**选轴面板**（`Dialog`，与 H3 选择器同一骨架）：

- 左：轴列表，每条 `[复选] 轴名 · 来源角标 · 值芯片（≤4 已选，多余折叠「+N」）`；底部「添加状态…」（A4）。
- 右：预估「将生成 N 张」+ 超限提示与「分组 / 抽样」两个一键方案（§2.5）。
- 页脚「展开」。

**网格视图**（替换查看器主区域，同一 `FileWorkspace` 页签内，工具栏显示「返回单页」）：

- 二维时：行 = 第一条轴，列 = 第二条轴，行列表头显示值标签；第三条轴变成顶部页签（分组）。一维时单行。
- 每格：缩略 iframe（`sandbox="allow-scripts"`，与 H2/H3 同策略）+ 左上值标签 + 右上 **H1 徽标**（复用 `conformance-badge` 的三态：合规 / N 问题 / 未检查）+ 右下来源角标（§2.3：「页面状态」「已切换」「需要 AI 补稿」）。
- 格子悬停：放大预览（复用 H3 卡片的 300px 浮层）+ 操作：「打开此状态」（查看器切到 `?od-state=`，srcDoc 可带桥）、「提升为页面状态」（§3.2）、「截图进需求说明」（在对应 screen 的注解节追加一条 `data-od-snapshot` 引用 → 走 H4 的 `POST /spec/update{mode:'sections'}`）、「生成这张」（agent 路径，仅「需要 AI 补稿」格）。
- 顶部汇总条：`N 张 · M 处规范问题 · K 张待生成`；点击 M 打开 H1 侧栏，列表按变体分组。
- 需求说明已有 screen 时，右上角显示「状态覆盖 a/b」（§6）。

**降级形态**（chat AGENTS 规约同款要求）：

| 缺什么 | 形态 |
|---|---|
| 没发现任何轴 | 面板只剩「添加状态…」与说明「这一页没有可切换的控件或已声明的状态」 |
| 没有设计系统 | 徽标不画；汇总条不显示规范数 |
| 没有需求说明 | 不显示覆盖率；无 spec 轴 |
| 某格页面无反应 | 格子灰底 + 「这个状态页面没有反应」+「让 AI 做出这个状态」 |
| 导入文件夹项目 | 「提升」与 `add-state` 不可用，只有 `copy-page` |

文案进 `variantExpansion.*` i18n（zh-CN/zh-TW/ja 真翻，其余 fallback 文件，与 H2/H3 同）；新组件 `components/variant-expansion/{AxisPickerDialog,VariantGrid,VariantCell}.tsx` + CSS Module；纯函数（轴发现、命名、裁剪、网格布局）进 `runtime/variant-expansion/*.ts` 并有无 jsdom 的单测。

## 5. CLI 与 MCP

同一 `/api/*`：

```
GET  /api/projects/:id/files/<file>/variants/axes       → VariantAxesResponse（§6 DTO）
POST /api/projects/:id/files/<file>/variants/plan       body {axes:[{id,values[]}], limits?} → VariantPlanResponse（组合、裁剪、每格 apply 路径）
POST /api/projects/:id/files/<file>/variants/check      body {state, html}（变体 DOM 快照）→ DesignConformanceReport（薄封装 /api/artifacts/lint，加 state 键缓存）
POST /api/runs  … variantExpansion                       （agent 路径）
GET  /api/projects/:id/files/<file>/variants             → VariantsIndexResponse（sidecar 索引 + 发现到的状态 + spec 覆盖）
```

CLI（`apps/daemon/src/cli.ts`，`od page` 下，与 `components|annotate|create|based-on` 同组）：

```
od page expand <projectId> <file> [--axis name=a,b,c]… [--max <n>] [--plan] [--json]
    无 --axis：列出发现的轴与值（= /variants/axes）。
    有 --axis：算组合（/variants/plan）；--plan 只打印；否则对每个「需要 AI 补稿」的状态启动 add-state run（≤8/次，--copy 改走 copy-page），
    对能前端切出的状态不做事（它们不是文件）。退出码：0 成功；3 组合超限（打印分组建议）。
od page variants <projectId> <file> [--json]          = /variants（状态索引、覆盖率、每状态规范摘要）
od page check <projectId> <file> --state <s> [--json]  渲染该状态（daemon 端 FlowProbePage）并送检 → 报告
```

MCP（`apps/daemon/src/mcp.ts`，只读 + 一个写）：`list_variants {projectId,file}`（= `/variants`）、`expand_variants {projectId,file,axes[],mode?}`（= `od page expand`，返回 plan 与启动的 runId；写操作，归 `START_RUN` 同一权限档）。

`--json` 全部回传 DTO 原样；人话输出不含 `od-state`/选择器。

## 6. 与 H1 / H4 / H6 的衔接

**H1 规范**：每个变体一份 `DesignConformanceReport`（§3.1 步骤 2）。sidecar 缓存从「每页一条摘要」扩为「默认态一条 + `byState: Record<state, DesignConformanceCachedSummary摘要>`」（只存 `summary` 与 `sourceSha256`，每条 ≈120B，24 态 ≈3KB，在 16KB 内）。H1 侧栏新增「按状态」分组；徽标在网格里按格显示，单页查看器显示当前状态的。

**H4 需求说明**：

- **状态覆盖率**：对每个 screen，`stateMachine.states[]` 中有对应页面状态（§2.2 映射）的比例 `covered/total`，缺的列为「还没有稿的状态」，点一下即进入选轴面板并预选 spec 轴的那些值 → agent 路径。`SpecOutdatedReport` 不改；覆盖率是 `GET /variants` 的字段，不是 outdated 原因（它不是「过期」，是「缺」）。
- **截图进需求说明**：追加 `data-od-snapshot` 引用 `{src: page, state, viewport}` 到该 screen 的 annotations 节（已有机制），不新造。
- **D4**（V3）`states[].pageState` 显式映射字段。

**H6 交付包**：`DevHandoffPage` 加 `variants: Array<{ state, label, axes, apply: 'page'|'copy', conformance: summary|null, screenshot?: DevHandoffScreenshot }>`；`DESIGN-HANDOFF.md` 的页面表后加「## 页面状态」小节（每页列状态与规范结果）；`DESIGN-MANIFEST.json` 的 `pageFacts[].states`。截图沿用 Flow 节点捕获（`state !== null` 不再跳过，但只取网格里出现过/sidecar 索引里的状态，避免捕获所有发现到的状态把包撑大）。MCP `get_handoff` 的 `includeVariants` 默认 false。

## 7. 契约草案（`packages/contracts/src/api/variant-expansion.ts`）

```ts
export const VARIANT_EXPANSION_LIMITS = {
  valuesPerAxis: 4, axes: 3, variants: 24, hardCap: 64, agentStatesPerRun: 8,
} as const;

export type VariantAxisSource = 'controls' | 'page-state' | 'spec' | 'component' | 'manual';
export type VariantApply = 'dom' | 'od-state' | 'agent';

export interface VariantAxisValue {
  id: string;            // 稳定 id（option value / state id / 规范化标签）
  label: string;         // 设计师看到的
  apply: VariantApply;   // 这个值怎么到达
  op?: VariantDomOp;     // apply==='dom' 时的操作
  specStateId?: string;  // 来源为 spec 时
}
export interface VariantAxis {
  id: string; label: string; source: VariantAxisSource;
  values: VariantAxisValue[];        // 已裁剪到 ≤valuesPerAxis
  moreValues?: VariantAxisValue[];   // 被裁掉的，面板可选回
  elementId?: string;                // controls/component 轴所在元素的 data-od-id
  selectedByDefault: boolean;
}
export type VariantDomOp =
  | { kind: 'select'; selector: string; value: string }
  | { kind: 'check'; selector: string; checked: boolean }
  | { kind: 'radio'; selector: string }
  | { kind: 'tab'; selector: string }
  | { kind: 'attr'; selector: string; name: string; value: string | null }
  | { kind: 'class'; selector: string; add?: string[]; remove?: string[] }
  | { kind: 'text'; selector: string; text: string }
  | { kind: 'hidden'; selector: string; hidden: boolean };

export interface VariantAxesResponse { file: string; axes: VariantAxis[]; pageStates: string[]; specScreenId?: string }

export interface VariantRef { file: string; state: string; label: string; axes: Record<string, string> /* axisId → valueId */; apply: VariantApply; ops?: VariantDomOp[] }
export interface VariantPlanResponse {
  file: string; axes: VariantAxis[]; variants: VariantRef[];
  groups?: Array<{ fixed: Record<string,string>; variants: VariantRef[] }>;   // 分组方案
  overflow?: { total: number; suggestion: 'group' | 'sample' };
  layout: { rowsAxis?: string; colsAxis?: string; tabsAxis?: string };
}

/** sidecar `metadata.variants`（原页） */
export interface PageVariantsIndex {
  version: 1;
  states: Array<{ state: string; label?: string; axes?: Record<string,string>; source: 'page' | 'agent' | 'promoted'; at: string; runId?: string }>;
  copies?: Array<{ state: string; file: string }>;  // copy-page 副本
  manualAxes?: VariantAxis[];                       // A4
}
/** sidecar `metadata.variantOf`（copy-page 副本） */
export interface PageVariantOf { version: 1; file: string; state: string; axes: Record<string,string>; at: string; runId?: string }

export interface VariantsIndexResponse {
  file: string; index: PageVariantsIndex | null; discoveredStates: string[];
  conformanceByState?: Record<string, DesignConformanceSummary>;
  specCoverage?: { screenId: string; covered: string[]; missing: Array<{ id: string; label: string }> };
}

/** ChatRequest 扩展 */
export interface ChatVariantExpansionRef { file: string; mode: 'add-state' | 'copy-page'; states: Array<{ state: string; label: string; axes: Record<string,string>; hint?: string }> }

/** 桥消息 */
export const VARIANT_APPLY_MESSAGE = 'od:variant-apply';     // {state, ops[]}
export const VARIANT_APPLIED_MESSAGE = 'od:variant-applied'; // {state, applied: number, failed: Array<{op, reason}>, changed: boolean}
```

`DevHandoffPage.variants`、`DesignConformanceCachedSummary.byState`、`StateMachineBody.states[].pageState?`（V3）是对既有 DTO 的加字段。

## 8. 验收场景与切片

### 验收场景（每条可做成红测）

1. **A1 纯前端，二维**：dce6「告警策略」列表页（有 `select` 过滤器 + Tab），选「状态 Tab」×「只读开关」→ 网格 3×2，每格规范徽标；`od page expand --axis … --plan --json` 返回同样 6 个 `VariantRef`，`apply` 全为 `dom`，无 run 启动。
2. **页面自带状态**：带 `?od-state=empty|loading` 的列表页：轴「页面状态」值 3 个，格子以 srcDoc 渲染且 `od:conformance-reveal` 能高亮（证明 `namedStatePreviewOnly` 限制解除）；主查看器打开 `?od-state=empty` 时规范侧栏可用。
3. **页面无反应 → agent**：`select` 没有监听的页，格子标「页面没有反应」；点「生成」→ 一个 `add-state` run（假 agent 写入 `data-od-state="x"` 分支）→ 钩子发现新状态、sidecar `variants.states[]` 含 `{state:'x', source:'agent', runId}`、`byState.x` 有规范摘要；缺一个状态时 `variant_state_missing` 诊断。
4. **裁剪**：5 轴 × 6 值的构造页：默认 3 轴 × 4 值 = 64 → 提示分组；选分组后 4 组 × 16；`--axis` 传 5 轴时 CLI 退出 3 并打印建议；硬上限 64 以上「展开」禁用。
5. **spec 覆盖率**：需求说明 screen 有 `states: [draft, submitted, approved]`，页面只有 `draft`（默认）与 `approved`（`od-state`）→ `specCoverage.missing=[submitted]`；网格右上「状态覆盖 2/3」；点「还没有稿」预选 spec 轴 → run。
6. **导入文件夹项目**：只能 `copy-page`；副本 `pages/x.variants/empty.html` sidecar `variantOf`；`GET /raw/x.html?od-state=empty` 返回副本；Flow 节点 `page=x.html&state=empty` 截图成功。
7. **交付包**：`od handoff bundle` 后 `handoff.json.pages[].variants` 含上面的状态与规范摘要；`DESIGN-HANDOFF.md` 有「页面状态」小节；`get_handoff {includeVariants:true}` 一致。
8. **多用户/权限**：`/variants/*` 全部走 `authorizeProjectRequest`，`teamMirrorRevokedAt → 404`，`.variants/` 目录不可通过 `POST /files` 写 `variantOf`（daemon-owned 元数据）。

### 切片

**V1 纯前端展开 + UI**（contracts DTO、轴发现 A1/A4、`variant-apply` 桥、`UrlLoadDecision.variantApply`、网格与选轴面板、`/variants/axes|plan|check`、每格 H1 徽标、「提升为页面状态」确定性脚本、`od page expand --plan` / `od page variants`、MCP `list_variants`）。
红测：contracts 轴发现（select/tab/checkbox/radio/`data-od-state`，去 `<style>/<script>`，label 解析顺序）、命名合法化与 64 字符截断、裁剪与分组/抽样算法；web 桥 jsdom 测试（`select` 派发 `change`、`od-state` 写进 URL 早于页面脚本、`changed` 判定、HOST_NODES 不触发）；`file-viewer-render-mode` 新禁用项；网格组件行为（格数、表头、徽标三态、降级形态）；daemon `/variants/*` 真实路由（权限、revoked、非 HTML 400）；CLI stub 测试。

**V2 agent 重生成路径**（`ChatRequest.variantExpansion`、共享提示指令三路注入、run 结束钩子（发现 + 送检 + sidecar）、`copy-page` 与 `/raw?od-state` 重定向、`od page expand` 启动 run、`expand_variants` MCP、格子「生成这张」）。
红测：五条提示路径快照（同 H3 `design-template-page.test.ts` 模具）；真实 run（假 opencode 写 `data-od-state` 分支）→ 诊断/索引/缓存断言；缺状态诊断；导入项目拒绝 `add-state`；重定向路由；8 个/次上限。

**V3 spec 覆盖率 / handoff 衔接 / 组件变体**（`specCoverage`、`states[].pageState` 映射字段、「截图进需求说明」、`DevHandoffPage.variants` 与 md/manifest 小节、A3 组件轴）。
红测：覆盖率计算（显式映射 > 名字规范化 > 缺）；handoff 服务计数（不多读文件：每页一次读）；md 渲染快照；A3 从 dce6 `components.html` 的 `fx-buttons` 枚举出修饰类轴。

## 9. 开放问题

1. **页面标签右键菜单**：仓库里页面级右键菜单不存在；是否借 H5 之机加一个（会影响 `FileWorkspace` 页签交互的整体设计），还是只走工具栏 + Flow 节点菜单？建议 V1 只走后两者。
2. **`od-state` 写进 URL 的副作用**：`history.replaceState` 改 `location.search` 对少数读 `location.href` 做路由的原型页可能有影响；备选是把 `URLSearchParams.prototype.get` 在桥里包一层（更侵入）。需要在真实 dce6 页上试。
3. **spec state ↔ page state 映射的归属**：写在需求说明（`pageState`，D4）还是页面 `data-od-state-spec="<stateId>"`？前者不改用户 HTML，后者让发现器一次拿全。倾向前者。
4. **A3 组件轴的价值**：manifest 没有结构化 variant，fixture 枚举精度有限；是否等 dce6 manifest 增加 `components[].variants[]`（与 H3 `templates[]` 同为手工层）再做？若是，A3 的 contracts 形状应现在定下、实现后置。
5. **copy-page 副本在历史（F13e）与 GitLab（F14）里的身份**：副本是普通文件，会进版本/own line；是否需要在需求说明与 Flow 之外也让「删除原页」级联删副本？
6. **变体截图体积**：H6 包里每页若 24 张截图会膨胀；是否只打包「网格里勾选过」的状态（sidecar 索引），还是加 `--variants=none|indexed|all`？建议默认 `indexed`。
7. **高保真化**：wireframe 页展开的变体是否自动继承 `basedOn`（§3.4 说继承），以及「让所有变体一起高保真化」是否值得做成一个 run（多状态一次性）——与 H3「切换样板页」是同一个「批量改版」问题，建议一起决定。
