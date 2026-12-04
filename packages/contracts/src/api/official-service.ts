import type { ApiError } from '../errors.js';

export const OFFICIAL_SERVICE_DISABLED_HTTP_STATUS = 409;
export type OfficialService = 'official_plugin_submission';

export interface OfficialServiceDisabledError extends ApiError {
  code: 'OFFICIAL_SERVICE_DISABLED';
  retryable: false;
  details: { kind: 'official_service_disabled'; service: OfficialService; historicalAccess: 'read_only' };
}

/** Disabled official submission has one value-free response. */
export function createOfficialServiceDisabledError(service: OfficialService): OfficialServiceDisabledError {
  return {
    code: 'OFFICIAL_SERVICE_DISABLED',
    message: 'Submissions to the official catalog are disabled. Install locally or publish to your own repository.',
    retryable: false,
    details: { kind: 'official_service_disabled', service, historicalAccess: 'read_only' },
  };
}
