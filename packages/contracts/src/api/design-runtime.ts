import { z } from 'zod';
import {
  LegacyDesignSystemMigrationPlanSchema,
  InstantiateDesignPatternRequestSchema,
  DesignGenerationTargetsSchema,
  ProjectDesignValidationSettingsSchema,
  DesignValidationSourceSchema,
  DesignValidationOutputSchema,
  StructuredDesignValidationResultSchema,
  DesignConstraintSetSchema,
  type DesignConstraintPolicy,
  type ProjectDesignValidationSettings,
  InstantiateDesignSystemMigrationRecipeRequestSchema,
  ApplyDesignSystemUpgradeRequestSchema,
  DesignSystemMigrationPlanSchema,
  CodeComponentIndexSchema,
  ComponentBindingRegistrySchema,
  ComponentBindingSchema,
  ComponentCompilationSelectionSchema,
  ComponentStorySourceSelectionSchema,
  CompileComponentRegistryRequestSchema,
  ComponentRegistrySchema,
  ComponentDetachRequestSchema,
  ProjectComponentDeleteRequestSchema,
  ProjectComponentRegistrySchema,
  SharedComponentChangeStateSchema,
  StageSharedComponentChangeRequestSchema,
  StageSharedComponentUndoRequestSchema,
  UIIRDocumentSchema,
  DesignEntityIdSchema,
  DesignMemberNameSchema,
  DesignRuntimeSchemaVersionSchema,
  JsonValueSchema,
  DesignSystemPackageSchema,
  DesignSystemSemVerSchema,
  DesignSystemVersionRangeSchema,
  DesignSystemDigestSchema,
  DesignSystemSourceBundleSchema,
  SourcePathSchema,
  ProjectDesignSystemDependenciesSchema,
  ProjectDesignSystemLockSchema,
  DesignSystemLockedDependencySchema,
  ValidationDiagnosticSchema,
  ExtractSourceCodeComponentRequestSchema,
  RegisterLocalComponentBindingRequestSchema,
  ComponentFrameworkSchema,
  HandoffScreenOutputSchema,
} from '../design-runtime/index.js';

const revisionSchema = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);

/** One atomically persisted project snapshot; frozen source bytes live in the separate version catalog. */
export const ProjectDesignRuntimeStateSchema = z.object({
  schemaVersion: DesignRuntimeSchemaVersionSchema,
  revision: revisionSchema,
  validationSettings: ProjectDesignValidationSettingsSchema,
  generationTargets: DesignGenerationTargetsSchema,
  registry: ComponentRegistrySchema.nullable(),
  codeIndex: CodeComponentIndexSchema,
  /** Registered project implementations remain separate from package-owned codeIndex. */
  projectCodeIndex: CodeComponentIndexSchema,
  bindings: ComponentBindingRegistrySchema,
  projectComponents: ProjectComponentRegistrySchema,
  document: UIIRDocumentSchema.nullable(),
  sharedChanges: SharedComponentChangeStateSchema,
  dependencies: ProjectDesignSystemDependenciesSchema,
  lock: ProjectDesignSystemLockSchema,
  /** Exact immutable metadata/source baseline for an editable registry. Optional only for legacy snapshots. */
  authoringBase: DesignSystemLockedDependencySchema.nullable().optional(),
}).strict().superRefine((state, ctx) => {
  if (state.authoringBase && state.registry?.id !== state.authoringBase.designSystemId) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['authoringBase'], message: 'The authoring baseline must belong to the working design system.' });
  }
  if ([state.projectCodeIndex.id, state.bindings.id, state.projectComponents.id, state.sharedChanges.id, state.dependencies.id, state.lock.id].some((id) => id !== state.codeIndex.id)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['bindings', 'id'], message: 'All project runtime registries and change state must share a project identity.' });
  }
  if (state.dependencies.dependencies.length > 1 || state.lock.dependencies.length > 1) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['lock'], message: 'This project runtime supports one active design system.' });
  }
  if (state.dependencies.dependencies.length !== state.lock.dependencies.length || state.dependencies.dependencies[0]?.designSystemId !== state.lock.dependencies[0]?.designSystemId) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['lock'], message: 'Dependency intent and exact lock must select the same design system.' });
  }
  if (state.lock.dependencies.length && state.registry?.id !== state.lock.dependencies[0]?.designSystemId) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['registry'], message: 'The working registry must belong to the active design system.' });
  }
  if (state.registry === null && (state.codeIndex.components.length || state.bindings.bindings.some((binding) => binding.componentRef.startsWith('ds:')))) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['registry'], message: 'A project without a design system cannot contain design-system-owned code or bindings.' });
  }
  const packageCode = new Set(state.codeIndex.components.map((component) => component.id));
  if (state.projectCodeIndex.components.some((component) => packageCode.has(component.id))) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['projectCodeIndex'], message: 'Project and design-system code identities cannot collide.' });
  if (state.bindings.bindings.some((binding) => binding.componentRef.startsWith('ds:') && binding.status !== 'unbound' && state.projectCodeIndex.components.some((code) => code.id === binding.codeComponentId))) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['bindings'], message: 'Design-system bindings must reference design-system-owned code.' });
});
export type ProjectDesignRuntimeState = z.infer<typeof ProjectDesignRuntimeStateSchema>;

export const ProjectDesignRuntimeCompileRequestSchema = z.object({
  expectedRevision: revisionSchema,
  designSystemId: DesignEntityIdSchema,
  selections: z.array(ComponentCompilationSelectionSchema.omit({ sourceText: true }).extend({
    storySources: z.array(ComponentStorySourceSelectionSchema.omit({ sourceText: true })).min(1).optional(),
  })).min(1),
}).strict().superRefine((request, ctx) => {
  const checked = CompileComponentRegistryRequestSchema.safeParse({
    designSystemId: request.designSystemId,
    selections: request.selections.map((selection) => ({ ...selection, sourceText: '',
      ...(selection.storySources ? { storySources: selection.storySources.map((source) => ({ ...source, sourceText: '' })) } : {}),
    })),
  });
  if (!checked.success) checked.error.issues.forEach((issue) => ctx.addIssue(issue));
});
export type ProjectDesignRuntimeCompileRequest = z.infer<typeof ProjectDesignRuntimeCompileRequestSchema>;

export const ProjectDesignRuntimeRevisionRequestSchema = z.object({ expectedRevision: revisionSchema }).strict();
export type ProjectDesignRuntimeRevisionRequest = z.infer<typeof ProjectDesignRuntimeRevisionRequestSchema>;

export const ProjectDesignRuntimeBindRequestSchema = z.object({
  expectedRevision: revisionSchema,
  binding: ComponentBindingSchema,
}).strict().superRefine((request, ctx) => {
  if (request.binding.status !== 'bound') {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['binding', 'status'], message: 'Bind requires a bound record; use unbind to remove its code target.' });
  }
});
export type ProjectDesignRuntimeBindRequest = z.infer<typeof ProjectDesignRuntimeBindRequestSchema>;

export const ProjectDesignRuntimeRegisterLocalBindingRequestSchema = z.object({
  expectedRevision: revisionSchema,
  source: ExtractSourceCodeComponentRequestSchema.omit({ sourceText: true }),
  binding: RegisterLocalComponentBindingRequestSchema.innerType().shape.binding,
}).strict().superRefine(({ expectedRevision: _revision, source, binding }, ctx) => {
  const result = RegisterLocalComponentBindingRequestSchema.safeParse({ source: { ...source, sourceText: '' }, binding });
  if (!result.success) result.error.issues.forEach((issue) => ctx.addIssue(issue));
});
export type ProjectDesignRuntimeRegisterLocalBindingRequest = z.infer<typeof ProjectDesignRuntimeRegisterLocalBindingRequestSchema>;

/** Select stored facts, never caller-authored claimed source or historical review evidence. */
export const ProjectDesignRuntimeHandoffChangeSelectionSchema = z.object({
  fromVersion: z.object({ designSystemId: DesignEntityIdSchema, version: DesignSystemSemVerSchema }).strict().optional(),
  sharedChangeIds: z.array(DesignEntityIdSchema).refine((ids) => new Set(ids).size === ids.length, 'Shared change identities must be unique.').optional(),
}).strict();
export const ProjectDesignRuntimeCreateHandoffRequestSchema = z.object({
  expectedRevision: revisionSchema, id: DesignEntityIdSchema, framework: ComponentFrameworkSchema,
  changeContextSelection: ProjectDesignRuntimeHandoffChangeSelectionSchema.optional(),
}).strict();
export type ProjectDesignRuntimeCreateHandoffRequest = z.infer<typeof ProjectDesignRuntimeCreateHandoffRequestSchema>;
export const ProjectDesignRuntimeEmitHandoffRequestSchema = ProjectDesignRuntimeCreateHandoffRequestSchema.extend({ outputs: z.array(HandoffScreenOutputSchema) }).strict();
export type ProjectDesignRuntimeEmitHandoffRequest = z.infer<typeof ProjectDesignRuntimeEmitHandoffRequestSchema>;

export const ProjectDesignRuntimeValidateRequestSchema = z.object({
  component: z.string().min(1),
  props: z.record(DesignMemberNameSchema, JsonValueSchema),
  nodeId: DesignEntityIdSchema.optional(),
}).strict();
export type ProjectDesignRuntimeValidateRequest = z.infer<typeof ProjectDesignRuntimeValidateRequestSchema>;


export const ProjectDesignRuntimeSaveDocumentRequestSchema = z.object({ expectedRevision: revisionSchema, document: UIIRDocumentSchema }).strict();
export type ProjectDesignRuntimeSaveDocumentRequest = z.infer<typeof ProjectDesignRuntimeSaveDocumentRequestSchema>;
export const ProjectDesignRuntimeValidateDocumentRequestSchema = z.object({ document: UIIRDocumentSchema }).strict();
export type ProjectDesignRuntimeValidateDocumentRequest = z.infer<typeof ProjectDesignRuntimeValidateDocumentRequestSchema>;

export const ProjectDesignRuntimeStageComponentRequestSchema = z.object({
  expectedRevision: revisionSchema,
  ...StageSharedComponentChangeRequestSchema.innerType().shape,
}).strict().superRefine(({ expectedRevision: _revision, ...request }, ctx) => {
  const result = StageSharedComponentChangeRequestSchema.safeParse(request);
  if (!result.success) result.error.issues.forEach((issue) => ctx.addIssue(issue));
});
export type ProjectDesignRuntimeStageComponentRequest = z.infer<typeof ProjectDesignRuntimeStageComponentRequestSchema>;
export const ProjectDesignRuntimePublishComponentRequestSchema = z.object({ expectedRevision: revisionSchema, expectedDefinitionRevision: revisionSchema }).strict();
export type ProjectDesignRuntimePublishComponentRequest = z.infer<typeof ProjectDesignRuntimePublishComponentRequestSchema>;
export const ProjectDesignRuntimeUndoComponentRequestSchema = z.object({
  expectedRevision: revisionSchema,
  ...StageSharedComponentUndoRequestSchema.innerType().omit({ componentRef: true }).shape,
}).strict().superRefine(({ expectedRevision: _revision, ...request }, ctx) => {
  const result = StageSharedComponentUndoRequestSchema.safeParse({ ...request, componentRef: 'local:component' });
  if (!result.success) result.error.issues.forEach((issue) => ctx.addIssue(issue));
});
export type ProjectDesignRuntimeUndoComponentRequest = z.infer<typeof ProjectDesignRuntimeUndoComponentRequestSchema>;
export const ProjectDesignRuntimeDeleteComponentRequestSchema = z.object({
  expectedRevision: revisionSchema, action: ProjectComponentDeleteRequestSchema.innerType().shape.action,
}).strict();
export type ProjectDesignRuntimeDeleteComponentRequest = z.infer<typeof ProjectDesignRuntimeDeleteComponentRequestSchema>;
/** The legacy mode field is accepted but ignored; the daemon applies the saved project mode. */
export const ProjectDesignRuntimeDetachRequestSchema = ComponentDetachRequestSchema;
export type ProjectDesignRuntimeDetachRequest = z.infer<typeof ProjectDesignRuntimeDetachRequestSchema>;


export const ProjectDesignRuntimeVersionSummarySchema = z.object({
  id: DesignEntityIdSchema, name: z.string().min(1), version: DesignSystemSemVerSchema,
  digest: DesignSystemDigestSchema, sourceDigest: DesignSystemDigestSchema,
}).strict();
export type ProjectDesignRuntimeVersionSummary = z.infer<typeof ProjectDesignRuntimeVersionSummarySchema>;
export const ProjectDesignRuntimeImportVersionRequestSchema = z.object({ expectedRevision: revisionSchema, package: DesignSystemPackageSchema }).strict();
export type ProjectDesignRuntimeImportVersionRequest = z.infer<typeof ProjectDesignRuntimeImportVersionRequestSchema>;
const packageFields = DesignSystemPackageSchema.innerType().shape;
/** Selected paths update the exact baseline; unselected frozen source bytes are retained. */
export const ProjectDesignRuntimePublishCurrentRequestSchema = z.object({
  expectedRevision: revisionSchema, name: z.string().min(1), version: DesignSystemSemVerSchema,
  sourcePaths: z.array(SourcePathSchema),
  constraints: packageFields.constraints.optional(), tokens: packageFields.tokens.optional(), patterns: packageFields.patterns.optional(),
  codeCompatibility: packageFields.codeCompatibility.optional(), origin: packageFields.origin, migrations: packageFields.migrations,
}).strict().superRefine((request, ctx) => {
  if (!request.sourcePaths.length) return;
  const bundle = DesignSystemSourceBundleSchema.safeParse({ schemaVersion: 1, files: request.sourcePaths.map((path) => ({ path, encoding: 'utf8', content: '' })) });
  if (!bundle.success) bundle.error.issues.forEach((issue) => ctx.addIssue({ ...issue, path: ['sourcePaths', issue.path[1] ?? 0] }));
});
export type ProjectDesignRuntimePublishCurrentRequest = z.infer<typeof ProjectDesignRuntimePublishCurrentRequestSchema>;
/** Explicit recovery for an older unlocked project; never guesses the most recent version. */
export const ProjectDesignRuntimeRestoreAuthoringBaseRequestSchema = z.object({
  expectedRevision: revisionSchema, designSystemId: DesignEntityIdSchema, version: DesignSystemSemVerSchema,
}).strict();
export type ProjectDesignRuntimeRestoreAuthoringBaseRequest = z.infer<typeof ProjectDesignRuntimeRestoreAuthoringBaseRequestSchema>;
export const ProjectDesignRuntimeActivateDependencyRequestSchema = z.object({
  expectedRevision: revisionSchema, designSystemId: DesignEntityIdSchema, version: DesignSystemSemVerSchema, range: DesignSystemVersionRangeSchema,
}).strict();
export type ProjectDesignRuntimeActivateDependencyRequest = z.infer<typeof ProjectDesignRuntimeActivateDependencyRequestSchema>;


export const ProjectDesignRuntimeReviewUpgradeRequestSchema = z.object({
  expectedRevision: revisionSchema, plan: DesignSystemMigrationPlanSchema,
}).strict();
export type ProjectDesignRuntimeReviewUpgradeRequest = z.infer<typeof ProjectDesignRuntimeReviewUpgradeRequestSchema>;
export const ProjectDesignRuntimeApplyUpgradeRequestSchema = z.object({
  expectedRevision: revisionSchema, ...ApplyDesignSystemUpgradeRequestSchema.shape,
}).strict();
export type ProjectDesignRuntimeApplyUpgradeRequest = z.infer<typeof ProjectDesignRuntimeApplyUpgradeRequestSchema>;
export const ProjectDesignRuntimeInstantiateMigrationRecipeRequestSchema = z.object({
  expectedRevision: revisionSchema, designSystemId: DesignEntityIdSchema, version: DesignSystemSemVerSchema,
  ...InstantiateDesignSystemMigrationRecipeRequestSchema.shape,
}).strict();
export type ProjectDesignRuntimeInstantiateMigrationRecipeRequest = z.infer<typeof ProjectDesignRuntimeInstantiateMigrationRecipeRequestSchema>;


/** Fresh copies prevent authoring a project policy from mutating another project's defaults. */
export function defaultProjectDesignValidationSettings(): ProjectDesignValidationSettings {
  const policy = (severity: 'warning' | 'error'): DesignConstraintPolicy => ({
    unknownComponents: severity, unknownProps: severity, invalidVariants: severity, invalidSlots: severity,
    tokens: { undeclared: severity }, rawCss: { colors: severity, spacing: severity, radius: severity },
    interactiveHtml: { customControlsWhenBoundComponentExists: severity },
  });
  return { schemaVersion: 1, mode: 'explore', projectConstraints: { schemaVersion: 1, explore: policy('warning'), guided: policy('error'), strict: policy('error') } };
}
export const ProjectDesignRuntimeValidationSettingsRequestSchema = z.object({ expectedRevision: revisionSchema, settings: ProjectDesignValidationSettingsSchema }).strict();
export type ProjectDesignRuntimeValidationSettingsRequest = z.infer<typeof ProjectDesignRuntimeValidationSettingsRequestSchema>;
export const ProjectDesignRuntimeValidationSettingsResponseSchema = z.object({
  revision: revisionSchema, settings: ProjectDesignValidationSettingsSchema, lock: ProjectDesignSystemLockSchema,
  effectiveConstraints: z.object({ source: z.enum(['project', 'locked']), constraints: DesignConstraintSetSchema }).strict().nullable(),
  diagnostics: z.array(ValidationDiagnosticSchema),
}).strict();
export type ProjectDesignRuntimeValidationSettingsResponse = z.infer<typeof ProjectDesignRuntimeValidationSettingsResponseSchema>;
export const ProjectDesignRuntimeValidateArtifactsRequestSchema = z.object({
  expectedRevision: revisionSchema,
  sources: z.array(DesignValidationSourceSchema.omit({ sourceText: true })).min(1).max(500),
  outputs: z.array(DesignValidationOutputSchema).min(1).max(500),
}).strict().superRefine((input, ctx) => {
  const paths = new Set<string>();
  input.sources.forEach((source, index) => {
    if (paths.has(source.sourcePath)) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['sources', index], message: 'Source paths must be unique.' });
    paths.add(source.sourcePath);
  });
  const outputs = new Set<string>();
  input.outputs.forEach((output, index) => {
    const source = input.sources.find((entry) => entry.sourcePath === output.sourcePath);
    const id = JSON.stringify([output.sourcePath, output.exportName]);
    if (!source || source.language === 'css' || outputs.has(id)) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['outputs', index], message: 'Each output must uniquely select a supplied React, Vue or HTML file.' });
    outputs.add(id);
  });
});
export type ProjectDesignRuntimeValidateArtifactsRequest = z.infer<typeof ProjectDesignRuntimeValidateArtifactsRequestSchema>;
export const ProjectDesignRuntimeValidateArtifactsResponseSchema = z.object({ revision: revisionSchema, result: StructuredDesignValidationResultSchema }).strict();
export type ProjectDesignRuntimeValidateArtifactsResponse = z.infer<typeof ProjectDesignRuntimeValidateArtifactsResponseSchema>;
export const ProjectDesignRuntimeInstantiatePatternRequestSchema = InstantiateDesignPatternRequestSchema.omit({ patternId: true }).extend({
  expectedRevision: revisionSchema, document: UIIRDocumentSchema,
}).strict();
export type ProjectDesignRuntimeInstantiatePatternRequest = z.infer<typeof ProjectDesignRuntimeInstantiatePatternRequestSchema>;

/** Planned outputs are authoring intent; saving them does not certify source or semantic coverage. */
export const ProjectDesignRuntimeGenerationTargetsRequestSchema = z.object({ expectedRevision: revisionSchema, targets: DesignGenerationTargetsSchema }).strict();
export type ProjectDesignRuntimeGenerationTargetsRequest = z.infer<typeof ProjectDesignRuntimeGenerationTargetsRequestSchema>;
export const ProjectDesignRuntimeGenerationTargetsResponseSchema = z.object({ revision: revisionSchema, targets: DesignGenerationTargetsSchema }).strict();
export type ProjectDesignRuntimeGenerationTargetsResponse = z.infer<typeof ProjectDesignRuntimeGenerationTargetsResponseSchema>;

export const ProjectDesignRuntimeReviewLegacyMigrationRequestSchema = z.object({ expectedRevision: revisionSchema, plan: LegacyDesignSystemMigrationPlanSchema }).strict();
export type ProjectDesignRuntimeReviewLegacyMigrationRequest = z.infer<typeof ProjectDesignRuntimeReviewLegacyMigrationRequestSchema>;
export const ProjectDesignRuntimeApplyLegacyMigrationRequestSchema = ProjectDesignRuntimeReviewLegacyMigrationRequestSchema.extend({
  reviewId: DesignEntityIdSchema, baseDigest: DesignSystemDigestSchema, planDigest: DesignSystemDigestSchema, sourceDigest: DesignSystemDigestSchema,
}).strict();
export type ProjectDesignRuntimeApplyLegacyMigrationRequest = z.infer<typeof ProjectDesignRuntimeApplyLegacyMigrationRequestSchema>;
export { ComponentPreviewRequestSchema, ComponentPreviewResponseSchema, type ComponentPreviewRequest, type ComponentPreviewResponse } from '../design-runtime/component-preview.js';
