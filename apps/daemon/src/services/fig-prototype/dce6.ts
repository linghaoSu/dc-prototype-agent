import type { FigComponentSpec, FigElement, FigScreen } from '@open-design/contracts';

// Primary renderable tags from DCE6 preview code-map. The core package
// exports DaoTabs for the container (the preview uses the singular name).
import componentTags from './dce6-tags.json' with { type: 'json' };
export const tags: Record<string, string> = componentTags;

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
  'dao-autocomplete': ['options'],
  'dao-stepper': ['steps'],
  'dao-key-value-layout': ['data'],
  'dao-breadcrumb': ['list'],
  'dao-code-editor': ['content'],
  'dao-radio': ['value'],
};

// Keep the downloadable toolbar samples and the table inspector on the
// same Vue contract. Only the filter slot supplies the sized widget class.
export function toolbarSpec(options: {
  compact: boolean;
  filter: boolean;
  search: boolean;
  placeholder?: string;
  conditions?: boolean;
}): FigComponentSpec {
  const { compact, filter, search, placeholder, conditions } = options;
  return {
    package: '@dao-style/core',
    component: 'dao-toolbar',
    designKey: 'core/toolbar',
    props: { compact, hideSearch: !search, ...(search && placeholder ? { searchPlaceholder: placeholder } : {}) },
    events: search ? ['update:search', 'search', 'refresh'] : ['refresh'],
    ...(search ? { bindings: ['search', 'fuzzy', ...(conditions ? ['searchOptions'] : [])] } : {}),
    ...(filter ? {
      slotComponents: {
        filter: {
          component: 'dao-select',
          props: { size: compact ? 'sm' : 'md' },
          bindings: { class: 'classNames.widget' },
          labelClassBinding: 'classNames.label',
        },
      },
    } : {}),
  };
}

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
    case 'dao-empty':
      props.type = 'normal';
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
      if (h.tableToolbar) {
        props.hideSearch = h.hideSearch === true;
        string('searchPlaceholder');
      }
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
      if (e.dataKey === 'YAML' || h.language === 'yaml') props.language = 'yaml';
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
      if (h.level) props.type = h.level === 'detail' ? '3rd' : '2nd';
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
function collectSpecs(screen: FigScreen, add: (id: string, spec: FigComponentSpec) => void) {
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
  for (const e of screen.elements.flatMap((item) => [item, ...(item.nativePreview?.fields ?? [])])) {
    const { component, designKey, props } = e;
    if (!component || !designKey || !props || tags[designKey] !== component) continue;
    const spec: FigComponentSpec = {
      designKey,
      ...(e.variant ? { variant: e.variant } : {}),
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
    if (component === 'dao-empty' && content) spec.props.title = content;
    if (component === 'dao-input' && content) spec.attrs = { placeholder: content };
    // DaoSelect takes its choices in the default slot. The implementing app
    // supplies labels and values, never the prototype's sample data.
    if (component === 'dao-select') {
      spec.children = [
        { package: '@dao-style/core', component: 'dao-option', props: {}, bindings: ['label', 'value'] },
      ];
    }
    if (component === 'dao-header' && props.type && content) spec.props.title = content;
    if (component === 'dao-nav' && e.nativePreview) {
      const entries = e.nativePreview.controls.filter((c) => c.action === 'navigate' && c.link);
      spec.props.type = props.type === '3rd' ? '3rd' : '2nd';
      if (entries.length) {
        spec.children = entries.map((c, i) => ({
          package: '@dao-style/core',
          component: 'dao-nav-sub',
          props: { title: c.link!.label, index: String(i), disabled: !!c.disabled },
        }));
        spec.props.activeOpened = entries.flatMap((c, i) => (c.selected ? [String(i)] : []));
      } else if (content) {
        spec.children = [{ package: '@dao-style/core', component: 'dao-nav-sub', props: { title: content } }];
      }
      spec.events = spec.props.type === '3rd' ? ['toggle', 'select', 'back'] : ['toggle', 'select'];
    }
    if (component === 'dao-table' && e.nativePreview?.columns?.length)
      spec.props.columns = e.nativePreview.columns;
    if (component === 'dao-step-layout' && e.nativePreview) {
      spec.children = e.nativePreview.controls.map((control, i) => ({
        package: '@dao-style/core',
        component: 'dao-button',
        ...((control.action === 'activate' ? content : control.link?.label)
          ? { slots: { default: control.action === 'activate' ? content : control.link!.label } }
          : {}),
        nativeEvents: ['click'],
        props: {
          type: control.action === 'activate' ? 'primary' : i === 0 ? 'ghost' : 'secondary',
          size: 'md',
          nativeType: 'button',
          disabled: !!control.disabled,
        },
      }));
    }
    if (component === 'dao-stepper' && e.nativePreview) {
      if (e.nativePreview.steps) spec.props.steps = e.nativePreview.steps;
      else if (content) spec.props.steps = [content];
    }
    if (clicks.has(component)) spec.nativeEvents = ['click'];
    if (component === 'dao-code-editor' && !props.readonly) spec.events = ['update:content'];
    if (component === 'dao-toolbar' && e.hints?.tableToolbar) {
      const toolbar = toolbarSpec({
        compact: props.compact === true,
        search: props.hideSearch !== true,
        filter: e.hints.hasFilter === true,
      });
      Object.assign(spec, toolbar, { props: { ...toolbar.props, ...props } });
    }
    if (component === 'dao-pagination') spec.events = ['page-change', 'size-change'];
    const bindings = (dependencies[component] ?? []).filter((key) => !(key in spec.props));
    if (models.has(component)) {
      bindings.unshift('modelValue');
      spec.events = ['update:modelValue'];
    }
    if (bindings.length) spec.bindings = bindings;
    add(e.id, spec);
  }
}

// The inspector selects a spec by its FIG layer. The exported array contains
// no layer IDs or locations and repeated specs appear only once per document.
export function projectHandoff(screens: FigScreen[]) {
  const known = new Map<string, number>();
  const handoff: FigComponentSpec[] = [];
  const handoffIndex: Record<string, number> = Object.create(null);
  for (const screen of screens) {
    collectSpecs(screen, (id, spec) => {
      const key = JSON.stringify(spec);
      let index = known.get(key);
      if (index === undefined) {
        index = handoff.length;
        known.set(key, index);
        handoff.push(spec);
      }
      handoffIndex[id] = index;
    });
  }
  return { handoff, handoffIndex };
}

export function handoff(screen: FigScreen): FigComponentSpec[] {
  return projectHandoff([screen]).handoff;
}
