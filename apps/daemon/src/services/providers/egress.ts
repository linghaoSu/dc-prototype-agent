/**
 * Outbound fetch for the provider runtime (token exchange, model catalogs,
 * the Copilot pass-through upstream, custom gateway catalogs).
 *
 * Node's built-in `fetch` ignores `HTTPS_PROXY`. A daemon that may only leave
 * the cluster through the agent egress gateway (deploy/k8s: the
 * `design-loom-egress` CONNECT proxy) sets `OD_PROVIDER_HTTPS_PROXY` to that
 * gateway; hosts in `OD_PROVIDER_NO_PROXY` (exact hostnames, e.g. an intranet
 * custom gateway) go direct. Unset → the built-in fetch, unchanged.
 */
import { fetch as undiciFetch, ProxyAgent } from 'undici';

export function providerFetchFromEnv(env: NodeJS.ProcessEnv = process.env): typeof fetch | undefined {
  const proxy = env.OD_PROVIDER_HTTPS_PROXY?.trim();
  if (!proxy) return undefined;
  const url = new URL(proxy);
  if (url.protocol !== 'http:' || url.username || url.password) {
    throw new Error('OD_PROVIDER_HTTPS_PROXY must be a credential-free http://host:port CONNECT proxy');
  }
  const direct = new Set((env.OD_PROVIDER_NO_PROXY ?? '').split(',').map((h) => h.trim().toLowerCase()).filter(Boolean));
  const dispatcher = new ProxyAgent(proxy);
  return ((input: string | URL | Request, init?: RequestInit) => {
    const target = new URL(typeof input === 'string' || input instanceof URL ? String(input) : input.url);
    if (direct.has(target.hostname.toLowerCase())) return fetch(input, init);
    return undiciFetch(input as never, { ...(init as object), dispatcher } as never) as unknown as Promise<Response>;
  }) as typeof fetch;
}
