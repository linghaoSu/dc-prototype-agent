import { createServer } from 'node:net';

/**
 * A port for a test server whose URL must be known before it listens — a
 * multi-user daemon reads OD_PUBLIC_ORIGIN at startup, and restarts on that
 * same origin within a test.
 *
 * The old probe (listen on 0, read the port, close) handed back an OS
 * *ephemeral* port. The OS keeps reusing that range for every outbound
 * connection and every later `listen(0)`, so on a loaded CI Runner some other
 * socket in the same process (a fake hub, a fetch, Chromium) took the port
 * during the daemon's seconds-long startup and the daemon failed with
 * `listen EADDRINUSE` (GitLab job 2929548). This pool lives below every default
 * ephemeral range (Linux 32768+, macOS/Windows 49152+), so the OS never hands
 * these ports out on its own; only another pool user can hold one, and the
 * probe skips it. Each process starts at its own offset and never returns the
 * same port twice, so concurrent workers and back-to-back tests do not collide.
 */
const POOL_START = 20_000;
const POOL_SIZE = 12_000;
const MAX_PROBES = 500;

let cursor = (process.pid * 7_919 + Number(process.env.VITEST_POOL_ID ?? 0) * 1_009) % POOL_SIZE;

function canListen(port: number, host: string): Promise<boolean> {
  return new Promise(resolve => {
    const probe = createServer();
    probe.unref();
    probe.once('error', () => resolve(false));
    probe.listen({ port, host, exclusive: true }, () => probe.close(() => resolve(true)));
  });
}

export async function reserveTestPort(host = '127.0.0.1'): Promise<number> {
  for (let attempt = 0; attempt < MAX_PROBES; attempt += 1) {
    const port = POOL_START + cursor;
    cursor = (cursor + 1) % POOL_SIZE;
    if (await canListen(port, host)) return port;
  }
  throw new Error(`no free test port in ${POOL_START}-${POOL_START + POOL_SIZE - 1} after ${MAX_PROBES} probes`);
}
