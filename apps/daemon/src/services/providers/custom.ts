/**
 * Custom OpenAI/Anthropic-compatible gateways.
 *
 * A custom provider is `{ method, endpoint, apiKey }` stored as one secret.
 * The endpoint carries its version path (`https://gw.example/v1`); the API key
 * is write-only (no read path returns it). Unlike Copilot, nothing is proxied:
 * the agent talks to the gateway directly with the key injected at launch.
 *
 * SSRF guard: the endpoint may not name localhost, a loopback, link-local or
 * unspecified address, or a cloud metadata host — checked on the literal URL
 * and again on every address the hostname resolves to before the daemon
 * itself fetches the catalog (DNS rebinding of the test/verify call).
 */
import { lookup as dnsLookup } from 'node:dns/promises';
import { isIP } from 'node:net';

import {
  CUSTOM_PROVIDER_METHODS,
  type CustomProviderInput,
  type CustomProviderMethod,
  type ProviderCatalogModel,
  type ProviderModelCatalog,
} from '@open-design/contracts';

import { ProviderError, PROVIDER_HTTP_TIMEOUT_MS, unreachable } from './errors.js';

const MAX_CATALOG_BYTES = 2 * 1024 * 1024;
const BLOCKED_HOSTNAMES = new Set(['localhost', 'metadata.google.internal', 'metadata', 'instance-data']);

export type HostLookup = (hostname: string) => Promise<string[]>;

export const defaultHostLookup: HostLookup = async (hostname) =>
  (await dnsLookup(hostname, { all: true, verbatim: true })).map((entry) => entry.address);

export function isBlockedAddress(address: string): boolean {
  const host = address.toLowerCase().replace(/^\[|\]$/gu, '');
  const family = isIP(host);
  if (family === 4) {
    const [a = -1, b = -1] = host.split('.').map(Number);
    return a === 0 || a === 127 || (a === 169 && b === 254);
  }
  if (family === 6) {
    if (host === '::' || host === '::1') return true;
    if (/^fe[89ab]/u.test(host)) return true;
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/u.exec(host);
    if (mapped) return isBlockedAddress(mapped[1]!);
    // URL parsing rewrites `::ffff:127.0.0.1` to `::ffff:7f00:1`.
    const hexMapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/u.exec(host);
    if (hexMapped) {
      const high = parseInt(hexMapped[1]!, 16);
      const low = parseInt(hexMapped[2]!, 16);
      return isBlockedAddress(`${high >> 8}.${high & 0xff}.${low >> 8}.${low & 0xff}`);
    }
    return false;
  }
  return false;
}

/** Literal-URL check; returns the normalized endpoint without a trailing slash. */
export function normalizeCustomEndpoint(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new ProviderError('PROVIDER_ENDPOINT_REJECTED', 'The endpoint must be a valid http(s) URL.');
  }
  if ((url.protocol !== 'https:' && url.protocol !== 'http:') || url.username || url.password || url.search || url.hash) {
    throw new ProviderError('PROVIDER_ENDPOINT_REJECTED', 'The endpoint may contain only an http(s) origin and a path.');
  }
  const hostname = url.hostname.toLowerCase().replace(/^\[|\]$/gu, '');
  if (BLOCKED_HOSTNAMES.has(hostname) || hostname.endsWith('.localhost') || isBlockedAddress(hostname)) {
    throw new ProviderError('PROVIDER_ENDPOINT_REJECTED', 'The endpoint may not point at this machine or a link-local address.');
  }
  return url.toString().replace(/\/+$/u, '');
}

/** Resolve-time check: every resolved address must pass `isBlockedAddress`. */
export async function assertEndpointResolvesPublic(endpoint: string, lookup: HostLookup = defaultHostLookup): Promise<void> {
  const hostname = new URL(endpoint).hostname.replace(/^\[|\]$/gu, '');
  if (isIP(hostname)) return;
  let addresses: string[];
  try {
    addresses = await lookup(hostname);
  } catch {
    throw new ProviderError('PROVIDER_UNREACHABLE', 'The endpoint host name could not be resolved.');
  }
  if (addresses.length === 0 || addresses.some(isBlockedAddress)) {
    throw new ProviderError('PROVIDER_ENDPOINT_REJECTED', 'The endpoint resolves to this machine or a link-local address.');
  }
}

export function serializeCustomSecret(input: CustomProviderInput): string {
  return JSON.stringify({ method: input.method, endpoint: normalizeCustomEndpoint(input.endpoint), apiKey: input.apiKey.trim() });
}

export function parseCustomSecret(value: string): CustomProviderInput {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw new ProviderError('PROVIDER_CREDENTIAL_UNUSABLE', 'The stored custom provider cannot be read; re-create it.');
  }
  const record = parsed && typeof parsed === 'object' ? parsed as Record<string, unknown> : {};
  if (!CUSTOM_PROVIDER_METHODS.includes(record.method as CustomProviderMethod) || typeof record.endpoint !== 'string' || typeof record.apiKey !== 'string' || !record.apiKey) {
    throw new ProviderError('PROVIDER_CREDENTIAL_UNUSABLE', 'The stored custom provider is incomplete; re-create it.');
  }
  return { method: record.method as CustomProviderMethod, endpoint: normalizeCustomEndpoint(record.endpoint), apiKey: record.apiKey };
}

async function readBounded(response: Response): Promise<string> {
  if (Number(response.headers.get('content-length') ?? 0) > MAX_CATALOG_BYTES) {
    throw new ProviderError('PROVIDER_ENDPOINT_REJECTED', 'The model list response is too large.');
  }
  if (!response.body) return '';
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_CATALOG_BYTES) {
      await reader.cancel();
      throw new ProviderError('PROVIDER_ENDPOINT_REJECTED', 'The model list response is too large.');
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks, size).toString('utf8');
}

/**
 * Reads the gateway's catalog: OpenAI methods `GET <endpoint>/models` with a
 * bearer key; Anthropic `GET <endpoint>/models` (= `/v1/models` for a `/v1`
 * endpoint) with `x-api-key` + `anthropic-version`.
 */
export async function discoverCustomModels(
  input: CustomProviderInput,
  deps: { fetch?: typeof fetch | undefined; lookup?: HostLookup | undefined; now?: () => number } = {},
): Promise<ProviderModelCatalog> {
  const endpoint = normalizeCustomEndpoint(input.endpoint);
  await assertEndpointResolvesPublic(endpoint, deps.lookup);
  const apiKey = input.apiKey.trim();
  const headers: Record<string, string> = input.method === 'anthropic-messages'
    ? { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01', accept: 'application/json' }
    : { authorization: `Bearer ${apiKey}`, accept: 'application/json' };
  let response: Response;
  try {
    response = await (deps.fetch ?? fetch)(`${endpoint}/models`, { headers, redirect: 'error', signal: AbortSignal.timeout(PROVIDER_HTTP_TIMEOUT_MS) });
  } catch (error) {
    throw unreachable('Custom provider model list', error);
  }
  if (response.status === 401 || response.status === 403) {
    throw new ProviderError('PROVIDER_AUTH_FAILED', `The provider refused the API key (HTTP ${response.status}).`);
  }
  if (response.status === 429 || response.status >= 500) {
    throw new ProviderError('PROVIDER_UNREACHABLE', `The provider is unavailable (HTTP ${response.status}).`);
  }
  if (!response.ok) {
    throw new ProviderError('PROVIDER_ENDPOINT_REJECTED', `The endpoint did not serve a model list (HTTP ${response.status}); check the version path.`);
  }
  let raw: unknown;
  try {
    raw = JSON.parse(await readBounded(response));
  } catch (error) {
    if (error instanceof ProviderError) throw error;
    throw new ProviderError('PROVIDER_ENDPOINT_REJECTED', 'The model list is not valid JSON.');
  }
  const data = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as { data?: unknown }).data : undefined;
  if (!Array.isArray(data)) throw new ProviderError('PROVIDER_ENDPOINT_REJECTED', 'The model list has no data array.');
  const seen = new Set<string>();
  const models: ProviderCatalogModel[] = [];
  for (const entry of data) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const { id, display_name: displayName, owned_by: ownedBy } = entry as Record<string, unknown>;
    if (typeof id !== 'string') continue;
    const model = id.trim();
    if (!model || model.length > 128 || /[\s"'\\]/u.test(model) || seen.has(model)) continue;
    seen.add(model);
    models.push({
      id: model,
      name: typeof displayName === 'string' && displayName.trim() ? displayName.trim() : null,
      vendor: typeof ownedBy === 'string' && ownedBy.trim() ? ownedBy.trim() : null,
      supportedEndpoints: [],
      preview: false,
      billingMultiplier: null,
    });
  }
  if (models.length === 0) throw new ProviderError('PROVIDER_ENDPOINT_REJECTED', 'The provider returned no usable models.');
  return { kind: 'custom', models, fetchedAt: new Date((deps.now ?? Date.now)()).toISOString() };
}
