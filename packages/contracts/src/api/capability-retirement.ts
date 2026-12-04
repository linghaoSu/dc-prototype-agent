import type { ApiError, ApiErrorResponse } from '../errors.js';

export const CAPABILITY_RETIREMENT_HTTP_STATUS = 410;

export type RetiredCapability = 'jsx_artifact' | 'genui';

export type CapabilityRetirementDetails = {
  kind: 'retired_capability';
  capability: RetiredCapability;
  historicalAccess: 'source_only' | 'read_only';
};

export interface CapabilityRetiredError extends ApiError {
  code: 'CAPABILITY_RETIRED';
  retryable: false;
  details: CapabilityRetirementDetails;
}

export interface CapabilityRetiredResponse extends ApiErrorResponse {
  error: CapabilityRetiredError;
}

/** Retired endpoints keep one explicit, non-retryable wire response. */
export function createCapabilityRetiredError(capability: RetiredCapability): CapabilityRetiredError {
  return {
    code: 'CAPABILITY_RETIRED',
    message: capability === 'jsx_artifact'
      ? 'JSX/TSX artifact compilation and execution have been retired. Existing files remain available as source or downloads.'
      : 'Generated interactive surfaces have been retired. Existing records remain available as read-only history.',
    retryable: false,
    details: {
      kind: 'retired_capability',
      capability,
      historicalAccess: capability === 'jsx_artifact' ? 'source_only' : 'read_only',
    },
  };
}

export function createCapabilityRetiredResponse(capability: RetiredCapability): CapabilityRetiredResponse {
  return { error: createCapabilityRetiredError(capability) };
}
