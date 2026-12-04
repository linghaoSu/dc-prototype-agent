import { z } from 'zod';
import { CodeIdentitySchema, ComponentFrameworkSchema, DesignEntityIdSchema, JsonObjectKeySchema, JsonValueSchema, SourcePathSchema, codeImportPackageName } from './common.js';
import { DesignSystemDigestSchema, DesignSystemSemVerSchema, DesignSystemVersionRangeSchema } from './design-system-identity.js';
import { ComponentPreviewControlSchema, ComponentPreviewPropsSchema } from './component-preview.js';
import { DesignPreviewBundleSchema } from './preview.js';
import { ValidationDiagnosticSchema } from './validation.js';

/** Project-relative file every design system may add to name its installed production component libraries. */
export const COMPONENT_LIBRARIES_FILE = 'component-libraries.json';

/**
 * How the daemon reads a library's published package. Each adapter is a deterministic,
 * non-executing reader of installed artifacts; new adapters extend this enum.
 */
export const ComponentLibraryAdapterSchema = z.enum(['vue-options-dts']);
export type ComponentLibraryAdapter = z.infer<typeof ComponentLibraryAdapterSchema>;

const PackageNameSchema = z.string().min(1).refine((name) => codeImportPackageName(name) === name, 'Expected a bare npm package name.');
/** A bare import of the package root or one of its public subpaths; never a relative or absolute path. */
const PackageSpecifierSchema = z.string().min(1).max(512).refine((specifier) => codeImportPackageName(specifier) !== null, 'Expected a bare package import specifier.');
const ExportNameSchema = z.string().regex(/^[A-Za-z_$][A-Za-z0-9_$]*$/);

export const ComponentLibraryPackageSchema = z.object({
  /** Stable library identity used in component ids; never derived from a display name. */
  id: DesignEntityIdSchema,
  name: PackageNameSchema,
  /** Declared compatible range; the installed version is observed, never chosen. */
  version: DesignSystemVersionRangeSchema,
  /** Import used for component exports. Defaults to the package root. */
  entry: PackageSpecifierSchema.optional(),
  /** Stylesheets imported once by every preview of this library. */
  styles: z.array(PackageSpecifierSchema).max(16).default([]),
  /** Only exports with this prefix are catalogued (for example "Dao"). */
  exportPrefix: z.string().regex(/^[A-Za-z_$][A-Za-z0-9_$]*$/).optional(),
}).strict().superRefine((pkg, ctx) => {
  for (const [field, values] of [['entry', pkg.entry ? [pkg.entry] : []], ['styles', pkg.styles]] as const) {
    values.forEach((value, index) => {
      if (codeImportPackageName(value) !== pkg.name) ctx.addIssue({ code: z.ZodIssueCode.custom, path: field === 'entry' ? [field] : [field, index], message: `Import must belong to ${pkg.name}.` });
    });
  }
});
export type ComponentLibraryPackage = z.infer<typeof ComponentLibraryPackageSchema>;

/** A plugin the preview host installs before mounting, as `app.use(<import>)` or `app.use(<factory>(<options>))`. */
export const ComponentLibraryPluginSchema = z.object({
  from: PackageSpecifierSchema,
  /** Named export; "default" selects the default export. */
  export: z.union([z.literal('default'), ExportNameSchema]).default('default'),
  /** When present the export is a factory called with these JSON options (for example createI18n). */
  options: z.record(JsonObjectKeySchema, JsonValueSchema).optional(),
  /** Factory only: the collected host messages are passed as `options.messages`. */
  receivesMessages: z.boolean().default(false),
}).strict().refine((plugin) => !plugin.receivesMessages || plugin.options !== undefined, { path: ['receivesMessages'], message: 'Only a factory plugin with options can receive messages.' });
export type ComponentLibraryPlugin = z.infer<typeof ComponentLibraryPluginSchema>;

/** A JSON message module merged into one locale of the preview host's message table. */
export const ComponentLibraryMessagesSchema = z.object({
  locale: z.string().regex(/^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/),
  from: PackageSpecifierSchema,
  export: z.union([z.literal('default'), ExportNameSchema]).default('default'),
}).strict();

export const ComponentLibraryHostSchema = z.object({
  /** Plugins installed in order before the previewed component mounts. */
  plugins: z.array(ComponentLibraryPluginSchema).max(16).default([]),
  messages: z.array(ComponentLibraryMessagesSchema).max(32).default([]),
  /**
   * Optional project module for initialization a declaration cannot express. Its default
   * export is called as `setup(app, { messages, plugins })` inside the sandboxed preview.
   */
  setup: SourcePathSchema.refine((path) => /\.(?:m?js|ts)$/.test(path), 'Expected a .js, .mjs or .ts module.').optional(),
}).strict();
export type ComponentLibraryHost = z.infer<typeof ComponentLibraryHostSchema>;

/**
 * Preview props for one catalogued component. The reserved `$slots` key holds text slot
 * content (`{"$slots":{"default":"Create"}}`); every other key is a component prop.
 */
export const ComponentLibraryExampleSchema = z.object({
  component: CodeIdentitySchema,
  name: z.string().min(1).max(80),
  props: ComponentPreviewPropsSchema.default({}),
}).strict();
export type ComponentLibraryExample = z.infer<typeof ComponentLibraryExampleSchema>;

export const ComponentLibrariesDocumentSchema = z.object({
  schemaVersion: z.literal(1),
  framework: ComponentFrameworkSchema,
  adapter: ComponentLibraryAdapterSchema,
  packages: z.array(ComponentLibraryPackageSchema).min(1).max(16),
  host: ComponentLibraryHostSchema.default({ plugins: [], messages: [] }),
  examples: z.array(ComponentLibraryExampleSchema).max(1000).default([]),
}).strict().superRefine((document, ctx) => {
  const examples = document.examples.map((example) => JSON.stringify([example.component, example.name]));
  if (new Set(examples).size !== examples.length) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['examples'], message: 'Each component example needs a unique name.' });
  if (document.adapter === 'vue-options-dts' && document.framework !== 'vue') ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['framework'], message: 'The vue-options-dts adapter reads Vue packages.' });
  for (const [field, keys] of [['id', document.packages.map((pkg) => pkg.id)], ['name', document.packages.map((pkg) => pkg.name)]] as const) {
    if (new Set(keys).size !== keys.length) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['packages'], message: `Each library needs a unique ${field}.` });
  }
});
export type ComponentLibrariesDocument = z.infer<typeof ComponentLibrariesDocumentSchema>;

export const ComponentLibraryInstallationSchema = z.discriminatedUnion('status', [
  z.object({ status: z.literal('installed'), version: DesignSystemSemVerSchema, satisfies: z.boolean() }).strict(),
  z.object({ status: z.literal('missing') }).strict(),
]);

/** One catalogued export. Facts come from published type declarations; nothing is executed. */
export const LibraryComponentSchema = z.object({
  /** `<libraryId>/<exportName>` — stable across display-name changes. */
  id: CodeIdentitySchema,
  libraryId: DesignEntityIdSchema,
  packageName: PackageNameSchema,
  exportName: ExportNameSchema,
  /** Kebab-case tag as used in templates, for example `dao-table`. */
  tag: z.string().regex(/^[a-z][a-z0-9-]*$/),
  /** Package-relative declaration file the facts were read from. */
  declaration: SourcePathSchema,
  controls: z.array(ComponentPreviewControlSchema).max(200),
  events: z.array(z.string().min(1).max(128)).max(200),
  slots: z.array(z.string().min(1).max(128)).max(100),
  examples: z.array(z.string().min(1).max(80)).max(50),
}).strict();
export type LibraryComponent = z.infer<typeof LibraryComponentSchema>;

export const ComponentLibraryCatalogEntrySchema = z.object({
  id: DesignEntityIdSchema,
  packageName: PackageNameSchema,
  declaredRange: DesignSystemVersionRangeSchema,
  installation: ComponentLibraryInstallationSchema,
  components: z.array(LibraryComponentSchema).max(500),
}).strict();
export type ComponentLibraryCatalogEntry = z.infer<typeof ComponentLibraryCatalogEntrySchema>;

export const ComponentLibraryCatalogResponseSchema = z.object({
  schemaVersion: z.literal(1),
  projectId: DesignEntityIdSchema,
  /** Null when the project has no component-libraries.json. */
  document: ComponentLibrariesDocumentSchema.nullable(),
  libraries: z.array(ComponentLibraryCatalogEntrySchema),
  diagnostics: z.array(ValidationDiagnosticSchema),
}).strict();
export type ComponentLibraryCatalogResponse = z.infer<typeof ComponentLibraryCatalogResponseSchema>;

export const LibraryComponentPreviewRequestSchema = z.object({
  componentId: CodeIdentitySchema,
  /** Named example from component-libraries.json; explicit props replace it entirely. */
  example: z.string().min(1).max(80).optional(),
  props: ComponentPreviewPropsSchema.optional(),
}).strict();
export type LibraryComponentPreviewRequest = z.infer<typeof LibraryComponentPreviewRequestSchema>;

/** Installed bytes one preview bundled, summarized per package version. */
export const LibraryPreviewPackageEvidenceSchema = z.object({
  name: z.string().min(1), version: DesignSystemSemVerSchema.optional(),
  origin: z.enum(['installed-package', 'current-project', 'generated']),
  files: z.number().int().nonnegative(), bytes: z.number().int().nonnegative(), digest: DesignSystemDigestSchema,
}).strict();
export type LibraryPreviewPackageEvidence = z.infer<typeof LibraryPreviewPackageEvidenceSchema>;

export const LibraryComponentPreviewResponseSchema = z.object({
  schemaVersion: z.literal(1),
  projectId: DesignEntityIdSchema,
  componentId: CodeIdentitySchema,
  requestedExample: z.string().min(1).max(80).optional(),
  requestedProps: ComponentPreviewPropsSchema.optional(),
  component: LibraryComponentSchema.nullable(),
  selectedExample: z.string().min(1).max(80).nullable(),
  effectiveProps: ComponentPreviewPropsSchema,
  bundle: DesignPreviewBundleSchema.nullable(),
  /** Digest over the per-package evidence; stable while installed bytes are unchanged. */
  sourceDigest: DesignSystemDigestSchema.nullable(),
  packages: z.array(LibraryPreviewPackageEvidenceSchema).max(512),
  diagnostics: z.array(ValidationDiagnosticSchema),
}).strict().superRefine((response, ctx) => {
  const errors = response.diagnostics.some((diagnostic) => diagnostic.severity === 'error');
  if (response.bundle !== null && (errors || response.component === null) || response.bundle === null && !errors) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['bundle'], message: 'A bundle requires a catalogued component and no errors; an unavailable bundle requires an actionable error.' });
  }
  if (response.component && response.component.id !== response.componentId) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['component'], message: 'The previewed component must be the requested component.' });
  if (response.selectedExample !== null && !response.component?.examples.includes(response.selectedExample)) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['selectedExample'], message: 'The selected example must belong to the component.' });
});
export type LibraryComponentPreviewResponse = z.infer<typeof LibraryComponentPreviewResponseSchema>;
