export function normalizeTelemetryRelayUrl(value: string): string {
  return value.trim().replace(/\/+$/, '');
}

/** Domain boundary, not a substring match: operator-owned domains remain usable. */
export function isOfficialTelemetryUrl(value: string): boolean {
  try {
    const host = new URL(value).hostname.toLowerCase().replace(/\.+$/, '');
    return ['open-design.ai', 'open-design.dev', 'opendesign.dev'].some(domain => host === domain || host.endsWith(`.${domain}`));
  } catch { return false; }
}

export function operatorTelemetryRelayUrl(value: string): string | null {
  return isOfficialTelemetryUrl(value) ? null : normalizeTelemetryRelayUrl(value);
}
