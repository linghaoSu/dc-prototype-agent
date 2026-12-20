import type { FigComponentSpec, FigElement, FigScreen } from '@open-design/contracts';

// Primary renderable tags from DCE6 preview code-map. The core package
// exports DaoTabs for the container (the preview uses the singular name).
const tags: Record<string, string> = {
  'core/action-icon': 'dao-action-icon',
  'core/autocomplete': 'dao-autocomplete',
  'core/batch-bar': 'dao-batch-bar',
  'core/breadcrumb': 'dao-breadcrumb',
  'core/button': 'dao-button',
  'core/card': 'dao-card',
  'core/checkbox': 'dao-checkbox',
  'core/dialog': 'dao-dialog',
  'core/drawer': 'dao-drawer',
  'core/dropdown': 'dao-dropdown',
  'core/ellipsis': 'dao-ellipsis',
  'core/empty': 'dao-empty',
  'core/expansion': 'dao-expansion',
  'core/form': 'dao-form',
  'core/header': 'dao-header',
  'core/icon': 'dao-icon',
  'core/input': 'dao-input',
  'core/message': 'dao-message',
  'core/nav': 'dao-nav',
  'core/pagination': 'dao-pagination',
  'core/popover': 'dao-popover',
  'core/progress': 'dao-progress',
  'core/radio': 'dao-radio',
  'core/select': 'dao-select',
  'core/switch': 'dao-switch',
  'core/table': 'dao-table',
  'core/tabs': 'dao-tabs',
  'core/tag': 'dao-tag',
  'core/text-button': 'dao-text-button',
  'core/toolbar': 'dao-toolbar',
  'core/tooltip': 'dao-tooltip',
  'core/transfer': 'dao-transfer',
  'core/virtual-select': 'dao-virtual-select',
  'extend/code-editor': 'dao-code-editor',
  'extend/confirm-dialog-footer': 'dao-confirm-dialog-footer',
  'extend/date-picker': 'dao-date-picker',
  'extend/form-item-validate': 'dao-form-item-validate',
  'extend/history-link': 'dao-history-link',
  'extend/hover-card': 'dao-hover-card',
  'extend/input-cpu': 'dao-input-cpu',
  'extend/input-memory': 'dao-input-memory',
  'extend/key-value-editor': 'dao-key-value-editor',
  'extend/key-value-layout': 'dao-key-value-layout',
  'extend/label-extend': 'dao-label-extend',
  'extend/modal-layout': 'dao-modal-layout',
  'extend/multi-row-editor': 'dao-multi-row-editor',
  'extend/state-icon': 'dao-state-icon',
  'extend/step-layout': 'dao-step-layout',
  'extend/stepper': 'dao-stepper',
  'extend/unauthorized-page': 'dao-unauthorized-page',
};

const models = new Set([
  'dao-input',
  'dao-autocomplete',
  'dao-checkbox',
  'dao-select',
  'dao-radio',
  'dao-switch',
  'dao-tabs',
  'dao-expansion',
]);
const clicks = new Set(['dao-action-icon', 'dao-button', 'dao-text-button']);
const dependencies: Record<string, string[]> = {
  'dao-table': ['columns', 'data'],
  'dao-select': ['options'],
  'dao-autocomplete': ['options'],
  'dao-stepper': ['steps'],
  'dao-key-value-layout': ['data'],
  'dao-breadcrumb': ['list'],
  'dao-code-editor': ['content'],
  'dao-radio': ['value'],
};

export function bindDce6(e: FigElement): Partial<FigElement> {
  const key = e.designKey;
  if (typeof key !== 'string' || !Object.hasOwn(tags, key)) return {};
  const component = tags[key]!;
  const h = e.hints ?? {};
  const choice = (key: string, allowed: string[]) => allowed.find((v) => h[key] === v) ?? allowed[0]!;
  const size = choice('size', ['md', 'sm']);
  const disabled = h.disabled === true;
  const props: NonNullable<FigElement['props']> = {};
  const number = (k: string, min: number) => {
    const n = h[k];
    if (typeof n === 'number' && Number.isSafeInteger(n) && n >= min) props[k] = n;
  };
  const string = (k: string) => {
    const value = h[k];
    if (typeof value === 'string' && value.length && value.length < 160) props[k] = value;
  };
  switch (component) {
    case 'dao-button':
      Object.assign(props, {
        type: choice('type', ['tertiary', 'primary', 'secondary', 'ghost', 'danger']),
        size,
        disabled,
        nativeType: choice('nativeType', ['button', 'reset', 'submit']),
      });
      break;
    case 'dao-action-icon':
      Object.assign(props, { size, disabled });
      string('name');
      string('tooltipContent');
      break;
    case 'dao-text-button':
      props.tag = choice('tag', ['a', 'button']);
      break;
    case 'dao-input':
      Object.assign(props, { size, disabled, type: choice('type', ['text', 'search', 'number']) });
      break;
    case 'dao-select':
      Object.assign(props, {
        size,
        disabled,
        multiple: h.multiple === true,
        clearable: h.clearable === true,
      });
      break;
    case 'dao-checkbox':
    case 'dao-radio':
    case 'dao-switch':
    case 'dao-autocomplete':
      props.disabled = disabled;
      break;
    case 'dao-state-icon':
      props.type = choice('type', ['default', 'success', 'warning', 'info', 'error']);
      break;
    case 'dao-label-extend':
      props.size = size;
      props.color = choice('color', [
        'grey',
        'blue',
        'cyan',
        'canary',
        'red',
        'yellow',
        'green',
        'skyblue',
        'orange',
        'purple',
        'green-ecology',
        'blue-data',
        'green-security',
        'pink',
        'rose-purple',
        'green-database',
      ]);
      break;
    case 'dao-card':
      props.type = choice('type', ['standard', 'simple', 'headless']);
      break;
    case 'dao-pagination':
      number('total', 0);
      number('pageSize', 1);
      number('currentPage', 1);
      break;
    case 'dao-dropdown':
      props.trigger = 'click';
      break;
    case 'dao-table':
      props.selectable = h.selectable === true;
      break;
    case 'dao-toolbar':
      props.compact = h.compact === true;
      break;
    case 'dao-tabs':
      props.type = choice('type', ['line', 'card', 'pill']);
      break;
    case 'dao-tag':
      props.closable = h.closable === true;
      break;
    case 'dao-stepper':
      number('activeIndex', 0);
      break;
    case 'dao-code-editor':
      props.readonly = h.readonly === true;
      break;
    case 'dao-progress':
      number('value', 0);
      break;
    case 'dao-breadcrumb':
      props.separator = '/';
      break;
    case 'dao-expansion':
      props.accordion = h.accordion === true;
      break;
    case 'dao-nav':
      props.accordion = h.accordion === true;
      break;
    case 'dao-header':
      if (h.heading) props.type = choice('type', ['2nd', '3rd']);
      break;
    case 'dao-key-value-layout':
      number('column', 1);
      break;
    case 'dao-form':
      props.type = 'horizontal';
      break;
  }
  return { designKey: key, component, props };
}

// Derive labels from the current FIG, including an edited nested text layer.
// Never export DOM selectors, source paths, form values or script handlers.
export function handoff(screen: FigScreen): FigComponentSpec[] {
  const children = new Map<string, FigElement[]>();
  for (const e of screen.elements)
    if (e.parent) {
      const list = children.get(e.parent) ?? [];
      list.push(e);
      children.set(e.parent, list);
    }
  const label = (e: FigElement): string =>
    e.text ||
    (children.get(e.id) ?? [])
      .filter((c) => !c.component)
      .map(label)
      .filter(Boolean)
      .join(' ');
  const specs = new Map<string, FigComponentSpec>();
  for (const e of screen.elements) {
    const { component, designKey, props } = e;
    if (!component || !designKey || !props || tags[designKey] !== component) continue;
    const spec: FigComponentSpec = {
      designKey,
      package: designKey.startsWith('core/') ? '@dao-style/core' : '@dao-style/extend',
      component,
      props: { ...props },
    };
    const content = label(e);
    if (
      ['dao-button', 'dao-text-button', 'dao-checkbox', 'dao-label-extend', 'dao-radio', 'dao-tag'].includes(
        component,
      ) &&
      content
    )
      spec.slots = { default: content };
    if (component === 'dao-input' && content) spec.attrs = { placeholder: content };
    if (component === 'dao-header' && props.type && content) spec.props.title = content;
    if (clicks.has(component)) spec.events = ['click'];
    if (component === 'dao-pagination') spec.events = ['page-change', 'size-change'];
    const bindings = [...(dependencies[component] ?? [])];
    if (models.has(component)) {
      bindings.unshift('modelValue');
      spec.events = ['update:modelValue'];
    }
    if (bindings.length) spec.bindings = bindings;
    specs.set(JSON.stringify(spec), spec);
  }
  return [...specs.values()];
}
