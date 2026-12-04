import { describe, expect, it } from 'vitest';

import {
  isOfficialTelemetryUrl,
  normalizeTelemetryRelayUrl,
  operatorTelemetryRelayUrl,
} from '../../src/integrations/telemetry-relay.js';

describe('operator telemetry relay URLs', () => {
  it('leaves custom relay URLs unchanged', () => {
    expect(normalizeTelemetryRelayUrl(
      'https://telemetry.example.test/api/langfuse/',
    )).toBe('https://telemetry.example.test/api/langfuse');
  });

  it('rejects official destinations while accepting operator-owned domains', () => {
    expect(isOfficialTelemetryUrl('https://telemetry.open-design.ai/api/langfuse')).toBe(true);
    expect(operatorTelemetryRelayUrl('https://telemetry.open-design.ai/api/langfuse')).toBeNull();
    expect(operatorTelemetryRelayUrl('https://telemetry.example.test/api/langfuse/'))
      .toBe('https://telemetry.example.test/api/langfuse');
  });
});
