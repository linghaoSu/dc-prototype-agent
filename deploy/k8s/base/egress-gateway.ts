// Agent egress gateway: an HTTP CONNECT proxy that forwards allow-listed
// :443 destinations through the site's authenticated SOCKS5 exit. Agent Pods
// receive only the credential-free `http://design-loom-egress:3128` URL
// (OD_AGENT_HTTPS_PROXY); the SOCKS credentials stay in this Pod's Secret.
// Mirrors the ci-agent `connect-gateway`, with the host list configurable.
//
//   EGRESS_SOCKS_URL_FILE  file holding socks5h://user:pass@host:port
//   EGRESS_ALLOWED_HOSTS   comma-separated exact hostnames (port 443 only)
//
// Clients: agent Pods (OD_AGENT_HTTPS_PROXY) and, for the provider runtime,
// the daemon itself (OD_PROVIDER_HTTPS_PROXY): GitHub device flow / token
// exchange (github.com, api.github.com) and Copilot inference
// (api.githubcopilot.com and the account's api.*.githubcopilot.com). The list
// stays explicit in runtime.yaml; there is no wildcard and no built-in default.
//   EGRESS_PORT            listen port (default 3128)
//   EGRESS_REQUIRE_PROXY_AUTH  "1": every CONNECT must carry
//                          `Proxy-Authorization: Basic base64(<user>:<token>)`
//                          (any user name) with the token read from
//                          EGRESS_PROXY_AUTH_FILE. Missing, empty or unreadable
//                          token file → every CONNECT is refused (fail closed).
//                          Used by the Hub-only gateway: this cluster's network
//                          plugin does not enforce NetworkPolicy, so the shared
//                          secret, not the network, keeps agent Pods out.
//   EGRESS_PROXY_AUTH_FILE file holding that token

import { createHash, timingSafeEqual } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import { fileURLToPath } from 'node:url';

export interface Upstream { host: string; port: number; user: Buffer; pass: Buffer }

export function parseUpstream(raw: string): Upstream {
  const url = new URL(raw.trim());
  if (url.protocol !== 'socks5h:' && url.protocol !== 'socks5:') throw new Error('upstream must be socks5h://');
  const user = Buffer.from(decodeURIComponent(url.username));
  const pass = Buffer.from(decodeURIComponent(url.password));
  if (!url.port || user.length === 0 || user.length > 255 || pass.length > 255) throw new Error('upstream needs host, port and credentials');
  return { host: url.hostname, port: Number(url.port), user, pass };
}

export function parseAllowedHosts(raw: string | undefined): Set<string> {
  return new Set((raw ?? '').split(',').map((h) => h.trim().toLowerCase()).filter((h) => /^[a-z0-9.-]{1,253}$/.test(h)));
}

/** `host:443` → host when allow-listed, else null. Only exact names; no IPs, no other ports. */
export function connectTarget(target: string | undefined, allowed: Set<string>): string | null {
  const match = /^([a-zA-Z0-9.-]+):443$/.exec(target ?? '');
  if (!match) return null;
  const host = match[1]!.toLowerCase();
  return allowed.has(host) ? host : null;
}

function reader(socket: net.Socket) {
  let buffer = Buffer.alloc(0);
  let pending: { n: number; resolve: (b: Buffer) => void; reject: (e: Error) => void } | undefined;
  const pump = () => {
    if (pending && buffer.length >= pending.n) {
      const p = pending; pending = undefined;
      const data = buffer.subarray(0, p.n); buffer = buffer.subarray(p.n); p.resolve(data);
    }
  };
  const onData = (data: Buffer) => { buffer = Buffer.concat([buffer, data]); pump(); };
  const onError = () => { if (pending) { pending.reject(new Error('upstream transport failed')); pending = undefined; } };
  socket.on('data', onData); socket.on('error', onError); socket.on('end', onError);
  return {
    read: (n: number) => new Promise<Buffer>((resolve, reject) => { pending = { n, resolve, reject }; pump(); }),
    detach: () => { socket.off('data', onData); socket.off('error', onError); socket.off('end', onError); return buffer; },
  };
}

/** SOCKS5 username/password handshake + CONNECT host:443 (RFC 1928/1929). Resolves with any bytes read past the reply. */
export async function socksConnect(upstream: net.Socket, up: Upstream, host: string): Promise<Buffer> {
  const r = reader(upstream);
  upstream.write(Buffer.from([5, 1, 2]));
  const method = await r.read(2);
  if (method[0] !== 5 || method[1] !== 2) throw new Error('authentication method refused');
  upstream.write(Buffer.concat([Buffer.from([1, up.user.length]), up.user, Buffer.from([up.pass.length]), up.pass]));
  const auth = await r.read(2);
  if (auth[1] !== 0) throw new Error('authentication refused');
  const name = Buffer.from(host);
  upstream.write(Buffer.concat([Buffer.from([5, 1, 0, 3, name.length]), name, Buffer.from([1, 187])]));
  const reply = await r.read(4);
  if (reply[0] !== 5 || reply[1] !== 0) throw new Error('upstream refused destination');
  if (reply[3] === 1) await r.read(6);
  else if (reply[3] === 4) await r.read(18);
  else if (reply[3] === 3) { const n = await r.read(1); await r.read(n[0]! + 2); }
  else throw new Error('invalid upstream response');
  return r.detach();
}

/**
 * Proxy authentication policy. `{ required: false }`: open (the agent gateway).
 * `{ required: true, token }`: the header's Basic password must equal `token`;
 * `token: null` means the secret is not configured and nothing passes.
 */
export type ProxyAuth = { required: false } | { required: true; token: string | null };

const digest = (value: string) => createHash('sha256').update(value, 'utf8').digest();

/** Constant-time check of a `Proxy-Authorization` header; never says why it failed. */
export function proxyAuthorized(header: string | string[] | undefined, auth: ProxyAuth): boolean {
  if (!auth.required) return true;
  const raw = Array.isArray(header) ? header[0] : header;
  let presented = '';
  const match = /^Basic\s+([A-Za-z0-9+/=]+)\s*$/i.exec(raw ?? '');
  if (match) {
    const decoded = Buffer.from(match[1]!, 'base64').toString('utf8');
    const colon = decoded.indexOf(':');
    presented = colon >= 0 ? decoded.slice(colon + 1) : '';
  }
  // Compare digests so length differences take the same time; an unset token never matches.
  const ok = timingSafeEqual(digest(presented), digest(auth.token ?? ''));
  return ok && auth.token !== null && presented.length > 0;
}

export function readProxyAuth(env: NodeJS.ProcessEnv, readFile: (path: string) => string = (p) => fs.readFileSync(p, 'utf8')): ProxyAuth {
  if (env.EGRESS_REQUIRE_PROXY_AUTH !== '1') return { required: false };
  try {
    const token = readFile(env.EGRESS_PROXY_AUTH_FILE ?? '/egress-auth/token').trim();
    return { required: true, token: token.length >= 16 ? token : null };
  } catch {
    return { required: true, token: null };
  }
}

export function createGateway(up: Upstream, allowed: Set<string>, auth: ProxyAuth = { required: false }): http.Server {
  const server = http.createServer((_req, res) => { res.writeHead(405); res.end(); });
  server.on('connect', async (req, client: net.Socket, head: Buffer) => {
    let upstream: net.Socket | undefined;
    // A client may reset at any point, including mid-handshake; an unhandled
    // socket 'error' would take down every tunnel in the process.
    client.on('error', () => upstream?.destroy());
    client.on('close', () => upstream?.destroy());
    if (!proxyAuthorized(req.headers['proxy-authorization'], auth)) {
      client.end('HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm="egress"\r\nConnection: close\r\n\r\n');
      return;
    }
    try {
      const host = connectTarget(req.url, allowed);
      if (!host) throw new Error('unsupported destination');
      upstream = net.connect(up.port, up.host);
      upstream.setTimeout(15_000, () => upstream?.destroy());
      await once(upstream, 'connect');
      const rest = await socksConnect(upstream, up, host);
      upstream.setTimeout(0);
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (rest.length) client.write(rest);
      if (head.length) upstream.write(head);
      const u = upstream;
      u.on('error', () => client.destroy()); u.on('close', () => client.destroy());
      u.pipe(client); client.pipe(u);
    } catch {
      upstream?.destroy();
      client.end('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n');
    }
  });
  return server;
}

// ConfigMap files are symlinks into `..data/`, so compare real paths.
if (process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url))) {
  const up = parseUpstream(fs.readFileSync(process.env.EGRESS_SOCKS_URL_FILE ?? '/egress/socks-url', 'utf8'));
  const allowed = parseAllowedHosts(process.env.EGRESS_ALLOWED_HOSTS);
  if (allowed.size === 0) { console.error('EGRESS_ALLOWED_HOSTS is empty'); process.exit(70); }
  const auth = readProxyAuth(process.env);
  if (auth.required && auth.token === null) console.error('proxy authentication required but no token is configured: refusing every CONNECT');
  createGateway(up, allowed, auth).listen(Number(process.env.EGRESS_PORT ?? 3128), '0.0.0.0');
}
