# 需求说明 2.0（H4）— 设计文档

状态：设计稿，§9 已于 2026-11-02 定案，可派发实现。
上游计划：`.tmp/plans/design-handoff-plan-2026-11-01.md` §1 H4、§5（JSON 为事实来源已拍板）。
相关已上线切片：H1 规范检查（`services/design-conformance/`）、H2 组件标注（`data-od-component`，
`services/design-components/`）、S10 Flow 画布（`od-flow/flow.json`）、F13e 版本历史
（`services/project-history/`）、快照冻结（`services/spec-snapshots.ts`）。

本文只做设计：给出 schema、接口签名、示例 JSON、提示词形态与切片；不含实现代码。

---

## 0. 一句话

把今天**一次性生成的 HTML 需求文档**（`skills/prototype-spec-doc` 写出的
`docs/project.spec.html`）升级为**以 `docs/project.spec.json` 为事实来源、HTML 由宿主确定性渲染、
按节（section）携带来源引用并可选择性重生成**的需求说明。目标读者是产品与设计师；
开发侧通过 JSON（CLI / MCP）消费流程、状态机、规则、字段与验收条件。

三条硬约束（来自用户 memory 与 §5 决定）：

1. **JSON 是唯一事实来源**。模型从不直接写 `project.spec.html`；HTML 永远是 JSON 的渲染结果。
2. **选择性传播，绝不静默覆盖**。页面变更后只标记受影响的节「已过期」，用户勾选后只重生成勾选的节，
   未勾选节**字节不变**（JSON 中对应对象不变，HTML 中对应片段不变）。
3. **双轨**。每个能力同时有 web UI 与 `od doc spec …` 子命令，走同一组 `/api/projects/:id/spec*` 端点。

---

## 1. 现状基线（代码指针）

| 现有物 | 位置 | 对 2.0 的意义 |
|---|---|---|
| 文档生成提示 | web `apps/web/src/documents/project-document.ts:18` `buildProjectDocumentGenerationPrompt(flow, documentFiles)`；contracts `runtime/spec-snapshots.ts:490` `buildSpecDocGenerationPrompt` | 用户提示（user message）的拼装今天在 web；2.0 把它下沉到 contracts，CLI 与 web 共用 |
| 交付意图 | `packages/contracts/src/runtime/project-document-delivery.ts`：`deliveryIntent:'project-document'`，`PROJECT_DOCUMENT_PATH='docs/project.spec.html'`，issues 枚举；daemon `services/project-document-delivery.ts:9` `validateProjectDocumentDelivery`；`server.ts:20499` 在 `commitRunVersionBeforeSuccess` 之后调用 | 2.0 沿用这个 run 级「交付意图 + run 结束校验 + 盖章到助手消息」骨架，把校验对象换成 JSON |
| 快照冻结 | contracts `runtime/spec-snapshots.ts`：`SpecSnapshotRef/LockEntry/Lock`，状态 `fresh/stale/missing/broken`，锁文件 `od-snapshots/docs__project.spec/snapshots.lock.json`，`applySpecSnapshotImages` 改写 `<img data-od-snapshot-img>`；daemon `services/spec-snapshots.ts:95` `createSpecSnapshotService` | 截图机制原样复用；渲染器要**读锁文件**，重渲染后不丢已冻结图片 |
| 页面指纹 | `apps/daemon/src/services/prototype-dependencies.ts:162` `fingerprintPrototype`（页面 + 本地 CSS/JS/图） | `sourceRefs[].fingerprint` 直接用它 |
| Flow | contracts `api/project-flow.ts`：节点 id `page=…&state=…&viewport=WxH`（`normalizePrototypeStateReference`），边 id `edge-<24hex>`；`ProjectFlowResponse.sourceDigest`；daemon `services/project-flow.ts` `FLOW_FILE='od-flow/flow.json'` | 流程节引用 flow 节点/边 id 与 `sourceDigest` |
| 版本历史 | `services/project-history/index.ts:231` `ProjectHistoryService.compare(project, from, to)` → `ProjectVersionFileChange[]`（`from/to` 可为 `'working'`）；版本 id 为 40 hex（`ProjectVersionId`）；`commitRun` 在 `server.ts:15060`；`onVersion` → SSE `history-changed`（`server.ts:9970`） | 变更检测的数据源与通知源 |
| 元素标识 | 生成要求 `data-od-id`（`packages/contracts/src/prompts/official-system.ts:62`）；daemon 无索引；`design-components/recognize.ts` 提取 `odId`；评论锚点 `api/comments.ts:64` `anchored/reanchored/stale/lost` | 标注绑定 `data-od-id`；「元素消失」沿用评论的 `lost` 词汇 |
| 组件标注 | `services/design-components/index.ts` `recognizeDesignComponents`、`GET …/files/<f>/components` → `PageComponentInstance{ref, lib, name, displayName, elements:{odId,selector}[]}`；web `runtime/component-marks-bridge.ts` `od:component-marks / od:component-highlight` | 标注的组件名由 daemon 从页面读取，不信任模型 |
| 一个来源三条路 | `packages/contracts/src/prompts/deck-framework.ts:573`；`design-components.ts:22` `renderDesignComponentMarksDirective(catalog)`（daemon `system.ts:1298`、contracts `system.ts:526`、`od-next-strategy.ts:655`） | 需求说明指令照此形态 |
| 升级 review→apply | `packages/contracts/src/design-runtime/design-system-upgrade.ts:55/74`：`DesignSystemUpgradeReviewSchema{…, baseDigest, planDigest}`，apply 带 `{reviewId, baseDigest, planDigest, plan}`；web `settings/DesignSystemUpgradesSection.tsx` 是逐行按钮 + 「应用全部无影响项」，**没有复选框** | 「先看影响、再按原样应用、用 digest 防过期」的形态照搬；复选框是 H4 新做的 UI |
| run 结束钩子 | `server.ts` `annotateDesignComponentsBeforeSuccess`(L14920) → `captureChatArtifactsBeforeSuccess`(L14840) → … → `commitRunVersionBeforeSuccess`(L15060) → 文档交付校验(L20499)；`outcome.diff.touchedPaths` 等来自 `run-artifact-fs.ts:335` | 2.0 的合并写回与过期计算挂在这条链上 |
| daemon 自起 run | `internalRunCreation.start(run, {body, requestAnalyticsContext}, starter, actor)`（Orbit 示例 `server.ts:20705`） | 节级重生成 run 的启动方式 |
| CLI | `cli.ts:941` `runDoc`：`generate`、`snapshots status|sync`；`--json` 约定；`od mcp` 工具表 `apps/daemon/src/mcp.ts:362` `TOOL_DEFS` | 新子命令与 MCP 工具挂载点 |
| 模板 | `skills/prototype-spec-doc/assets/template.html`（header.doc / ol.flow / .step + figure.snap / section.states / 字段表 / ol.questions）；`design-templates/wireframe-annotated/example.html`（`.pin` ①② 绝对定位 + `aside.spec .spec-row`）；`pm-spec/example.html` | 渲染器样式基线 |

今天的缺口（计划 §0 C）：HTML 不可机读；标注未绑定元素；页面改后不会选择性更新；
`project.spec.html` 一旦由模型整篇重写，所有节同时被覆盖。

---

## 2. 事实来源与 schema

### 2.1 文件与归属

| 路径 | 归属 | 写入者 | 说明 |
|---|---|---|---|
| `docs/project.spec.json` | 项目数据，进版本历史 | **只有 daemon**（合并写回） | 事实来源 |
| `docs/project.spec.html` | 项目数据，进版本历史 | **只有 daemon**（渲染器） | 由 JSON + 快照锁渲染；模型不得写 |
| `docs/diagrams/spec-*.html` | 项目数据 | daemon（渲染器从 JSON 派生 Archify 输入并渲染） | 流程图 / 状态图 |
| `od-spec/draft.json` | daemon 保留目录（同 `od-flow/`，加入 `IGNORED_PROJECT_DIR_NAMES` 与 F14 保留路径表） | **模型** | 生成 run 的产物：一组节；合并后删除 |
| `od-spec/outdated.json` | daemon 保留目录 | daemon | 过期计算缓存（可重建） |
| `od-snapshots/docs__project.spec/` | 既有 | daemon | 快照锁与图片，不变 |

`docs/project.spec.json`、`.html` 与派生图 `docs/diagrams/spec-*.html` 是 daemon 拥有的文件：`POST /files` 拒绝写入
（JSON 任何时候；HTML 与图在 spec.json 存在后，旧 `prototype-spec-doc` 路径下线前仍可直写 HTML），agent 直写在 run 终态
（成功、失败、取消）都被还原到已记录版本（`project_spec_write_reverted` 诊断；合并器写过的路径记在
`run.projectSpecWrittenPaths` 免于还原），模型只能写 `od-spec/draft.json`。
这是「绝不静默覆盖」的底层保证：即使模型不听话，事实来源也只会经过 daemon 的合并器。

### 2.2 schema 位置与命名

- contracts：`packages/contracts/src/api/project-spec.ts`（zod schema + 导出类型，zod 3.25 已是 contracts 依赖；
  与 `design-system-upgrade.ts` 同风格）。DTO 与 HTTP 形状同文件。
- 纯函数：`packages/contracts/src/runtime/project-spec.ts`（节 id 规则、fingerprint、合并、过期判定、
  渲染输入整理）；`packages/contracts/src/runtime/project-spec-render.ts`（HTML 渲染器，纯字符串）。
- 常量：`PROJECT_SPEC_PATH = 'docs/project.spec.json'`；既有 `PROJECT_DOCUMENT_PATH` 保留为渲染产物路径。
- 顶层 `version: 2`；现有 `project.flow-summary.json`（version 1）继续独立存在（§7.2）。

### 2.3 结构概览

```
ProjectSpec
├─ meta               标题 / 概要 / 状态芯片 / 负责人 / 语言
├─ flow               引用 od-flow：sourceDigest + 使用到的 nodeIds / edgeIds + 步骤序列
├─ screens[]          每屏（= 一个 Flow 节点或一组同页面节点）
│   └─ sections{}     按 kind 固定一节：purpose / entryExit / stateMachine / rules /
│                     fields / acceptance / annotations / questions
└─ questions[]        跨屏的待确认问题（屏级问题放在 screen.sections.questions）
```

**节（Section）是传播与重生成的最小单位。** 每屏的 8 种节各最多一个，节 id 由位置决定、
不由模型起名，因此 id 天然稳定、合并天然确定：

```
<screenId>.<kind>              例：screen.order-list.fields
feature.overview               功能级概览（meta.summary 之外的长文）
flow.<flowSlug>                流程节（一条业务流程一节；多数项目只有一条）
questions                      全局待确认问题
```

`screenId` = `screen.<slug>`，slug 由 daemon 从 Flow 节点 `title` 生成（NFKC、kebab、去重加 `-2`），
一旦写入不再改名（标题变更只改 `screen.title`）。模型在 draft 里引用已有 `screenId`；
新屏由模型提供 `proposedSlug`，daemon 定稿。

### 2.4 节的公共外壳（SectionEnvelope）

```ts
interface SectionEnvelope<K extends SectionKind, B> {
  id: string;                     // 见 2.3，正则 /^[a-z][a-z0-9.-]{1,120}$/
  kind: K;
  body: B;                        // 各 kind 的正文，见 2.5
  sourceRefs: SourceRef[];        // 生成时依据的页面与版本；可为空（纯推理节）
  generatedAt: string;            // ISO 8601；仅在该节被（重）生成时更新
  generatedBy: { runId: string; agentId: string } | { manual: true };
  fingerprint: string;            // sha256(canonicalJSON({id, kind, body, sourceRefs}))，不含时间与 runId
  state?: 'draft';                // 仅合并失败回退时出现（§3.5）
}

interface SourceRef {
  file: string;                   // 项目相对路径，页面文件
  state?: string;                 // 对应 Flow 节点的 state（可空）
  versionId: string | null;       // F13e 版本 id（40 hex）；历史关闭/只读导入时为 null
  fingerprint: string;            // fingerprintPrototype(file) 结果
  elementIds?: string[];          // 该节引用到的 data-od-id（annotations/fields/rules 节填写）
}
```

- `fingerprint` 让「未勾选节字节不变」可被验证：合并后对比 `fingerprint` 相等即对象未动。
- 文档级 `ProjectSpec.fingerprint = sha256(所有节 fingerprint 按 id 排序拼接)`，用作更新请求的 CAS 基线。

### 2.5 各 kind 的 body

```ts
type SectionKind =
  | 'overview' | 'flow' | 'purpose' | 'entryExit' | 'stateMachine'
  | 'rules' | 'fields' | 'acceptance' | 'annotations' | 'questions';

interface FlowBody {
  flowSourceDigest: string;                 // 生成时 GET /flow 的 sourceDigest
  steps: Array<{
    n: number; title: string; summary: string;
    nodeId: string;                         // od-flow 节点 id（page=&state=&viewport=）
    screenId: string;                       // 对应 screens[].id
    via?: string[];                         // od-flow 边 id（edge-…），到下一步
  }>;
  branches?: Array<{ from: number; to: number; condition: string; edgeIds: string[] }>;
}

interface PurposeBody { text: string; userGoal: string; roles?: string[] }

interface EntryExitBody {
  entry: Array<{ text: string; fromNodeId?: string; edgeIds?: string[] }>;
  exit:  Array<{ text: string; toNodeId?: string;   edgeIds?: string[]; outcome: 'success'|'cancel'|'error'|'other' }>;
}

interface StateMachineBody {
  entity: string;                           // 核心实体，如「订单」
  states: Array<{ id: string; label: string; meaning: string; terminal?: boolean; lane?: string }>;
  events: Array<{ id: string; label: string }>;
  transitions: Array<{
    from: string; event: string; to: string;
    guard?: string;                         // 守卫条件（自然语言）
    actions?: string[];                     // 动作/副作用（自然语言）
    elementIds?: string[];                  // 触发该事件的控件 data-od-id
  }>;
}

interface RulesBody {
  rules: Array<{
    id: string;                             // r1, r2…（节内唯一）
    text: string;                           // 业务规则
    kind: 'business'|'validation'|'permission'|'edge-case';
    elementIds?: string[];
    fieldIds?: string[];                    // 引用 fields 节的字段 id
  }>;
}

interface FieldsBody {
  fields: Array<{
    id: string;                             // 节内唯一，kebab
    label: string;
    source: 'user-input'|'system'|'derived'|'external';
    required: boolean;
    format?: string;                        // 「手机号，11 位」「金额，两位小数」
    example?: string;
    elementId?: string;                     // 对应控件 data-od-id
    component?: ComponentRef;               // 见 2.6，由 daemon 填
  }>;
}

interface AcceptanceBody {
  scenarios: Array<{
    id: string;                             // a1, a2…
    title: string;
    given: string[]; when: string[]; then: string[];
    ruleIds?: string[]; stateIds?: string[]; elementIds?: string[];
  }>;
}

interface AnnotationsBody {
  snapshot: SpecSnapshotRef;                // 该屏的截图引用（id/src/state/selector/viewport），与锁文件一致
  items: Array<{
    n: number;                              // 编号 pin（屏内从 1 起）
    elementId: string;                      // data-od-id（必填）
    component?: ComponentRef;               // 由 daemon 从页面 data-od-component 读出，模型不填
    label: string;                          // 元素名（产品语言）
    note: string;                           // 交互 / 展示规则
    ruleIds?: string[]; fieldIds?: string[]; eventIds?: string[];
    anchor?: 'present'|'lost';              // daemon 维护：元素是否仍在页面中（沿用评论 lost 词汇）
  }>;
}

interface QuestionsBody {
  items: Array<{
    id: string;                             // q1…
    text: string;
    status: 'open'|'answered'|'dropped';
    answer?: string;
    answeredVia?: 'question-form'|'manual'|'run';
    sourceMessageId?: string;               // <question-form> 所在助手消息 / 回答消息
    elementIds?: string[];
  }>;
}
```

### 2.6 与 H2 对齐的组件引用

```ts
interface ComponentRef { lib: string; name: string; displayName?: string; libDisplayName?: string }
```

`annotations.items[].component`、`fields[].component` 由 daemon 在**合并时**按 `elementId` 查页面上
`[data-od-id]` 自身或最近祖先的 `data-od-component="<lib>/<name>"`，经 `loadDesignComponentCatalog`
补全显示名。模型若写了 `component`，daemon 以页面为准覆盖。HTML 渲染时按用户要求只显示
「dao-style · 按钮」这类显示名；`tag`/选择器进可折叠「开发信息」。

### 2.7 顶层与示例

```ts
interface ProjectSpec {
  version: 2;
  projectId: string;
  fingerprint: string;                      // 2.4
  updatedAt: string;
  meta: { title: string; summary: string; status: 'draft'|'review'|'approved'; owner?: string; lang: string;
          facts: Array<{ label: string; value: string }> };
  flow: SectionEnvelope<'flow', FlowBody>;
  overview?: SectionEnvelope<'overview', { text: string }>;
  screens: Array<{
    id: string; title: string;
    nodeIds: string[];                      // 该屏覆盖的 od-flow 节点（同页面不同 state）
    file: string;                           // 主页面文件
    sections: Partial<{
      purpose: SectionEnvelope<'purpose', PurposeBody>;
      entryExit: SectionEnvelope<'entryExit', EntryExitBody>;
      stateMachine: SectionEnvelope<'stateMachine', StateMachineBody>;
      rules: SectionEnvelope<'rules', RulesBody>;
      fields: SectionEnvelope<'fields', FieldsBody>;
      acceptance: SectionEnvelope<'acceptance', AcceptanceBody>;
      annotations: SectionEnvelope<'annotations', AnnotationsBody>;
      questions: SectionEnvelope<'questions', QuestionsBody>;
    }>;
    retired?: boolean;                      // 页面已删除：保留历史，渲染为灰色
  }>;
  questions?: SectionEnvelope<'questions', QuestionsBody>;
}
```

示例（节选，一屏两节）：

```json
{
  "version": 2,
  "projectId": "p_7Hk2",
  "fingerprint": "3f9c…",
  "updatedAt": "2026-11-02T08:10:00Z",
  "meta": { "title": "订单审批", "summary": "运营在订单列表中筛选并审批待处理订单。",
            "status": "draft", "lang": "zh-CN",
            "facts": [{ "label": "入口", "value": "工作台 → 订单" }, { "label": "角色", "value": "运营、主管" }] },
  "flow": {
    "id": "flow.order-approval", "kind": "flow",
    "body": {
      "flowSourceDigest": "a1b2…",
      "steps": [
        { "n": 1, "title": "进入订单列表", "summary": "默认展示待审批订单。",
          "nodeId": "page=pages%2Forder-list.html&state=&viewport=1440x900",
          "screenId": "screen.order-list", "via": ["edge-0c4f2a9d1e3b7c6a5f8d9e0b"] },
        { "n": 2, "title": "打开审批抽屉", "summary": "点击「审批」查看详情并决定。",
          "nodeId": "page=pages%2Forder-list.html&state=drawer-open&viewport=1440x900",
          "screenId": "screen.order-list" }
      ]
    },
    "sourceRefs": [{ "file": "pages/order-list.html", "versionId": "9f1e…(40hex)", "fingerprint": "c0de…" }],
    "generatedAt": "2026-11-02T08:10:00Z", "generatedBy": { "runId": "run_01", "agentId": "claude" },
    "fingerprint": "77aa…"
  },
  "screens": [{
    "id": "screen.order-list", "title": "订单列表", "file": "pages/order-list.html",
    "nodeIds": ["page=pages%2Forder-list.html&state=&viewport=1440x900",
                "page=pages%2Forder-list.html&state=drawer-open&viewport=1440x900"],
    "sections": {
      "fields": {
        "id": "screen.order-list.fields", "kind": "fields",
        "body": { "fields": [
          { "id": "approve-note", "label": "审批意见", "source": "user-input", "required": true,
            "format": "文本，≤200 字", "example": "金额与合同一致，同意。",
            "elementId": "approve-note-input",
            "component": { "lib": "core", "name": "input", "displayName": "输入控件", "libDisplayName": "dao-style" } }
        ] },
        "sourceRefs": [{ "file": "pages/order-list.html", "state": "drawer-open", "versionId": "9f1e…",
                         "fingerprint": "c0de…", "elementIds": ["approve-note-input"] }],
        "generatedAt": "2026-11-02T08:10:00Z", "generatedBy": { "runId": "run_01", "agentId": "claude" },
        "fingerprint": "5e5e…"
      },
      "annotations": {
        "id": "screen.order-list.annotations", "kind": "annotations",
        "body": {
          "snapshot": { "id": "order-list-drawer", "src": "../pages/order-list.html", "state": "drawer-open",
                        "selector": null, "viewport": "1440x900" },
          "items": [
            { "n": 1, "elementId": "status-filter", "label": "状态筛选", "note": "默认「待审批」；切换后列表即时刷新。",
              "component": { "lib": "core", "name": "select", "displayName": "下拉选择", "libDisplayName": "dao-style" },
              "anchor": "present" },
            { "n": 2, "elementId": "approve-note-input", "label": "审批意见", "note": "必填；为空时「同意」不可点。",
              "fieldIds": ["approve-note"], "ruleIds": ["r2"], "anchor": "present" }
          ]
        },
        "sourceRefs": [{ "file": "pages/order-list.html", "state": "drawer-open", "versionId": "9f1e…",
                         "fingerprint": "c0de…", "elementIds": ["status-filter", "approve-note-input"] }],
        "generatedAt": "2026-11-02T08:10:00Z", "generatedBy": { "runId": "run_01", "agentId": "claude" },
        "fingerprint": "9b9b…"
      }
    }
  }]
}
```

### 2.8 校验规则（daemon 合并器执行，contracts 提供纯函数）

1. zod 结构校验（`ProjectSpecSchema.safeParse`）。
2. **id 一致性**：节 `id` 必须等于其位置推导值；`screenId`/`nodeId`/`edgeIds` 必须存在于当前
   `GET /flow` 响应（允许 `retired` 节点，标记而非拒绝）。
3. **引用完整性**：每个 `elementId` 必须在 `sourceRefs[].file`（按 `state` 渲染无关，直接解析 HTML）中以
   `data-od-id` 出现一次。用 cheerio 解析，复用 `design-components/recognize.ts` 的 `odId` 提取路径。
   缺失 → issue `dangling_element_ref{sectionId, elementId}`。
4. **节内引用**：`ruleIds`/`fieldIds`/`stateIds`/`eventIds` 在同屏对应节中可解析。
5. 大小上限：spec.json ≤ 1 MiB、screens ≤ 64、每节 items ≤ 200；超限 → `spec_too_large`。
6. `sourceRefs[].file` 必须是安全项目相对路径（沿用 `project-flow` 的路径规则），不得指向保留目录。

---

## 3. 生成

### 3.1 谁触发、谁生成

生成永远是一个带 `deliveryIntent` 的 run（复用既有 `'project-document'` 意图，扩展其请求体）：

```ts
// packages/contracts/src/runtime/project-document-delivery.ts（扩展）
type ProjectDocumentDeliveryIntent = 'project-document';
interface ProjectSpecRequest {                 // 随 POST /api/runs 的 meta 传入，daemon 落到 run.specRequest
  mode: 'full' | 'sections';
  sectionIds?: string[];                       // mode=sections 必填
  baseFingerprint: string | null;              // mode=sections 必填；full 且已存在 spec 时也带，防并发
  reason?: Array<{ sectionId: string; reasons: OutdatedReason[] }>;   // 透传给提示词
}
```

- **web**：文档模式按钮「生成项目文档」（`ProjectWorkspaceModes.tsx:35`）与 Flow 画布「AI 整理业务关系」
  （`ProjectFlow.tsx:155`）→ `mode:'full'`；文档查看器侧栏「更新所选」→ `mode:'sections'`。
- **CLI**：`od doc spec update --all | --sections <id,…> | --outdated`（§6.2）。
- 两者都调用 `POST /api/projects/:id/spec/update`（§3.4），由 daemon 组装 user message 并经
  `internalRunCreation.start` 启动 run；不再由 web 自己拼提示（今天 `project-document-generation.ts` 的拼装逻辑
  下沉到 contracts `buildProjectSpecRequestPrompt`，web 旧入口改为调这个端点）。

### 3.2 提示词：一个来源，三条路径

遵循 `deck-framework.ts` 形态，新增 `packages/contracts/src/prompts/project-spec.ts`：

```ts
export interface ProjectSpecDirectiveInput {
  mode: 'full' | 'sections';
  schemaDigest: string;                        // 指向 2.x schema 版本，写进提示让模型知道形状
  draftPath: 'od-spec/draft.json';
}
export function renderProjectSpecDirective(input: ProjectSpecDirectiveInput): string;   // 系统提示里的宿主契约
export function buildProjectSpecRequestPrompt(input: {                                 // user message
  spec: ProjectSpec | null;                    // 现有 spec（sections 模式只带被选节 + 其屏的 meta）
  flow: ProjectFlowResponse;                   // 只带相关节点/边
  pages: Array<{ file: string; versionId: string | null; fingerprint: string; html: string }>; // 最新页面
  request: ProjectSpecRequest;
  questionAnswers?: Array<{ questionId: string; answer: string; messageId: string }>;   // §7.4
}): string;
```

消费点（与 H2 同一组）：

| 路径 | 挂点 | 门控 |
|---|---|---|
| legacy classic/slim | `apps/daemon/src/prompts/system.ts`（`composeSystemPrompt` 新输入 `projectSpecRequest`） | `run.deliveryIntent==='project-document'` |
| API/BYOK | `packages/contracts/src/prompts/system.ts` 同名输入 | 同上 |
| OD Next | `packages/contracts/src/prompts/od-next-strategy.ts` → `<od-next-context kind="instruction" name="project-spec">` | 同上 |

系统指令的内容：draft 的形状与路径、「只能写 `od-spec/draft.json`，不得改 `docs/project.spec.*`」、
节 id 规则、`elementId` 必须来自页面已有 `data-od-id`、`component` 不填、语言随用户、
sections 模式下「只输出被要求的节，其它节不要出现在 draft 里」。
`apps/daemon/tests/prompts/` 增加 parity 测试：五条路径（classic/slim/contracts/两条 OD Next）在带
`projectSpecRequest` 时都含该指令、不带时都不含（照 `design-component-marks.test.ts`）。
`docs/prompt-composition.md` 的宿主契约表加一行。

`skills/prototype-spec-doc` 的 SKILL.md 相应改写为「写 draft JSON」的工作流（§7.1），
`assets/template.html` 退役为渲染器的样式来源。

### 3.3 draft 形状

```ts
interface ProjectSpecDraft {
  version: 2;
  mode: 'full' | 'sections';
  baseFingerprint: string | null;              // 必须等于请求里的值（模型照抄）
  meta?: ProjectSpec['meta'];                  // full 模式必填
  screens?: Array<{ id?: string; proposedSlug?: string; title: string; file: string; nodeIds: string[] }>;  // full 或新增屏
  sections: Array<{ id: string; kind: SectionKind; body: unknown; sourceRefs: Array<{ file: string; state?: string; elementIds?: string[] }> }>;
}
```

模型不写 `versionId`/`fingerprint`/`generatedAt`/`component`，这些全部由 daemon 在合并时填：
`versionId` 取 run 开始时的 `historyVersionId`（run 开始前记录），`fingerprint` 现算。

文本产物（`text_artifact` 执行档，plain 流）走 `<artifact identifier="od-spec-draft" type="application/json">`，
daemon 由 `captureChatArtifactsBeforeSuccess` 的同一产物流里提取并落到 `od-spec/draft.json`，之后路径相同。

### 3.4 何时生成

| 时机 | 模式 | 触发 |
|---|---|---|
| 首次 | full | 用户点「生成项目文档」/ `od doc spec update --all` |
| 按需 | sections | 用户在影响预览里勾选后「更新所选」/ `--sections` / `--outdated` |
| run 结束增量 | **不自动生成** | 设计 run 结束后只**重新计算过期**并推 SSE（§5.1），不自动起 spec run。原因：每次设计 run 后自动追加一个 LLM run 会翻倍成本并与用户正在进行的会话抢资源；用户要求的是「勾选后更新」，而非自动。预留 app-config `specAutoUpdate: 'off'|'propose'`（默认 off；`propose` 仅在聊天里插入一张「文档有 N 节过期，去更新」的卡），不做 `'auto'` |

### 3.5 run 结束：合并、校验、降级

挂在 `server.ts` 成功链上，位置：`commitRunVersionBeforeSuccess` **之前**（这样 spec.json/html 与本 run
同一个版本提交），替换今天 L20499 的 `validateProjectDocumentDelivery` 调用：

```ts
// apps/daemon/src/services/project-spec/merge.ts
interface MergeProjectSpecInput {
  projectRoot: string; request: ProjectSpecRequest; run: { id: string; agentId: string; startVersionId: string | null };
  readDraft(): Promise<ProjectSpecDraft | null>;
  readSpec(): Promise<ProjectSpec | null>;
  flow: ProjectFlowResponse;
  readPage(file: string): Promise<string | null>;
  componentCatalog: DesignComponentCatalog | null;
  snapshotLock: SpecSnapshotLock | null;
}
interface MergeProjectSpecResult {
  status: 'delivered' | 'incomplete';
  issues: ProjectDocumentDeliveryIssue[];      // 新增枚举值见下
  written: Array<'docs/project.spec.json' | 'docs/project.spec.html' | `docs/diagrams/${string}`>;
  sections: Array<{ id: string; outcome: 'replaced' | 'added' | 'rejected' | 'kept' ; issue?: string }>;
}
```

步骤：

1. 读 draft；无 → `missing_draft`。解析失败 → `invalid_draft`。
2. `draft.baseFingerprint !== 当前 spec.fingerprint` → `spec_conflict`，**全部拒绝**（有人在 run 期间改了 spec；用户重算过期再来）。
3. sections 模式：draft 里出现了未请求的节 → 该节 `rejected: unrequested`（不写入），其余继续。
4. 逐节校验（§2.8）。单节失败 → 该节 `rejected`，**保留旧节不动**；其余节正常替换。不做「全有或全无」：
   用户勾了 5 节，4 节合格就写 4 节，失败的 1 节在结果里点名。
5. 填充 `versionId/fingerprint/generatedAt/generatedBy/component/anchor`。
6. 未请求的节逐字节 carry-over（对象引用直接复制，不做任何归一化）。
7. 写 `project.spec.json`（临时文件 + rename，`.od-tmp-` 前缀沿用 H1 约定）→ 渲染 HTML（§4）→ 渲染图 →
   删除 draft。写入路径加入本 run 的 `touchedPaths`，由随后的 `commitRunVersionBeforeSuccess` 一并提交（版本 kind `run`）。
8. 交付结论盖章到助手消息（沿用 `projectDocumentDelivery` 字段与 `ProjectDocumentDeliveryCard`），
   `issues` 枚举新增：`missing_draft`、`invalid_draft`、`spec_conflict`、`dangling_element_ref`、
   `unknown_flow_ref`、`spec_too_large`、`section_rejected`、`render_failed`、`missing_meta`。
   合并器的 `MergeProjectSpecResult.status` 三态：全部请求节被拒或无可写 → `incomplete`；有节被拒但其余已写 → `partial`；
   全部写入 → `delivered`。卡片把 `partial` 显示为「已更新，N 节被拒」并列出被拒节（卡片今天只有 delivered/incomplete 两态）。
   合并器写出的 spec 必须能被 `ProjectSpecSchema` 读回，否则整次 `incomplete`、不落盘；`sourceRefs[].file` 必须在工作区存在
   （否则该节 `page_missing` 被拒）；`mode:'sections'` 忽略 draft 对既有屏 `title/file/nodeIds` 的改动，新屏只接受
   `request.newScreens` 列出的页面，保证未请求节的 HTML 字节不变（§5.4）。

降级：

- 渲染器抛错（不应发生，但 HTML 渲染是产物）→ JSON 已写、HTML 不写、issue `render_failed`；查看器可用 JSON
  侧栏，HTML 显示上一版。
- 历史关闭（只读导入文件夹）→ `versionId:null`，过期判定退化为只比 `fingerprint`。
- 无设计系统 → `component` 全空，渲染不显示组件名（遵守 chat-panel §3 降级：无数据就不画，不出占位）。

---

## 4. 渲染

### 4.1 渲染器

`packages/contracts/src/runtime/project-spec-render.ts`：

```ts
export interface RenderProjectSpecInput {
  spec: ProjectSpec;
  snapshotLock: SpecSnapshotLock | null;       // 让 <img data-od-snapshot-img> 的 src 直接落位
  outdated?: SpecOutdatedReport | null;        // 可选：静态 HTML 不画过期（过期是查看器实时态），导出时也不画
  diagrams: Record<string, string>;            // sectionId → 已渲染 diagram 相对路径
  lang: string;
}
export function renderProjectSpecHtml(input: RenderProjectSpecInput): string;
export function renderProjectSpecSectionHtml(spec: ProjectSpec, sectionId: string, ctx: …): string;   // 查看器局部刷新与测试
export function deriveArchifyDocuments(spec: ProjectSpec): Array<{ sectionId: string; type: 'workflow'|'lifecycle'; json: unknown; output: string }>;
```

纯字符串输出，确定性：同一输入 → 同一字节；每个节包在 `<section data-od-spec-section="<id>" data-od-spec-fingerprint="<fp>">`
里，查看器据此定位、局部替换与高亮。HTML 里**不含** `generatedAt`/`runId`（避免无关字节变动），
只含 fingerprint。

### 4.2 模板与样式

沿用 `skills/prototype-spec-doc/assets/template.html` 的结构与 CSS（搬入渲染器作为内联 `<style>`），
章节顺序与今天一致：头部 → 业务流程总览（`ol.flow` + workflow 图）→ 分步说明（每屏一卡：目的 → 进入/退出 →
**带编号 pin 的截图** → 标注表 → 状态流转（lifecycle 图 + 表）→ 字段 → 规则 → 验收）→ 待确认问题。

- 编号 pin 与标注表：沿用 `design-templates/wireframe-annotated` 的 `.pin` ①②（单一强调色）+ `.spec-row` 对照表；
  pin 与表行 1:1。
- 字段 / 规则 / 验收用 `pm-spec` 的表格与 `story` 列表样式（Given/When/Then 三列）。
- 组件名以「dao-style · 输入控件」短语出现在标注行；`tag`、选择器、`data-od-id` 放 `<details class="dev">开发信息</details>`，
  默认折叠（用户要求面向产品/设计不露代码）。

### 4.3 截图：仍是 `data-od-snapshot` 活引用

`annotations.snapshot` 直接渲染为既有 `<figure class="snap" data-od-snapshot data-src data-state data-selector data-viewport>`；
渲染器读 `snapshotLock.entries` 找到同 id 条目就直接写 `<img data-od-snapshot-img src="…">`，
所以重渲染不丢图。渲染后 daemon 调 `specSnapshotService.sync({doc, ids: 本次替换节的 snapshot id})`
（不 force），只补拍 missing/stale。`od doc snapshots status|sync` 行为不变；查看器 `SpecSnapshotBar` 不变。

### 4.4 pin 定位

两种态并存：

- **冻结图（静态 HTML / 导出 / 分享）— 离线定位**。扩展 `SpecSnapshotLockEntry`：
  `anchors?: Record<odId, { x: number; y: number; w: number; h: number }>`（相对截图宽高的 0–1 比例）。
  捕获器在截图同一次页面加载里，对 `sourceRefs.elementIds ∪ annotations.items[].elementId` 跑
  `getBoundingClientRect()`（按 `data-selector` 裁剪时换算到裁剪框）。渲染器用百分比绝对定位
  `.pin` 到 `figure.snap` 上。元素不可见/不在裁剪框内 → 不画 pin，表行标「（图中未显示）」。
  这是 `sync` 的自然扩展（锁文件已记 `width`），不引入新服务。
- **活引用（查看器「实时」模式）— 复用 H2 徽标桥**。`buildSpecSnapshotLiveBridge` 已向 iframe 注入脚本；
  在其基础上发送 `od:spec-pins {items:[{n, elementId}]}`，页面侧按 `[data-od-id]` 定位并画同样式的 pin
  （与 `component-marks-bridge.ts` 同一容器 `[data-od-component-badges]` 或新 `[data-od-spec-pins]`）。
  pin 点击 → `od:spec-pin-click {n}` → 查看器滚动到标注行。

推荐先做离线定位（静态文档完整、分享可用），活引用随查看器切片做。

---

## 5. 选择性传播

### 5.1 变更检测

```ts
// packages/contracts/src/api/project-spec.ts
type OutdatedReason =
  | { kind: 'page-changed'; file: string; fromVersion: string | null; toVersion: string | null }   // 版本/指纹变了
  | { kind: 'element-missing'; file: string; elementIds: string[] }                                  // 引用的 data-od-id 不见了
  | { kind: 'page-missing'; file: string }                                                           // 页面删除
  | { kind: 'flow-changed'; fromDigest: string; toDigest: string; nodeIds?: string[]; edgeIds?: string[] }
  | { kind: 'state-missing'; file: string; state: string }                                           // Flow 节点 retired
  | { kind: 'section-rejected'; issue: string }                                                      // 上次重生成被拒
  | { kind: 'question-answered'; questionIds: string[] };                                            // §7.4

interface SpecOutdatedReport {
  specFingerprint: string;
  workingVersionId: string | null;          // 计算时 working 对应的最新版本
  flowSourceDigest: string;
  sections: Array<{ id: string; screenId?: string; kind: SectionKind; reasons: OutdatedReason[]; suggestedWith?: string[] }>;
  newScreens: Array<{ nodeIds: string[]; file: string; title: string }>;   // Flow 有、spec 没有的页面
  computedAt: string;
}
```

计算（`apps/daemon/src/services/project-spec/outdated.ts`，纯函数在 contracts，daemon 供数据）：

1. 对 spec 内所有不同的 `sourceRefs[].versionId`（按 id 去重、上限 16），调
   `projectHistory.compare(project, versionId, workingVersionId)` 得到变更文件集合
   （`ProjectVersionFileChange.status` modified/deleted/renamed）。`workingVersionId` 是计算时项目的**当前已记录版本**
   （`history.list().current`），不是字面 `'working'`：`page-changed` 以「已记录的版本」为基准，工作区里尚未成版的编辑
   不会把整页的节标成过期（否则下一条的 `element-missing` 与它无法区分）；由于 `POST /files` 与 run 结束都会记录版本，
   这个窗口在产品里只有几秒。`versionId:null` 的引用、以及超出上限或历史不可用而无法比较的引用，改比
   `fingerprintPrototype(file)` 与记录值，报告带 `degraded{reason,files}`。（切片 A 实现决定，2026-11-02）
2. 节的任一 `sourceRef.file` 在变更集合 → `page-changed`；删除 → `page-missing`。
3. 对节引用的页面解析一次**实时**（工作区）`data-od-id` 集合；节 `elementIds` 不在其中 → `element-missing`（同时写回
   `annotations.items[].anchor='lost'`？**不写回**——事实来源只在合并时改；anchor 由查看器从报告叠加显示）。
   `element-missing` 看实时页面、`page-changed` 看已记录版本，两者独立。
4. `GET /flow` 的 `sourceDigest !== flow.body.flowSourceDigest` **且结构有变**（引用的节点/边不存在、或 Flow 出现无屏覆盖的
   新页面）→ `flow` 节 `flow-changed`（digest 含页面字节，单看 digest 会让任何页面编辑都过期 flow 节；切片 B 改为结构判定）；
   具体 `nodeIds` 被 retired → 相关屏的 `entryExit` 节与 `flow` 节 `state-missing`（`purpose` 等其它节不受影响）。
5. `suggestedWith`：节间依赖建议一起勾（`fields` 变 → 建议 `rules`、`acceptance`、`annotations`；
   `stateMachine` 变 → 建议 `acceptance`、`entryExit`）。只是建议，默认勾选仅限有 reasons 的节。
6. 结果缓存到 `od-spec/outdated.json`，key = `(spec.fingerprint, workingVersionId, flow.revision)`；三者任一变即重算。

触发：`history-changed` SSE 到达 → web 重新 `GET /spec/outdated`（daemon 懒算 + 缓存）。daemon 侧在
`commitRunVersionBeforeSuccess` 之后、同一成功链里预热一次缓存并发 `spec-outdated-changed {projectId, count}`
项目事件（`emitProjectEvent`），让文档模式入口能显示「N 节过期」角标而无需打开查看器。

### 5.2 影响预览 UI（review）

文档查看器右侧栏（与 H1「规范」侧栏同位，一个 `SpecSectionsPanel`）：

```
文档结构                                   [全部过期 3 / 更新所选]
▾ 订单列表                      pages/order-list.html
    目的                        ✓
    进入/退出                   ✓
  ☑ 字段                        ⚠ 页面已变更（v3 → v5）
  ☑ 标注                        ⚠ 元素缺失：approve-note-input
  ☐ 验收条件                    建议一起更新（字段已变）
▾ 审批详情                      pages/approve.html
    …
  待确认问题                    ⓘ 2 个问题已有回答
```

- 行 = 节；状态列：✓ 最新 / ⚠ 过期（hover 显示 reasons 原文）/ ◌ 生成中 / ✕ 上次被拒（显示 issue）。
- 复选框默认：有 reasons 的节勾上，`suggestedWith` 的节不勾但有提示。
- 「更新所选」→ `POST /spec/update { mode:'sections', sectionIds, baseFingerprint: report.specFingerprint }`；
  按钮下方显示将要读取的页面文件与版本，这是 review→apply 的「按原样应用」语义：daemon 收到请求时若
  `baseFingerprint` 不等于当前 spec → 409 `SPEC_BASE_STALE`，前端刷新报告再来。
- 点击节行 → 文档滚动到 `[data-od-spec-section=id]` 并高亮；点击标注行/字段行的元素 → 在旁边打开页面文件，
  用 `od:component-highlight` 同类消息（新增 `od:element-highlight {odId}`）闪烁该元素；`anchor:lost` 的元素显示
  「元素已不在页面中」。
- 新页面（`newScreens`）显示在底部「未收录的页面」，勾选后随 sections 请求一起带上
  （`request.newScreens`，模型为其生成整屏 8 节）。

无 spec.json 时侧栏只显示「生成项目文档」入口；只有旧 HTML 时见 §7.1。

> 实现偏差（切片 C，2026-11-02）：`SpecSectionsPanel` 与 H1 的规范检查面板共用右上浮层槽位并**互斥**（开一个即关另一个），
> 没有做成同一右栏的 tab；`SpecSnapshotBar` 仍是文档顶部的横条，未并入。过期状态只在侧栏显示，正文不叠加角标，
> 点击行时由 `od:spec-locate` 滚动并描边对应 `<section>`（§8 风险条的首期方案）。

### 5.3 节级重生成的提示词形态

`buildProjectSpecRequestPrompt` 在 sections 模式下只带：

1. 请求说明：要更新的节 id 列表与每个节的 reasons（人话：「`pages/order-list.html` 自 v3 之后有改动」「元素
   `approve-note-input` 已不存在」）。
2. **被选节的现有 JSON**（原文），要求「在此基础上改，保留仍然成立的内容与 id（规则 id、字段 id、问题 id、快照 id），
   只改页面确实变了的部分」。
3. 同屏**未选**节的 JSON 只以只读摘要形式给（字段 id 列表、规则 id 列表），供交叉引用，并明说「不要输出这些节」。
4. 相关页面的**最新 HTML**（只给 `sourceRefs` 涉及的文件；大页面按 `data-od-id` 元素裁剪为骨架：保留带 id 的元素与文本，
   去掉 `<style>`/`<script>`，上限 60 KiB/页）。
5. Flow 片段：该屏的节点与进出边。
6. 已回答的问题（§7.4）。
7. 输出契约：`od-spec/draft.json`，`mode:'sections'`，`baseFingerprint` 照抄，只含请求的节。

full 模式则是：全部 Flow、全部页面骨架、现有 spec（若存在，用于保留 id 与问题）。

### 5.4 合并写回

见 §3.5。保证：

- 未勾选节：`JSON.stringify` 前对象引用未变 → 字节不变；渲染器确定性 → HTML 对应 `<section>` 字节不变
  （测试：合并前后对非目标节做 `fingerprint` 与 HTML 片段逐字节比对）。
- 已勾选但被拒的节：旧对象原样保留，报告里 `section-rejected`，侧栏显示 ✕ 与原因。
- 删除：节不会被模型删除；页面删除 → 屏 `retired:true`（daemon 在 outdated 计算时提示，用户在侧栏点「移除此屏」
  → `DELETE /spec/screens/:screenId`，这是手工操作，进版本历史 kind `edit`）。

### 5.5 并发与版本

- `docs/project.spec.json|html` 是普通项目文件 → F13e 自动进版本历史（run 提交 kind `run`；手工删屏 kind `edit`）。
  历史面板能比较两版 spec.json；`od project history`/`compare` 不需改。
- 多用户（F14c/F14e）：spec 文件跟随请求者的工作线（clone），与其它文件同规则进 MR；`od-spec/` 与 `od-snapshots/`
  是 daemon 保留路径（flow-snapshots 工作线笔记的规则：Flow 自有文件物化、其它保留路径跳过 → `od-spec/` 按
  「其它保留路径」处理：**不物化、不进 MR**，草稿是瞬态的）。
- 同一项目同时两个 spec run：`POST /spec/update` 在 `od-spec/draft.lock`（含 runId）存在且该 run 未终态时返回
  409 `SPEC_UPDATE_BUSY`；run 终态（任何结局）清锁。
- CAS：请求 `baseFingerprint` 校验两次——接收请求时（快速失败）与合并时（run 期间被人改了 → `spec_conflict`）。
- 多人同时看：过期报告按 `(fingerprint, workingVersionId, flow.revision)` 缓存，对所有请求者一致；
  团队线上各线独立计算（working 不同）。

---

## 6. 消费面（双轨）

### 6.1 HTTP（`apps/daemon/src/routes/project/spec.ts`，contracts `api/project-spec.ts`）

| 方法 | 路径 | 请求 | 响应 |
|---|---|---|---|
| GET | `/api/projects/:id/spec` | `?section=<id>` `?screen=<id>` 可选 | `ProjectSpec`（或子集）；404 `SPEC_NOT_FOUND`，`legacyHtml:true` 提示旧文档存在 |
| GET | `/api/projects/:id/spec/outdated` | `?refresh=1` | `SpecOutdatedReport` |
| POST | `/api/projects/:id/spec/update` | `{ mode, sectionIds?, newScreens?, baseFingerprint, agentId?, model? }` | `{ runId, conversationId, assistantMessageId }`；409 `SPEC_BASE_STALE` / `SPEC_UPDATE_BUSY` |
| DELETE | `/api/projects/:id/spec/screens/:screenId` | — | 新 `ProjectSpec` |
| PATCH | `/api/projects/:id/spec/questions/:qid` | `{ status, answer? }` | 新 `ProjectSpec`（手工关闭问题，kind `edit`） |
| GET | `/api/projects/:id/spec/html` | — | 渲染后的 HTML（= `docs/project.spec.html`，供查看器按节局部刷新） |

鉴权沿用 `authorizeProjectRequest` + `awaitGitLabCloneReady`（H1 路由同款），路径式 `files/*` 读取仍走原有文件 API。

### 6.2 CLI（`cli.ts` `runDoc` 增 `spec` 分支）

```
od doc spec show      --project <id> [--section <id> | --screen <id>] [--json]
od doc spec outdated  --project <id> [--json] [--refresh]            # 退出码 3 = 有过期节
od doc spec update    --project <id> (--all | --sections <id,…> | --outdated) [--agent <id>] [--follow] [--json] [--yes]
od doc spec remove-screen --project <id> <screenId> [--yes]
od doc spec question  --project <id> <qid> --status answered --answer <text|-> 
```

- `update` 不带 `--yes` 且非 TTY → 打印将更新的节与依据的页面/版本后 exit 2（与 `od project restore` 同约定）；
  `--follow` 等 run 终态并打印交付结论（沿用 `doc generate --follow`）。
- `show` 人读格式：按屏缩进打印节标题与条目；`--json` 原样输出。
- 全部通过 `/api/projects/:id/spec*`，与 web 同形。

### 6.3 MCP（`apps/daemon/src/mcp.ts` `TOOL_DEFS`）

```ts
{ name: 'get_spec',
  description: 'Read the project requirement spec (flows, screens, state machines, rules, fields, acceptance, annotations). Structured JSON for implementation.',
  inputSchema: { type:'object', properties: { project: PROJECT_ARG, screen: {type:'string'}, section: {type:'string'}, includeOutdated: {type:'boolean'} }, additionalProperties:false },
  annotations: { ...READ_ANNOTATIONS, title: 'Get requirement spec' } }
```

- 加入 `PROJECT_OR_RUN_TOOLS` 与 `SAFE_MCP_DAEMON_RETRY_CALLS`。
- `structuredContent` 返回 `ProjectSpec`（或子集）+ 可选 `outdated` 摘要，`content.text` 给一段 Markdown 摘要
  （屏列表、每屏节数、过期节数），开发侧 coding agent 用 JSON。
- 不提供写工具（spec 的修改只走生成 run 与上述手工端点）。

### 6.4 web 查看器

- `FileViewer` 在 `isSpecDoc` 之外新增 `isProjectSpecHtml`（路径 = `PROJECT_DOCUMENT_PATH` 且 `project.spec.json` 存在）：
  显示 §5.2 侧栏、节级过期徽标（叠加到 `[data-od-spec-section]` 的角标，不改 HTML 文件）、
  `SpecSnapshotBar` 照旧。
- 文档模式入口（`ProjectWorkspaceModes`）显示「N 节过期」角标（来自 `spec-outdated-changed` 事件或首次 GET）。
- 聊天侧：spec run 的助手消息沿用 `ProjectDocumentDeliveryCard`，新增 partial 态与「打开文档 / 查看被拒节」按钮。
- i18n 新组 `projectSpec.*`（types.ts 先加，19 locale）。

---

## 7. 与现有物的关系

### 7.1 `prototype-spec-doc` skill 与旧 `project.spec.html`

- skill 保留 id（`SPEC_DOC_SKILL_ID='prototype-spec-doc'`，查看器与 `projectDocumentContextFiles` 依赖它），
  SKILL.md 改写为 2.0 工作流：读页面 → 写 `od-spec/draft.json`（给出 draft 形状与各节要求、`elementId` 来源、
  `data-od-snapshot` 的 id 稳定要求）→ 不再运行 `od diagram render` 与 `od doc snapshots sync`（都由 daemon 做）。
  「AI relationship summary」段保留（§7.2）。`assets/template.html` 与 `vendor/archify` 移为渲染器资源
  （archify 渲染由 daemon 的既有 `od diagram render` 能力承担；skill 目录不再需要 vendor，一并迁到
  `apps/daemon/resources/` 或保留原处由 daemon 引用——实现时定）。
- **旧 HTML 兼容读**：没有 `project.spec.json` 但有 `project.spec.html` → 查看器照今天显示（快照条可用），
  侧栏显示「这是旧版文档。生成 2.0 结构化文档？（会读取现有文档作为参考，旧文件保留为 `docs/project.spec.v1.html`）」。
  `GET /spec` 返回 404 + `legacyHtml:true`；`od doc spec show` 打印同样提示并 exit 3。
- **一次性迁移 = 一次 full 生成**：`POST /spec/update {mode:'full', migrateFrom:'docs/project.spec.html'}` 把旧 HTML
  正文作为「参考文档」放进 user message（去掉 `<style>`/`<img>`），要求保留旧快照 id 与问题编号；合并成功后 daemon 把旧文件
  改名为 `docs/project.spec.v1.html`（进历史 kind `run`）。不写 HTML→JSON 解析器：旧文档结构不可靠，由模型迁。
- `projectDocumentContextFiles` 继续把 markdown/doc 文件作为参考文档带入 full 模式。

### 7.2 Flow 画布与 `project.flow-summary.json`

- spec 的 `flow` 节引用 Flow 节点/边 id 与 `sourceDigest`，是**消费者**不是来源；Flow 画布不变。
- `project.flow-summary.json`（version 1，AI 业务关系摘要，`ProjectFlowSemanticDocument`）继续由同一 full run 产出
  （prototype-spec-doc SKILL 的既有段落），仍由 `validateProjectDocumentDelivery` 的 `stale_summary/invalid_summary` 校验。
  不合并进 spec.json：它面向画布的「关系叠加层」，有自己的 evidence/sourceDigest 契约与消费者。
  后续若要去重，可让 `flow.body` 直接引用 summary 的 `relations[].id`（本期不做）。
- Flow 画布节点右键 / 节点卡可增「查看需求说明」→ 打开文档并滚到该屏（`screens[].nodeIds` 反查）；属消费面小功能，随切片 C。

### 7.3 H1 / H2

- 标注的 `component` 来自 H2 的 `data-od-component`（daemon 填），显示名来自 `DesignComponentCatalog`；
  侧栏元素高亮复用 H2 桥的消息模式。
- H1 规范检查结果不进 spec（它是设计稿质量，不是需求）；但渲染器可在「开发信息」折叠块里链接到该页的
  `GET …/conformance`（可选，默认不做）。

### 7.4 `<question-form>` 讨论结果落入「待确认问题」

- 问题的来源：模型在生成时把不确定点写进 `questions` 节（`status:'open'`）。
- 回答的来源：**不新增宿主回答通道**（AGENTS.md：`<question-form>` 的答案就是下一条用户消息）。daemon 在 spec run 的合并器里、
  以及 `POST /spec/update` 组装提示时，扫描本会话自上次 spec 合并以来的消息对：含 `<question-form` 的助手消息 + 紧随的用户消息
  （`formatFormAnswers` 产出的文本）→ 作为 `questionAnswers[]` 放进 user message，并要求模型把对应问题改为
  `status:'answered', answer, answeredVia:'question-form', sourceMessageId`，同时把结论写回受影响的规则/字段节
  （这正是「讨论结果落入文档」）。匹配靠模型（问题文本与表单题干），不做结构化绑定；`<question-form>` 可带可选
  `data-spec-question="q3"` 属性让模型自己建立绑定，提示词鼓励但不强制。
- 普通聊天里（非 spec run）的 `<question-form>` 回答不会自动改 spec：下一次过期报告里 `questions` 节带
  `question-answered` 原因（daemon 检测「会话里出现了新的表单回答且 spec 有 open 问题」），用户勾选后更新。
- 手工关闭：`PATCH /spec/questions/:qid` / `od doc spec question`（`answeredVia:'manual'`）。

---

## 8. 拆分与估算

三个可独立派发的切片；A 不依赖生成，可先于 B 用手写 fixture 验收。

### 切片 A — 事实来源、渲染与过期（daemon + contracts + CLI 只读）

- 范围：§2 schema 与纯函数（id/fingerprint/合并/校验/过期判定）；`project-spec-render.ts`；
  `services/project-spec/{merge,outdated,render}.ts`（合并器先以「给定 draft 文件」为输入，不接 run）；
  `od-spec/` 保留目录登记（`IGNORED_PROJECT_DIR_NAMES`、F14 物化跳过、`POST /files` 拒绝 `docs/project.spec.*`、agent 写过滤）；
  路由 `GET /spec`、`GET /spec/outdated`、`GET /spec/html`、`DELETE /spec/screens/:id`、`PATCH /spec/questions/:id`；
  `od doc spec show|outdated|remove-screen|question`；快照锁 `anchors` 字段 + 捕获器采集 + 渲染器 pin 定位（§4.4 离线）；
  `spec-outdated-changed` 事件与 run 结束预热。
- 文件：`packages/contracts/src/api/project-spec.ts`、`runtime/project-spec.ts`、`runtime/project-spec-render.ts`、
  `runtime/spec-snapshots.ts`（扩 `anchors`）；`apps/daemon/src/services/project-spec/*`、`services/spec-snapshots.ts`、
  `routes/project/spec.ts`、`server.ts`（事件 + 预热挂点）、`cli.ts`；`project-ignored-dirs.ts`、F14 物化安全路径表。
- 验收：
  1. fixture spec.json + 两页 HTML → 渲染 HTML 快照测试；改一页的一个 `data-od-id` → 只有该屏 `fields/annotations/rules` 中引用它的节
     出现在 `outdated.sections`，原因 `element-missing`；在历史里提交一版 → 该页所有节 `page-changed`。
  2. 用手写 draft（sections 模式，含 1 个坏节）跑合并器：好节替换、坏节保留、其余节 `fingerprint` 与 HTML 片段逐字节不变。
  3. `od doc spec outdated` 退出码与 JSON；`POST /files docs/project.spec.json` 被拒。
  4. 捕获器在 fixture 页上产出 `anchors`，渲染出的 pin 百分比与元素位置一致（JSDOM/Playwright 一例）。
- 风险：渲染器确定性（禁止 Date/随机/对象遍历顺序依赖；用 canonical JSON）；`compare(versionId,'working')` 在多版本引用下的调用次数
  （按不同 versionId 去重，上限 16，否则退化为指纹比对）。
- 估算：中（daemon/contracts 3–4 天 + 测试）。
- 派发时的基线要求：从 `integrate/gitlab-line` 切分支并在开工前核对 `git merge-base HEAD integrate/gitlab-line` 非空；
  `apps/daemon/src/server.ts` 是 `@ts-nocheck`，任何挂在 run 生命周期上的钩子必须有走**真实 run 路径**的测试
  （真实 server + mock CLI 回放，不是只测抽出的纯函数），且钩子的 `catch` 里必须发诊断事件而不是静默吞掉——
  H2 的 run 结束回填曾因闭包读错变量而无声失效，直到 cefdde6176 才修复，正是缺这两条。

### 切片 B — 生成与节级重生成 run（提示词三路 + run 生命周期 + skill）

- 范围：`prompts/project-spec.ts`（指令 + user message 构造）；五条路径接线与 parity 测试；`docs/prompt-composition.md` 加行；
  `ProjectSpecRequest` 随 `POST /api/runs` 与 `POST /spec/update` 进 run；`internalRunCreation.start` 启动；`od-spec/draft.lock`；
  run 结束合并（接切片 A 的合并器）、交付 issues 扩展、`ProjectDocumentDeliveryCard` partial 态；`text_artifact` 产物提取；
  `od doc spec update`；`prototype-spec-doc` SKILL.md 改写、旧 HTML 迁移路径（`migrateFrom`）；`<question-form>` 回答收集。
- 文件：`packages/contracts/src/prompts/{project-spec,system,od-next-strategy}.ts`、`apps/daemon/src/prompts/system.ts`、
  `runtime/project-document-delivery.ts`（contracts + daemon）、`server.ts`（L20499 替换、钩子位置）、`routes/project/spec.ts`（POST update）、
  `routes/runs.ts`（meta 校验）、`cli.ts`、`skills/prototype-spec-doc/SKILL.md`、`apps/web/src/documents/project-document-generation.ts`
  （改调端点）、`ProjectDocumentDeliveryCard.tsx`。
- 验收：
  1. parity 测试：五条路径带/不带 `projectSpecRequest` 的指令存在性。
  2. mocks 回放（`mocks/` 加一条 spec 轨迹）：full 生成 → spec.json/html 落盘并进版本；再改一页字段 → `--outdated` 列出该屏 3 节 →
     `update --outdated` → 只有这 3 节 `generatedAt` 变，其余节字节不变（= 计划 §1 H4 的验收句）。
     *实现注记（切片 B，2026-11-02）*：「列出该屏 3 节」成立的前提是这次字段改动尚未成版（工作区直写）；为了让新写的节引用
     模型实际读到的页面字节，`POST /spec/update` 在开工前把未成版的来源页面记为一个 `edit` 版本，因此 run 结束后该屏其余
     引用旧版本的节会按 §5.1 显示 `page-changed`（它们确实在页面变化后没有再生成），`--outdated` 不会在这一步收敛为空；
     走 `POST /files` 的真实编辑本来就在改动时成版，9 节一起过期。flow 节的 `flow-changed` 改为只看结构（引用的节点/边消失、
     Flow 出现无屏覆盖的新页面），不再因页面字节变化而过期。
  3. 并发：第二个 update 得 409；run 期间改 spec → `spec_conflict`。
  4. 旧 HTML 项目：迁移 run 后 `project.spec.v1.html` 存在，新 spec 保留旧快照 id。
- 风险：OD Next 侧指令是否被任务档（prototype 之外）正确承载——`project-document` 意图的 run 走哪个 taskType 需实测
  （可能需要新增 `document` 任务类型或在 `evaluateOdNextRollout` 里让该意图走 legacy）；plain 流无文件系统时产物提取的稳定性；
  页面骨架裁剪的信息损失。
- 估算：中-大（4–6 天）。依赖 A 的合并器与 schema。
- 派发时的基线要求：从 `integrate/gitlab-line` 切分支并在开工前核对 `git merge-base HEAD integrate/gitlab-line` 非空；
  `apps/daemon/src/server.ts` 是 `@ts-nocheck`，任何挂在 run 生命周期上的钩子必须有走**真实 run 路径**的测试
  （真实 server + mock CLI 回放，不是只测抽出的纯函数），且钩子的 `catch` 里必须发诊断事件而不是静默吞掉——
  H2 的 run 结束回填曾因闭包读错变量而无声失效，直到 cefdde6176 才修复，正是缺这两条。

### 切片 C — web 消费面与 MCP

- 范围：`SpecSectionsPanel`（§5.2：节树、过期原因、复选框、建议、更新所选、新页面、移除屏）、节角标叠加、点击定位/元素高亮
  （`od:element-highlight`）、文档模式入口角标、`FileViewer` 接线、live 模式 `od:spec-pins`（§4.4 活引用）、Flow 节点「查看需求说明」、
  i18n `projectSpec.*` 19 locale、MCP `get_spec`。
- 文件：`apps/web/src/components/spec/{SpecSectionsPanel,SpecSectionBadge}.tsx` + `.module.css`、`runtime/project-spec.ts`（纯状态：
  默认勾选、建议、分组）、`FileViewer.tsx`、`ProjectWorkspaceModes.tsx`、`ProjectFlow.tsx`、`runtime/spec-pins-bridge.ts`、
  `providers/project-spec.ts`、i18n；`apps/daemon/src/mcp.ts`。
- 验收：
  1. 组件测试：报告 → 默认勾选 = 有 reasons 的节；`suggestedWith` 显示但不勾；点「更新所选」发出的 body 与 `baseFingerprint` 正确；
     409 后刷新报告。
  2. Playwright（`e2e/ui/`）：改页面 → 侧栏出现 ⚠ → 勾选更新 → run 结束后徽标消失、其它节无 ◌ 状态。
  3. `get_spec` 单测（stub daemon）：子集查询、`structuredContent` 形状。
- 风险：侧栏与 H1 规范侧栏、`SpecSnapshotBar` 的布局争位（同一右栏做 tab）；过期角标叠加到 srcDoc iframe 内需走桥，
  简单做法是在侧栏显示而不在正文叠加（首期）。
- 估算：中（3–5 天）。依赖 A 的端点与 B 的 update 端点（可先用 A 的只读端点 + mock 完成大部分）。
- 派发时的基线要求：从 `integrate/gitlab-line` 切分支并在开工前核对 `git merge-base HEAD integrate/gitlab-line` 非空；
  `apps/daemon/src/server.ts` 是 `@ts-nocheck`，任何挂在 run 生命周期上的钩子必须有走**真实 run 路径**的测试
  （真实 server + mock CLI 回放，不是只测抽出的纯函数），且钩子的 `catch` 里必须发诊断事件而不是静默吞掉——
  H2 的 run 结束回填曾因闭包读错变量而无声失效，直到 cefdde6176 才修复，正是缺这两条。

顺序：A → B 与 C 并行 → 联调。审查按多用户循环流程：单实现 + 单审查。

---

## 9. 已决定的问题（2026-11-02 用户定案）

以下八项按 §9 原建议值定案；每条写明决定、理由，原备选保留为注记，供实现与审查引用。

1. **节的粒度 — 每屏固定 8 种节、各一个，整节重生成。** 理由：节 id 由位置推导、模型不起名，合并与「未勾选节字节不变」
   才是确定的；规则/字段/验收条目的 id（`r1`/`approve-note`/`a1`）仍保留，供节间交叉引用与查看器 diff 显示。
   *注记：曾备选「每条规则/字段/验收可独立勾选」——更精细，但条目 id 要靠模型维护，合并与渲染复杂一倍；不做。*
2. **状态图/流程图 — 继续 Archify。** 渲染器从 JSON 派生 Archify 输入（`deriveArchifyDocuments`），由 daemon 既有
   `od diagram render` 渲染，文档里仍是 iframe；`skills/prototype-spec-doc/vendor/archify` 迁为 daemon 资源
   （`apps/daemon/resources/`，随 `tools/pack` 资源清单打包）。*注记：曾备选渲染器直接输出 SVG/纯 HTML 表——少一个依赖，
   但图的质量退化；不做。*
3. **自动更新 — 默认 `off`：设计 run 结束只重算过期并提示；预留 `propose` 档（聊天里插一张「N 节过期，去更新」卡）；
   不做 `auto`。** 理由：用户要求的是勾选后更新；每次设计 run 后自动追加 LLM run 翻倍成本并抢占当前会话。
   app-config 键 `specAutoUpdate: 'off' | 'propose'`，首期只实现 `off`，`propose` 的卡随切片 C 可选。
4. **旧文档迁移 — 进入文档模式时主动提示迁移；旧文件改名 `docs/project.spec.v1.html` 保留。** 理由：用户不一定会主动点
   「生成项目文档」，而旧文档一旦存在就应被看见；改名进版本历史可恢复，且查看器仍能以只读方式打开旧版对照。
   *注记：曾备选「仅在用户点生成时迁移」与「迁移后删除」；不做。*
5. **团队线上的 spec — 随各自工作线走、经 MR 合并，与其它项目文件同规则；首期接受 spec.json 的 MR 冲突由 F14g 通用
   流程处理。** 「按节合并」的 spec.json 专用冲突策略（按 `sections[].id` 三方合并、节级 fingerprint 判同）列为 **F14g 后续**，
   不在 H4 切片内。*注记：曾备选「spec 只在主线更新」——与多人编辑模型相悖；不做。*
6. **开发信息露出 — 标注行只显示组件显示名（「dao-style · 输入控件」）；折叠的「开发信息」块保留（`data-od-id`、`tag`、
   选择器），与 H2 组件卡的折叠块一致；MCP / JSON 全量。** *注记：曾备选连折叠块也去掉、仅导出时带；不做，保持与 H2 一致。*
7. **交付意图 — 复用 `'project-document'` 并扩展 `issues` 枚举（§3.5）；不新建 `'project-spec'`。** 理由：路由校验、
   run 字段、盖章链与 `ProjectDocumentDeliveryCard` 全部复用。旧的「只生成 HTML」路径（web 侧拼提示 + 模型直写
   `project.spec.html`）随切片 B 下线。
8. **页面骨架裁剪 — 裁剪。** 节级重生成给模型的页面经 `pageSkeletonForPrompt`：保留带 `data-od-id` 的元素、表单控件
   （input/select/textarea/button 及其 label）与可见文本，去掉 `<style>`/`<script>`/纯装饰节点，上限 60 KiB/页。
   *注记：曾备选整页原文——更保真但 token 翻倍；full 模式同样裁剪。*

## 10. 附：类型/接口签名汇总

```ts
// packages/contracts/src/api/project-spec.ts
export const PROJECT_SPEC_PATH = 'docs/project.spec.json';
export const ProjectSpecSchema: z.ZodType<ProjectSpec>;
export const ProjectSpecDraftSchema: z.ZodType<ProjectSpecDraft>;
export type { ProjectSpec, ProjectSpecDraft, SectionEnvelope, SectionKind, SourceRef, ComponentRef,
              FlowBody, PurposeBody, EntryExitBody, StateMachineBody, RulesBody, FieldsBody, AcceptanceBody, AnnotationsBody, QuestionsBody,
              OutdatedReason, SpecOutdatedReport, ProjectSpecRequest, ProjectSpecUpdateRequest, ProjectSpecUpdateResponse };

// packages/contracts/src/runtime/project-spec.ts（纯）
export function sectionIdFor(screenId: string, kind: SectionKind): string;
export function screenSlugFromTitle(title: string, taken: Set<string>): string;
export function sectionFingerprint(section: Omit<SectionEnvelope<any, unknown>, 'fingerprint'|'generatedAt'|'generatedBy'>): string;
export function specFingerprint(spec: Omit<ProjectSpec, 'fingerprint'>): string;
export function validateProjectSpec(spec: unknown, ctx: { flow: ProjectFlowResponse; elementIdsByFile: Map<string, Set<string>> }): { ok: true; spec: ProjectSpec } | { ok: false; issues: SpecValidationIssue[] };
export function mergeProjectSpecDraft(current: ProjectSpec | null, draft: ProjectSpecDraft, ctx: MergeContext): MergeResult;   // 纯：返回新 spec + 每节 outcome
export function computeSpecOutdated(spec: ProjectSpec, facts: OutdatedFacts): SpecOutdatedReport;   // facts = 变更文件集 / 当前 elementIds / flow 摘要 / 新回答
export function suggestedSectionIds(report: SpecOutdatedReport): string[];
export function pageSkeletonForPrompt(html: string, limitBytes: number): string;

// packages/contracts/src/runtime/project-spec-render.ts（纯）
export function renderProjectSpecHtml(input: RenderProjectSpecInput): string;
export function renderProjectSpecSectionHtml(spec: ProjectSpec, sectionId: string, input: Omit<RenderProjectSpecInput,'spec'>): string;
export function deriveArchifyDocuments(spec: ProjectSpec): Array<{ sectionId: string; type: 'workflow'|'lifecycle'; json: unknown; output: string }>;

// packages/contracts/src/prompts/project-spec.ts
export function renderProjectSpecDirective(input: ProjectSpecDirectiveInput): string;
export function buildProjectSpecRequestPrompt(input: ProjectSpecRequestPromptInput): string;

// apps/daemon/src/services/project-spec/
export function createProjectSpecService(deps: { projectHistory; flow; specSnapshots; designComponents; readFile; writeFileAtomic; emitProjectEvent }): {
  read(ctx, q?): Promise<ProjectSpec | null>;
  outdated(ctx, opts?: { refresh?: boolean }): Promise<SpecOutdatedReport>;
  requestUpdate(ctx, req: ProjectSpecUpdateRequest, actor): Promise<ProjectSpecUpdateResponse>;   // 组提示、起 run、写 draft.lock
  mergeAfterRun(ctx, run): Promise<MergeProjectSpecResult>;                                      // run 结束钩子
  removeScreen(ctx, screenId, actor): Promise<ProjectSpec>;
  patchQuestion(ctx, qid, patch, actor): Promise<ProjectSpec>;
};
```
