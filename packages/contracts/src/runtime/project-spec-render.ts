/**
 * Deterministic HTML renderer for the requirement spec: same input, same
 * bytes. No clocks, no randomness, no dependence on object iteration order
 * beyond the arrays the spec itself orders. Every section lands in
 * `<section data-od-spec-section="<id>" data-od-spec-fingerprint="<fp>">`, so
 * a viewer can locate, replace and highlight one section, and a test can prove
 * that an untouched section's fragment did not move. `generatedAt`/run ids are
 * deliberately absent from the output.
 */
import {
  PROJECT_SPEC_DIAGRAM_DIR,
  PROJECT_SPEC_DIAGRAM_PREFIX,
  type AnySection,
  type ComponentRef,
  type ProjectSpec,
  type ProjectSpecScreen,
  type SectionEnvelope,
} from '../api/project-spec.js';
import { PROJECT_DOCUMENT_PATH } from './project-document-delivery.js';
import { allSections } from './project-spec.js';
import {
  SPEC_SNAPSHOT_ANCHORS_ATTR,
  SPEC_SNAPSHOT_ATTR,
  relativeProjectPath,
  type SpecSnapshotLock,
  type SpecSnapshotLockEntry,
} from './spec-snapshots.js';

export interface RenderProjectSpecInput {
  spec: ProjectSpec;
  /** `<base href>` for a document served away from its file (e.g. `GET /spec/html`); omitted for the file on disk. */
  baseHref?: string;
  /** Lets `<img data-od-snapshot-img>` and the offline pins land on first render. */
  snapshotLock: SpecSnapshotLock | null;
  /** sectionId → project-relative path of its rendered diagram. */
  diagrams: Record<string, string>;
  lang: string;
  /** The document path the HTML will live at; defaults to `docs/project.spec.html`. */
  docPath?: string;
}

type Labels = typeof LABELS.zh;
const LABELS = {
  zh: {
    docTitle: '需求说明', status: { draft: '草稿', review: '评审中', approved: '已定稿' }, owner: '负责人',
    flow: '业务流程总览', overview: '功能概览', steps: '分步说明', purpose: '目的', userGoal: '用户目标', roles: '角色',
    entryExit: '进入与退出', entry: '进入', exit: '退出', outcome: { success: '完成', cancel: '取消', error: '失败', other: '其他' },
    annotations: '界面标注', pin: '编号', element: '元素', note: '说明', component: '组件', notShown: '（图中未显示）', lost: '（元素已不在页面中）',
    stateMachine: '状态流转', state: '状态', meaning: '含义', event: '事件', next: '下一状态', guard: '条件', actions: '动作', terminal: '终态',
    fields: '字段', field: '字段', sourceCol: '来源', source: { 'user-input': '用户输入', system: '系统', derived: '推导', external: '外部' }, required: '必填', optional: '可选', format: '格式', example: '示例',
    rules: '业务规则', ruleKind: { business: '业务', validation: '校验', permission: '权限', 'edge-case': '边界' },
    acceptance: '验收条件', given: 'Given', when: 'When', then: 'Then',
    questions: '待确认问题', questionStatus: { open: '待确认', answered: '已回答', dropped: '已取消' }, answer: '回答',
    dev: '开发信息', retired: '页面已删除', diagram: { workflow: '业务流程图', lifecycle: '状态图' }, branch: '分支', condition: '条件',
  },
  en: {
    docTitle: 'Requirement spec', status: { draft: 'Draft', review: 'In review', approved: 'Approved' }, owner: 'Owner',
    flow: 'Business flow', overview: 'Overview', steps: 'Step by step', purpose: 'Purpose', userGoal: 'User goal', roles: 'Roles',
    entryExit: 'Entry & exit', entry: 'Entry', exit: 'Exit', outcome: { success: 'Done', cancel: 'Cancelled', error: 'Failed', other: 'Other' },
    annotations: 'Annotations', pin: '#', element: 'Element', note: 'Notes', component: 'Component', notShown: '(not visible in the picture)', lost: '(element no longer on the page)',
    stateMachine: 'States', state: 'State', meaning: 'Meaning', event: 'Event', next: 'Next state', guard: 'Guard', actions: 'Actions', terminal: 'Terminal',
    fields: 'Fields', field: 'Field', sourceCol: 'Source', source: { 'user-input': 'User input', system: 'System', derived: 'Derived', external: 'External' }, required: 'Required', optional: 'Optional', format: 'Format', example: 'Example',
    rules: 'Rules', ruleKind: { business: 'Business', validation: 'Validation', permission: 'Permission', 'edge-case': 'Edge case' },
    acceptance: 'Acceptance', given: 'Given', when: 'When', then: 'Then',
    questions: 'Open questions', questionStatus: { open: 'Open', answered: 'Answered', dropped: 'Dropped' }, answer: 'Answer',
    dev: 'Developer info', retired: 'Page removed', diagram: { workflow: 'Workflow', lifecycle: 'State diagram' }, branch: 'Branch', condition: 'Condition',
  },
} as const;

function labelsFor(lang: string): Labels {
  return /^zh\b/i.test(lang) ? LABELS.zh : (LABELS.en as unknown as Labels);
}

export function escapeSpecHtml(value: unknown): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}
const esc = escapeSpecHtml;

const STYLE = `
  :root { --ink:#1f2328; --muted:#5b636e; --line:#e4e7eb; --panel:#f7f8fa; --accent:#1a7f5a; --warn:#b35900; --pin:#d6336c; }
  * { box-sizing: border-box; }
  body { margin: 0; background: var(--panel); color: var(--ink); font: 14px/1.65 -apple-system, "PingFang SC", "Segoe UI", system-ui, sans-serif; }
  main { max-width: 960px; margin: 32px auto 64px; padding: 0 24px; }
  header.doc { background: #fff; border: 1px solid var(--line); border-radius: 12px; padding: 24px 28px; }
  header.doc h1 { margin: 0 0 8px; font-size: 24px; }
  .chips { display: flex; gap: 6px; flex-wrap: wrap; margin: 10px 0 16px; }
  .chip { font-size: 12px; padding: 2px 8px; border-radius: 999px; background: var(--panel); border: 1px solid var(--line); color: var(--muted); }
  table { width: 100%; border-collapse: collapse; font-size: 13px; }
  th, td { text-align: left; padding: 8px 10px; border-bottom: 1px solid var(--line); vertical-align: top; }
  th { color: var(--muted); font-weight: 600; background: var(--panel); }
  section { margin-top: 28px; }
  section > h2 { font-size: 18px; margin: 0 0 12px; }
  .step section { margin-top: 18px; }
  .step section > h4 { font-size: 13px; color: var(--muted); margin: 0 0 8px; text-transform: uppercase; letter-spacing: .04em; }
  .flow { counter-reset: step; list-style: none; padding: 0; margin: 0; display: grid; gap: 6px; }
  .flow li { counter-increment: step; background: #fff; border: 1px solid var(--line); border-radius: 8px; padding: 8px 12px 8px 44px; position: relative; }
  .flow li::before { content: counter(step); position: absolute; left: 12px; top: 8px; width: 22px; height: 22px; border-radius: 50%; background: var(--accent); color: #fff; font-size: 12px; text-align: center; line-height: 22px; }
  .flow li .sum { color: var(--muted); display: block; font-size: 13px; }
  .step { background: #fff; border: 1px solid var(--line); border-radius: 12px; padding: 20px 24px; margin-bottom: 16px; }
  .step.retired { opacity: .55; }
  .step h3 { margin: 0 0 8px; font-size: 16px; }
  .step h3 .n { color: var(--accent); margin-right: 6px; }
  .step h3 .file { color: var(--muted); font-weight: 400; font-size: 12px; margin-left: 8px; }
  figure.snap { margin: 14px 0 0; border: 1px solid var(--line); border-radius: 8px; padding: 8px; background: var(--panel); }
  figure.snap .snap-frame { position: relative; display: inline-block; max-width: 100%; }
  figure.snap img { display: block; max-width: 100%; height: auto; border-radius: 6px; }
  figure.snap figcaption { font-size: 12px; color: var(--muted); margin-top: 6px; }
  .pin { position: absolute; transform: translate(-50%, -50%); width: 22px; height: 22px; border-radius: 50%; background: var(--pin); color: #fff; font-size: 12px; font-weight: 600; text-align: center; line-height: 22px; box-shadow: 0 0 0 2px #fff; }
  .spec-row .pin-ref { display: inline-block; width: 20px; height: 20px; border-radius: 50%; background: var(--pin); color: #fff; font-size: 11px; text-align: center; line-height: 20px; }
  .spec-row .comp { color: var(--muted); font-size: 12px; margin-left: 6px; }
  figure.diagram { margin: 0 0 14px; background: #fff; border: 1px solid var(--line); border-radius: 12px; padding: 8px; }
  figure.diagram iframe { display: block; width: 100%; height: 560px; border: 0; border-radius: 8px; }
  figure.diagram figcaption { font-size: 12px; color: var(--muted); margin-top: 6px; }
  .story { list-style: none; padding: 0; margin: 0; display: grid; gap: 8px; }
  .story li { border: 1px solid var(--line); border-radius: 8px; padding: 10px 12px; }
  .story .gwt { display: grid; grid-template-columns: 1fr 1fr 1fr; gap: 10px; font-size: 13px; }
  .story .gwt b { display: block; color: var(--muted); font-size: 11px; text-transform: uppercase; }
  .questions li { margin-bottom: 6px; }
  .questions .q-status { font-size: 11px; color: var(--muted); margin-left: 6px; }
  details.dev { margin-top: 10px; font-size: 12px; color: var(--muted); }
  details.dev summary { cursor: pointer; }
  details.dev code { font: 12px/1.5 ui-monospace, SFMono-Regular, Menlo, monospace; }
  .warn { color: var(--warn); }
  .muted { color: var(--muted); }
`;

function componentLabel(component: ComponentRef | undefined): string {
  if (!component) return '';
  const lib = component.libDisplayName ?? component.lib;
  const name = component.displayName ?? component.name;
  return `${lib} · ${name}`;
}

function openSection(section: AnySection, title: string, level: 'h2' | 'h4'): string {
  return `<section data-od-spec-section="${esc(section.id)}" data-od-spec-kind="${esc(section.kind)}" data-od-spec-fingerprint="${esc(section.fingerprint)}"><${level}>${esc(title)}</${level}>`;
}

function devBlock(labels: Labels, rows: Array<[string, string]>): string {
  if (rows.length === 0) return '';
  return `<details class="dev"><summary>${esc(labels.dev)}</summary><table>${rows.map(([k, v]) => `<tr><th>${esc(k)}</th><td><code>${esc(v)}</code></td></tr>`).join('')}</table></details>`;
}

function list(items: readonly string[] | undefined): string {
  return (items ?? []).map((item) => esc(item)).join('<br>');
}

function pct(value: number): string {
  return `${(Math.round(value * 10000) / 100).toFixed(2)}%`;
}

interface RenderContext {
  labels: Labels;
  docPath: string;
  lock: SpecSnapshotLock | null;
  diagrams: Record<string, string>;
}

function diagramFigure(ctx: RenderContext, sectionId: string, caption: string): string {
  const target = ctx.diagrams[sectionId];
  if (!target) return '';
  const rel = relativeProjectPath(ctx.docPath, target);
  return `<figure class="diagram"><iframe src="${esc(rel)}" loading="lazy" title="${esc(caption)}"></iframe><figcaption>${esc(caption)}</figcaption></figure>`;
}

function renderFlow(ctx: RenderContext, section: SectionEnvelope<'flow'>, screens: readonly ProjectSpecScreen[]): string {
  const { labels } = ctx;
  const titleOf = new Map(screens.map((screen) => [screen.id, screen.title]));
  const steps = section.body.steps.map((step) => {
    const screenTitle = titleOf.get(step.screenId);
    return `<li data-od-spec-step="${step.n}"><b>${esc(step.title)}</b>${screenTitle ? ` <span class="muted">· ${esc(screenTitle)}</span>` : ''}<span class="sum">${esc(step.summary)}</span></li>`;
  }).join('');
  const branches = (section.body.branches ?? []).length > 0
    ? `<table><tr><th>${esc(labels.branch)}</th><th>${esc(labels.condition)}</th></tr>${section.body.branches!.map((branch) => `<tr><td>${branch.from} → ${branch.to}</td><td>${esc(branch.condition)}</td></tr>`).join('')}</table>`
    : '';
  return `${openSection(section, labels.flow, 'h2')}<ol class="flow">${steps}</ol>${branches}${diagramFigure(ctx, section.id, labels.diagram.workflow)}</section>`;
}

function renderOverview(ctx: RenderContext, section: SectionEnvelope<'overview'>): string {
  const paragraphs = section.body.text.split(/\n{2,}/).map((p) => `<p>${esc(p.trim()).replace(/\n/g, '<br>')}</p>`).join('');
  return `${openSection(section, ctx.labels.overview, 'h2')}${paragraphs}</section>`;
}

function renderPurpose(ctx: RenderContext, section: SectionEnvelope<'purpose'>): string {
  const { labels } = ctx;
  const roles = section.body.roles && section.body.roles.length > 0 ? `<p><b>${esc(labels.roles)}</b>：${esc(section.body.roles.join('、'))}</p>` : '';
  return `${openSection(section, labels.purpose, 'h4')}<p>${esc(section.body.text)}</p><p><b>${esc(labels.userGoal)}</b>：${esc(section.body.userGoal)}</p>${roles}</section>`;
}

function renderEntryExit(ctx: RenderContext, section: SectionEnvelope<'entryExit'>): string {
  const { labels } = ctx;
  const entry = section.body.entry.map((row) => `<li>${esc(row.text)}</li>`).join('');
  const exit = section.body.exit.map((row) => `<li>${esc(row.text)} <span class="chip">${esc(labels.outcome[row.outcome])}</span></li>`).join('');
  return `${openSection(section, labels.entryExit, 'h4')}<table><tr><th>${esc(labels.entry)}</th><th>${esc(labels.exit)}</th></tr><tr><td><ul>${entry}</ul></td><td><ul>${exit}</ul></td></tr></table></section>`;
}

function lockEntryFor(ctx: RenderContext, id: string): SpecSnapshotLockEntry | null {
  return ctx.lock?.entries.find((entry) => entry.id === id) ?? null;
}

function renderAnnotations(ctx: RenderContext, section: SectionEnvelope<'annotations'>, screen: ProjectSpecScreen): string {
  const { labels } = ctx;
  const { snapshot, items } = section.body;
  const entry = lockEntryFor(ctx, snapshot.id);
  const anchorIds = [...new Set([...items.map((item) => item.elementId), ...section.sourceRefs.flatMap((ref) => ref.elementIds ?? [])])];
  const attrs = [
    `class="snap"`,
    `${SPEC_SNAPSHOT_ATTR}="${esc(snapshot.id)}"`,
    `data-src="${esc(relativeProjectPath(ctx.docPath, snapshot.src))}"`,
    snapshot.state ? `data-state="${esc(snapshot.state)}"` : '',
    snapshot.selector ? `data-selector="${esc(snapshot.selector)}"` : '',
    `data-viewport="${snapshot.viewport.width}x${snapshot.viewport.height}"`,
    anchorIds.length > 0 ? `${SPEC_SNAPSHOT_ANCHORS_ATTR}="${esc(anchorIds.join(' '))}"` : '',
  ].filter(Boolean).join(' ');
  let picture = '';
  const shownPins = new Set<number>();
  if (entry) {
    const rel = relativeProjectPath(ctx.docPath, entry.image);
    const px = entry.width && entry.width > 0 ? Math.round(entry.width) : 0;
    const size = px ? ` width="${px}"` : '';
    const style = px ? `width:${px}px;max-width:100%;height:auto` : 'max-width:100%;height:auto';
    const pins = items.map((item) => {
      const anchor = entry.anchors?.[item.elementId];
      if (!anchor) return '';
      shownPins.add(item.n);
      return `<span class="pin" data-od-spec-pin="${item.n}" data-od-id-ref="${esc(item.elementId)}" style="left:${pct(anchor.x + anchor.w / 2)};top:${pct(anchor.y + anchor.h / 2)}">${item.n}</span>`;
    }).join('');
    picture = `<div class="snap-frame"><img data-od-snapshot-img src="${esc(rel)}"${size} alt="" loading="lazy" style="${style}">${pins}</div>`;
  }
  const caption = `${esc(screen.title)}${snapshot.state ? ` · ${esc(snapshot.state)}` : ''}`;
  const figure = `<figure ${attrs}>${picture}<figcaption>${caption}</figcaption></figure>`;
  const rows = items.map((item) => {
    const marks = [
      entry && !shownPins.has(item.n) ? `<span class="muted">${esc(labels.notShown)}</span>` : '',
      item.anchor === 'lost' ? `<span class="warn">${esc(labels.lost)}</span>` : '',
    ].filter(Boolean).join(' ');
    const comp = item.component ? `<span class="comp">${esc(componentLabel(item.component))}</span>` : '';
    return `<tr class="spec-row" data-od-spec-pin-row="${item.n}"><td><span class="pin-ref">${item.n}</span></td><td>${esc(item.label)}${comp}</td><td>${esc(item.note)} ${marks}</td></tr>`;
  }).join('');
  const table = `<table><tr><th>${esc(labels.pin)}</th><th>${esc(labels.element)}</th><th>${esc(labels.note)}</th></tr>${rows}</table>`;
  const dev = devBlock(labels, [
    ...(snapshot.selector ? [['selector', snapshot.selector] as [string, string]] : []),
    ...items.map((item) => [`#${item.n} data-od-id`, `${item.elementId}${item.component ? ` · ${item.component.lib}/${item.component.name}` : ''}`] as [string, string]),
  ]);
  return `${openSection(section, labels.annotations, 'h4')}${figure}${table}${dev}</section>`;
}

function renderStateMachine(ctx: RenderContext, section: SectionEnvelope<'stateMachine'>): string {
  const { labels } = ctx;
  const { entity, states, events, transitions } = section.body;
  const eventLabel = new Map(events.map((event) => [event.id, event.label]));
  const stateLabel = new Map(states.map((state) => [state.id, state.label]));
  const rows = states.map((state) => {
    const outgoing = transitions.filter((t) => t.from === state.id);
    const actions = outgoing.map((t) => `${esc(eventLabel.get(t.event) ?? t.event)}${t.guard ? ` <span class="muted">(${esc(t.guard)})</span>` : ''}`).join('<br>');
    const next = outgoing.map((t) => esc(stateLabel.get(t.to) ?? t.to)).join('<br>');
    return `<tr><td>${esc(state.label)}${state.terminal ? ` <span class="chip">${esc(labels.terminal)}</span>` : ''}</td><td>${esc(state.meaning)}</td><td>${actions}</td><td>${next}</td></tr>`;
  }).join('');
  const table = `<table><tr><th>${esc(labels.state)}</th><th>${esc(labels.meaning)}</th><th>${esc(labels.event)}</th><th>${esc(labels.next)}</th></tr>${rows}</table>`;
  // H5 V3: a state the designer attached a page screenshot to gets the same
  // `data-od-snapshot` figure the annotations section uses, so the snapshot
  // service captures and refreshes it with the rest of the document.
  const shots = states.filter((state) => state.snapshot).map((state) => {
    const snapshot = state.snapshot!;
    const entry = lockEntryFor(ctx, snapshot.id);
    const attrs = [
      `class="snap snap-state"`,
      `${SPEC_SNAPSHOT_ATTR}="${esc(snapshot.id)}"`,
      `data-src="${esc(relativeProjectPath(ctx.docPath, snapshot.src))}"`,
      snapshot.state ? `data-state="${esc(snapshot.state)}"` : '',
      snapshot.selector ? `data-selector="${esc(snapshot.selector)}"` : '',
      `data-viewport="${snapshot.viewport.width}x${snapshot.viewport.height}"`,
      `data-od-spec-state="${esc(state.id)}"`,
    ].filter(Boolean).join(' ');
    const picture = entry ? `<div class="snap-frame"><img data-od-snapshot-img src="${esc(relativeProjectPath(ctx.docPath, entry.image))}"${entry.width && entry.width > 0 ? ` width="${Math.round(entry.width)}"` : ''} alt="" loading="lazy" style="max-width:100%;height:auto"></div>` : '';
    // The caption is the designer's word for the state; the od-state name stays in the attributes.
    return `<figure ${attrs}>${picture}<figcaption>${esc(state.label)}</figcaption></figure>`;
  }).join('');
  return `${openSection(section, `${labels.stateMachine} · ${entity}`, 'h4')}${diagramFigure(ctx, section.id, `${entity} · ${labels.diagram.lifecycle}`)}${table}${shots}</section>`;
}

function renderFields(ctx: RenderContext, section: SectionEnvelope<'fields'>): string {
  const { labels } = ctx;
  const rows = section.body.fields.map((field) => {
    const comp = field.component ? `<span class="comp">${esc(componentLabel(field.component))}</span>` : '';
    return `<tr class="spec-row" data-od-spec-field="${esc(field.id)}"><td>${esc(field.label)}${comp}</td><td>${esc(labels.source[field.source])}</td><td>${esc(field.required ? labels.required : labels.optional)}</td><td>${esc(field.format ?? '')}</td><td>${esc(field.example ?? '')}</td></tr>`;
  }).join('');
  const dev = devBlock(labels, section.body.fields.filter((f) => f.elementId).map((f) => [f.id, `data-od-id=${f.elementId}${f.component ? ` · ${f.component.lib}/${f.component.name}` : ''}`] as [string, string]));
  return `${openSection(section, labels.fields, 'h4')}<table><tr><th>${esc(labels.field)}</th><th>${esc(labels.sourceCol)}</th><th>${esc(labels.required)}</th><th>${esc(labels.format)}</th><th>${esc(labels.example)}</th></tr>${rows}</table>${dev}</section>`;
}

function renderRules(ctx: RenderContext, section: SectionEnvelope<'rules'>): string {
  const { labels } = ctx;
  const rows = section.body.rules.map((rule) => `<tr data-od-spec-rule="${esc(rule.id)}"><td>${esc(rule.id)}</td><td><span class="chip">${esc(labels.ruleKind[rule.kind])}</span></td><td>${esc(rule.text)}</td></tr>`).join('');
  const dev = devBlock(labels, section.body.rules.filter((r) => r.elementIds && r.elementIds.length > 0).map((r) => [r.id, `data-od-id=${r.elementIds!.join(', ')}`] as [string, string]));
  return `${openSection(section, labels.rules, 'h4')}<table>${rows}</table>${dev}</section>`;
}

function renderAcceptance(ctx: RenderContext, section: SectionEnvelope<'acceptance'>): string {
  const { labels } = ctx;
  const items = section.body.scenarios.map((scenario) => `<li data-od-spec-scenario="${esc(scenario.id)}"><b>${esc(scenario.id)}</b> ${esc(scenario.title)}<div class="gwt"><div><b>${esc(labels.given)}</b>${list(scenario.given)}</div><div><b>${esc(labels.when)}</b>${list(scenario.when)}</div><div><b>${esc(labels.then)}</b>${list(scenario.then)}</div></div></li>`).join('');
  return `${openSection(section, labels.acceptance, 'h4')}<ol class="story">${items}</ol></section>`;
}

function renderQuestions(ctx: RenderContext, section: SectionEnvelope<'questions'>, level: 'h2' | 'h4'): string {
  const { labels } = ctx;
  const items = section.body.items.map((item) => {
    const answer = item.answer ? `<div class="muted">${esc(labels.answer)}：${esc(item.answer)}</div>` : '';
    return `<li data-od-spec-question="${esc(item.id)}" data-od-spec-question-status="${esc(item.status)}">${esc(item.text)}<span class="q-status">${esc(labels.questionStatus[item.status])}</span>${answer}</li>`;
  }).join('');
  return `${openSection(section, labels.questions, level)}<ol class="questions">${items}</ol></section>`;
}

function renderSection(ctx: RenderContext, section: AnySection, screen: ProjectSpecScreen | null, screens: readonly ProjectSpecScreen[]): string {
  switch (section.kind) {
    case 'flow': return renderFlow(ctx, section, screens);
    case 'overview': return renderOverview(ctx, section);
    case 'purpose': return renderPurpose(ctx, section);
    case 'entryExit': return renderEntryExit(ctx, section);
    case 'annotations': return screen ? renderAnnotations(ctx, section, screen) : '';
    case 'stateMachine': return renderStateMachine(ctx, section);
    case 'fields': return renderFields(ctx, section);
    case 'rules': return renderRules(ctx, section);
    case 'acceptance': return renderAcceptance(ctx, section);
    case 'questions': return renderQuestions(ctx, section, screen ? 'h4' : 'h2');
    default: return '';
  }
}

function renderScreen(ctx: RenderContext, screen: ProjectSpecScreen, index: number): string {
  const { labels } = ctx;
  const order: Array<keyof ProjectSpecScreen['sections']> = ['purpose', 'entryExit', 'annotations', 'stateMachine', 'fields', 'rules', 'acceptance', 'questions'];
  const body = order.map((kind) => {
    const section = screen.sections[kind];
    return section ? renderSection(ctx, section as AnySection, screen, []) : '';
  }).join('');
  const retired = screen.retired ? ` <span class="chip warn">${esc(labels.retired)}</span>` : '';
  return `<article class="step${screen.retired ? ' retired' : ''}" data-od-spec-screen="${esc(screen.id)}"><h3><span class="n">${index + 1}</span>${esc(screen.title)}<span class="file">${esc(screen.file)}</span>${retired}</h3>${body}</article>`;
}

function contextFor(input: Omit<RenderProjectSpecInput, 'spec'>): RenderContext {
  return { labels: labelsFor(input.lang), docPath: input.docPath ?? PROJECT_DOCUMENT_PATH, lock: input.snapshotLock, diagrams: input.diagrams };
}

export function renderProjectSpecHtml(input: RenderProjectSpecInput): string {
  const { spec } = input;
  const ctx = contextFor(input);
  const { labels } = ctx;
  const chips = [
    `<span class="chip">${esc(labels.status[spec.meta.status])}</span>`,
    spec.meta.owner ? `<span class="chip">${esc(labels.owner)} ${esc(spec.meta.owner)}</span>` : '',
  ].filter(Boolean).join('');
  const facts = spec.meta.facts.length > 0
    ? `<table>${spec.meta.facts.map((fact) => `<tr><th>${esc(fact.label)}</th><td>${esc(fact.value)}</td></tr>`).join('')}</table>`
    : '';
  const header = `<header class="doc" data-od-spec-fingerprint="${esc(spec.fingerprint)}"><h1>${esc(spec.meta.title)} · ${esc(labels.docTitle)}</h1><p>${esc(spec.meta.summary)}</p><div class="chips">${chips}</div>${facts}</header>`;
  const flow = renderSection(ctx, spec.flow, null, spec.screens);
  const overview = spec.overview ? renderSection(ctx, spec.overview, null, spec.screens) : '';
  const steps = spec.screens.length > 0
    ? `<section data-od-spec-steps><h2>${esc(labels.steps)}</h2>${spec.screens.map((screen, index) => renderScreen(ctx, screen, index)).join('')}</section>`
    : '';
  const questions = spec.questions ? renderSection(ctx, spec.questions, null, spec.screens) : '';
  return `<!doctype html>
<html lang="${esc(spec.meta.lang || input.lang)}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="generator" content="design-loom/project-spec">
${input.baseHref ? `<base href="${esc(input.baseHref)}">\n` : ''}<title>${esc(spec.meta.title)} · ${esc(labels.docTitle)}</title>
<style>${STYLE}</style>
</head>
<body data-od-spec-version="${spec.version}">
<main>
${header}
${flow}
${overview}
${steps}
${questions}
</main>
</body>
</html>
`;
}

/** One section's fragment, byte-identical to the same section inside `renderProjectSpecHtml`. */
export function renderProjectSpecSectionHtml(spec: ProjectSpec, sectionId: string, input: Omit<RenderProjectSpecInput, 'spec'>): string | null {
  const ctx = contextFor(input);
  const entry = allSections(spec).find(({ section }) => section.id === sectionId);
  if (!entry) return null;
  return renderSection(ctx, entry.section, entry.screen, spec.screens);
}

/** The `<section data-od-spec-section="<id>">…</section>` fragment as it appears in a rendered document, or null. */
export function extractProjectSpecSectionHtml(html: string, sectionId: string): string | null {
  const marker = `<section data-od-spec-section="${escapeSpecHtml(sectionId)}"`;
  const start = html.indexOf(marker);
  if (start < 0) return null;
  // Sections do not nest below the screen card level, so the next `</section>` closes this one.
  const end = html.indexOf('</section>', start);
  return end < 0 ? null : html.slice(start, end + '</section>'.length);
}

// ------------------------------------------------------------ diagrams ----

export interface ArchifyDocument {
  sectionId: string;
  type: 'workflow' | 'lifecycle';
  json: unknown;
  /** Project-relative output path (`docs/diagrams/spec-<slug>.html`). */
  output: string;
}

function archifyId(prefix: string, raw: string): string {
  const cleaned = raw.replace(/[^a-zA-Z0-9_-]/g, '_');
  return /^[a-zA-Z]/.test(cleaned) ? cleaned : `${prefix}${cleaned}`;
}

function diagramOutput(sectionId: string): string {
  return `${PROJECT_SPEC_DIAGRAM_DIR}/${PROJECT_SPEC_DIAGRAM_PREFIX}${sectionId.replace(/[^a-z0-9]+/gi, '-')}.html`;
}

/** Archify inputs for the flow (workflow) and every screen's state machine (lifecycle). */
export function deriveArchifyDocuments(spec: ProjectSpec): ArchifyDocument[] {
  const docs: ArchifyDocument[] = [];
  const flow = spec.flow;
  if (flow.body.steps.length > 0) {
    const perLane = 6;
    const laneCount = Math.max(1, Math.ceil(flow.body.steps.length / perLane));
    const lanes = Array.from({ length: laneCount }, (_, i) => ({ id: i === 0 ? 'flow' : `flow_${i + 1}`, label: i === 0 ? spec.meta.title : `${spec.meta.title} (${i + 1})` }));
    const nodes = flow.body.steps.map((step, index) => ({
      id: `s${step.n}`, lane: lanes[Math.floor(index / perLane)]!.id, col: index % perLane, type: 'frontend',
      label: step.title, ...(step.summary ? { sublabel: step.summary.slice(0, 80) } : {}),
    }));
    const edges: Array<Record<string, unknown>> = [];
    for (let i = 0; i + 1 < flow.body.steps.length; i += 1) edges.push({ from: `s${flow.body.steps[i]!.n}`, to: `s${flow.body.steps[i + 1]!.n}` });
    for (const branch of flow.body.branches ?? []) edges.push({ from: `s${branch.from}`, to: `s${branch.to}`, label: branch.condition.slice(0, 40), variant: 'dashed' });
    const output = diagramOutput(flow.id);
    docs.push({
      sectionId: flow.id, type: 'workflow', output,
      json: {
        schema_version: 2, diagram_type: 'workflow',
        meta: { title: `${spec.meta.title}`, locale: spec.meta.lang, output: output.split('/').pop(), visual_preset: 'classic' },
        lanes, nodes, edges,
      },
    });
  }
  for (const screen of spec.screens) {
    const sm = screen.sections.stateMachine;
    if (!sm || sm.body.states.length === 0) continue;
    const hasTerminal = sm.body.states.some((state) => state.terminal);
    const customLanes = [...new Set(sm.body.states.filter((s) => !s.terminal && s.lane).map((s) => s.lane!))].slice(0, hasTerminal ? 2 : 3);
    const laneIds = ['main', ...customLanes.map((_, i) => `lane_${i + 1}`), ...(hasTerminal ? ['terminal'] : [])];
    const lanes = laneIds.map((id, i) => ({ id, label: id === 'main' ? sm.body.entity : id === 'terminal' ? 'terminal' : customLanes[i - 1]! }));
    const laneOf = (state: typeof sm.body.states[number]) => {
      if (state.terminal && hasTerminal) return 'terminal';
      const index = state.lane ? customLanes.indexOf(state.lane) : -1;
      return index >= 0 ? `lane_${index + 1}` : 'main';
    };
    const eventLabel = new Map(sm.body.events.map((event) => [event.id, event.label]));
    // One column per state across every lane: a transition into another row
    // then never runs straight down onto its own label (Archify refuses that
    // layout). Beyond five states the columns saturate and the render is skipped.
    const states = sm.body.states.map((state, index) => {
      const lane = laneOf(state);
      const type = index === 0 ? 'start' : state.terminal ? 'neutral' : 'active';
      return { id: archifyId('st_', state.id), type, label: state.label, lane, col: Math.min(4, index) };
    });
    const transitions = sm.body.transitions.map((t) => ({
      from: archifyId('st_', t.from), to: archifyId('st_', t.to), label: (eventLabel.get(t.event) ?? t.event).slice(0, 40),
      ...(t.guard ? { variant: 'dashed' } : {}),
    }));
    const output = diagramOutput(sm.id);
    docs.push({
      sectionId: sm.id, type: 'lifecycle', output,
      json: {
        schema_version: 2, diagram_type: 'lifecycle',
        meta: { title: `${screen.title} · ${sm.body.entity}`, locale: spec.meta.lang, output: output.split('/').pop(), visual_preset: 'classic' },
        lanes, states, transitions,
      },
    });
  }
  return docs;
}
