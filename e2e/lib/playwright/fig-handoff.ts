import type { FigComponentSpec } from '@open-design/contracts';
import { execFile } from 'node:child_process';
import { mkdir, symlink, unlink, writeFile } from 'node:fs/promises';
import { delimiter, join, resolve } from 'node:path';
import { promisify } from 'node:util';

type Entry = Pick<
  FigComponentSpec,
  | 'package'
  | 'component'
  | 'props'
  | 'bindings'
  | 'events'
  | 'nativeEvents'
  | 'slots'
  | 'attrs'
  | 'children'
  | 'slotComponents'
>;
const literal = (value: unknown) =>
  JSON.stringify(value).replace(/[&'<>]/g, (c) => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'));
function name(key: string) {
  if (!/^[A-Za-z][\w-]*(?::[A-Za-z][\w-]*)?$/.test(key)) throw Error('Invalid Vue binding');
  return key;
}

// Fixture values stand in for application data, never for the supplied props.
function example(tag: string, key: string) {
  switch (key) {
    case 'modelValue':
      return ['dao-checkbox', 'dao-switch'].includes(tag) ? false : tag === 'dao-expansion' ? [] : '';
    case 'content':
    case 'label':
    case 'value':
      return 'test';
    case 'search':
      return { keyword: ['test'] };
    case 'fuzzy':
      return { key: 'keyword' };
    case 'searchOptions':
      return [{ key: 'name', label: '名称' }];
    case 'columns':
    case 'data':
      return [];
    default:
      throw Error('Missing example for ' + key);
  }
}
function usage(specs: FigComponentSpec[]) {
  const tags = new Map<string, string>();
  function component(entry: Entry, filterWidget = false): string {
    const { component: tag, package: pkg } = entry;
    if (!/^dao-[a-z][a-z0-9-]*$/.test(tag) || !['@dao-style/core', '@dao-style/extend'].includes(pkg))
      throw Error('Invalid component import');
    if (tags.has(tag) && tags.get(tag) !== pkg) throw Error('Conflicting package for ' + tag);
    tags.set(tag, pkg);
    const attrs = Object.entries(entry.props).map(([k, v]) => ':' + name(k) + "='" + literal(v) + "'");
    if (filterWidget) attrs.push(':class="classNames.widget"');
    for (const k of entry.bindings ?? []) {
      if (Object.hasOwn(entry.props, k)) throw Error('Duplicate bound prop ' + k);
      attrs.push(':' + name(k) + "='" + literal(example(tag, k)) + "'");
    }
    if (entry.nativeEvents?.length) {
      if (entry.nativeEvents.some((event) => event !== 'click')) throw Error('Unexpected native event');
      attrs.push('v-on="{ click: dispatch }"');
    }
    if (entry.attrs) attrs.push("v-bind='inputAttrs(" + literal(entry.attrs) + ")'");
    for (const event of entry.events ?? []) attrs.push('@' + name(event) + '="dispatch"');
    let filterSlot = '';
    const filter = entry.slotComponents?.filter;
    if (filter) {
      if (
        tag !== 'dao-toolbar' ||
        filter.component !== 'dao-select' ||
        filter.bindings?.class !== 'classNames.widget' ||
        filter.labelClassBinding !== 'classNames.label'
      )
        throw Error('Unexpected toolbar filter mapping');
      const select = component({ package: pkg, component: filter.component, props: filter.props }, true);
      filterSlot =
        '<template #filter="{ classNames }"><span :class="classNames.label">状态</span>' +
        select +
        '</template>';
    }
    const content = entry.slots?.default ? "<span v-text='" + literal(entry.slots.default) + "'></span>" : '';
    return (
      '<' +
      tag +
      ' ' +
      attrs.join(' ') +
      '>' +
      content +
      filterSlot +
      (entry.children ?? []).map((entry) => component(entry)).join('') +
      '</' +
      tag +
      '>'
    );
  }
  const elements = specs.map((entry) => component(entry));
  const imports = Array.from(
    tags,
    ([k, pkg]) =>
      'import { ' +
      k
        .split('-')
        .map((s) => s[0]!.toUpperCase() + s.slice(1))
        .join('') +
      ' } from "' +
      pkg +
      '";',
  );
  return [
    '<script setup lang="ts">',
    ...imports,
    'import type { InputHTMLAttributes } from "vue";',
    'function inputAttrs(attrs: Pick<InputHTMLAttributes,"placeholder">) {return attrs}',
    'function dispatch(...args: unknown[]) {}',
    '</script>',
    '<template>',
    ...elements,
    '</template>',
  ].join('\n');
}

// Use the application's installed Vue compiler and component versions in an
// isolated test folder. No package installation or changes to the application.
export async function checkVueHandoff(specs: FigComponentSpec[], output: string) {
  const source = usage(specs);
  const projects = process.env.OD_FIG_VUE_PROJECTS?.split(delimiter).filter(Boolean) ?? [];
  for (const [i, project] of projects.entries()) {
    const folder = join(output, 'vue-' + i);
    const modules = resolve(project, 'node_modules');
    await mkdir(folder, { recursive: true });
    await symlink(modules, join(folder, 'node_modules'), 'dir');
    try {
      await writeFile(join(folder, 'Example.vue'), source);
      await writeFile(
        join(folder, 'tsconfig.json'),
        JSON.stringify({
          compilerOptions: {
            strict: true,
            skipLibCheck: true,
            module: 'ESNext',
            target: 'ES2022',
            moduleResolution: 'Bundler',
            types: [],
          },
          vueCompilerOptions: { strictTemplates: true },
          include: ['Example.vue'],
        }),
      );
      await promisify(execFile)(join(modules, '.bin', 'vue-tsc'), ['--noEmit', '-p', 'tsconfig.json'], {
        cwd: folder,
        timeout: 60000,
      });
    } catch (error) {
      throw Error(
        'Component handoff failed for ' +
          project +
          '\n' +
          String((error as { stdout?: string }).stdout ?? ''),
        { cause: error },
      );
    } finally {
      await unlink(join(folder, 'node_modules'));
    }
  }
}
