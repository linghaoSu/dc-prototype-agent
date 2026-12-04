import { defaultProjectDesignValidationSettings, type DesignGenerationPolicy, type DesignGenerationReport } from '@open-design/contracts';
import { createHash } from 'node:crypto';

const generationDigest = (value: string): string => `sha256:${createHash('sha256').update(value).digest('hex')}`;

/** Legacy message fixture; no active generation execution is created. */
export function generationExecutionFixture() {
  const digest = generationDigest('fixture');
  const policy: DesignGenerationPolicy = { schemaVersion: 1, mode: 'strict', source: 'project',
    constraints: defaultProjectDesignValidationSettings().projectConstraints,
    dependencies: { schemaVersion: 1, id: 'project', dependencies: [] },
    lock: { schemaVersion: 1, id: 'project', dependencies: [] }, digest };
  return { id: 'execution', latestRunId: 'run-first', attempt: 0 as const, policy, baseline: { digest } };
}
export function generationReportFixture(execution = generationExecutionFixture()): DesignGenerationReport {
  return { schemaVersion: 1, executionId: execution.id, runId: execution.latestRunId, attempt: execution.attempt,
    mode: execution.policy.mode, policyDigest: execution.policy.digest, projectRevision: 0, decision: 'blocked', reasonCodes: ['DESIGN_GENERATION_INCOMPLETE'], diagnostics: [],
    inventory: { baselineDigest: execution.baseline.digest, sourceDigest: generationDigest('after'), complete: true, changed: [], deleted: [] }, outputs: [], validation: null };
}
