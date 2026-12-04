import { describe, expect, it } from 'vitest';
import { createOfficialServiceDisabledError, OFFICIAL_SERVICE_DISABLED_HTTP_STATUS } from '../../src/api/official-service.js';

describe('disabled hosted-service wire', () => {
  it('has one typed, non-retryable, metadata-only envelope', () => {
    expect(OFFICIAL_SERVICE_DISABLED_HTTP_STATUS).toBe(409);
    expect(createOfficialServiceDisabledError('official_plugin_submission')).toMatchObject({
      code: 'OFFICIAL_SERVICE_DISABLED', retryable: false,
      details: { kind: 'official_service_disabled', service: 'official_plugin_submission', historicalAccess: 'read_only' },
    });
  });
  it('allocates a fresh error and details for each request', () => {
    const a = createOfficialServiceDisabledError('official_plugin_submission');
    const b = createOfficialServiceDisabledError('official_plugin_submission');
    expect(a).toEqual(b); expect(a).not.toBe(b); expect(a.details).not.toBe(b.details);
  });
  it('guides retired catalog submissions toward local installation or the author’s repository', () => {
    expect(createOfficialServiceDisabledError('official_plugin_submission').message).toBe('Submissions to the official catalog are disabled. Install locally or publish to your own repository.');
  });
});
