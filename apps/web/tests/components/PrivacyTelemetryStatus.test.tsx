// @vitest-environment jsdom
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
const analyticsConfig = vi.hoisted(() => ({ fetch: vi.fn() }));
vi.mock('../../src/analytics/config', () => ({ fetchAnalyticsConfigShared: analyticsConfig.fetch }));
import { PrivacyTelemetryStatus } from '../../src/components/PrivacyTelemetryStatus';
import { I18nProvider } from '../../src/i18n';
afterEach(() => { cleanup(); analyticsConfig.fetch.mockReset(); });
describe('operator telemetry configuration status', () => {
  it('shows the daemon telemetry configuration state', async () => {
    analyticsConfig.fetch.mockResolvedValue({ telemetryConfiguration: { metrics: false, content: false } });
    render(<I18nProvider initial="en"><PrivacyTelemetryStatus /></I18nProvider>); await act(async () => {});
    expect(screen.getByTestId('privacy-telemetry-status').getAttribute('data-state')).toBe('unconfigured');
  });
  it('keeps an incomplete daemon response unknown', async () => {
    analyticsConfig.fetch.mockResolvedValue({});
    render(<I18nProvider initial="en"><PrivacyTelemetryStatus /></I18nProvider>); await act(async () => {});
    expect(screen.getByTestId('privacy-telemetry-status').getAttribute('data-state')).toBe('unknown');
  });
});
