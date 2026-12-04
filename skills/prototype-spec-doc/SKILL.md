---
name: prototype-spec-doc
description: |
  Write the requirement spec of an existing interactive prototype: the
  feature's business flow, per-screen purpose, entry/exit, numbered
  annotations, state machine, fields, rules, acceptance and open questions.
  In a project the host asks for the requirement spec (`od-spec/draft.json`),
  you write the structured draft the host merges and renders; for a single
  page document the host did not ask for, you write one HTML document whose
  pictures are live `data-od-snapshot` references.
triggers:
  - "spec doc"
  - "requirements document"
  - "requirement spec"
  - "document prototype"
  - "需求文档"
  - "需求说明"
  - "文档原型"
  - "原型说明"
od:
  mode: utility
  category: documents
---

# prototype-spec-doc

You write the **reading companion** to an interactive prototype that already
exists in this project. A reviewer who never clicks the prototype should
understand the whole feature from it.

There are two output modes. **Use the draft mode whenever the system prompt
carries the "Requirement spec draft contract"** — that is every run started
from the document mode, the Flow canvas or `od doc spec update`. The HTML
mode is only for `od doc generate` / the viewer's per-page "Spec doc" button,
which name a single document path.

## Inputs

The user message names the prototype pages (as skeletons or paths), the Flow
facts and, for a draft, the request facts (`mode`, `baseFingerprint`, the
section ids to update, the reasons they went stale, answered questions) and the
current spec when one exists. Read every page that is named before writing.
Do not invent screens that are not in the prototype; if the flow needs a
screen that is missing, say so as an open question instead of drawing one.

Write in the language the user writes in.

## Draft mode — `od-spec/draft.json` (requirement spec 2.0)

The host owns `docs/project.spec.json`, `docs/project.spec.html` and
`docs/diagrams/spec-*.html`: never write or edit them, never run
`od diagram render` or `od doc snapshots sync` for them. You write exactly one
file, `od-spec/draft.json` (or, when the host says the run cannot write
files, one `<artifact identifier="od-spec-draft" type="application/json">`
block). The host validates every section, fills `versionId`, `fingerprint`,
`generatedAt`, `component` and `anchor`, renders the document and the Archify
diagrams, and reports which sections it accepted.

Shape — an illustration only; the real `baseFingerprint`, node ids and Flow
digest come from the "Requirement spec request" block of the user message
(the system prompt carries the full field list per kind):

```json
{
  "version": 2,
  "mode": "full",
  "baseFingerprint": null,
  "meta": { "title": "…", "summary": "…", "status": "draft", "lang": "zh-CN", "facts": [{ "label": "入口", "value": "工作台 → 订单" }] },
  "screens": [{ "proposedSlug": "order-list", "title": "订单列表", "file": "pages/order-list.html", "nodeIds": ["page=pages%2Forder-list.html&state=&viewport=1280x960"] }],
  "sections": [
    { "id": "flow.order-approval", "kind": "flow", "body": { "flowSourceDigest": "…", "steps": [ … ] }, "sourceRefs": [{ "file": "pages/order-list.html" }] },
    { "id": "screen.order-list.fields", "kind": "fields", "body": { "fields": [ … ] }, "sourceRefs": [{ "file": "pages/order-list.html", "elementIds": ["approve-note-input"] }] }
  ]
}
```

Rules that decide whether a section is accepted:

- **Ids are positional.** `screen.<slug>.<kind>` for the eight per-screen kinds
  (`purpose`, `entryExit`, `annotations`, `stateMachine`, `fields`, `rules`,
  `acceptance`, `questions`), `flow.<slug>` for the business flow,
  `feature.overview`, and `questions` for cross-screen questions. Reuse every
  `screen.<slug>` the request lists; a new page gets a `screens` entry with
  `proposedSlug` and the host finalizes the id.
- **`baseFingerprint` is copied from the request verbatim.** A different value
  means someone changed the spec while you worked; the host rejects the whole
  draft and the user regenerates from a fresh report.
- **`elementId` must exist.** Every `elementId` (annotations, fields, rules,
  transitions, scenarios, questions) is a `data-od-id` present in the page
  skeleton you were given; the host rejects a section that cites an element
  the page does not have. Never cite an element of another page.
- **`nodeId`, `screenId`, `edgeIds` are Flow facts**, copied from the request.
  `annotations.snapshot` names the screen's page, `state: null` (or a state the
  Flow lists) and the exact `viewport` of that Flow node; a different viewport
  creates a Flow node and stales the flow section.
- **Keep ids stable when you update.** Rule ids (`r1`), field ids, scenario
  ids (`a1`), question ids (`q1`) and snapshot ids survive a regeneration so the
  viewer can show what changed; edit in place, change only what the pages
  changed.
- **Sections mode outputs only the requested sections** (plus `screens` entries
  for requested new pages); `meta` stays absent. Any other section in the draft
  is rejected as unrequested.
- **Full mode** needs `meta`, one `flow` section and the eight sections of
  every screen the Flow lists (omit a kind only when the page genuinely has
  nothing to say). An existing spec in the request is the baseline: keep its
  ids and still-valid statements.
- `component` and `anchor` are the host's: leave them out.
- Put genuine uncertainties in a questions section (`status: "open"`). When the
  request lists answers the user gave through a `<question-form>`, mark the
  matching question `answered` (`answer`, `answeredVia: "question-form"`,
  `sourceMessageId`) and fold the answer into the affected rules and fields.
  You may ask the user with `<question-form>` on a later turn; never block the
  draft on it.
- A migration request carries the previous HTML document as reference: keep
  its `data-od-snapshot` ids as `annotations.snapshot.id` and its question
  numbers as question ids.

Content, per kind: `purpose` says what the screen is for and the user goal;
`entryExit` lists how the user arrives and leaves (with outcomes);
`annotations` numbers the elements worth explaining (one pin per row, product
language, no selectors); `stateMachine` names the core entity, its states,
events and transitions with guards; `fields` lists what the user enters or
the system shows (source, required, format, example); `rules` lists business,
validation, permission and edge-case rules; `acceptance` writes Given/When/Then
scenarios that cite rule and state ids; `questions` lists what you could not
settle from the prototype.

## AI relationship summary (when explicitly requested)

When the user message requests the whole-project relationship summary (every
full generation does), write `docs/project.flow-summary.json` in the
same document task. Do not start an AI task when someone only opens or
refreshes a view. Keep canonical prototype nodes, edges and capture provenance
unchanged.

Run `od project flow status --project "$OD_PROJECT_ID" --json` and use its
**current** `sourceDigest`, canonical node IDs and edge IDs (the Flow facts in
the request carry the same digest). The summary is excluded from its own
source digest. Read the actual page and business-document sources; calculate
SHA-256 from their final bytes. A document paragraph can explain a business
association, but it cannot establish observed prototype navigation.

Derive the project information architecture from its actual top-level
navigation, route hierarchy and requirement headings. Do not invent categories
or assume a product domain. Choose the real entry view for each business area.
When a list, overview, home or workbench exists, start there and show the user
action before the resulting state; otherwise use the nearest evidenced
navigation or section entry.

Organize each primary path as entry -> action -> meaningful decision or
condition -> outcome -> return or next task. Branch first by the product's own
navigation categories, then expand only complex operations into
business-relevant steps. Fold viewport variants, repeated navigation, menus,
dialogs, hover states and validation details into the nearest business step
unless they change the business outcome. Avoid all-to-all links, file-order
chains and duplicate paths. Use concise verb-object labels and the smallest
complete set of primary relations that explains the main user journeys.
Preserve distinct roles, permissions, success, failure, retry and return paths
when the sources establish them.

The version-1 JSON uses exactly this shape (the zero hashes below are examples;
replace them with real computed hashes):

```json
{
  "version": 1,
  "sourceDigest": "0000000000000000000000000000000000000000000000000000000000000000",
  "relations": [{
    "id": "approve-order",
    "from": "page=orders.html&state=&viewport=960x640",
    "to": "page=orders.html&state=approved&viewport=960x640",
    "label": "Approve order",
    "condition": "Approval succeeds",
    "kind": "branch",
    "importance": "primary",
    "provenance": "inferred",
    "edgeIds": ["edge-approval"],
    "evidence": [{
      "file": "orders.html",
      "sha256": "0000000000000000000000000000000000000000000000000000000000000000",
      "lineStart": 12,
      "lineEnd": 18
    }]
  }]
}
```

- `from`/`to` are exact current canonical IDs, never URLs or invented pages.
  `id` and `edgeIds` use short ASCII letters, digits, underscore or hyphen.
- `kind`: `navigation`, `state-change`, `branch` or `return`;
  `importance`: `primary` category entry, user action, decision or outcome, or
  `auxiliary` repeated navigation and incidental UI state;
  `condition`: a short distinct branch condition or `null`.
- Merge viewport duplicates and equivalent edges only with matching file/state
  endpoints, action and condition. Each existing edge ID appears at most once.
  An empty `edgeIds` is a new AI inference, never observed/manual navigation.
  Retain success, failure, retry and return separately; do not remove canonical
  edges or replace an uncertain business rule with a confident assertion.
- Every relation has 1–8 evidence references with safe project-relative paths,
  real final-file SHA-256, and existing one-based inclusive lines (at most 200
  lines per reference). Do not cite this summary or reserved `od-flow` /
  `od-snapshots` / `od-spec` files. Limit to 256 relations, 128 evidence files
  and 256 KiB.
- Do not include credentials, tokens, URLs, capture URLs, private revision,
  timestamps or other fields. The host validates source/version/evidence;
  source changes make the summary stale. Do not publish or approve a share.

## Prototype states

A reference can only show a state the page can render on load. Pages opt in
by reading `?od-state=<name>`:

```html
<script>
  (function () {
    var state = new URLSearchParams(location.search).get('od-state');
    if (state === 'drawer-open') openDrawer(sampleOrder);
    if (state === 'empty') renderList([]);
  })();
</script>
```

When a step needs a state the page cannot show yet, add it to the page this
way first (small, deterministic, sample data only), then reference it. Keep
the default (no parameter) behaviour of the page unchanged.

## HTML mode — a single document-style prototype

Only when the user message names a document path (`od doc generate`, the
viewer's per-page "Spec doc" button) and the system prompt carries no draft
contract. Start from `assets/template.html` (copy it, keep its CSS). Sections,
in order: header (feature name, summary, status chips, key facts) → 业务流程总览
(numbered steps + an Archify `workflow` diagram) → 分步说明 (one card per step
with snapshot figures) → 状态流转 (an Archify `lifecycle` diagram + a table
`状态 | 含义 | 可执行操作 | 下一状态`, never hand-drawn SVG) → 字段与规则 →
待确认问题.

Every picture is a figure the host renders — never paste, generate or
screenshot an image yourself:

```html
<figure class="snap" data-od-snapshot="approve-drawer"
        data-src="../pages/order-list.html"
        data-state="drawer-open"
        data-selector="#detail-drawer"
        data-viewport="1440x900">
  <figcaption>点击「审批」打开详情抽屉</figcaption>
</figure>
```

`data-od-snapshot` is a stable id (`[A-Za-z0-9._-]`, unique in the document;
keep the ids of figures that still apply when you update), `data-src` the page
relative to the document, `data-state` the named state (omit for the default),
`data-selector` an optional crop, `data-viewport` `WIDTHxHEIGHT`. Do not write
the `<img>`; the host inserts and maintains it.

Diagrams are rendered by the bundled Archify renderer (`vendor/archify`, MIT,
https://github.com/tt-a1i/archify): write the JSON next to the document
(`docs/diagrams/<doc-slug>-<name>.<type>.json`, schema in
`vendor/archify/schemas/`, states in lanes with a `col` each, the first lane
`main`, `"visual_preset": "classic"`, `meta.output` a relative path), render it
with `"$OD_NODE_BIN" "$OD_BIN" diagram render <type> <json> <html>` and embed
the result in an `<iframe loading="lazy">` inside `<figure class="diagram">`.

After saving the document, run
`"$OD_NODE_BIN" "$OD_BIN" doc snapshots sync --project "$OD_PROJECT_ID" --doc <doc path>`;
fix any row that fails (usually a selector that does not exist in that state)
and sync again. Report any row you could not fix.
