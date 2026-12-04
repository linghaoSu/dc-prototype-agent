import { mkdir, mkdtemp, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

/**
 * A hermetic installed Vue Options API library shaped like vue-tsc output: a compiled
 * ESM entry, published `.d.ts` files, a stylesheet and a locale module. It stands in
 * for a real design-system package without network access.
 */
const files: Record<string, string> = {
  'package.json': JSON.stringify({ name: '@acme/ui', version: '1.4.2', type: 'module', exports: { '.': { types: './dist/index.d.ts', import: './dist/index.mjs' }, './*': './*' }, peerDependencies: { vue: '^3.2.0' } }),
  'dist/index.mjs': `import { defineComponent, h } from 'vue';
import { useLabel } from './label.mjs';
export const AcmeButton = defineComponent({
  name: 'AcmeButton',
  props: { type: { type: String, default: 'primary' }, disabled: { type: Boolean, default: false } },
  emits: ['click'],
  setup(props, { slots }) { const label = useLabel(); return () => h('button', { class: ['acme-btn', 'acme-btn--' + props.type], disabled: props.disabled }, slots.default ? slots.default() : label('acme.button.empty')); },
});
export const AcmeTag = defineComponent({
  name: 'AcmeTag',
  props: { label: { type: String, required: true } },
  setup(props) { return () => h('span', { class: 'acme-tag' }, props.label); },
});
export const AcmeLazy = defineComponent({
  name: 'AcmeLazy',
  props: {},
  setup() { void import('./heavy-editor.mjs'); return () => h('div', { class: 'acme-lazy' }, 'lazy'); },
});
export default { install(app) { app.config.globalProperties.$acme = true; app.provide('acme-installed', true); } };
`,
  'dist/label.mjs': `import { inject } from 'vue';
export const useLabel = () => { const messages = inject('acme-messages', {}); return (key) => key.split('.').reduce((value, part) => value?.[part], messages) ?? key; };
`,
  'dist/heavy-editor.mjs': `export default 'a heavy editor that component previews never bundle';`,
  'dist/style.css': `.acme-btn{display:inline-flex;height:30px;border-radius:6px}.acme-btn--primary{background-color:rgb(34, 107, 219)}`,
  'dist/locales/zh-CN.mjs': `export default { acme: { button: { empty: '按钮' } } };`,
  'dist/index.d.ts': `export { default as AcmeButton } from './button';
export * from './tag';
export { default as AcmeLazy } from './lazy.vue';
export { default as AcmeHelper } from './helper';
declare const _default: { install: (app: unknown) => void };
export default _default;
`,
  'dist/props.d.ts': `export type ButtonType = 'primary' | 'secondary' | 'danger';`,
  // A vue-tsc defineComponent() declaration: ComponentOptionsBase with Readonly<ExtractPropTypes<{...}>> props.
  'dist/button.d.ts': `import { SlotFn } from './types';
declare const AcmeButton: {
    new (...args: any[]): import("vue").CreateComponentPublicInstance<Readonly<import("vue").ExtractPropTypes<{
        type: { type: import("vue").PropType<import("./props").ButtonType>; default: string; };
    }>>>;
} & import("vue").ComponentOptionsBase<Readonly<import("vue").ExtractPropTypes<{
    type: { type: import("vue").PropType<import("./props").ButtonType>; default: string; };
    disabled: { type: BooleanConstructor; default: boolean; };
}>> & { onClick?: ((...args: any[]) => any) | undefined; }, {}, unknown, {}, {}, import("vue").ComponentOptionsMixin, import("vue").ComponentOptionsMixin, "click"[], "click", {}> & (new () => {
    $slots: { default: SlotFn; };
});
export default AcmeButton;
`,
  // A vue-tsc SFC declaration: DefineComponent<{...}> with raw prop options.
  'dist/tag.d.ts': `export declare const AcmeTag: import("vue").DefineComponent<{
    label: { type: StringConstructor; required: true; };
}, {}, unknown, {}, {}, import("vue").ComponentOptionsMixin, import("vue").ComponentOptionsMixin, {}, string, {}>;
`,
  'dist/lazy.vue.d.ts': `declare const _default: import("vue").DefineComponent<{}, {}, unknown, {}, {}, import("vue").ComponentOptionsMixin, import("vue").ComponentOptionsMixin, {}, string, {}>;
export default _default;
`,
  // Not a component declaration: the catalogue must report it rather than guess.
  'dist/helper.d.ts': `declare const helper: (value: string) => string;
export default helper;
`,
  'dist/types.d.ts': `export type SlotFn = () => unknown;`,
};

export const acmeLibraryDocument = {
  schemaVersion: 1, framework: 'vue', adapter: 'vue-options-dts',
  packages: [{ id: 'acme', name: '@acme/ui', version: '^1.4.0', styles: ['@acme/ui/dist/style.css'], exportPrefix: 'Acme' }],
  host: {
    messages: [{ locale: 'zh-CN', from: '@acme/ui/dist/locales/zh-CN.mjs' }],
    plugins: [{ from: '@acme/ui' }],
    setup: 'preview-setup.js',
  },
  examples: [{ component: 'acme/AcmeButton', name: 'Danger', props: { type: 'danger', $slots: { default: 'Delete' } } }],
};

/** Creates a project root with @acme/ui installed under its own node_modules. */
export async function createAcmeLibraryProject(document: unknown = acmeLibraryDocument): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'od-component-library-'));
  for (const [path, content] of Object.entries(files)) {
    const target = join(root, 'node_modules', '@acme', 'ui', path);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, content);
  }
  await writeFile(join(root, 'component-libraries.json'), JSON.stringify(document));
  await writeFile(join(root, 'preview-setup.js'), `export default function setup(app, { messages }) { app.provide('acme-messages', messages['zh-CN']); }`);
  return root;
}

/** A package directory that resolves outside the project root through a symlink. */
export async function linkOutsidePackage(root: string): Promise<void> {
  const outside = await mkdtemp(join(tmpdir(), 'od-component-library-outside-'));
  await mkdir(join(outside, 'escape'), { recursive: true });
  await writeFile(join(outside, 'escape', 'package.json'), JSON.stringify({ name: 'escape', version: '1.0.0', main: 'index.js' }));
  await writeFile(join(outside, 'escape', 'index.js'), 'export default 1;');
  await symlink(join(outside, 'escape'), join(root, 'node_modules', 'escape'));
}
