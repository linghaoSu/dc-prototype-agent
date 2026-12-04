import { z } from 'zod';
export { DesignGenerationTargetsSchema, defaultDesignGenerationTargets, type DesignGenerationTargets } from './generation-targets.js';
import { DesignEntityIdSchema, DesignRuntimeSchemaVersionSchema, SourcePathSchema } from './common.js';
import { DesignConstraintSetSchema, type DesignConstraintSet } from './design-constraints.js';
import { DesignSystemDigestSchema, ProjectDesignSystemDependenciesSchema, ProjectDesignSystemLockSchema, type ProjectDesignSystemDependencies, type ProjectDesignSystemLock } from './design-system-version.js';
import { DesignValidationModeSchema, DesignValidationOutputSchema, StructuredDesignValidationResultSchema, type DesignValidationMode, type DesignValidationOutput, type StructuredDesignValidationResult } from './design-validation.js';
import { ValidationDiagnosticSchema, type ValidationDiagnostic } from './validation.js';

/** Historical frozen policy retained to validate persisted repair messages. */
export interface DesignGenerationPolicy {
  schemaVersion: 1; mode: DesignValidationMode; constraints: DesignConstraintSet;
  source: 'project' | 'locked'; dependencies: ProjectDesignSystemDependencies;
  lock: ProjectDesignSystemLock; digest: string;
}
export const DesignGenerationPolicySchema: z.ZodType<DesignGenerationPolicy> = z.object({
  schemaVersion: DesignRuntimeSchemaVersionSchema, mode: DesignValidationModeSchema,
  constraints: DesignConstraintSetSchema, source: z.enum(['project', 'locked']),
  dependencies: ProjectDesignSystemDependenciesSchema, lock: ProjectDesignSystemLockSchema,
  digest: DesignSystemDigestSchema,
}).strict();

const count = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
export const DesignGenerationDecisionSchema = z.enum(['not_applicable', 'advisory', 'accepted', 'repair_required', 'blocked', 'canceled']);
export type DesignGenerationDecision = z.infer<typeof DesignGenerationDecisionSchema>;
export interface DesignGenerationReport {
  schemaVersion: 1; executionId: string; runId: string; attempt: 0 | 1;
  mode: DesignValidationMode; policyDigest: string; projectRevision: number;
  decision: DesignGenerationDecision; reasonCodes: string[]; diagnostics: ValidationDiagnostic[];
  inventory: { baselineDigest: string; sourceDigest: string; complete: boolean; changed: string[]; deleted: string[] };
  outputs: DesignValidationOutput[]; validation: StructuredDesignValidationResult | null;
}
export const DesignGenerationReportSchema: z.ZodType<DesignGenerationReport> = z.object({
  schemaVersion: DesignRuntimeSchemaVersionSchema, executionId: DesignEntityIdSchema, runId: DesignEntityIdSchema,
  attempt: z.union([z.literal(0), z.literal(1)]), mode: DesignValidationModeSchema, policyDigest: DesignSystemDigestSchema,
  projectRevision: count, decision: DesignGenerationDecisionSchema, reasonCodes: z.array(z.string().min(1)),
  diagnostics: z.array(ValidationDiagnosticSchema),
  inventory: z.object({ baselineDigest: DesignSystemDigestSchema, sourceDigest: DesignSystemDigestSchema,
    complete: z.boolean(), changed: z.array(SourcePathSchema), deleted: z.array(SourcePathSchema) }).strict(),
  outputs: z.array(DesignValidationOutputSchema), validation: StructuredDesignValidationResultSchema.nullable(),
}).strict().superRefine((value, ctx) => {
  if (value.validation && value.validation.mode !== value.mode) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['validation', 'mode'], message: 'Generation validation must retain the frozen mode.' });
  if (value.decision === 'accepted' && (!value.validation?.accepted || !value.inventory.complete || value.mode === 'strict' && !value.validation.strictReady || value.diagnostics.some((issue) => issue.severity === 'error'))) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['decision'], message: 'Accepted delivery requires complete inventory and passing frozen-policy validation; Strict also requires readiness.' });
  if (value.decision === 'advisory' && value.mode !== 'explore') ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['decision'], message: 'Only Explore can deliver an advisory result without satisfying its policy.' });
  if (value.decision === 'repair_required' && value.attempt !== 0) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['attempt'], message: 'A logical generation execution permits at most one design repair.' });
});

export interface DesignGenerationInventory {
  schemaVersion: 1; digest: string; complete: boolean; diagnostics: ValidationDiagnostic[];
  files: Array<{ path: string; digest: string | null; size: number; language: 'tsx' | 'vue' | 'html' | 'css' | null }>;
}
export const DesignGenerationInventorySchema: z.ZodType<DesignGenerationInventory> = z.object({
  schemaVersion: DesignRuntimeSchemaVersionSchema, digest: DesignSystemDigestSchema,
  complete: z.boolean(), diagnostics: z.array(ValidationDiagnosticSchema),
  files: z.array(z.object({ path: SourcePathSchema, digest: DesignSystemDigestSchema.nullable(), size: count,
    language: z.enum(['tsx', 'vue', 'html', 'css']).nullable() }).strict()),
}).strict().superRefine((value, ctx) => {
  if (value.complete && value.diagnostics.length) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['complete'], message: 'Incomplete inventory diagnostics cannot certify coverage.' });
  const paths = new Set<string>();
  value.files.forEach((file, index) => {
    if (paths.has(file.path)) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['files', index], message: 'Inventory paths must be unique.' });
    if (value.complete && file.language && file.digest === null) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['files', index, 'digest'], message: 'Every analyzed source requires byte identity.' });
    paths.add(file.path);
  });
});
