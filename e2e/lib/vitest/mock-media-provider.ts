// F13a §8.4 — a fake media provider for the e2e boundary specs. Speaks the
// three wire shapes the daemon reaches with a per-user media key:
//   POST /v1/images/generations   (OpenAI-compatible; `custom-image`)
//   GET  /v2/voices               (ElevenLabs voice list)
//   POST /search                  (Tavily)
// Every request is recorded with only the LAST FOUR characters of the bearer /
// xi-api-key it carried, mirroring the fake hub's `authorizationKeyTail`, so a
// spec can prove WHICH key arrived without the full value ever landing in a
// report. Clone of `mock-openai.ts`.

import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';

export type MockMediaProviderRequest = {
  method: string;
  path: string;
  /** Last 4 chars of `Authorization: Bearer …`, or null. */
  authorizationTail: string | null;
  /** Last 4 chars of `xi-api-key`, or null. */
  xiApiKeyTail: string | null;
  body: unknown;
  receivedAt: string;
};

export type MockMediaProviderServer = {
  baseUrl: string;
  close: () => Promise<void>;
  requests: () => MockMediaProviderRequest[];
  /** Requests whose path matched the image endpoint. */
  imageRequests: () => MockMediaProviderRequest[];
  reset: () => void;
};

// A valid 1x1 transparent PNG.
const ONE_BY_ONE_PNG_B64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';

function tail(value: string | string[] | undefined): string | null {
  if (typeof value !== 'string') return null;
  const bearer = value.startsWith('Bearer ') ? value.slice('Bearer '.length) : value;
  return bearer.trim() ? bearer.trim().slice(-4) : null;
}

export async function createMockMediaProviderServer(): Promise<MockMediaProviderServer> {
  let requests: MockMediaProviderRequest[] = [];

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const path = url.pathname;
    const body = await readJsonBody(req);
    const authorizationTail = tail(req.headers.authorization);
    const xiApiKeyTail = tail(req.headers['xi-api-key']);
    requests.push({
      method: req.method ?? 'GET',
      path,
      authorizationTail,
      xiApiKeyTail,
      body,
      receivedAt: new Date().toISOString(),
    });

    if (req.method === 'POST' && (path === '/v1/images/generations' || path === '/v1/images/edits')) {
      if (!authorizationTail) return sendJson(res, 401, { error: { message: 'missing bearer', type: 'invalid_request_error' } });
      return sendJson(res, 200, { created: Math.floor(Date.now() / 1000), data: [{ b64_json: ONE_BY_ONE_PNG_B64 }] });
    }
    if (req.method === 'GET' && path === '/v2/voices') {
      if (!xiApiKeyTail) return sendJson(res, 401, { detail: { status: 'missing_key' } });
      return sendJson(res, 200, { voices: [{ voice_id: 'voice-canary', name: 'Canary', category: 'premade' }] });
    }
    if (req.method === 'POST' && path === '/search') {
      if (!authorizationTail && !(body && typeof body === 'object' && typeof (body as { api_key?: unknown }).api_key === 'string')) {
        return sendJson(res, 401, { detail: 'missing api key' });
      }
      return sendJson(res, 200, {
        answer: 'canary answer',
        results: [{ title: 'Canary result', url: 'https://example.test/canary', content: 'canary snippet', score: 0.9 }],
      });
    }
    return sendJson(res, 404, { error: { message: `unexpected mock media provider path: ${req.method ?? 'GET'} ${path}`, type: 'not_found' } });
  });

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(0, '127.0.0.1', () => resolveListen());
  });

  const address = server.address();
  if (address == null || typeof address === 'string') {
    await closeServer(server);
    throw new Error('mock media provider did not receive a TCP port');
  }

  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    close: () => closeServer(server),
    requests: () => [...requests],
    imageRequests: () => requests.filter((r) => r.path.startsWith('/v1/images/')),
    reset: () => { requests = []; },
  };
}

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  if (chunks.length === 0) return null;
  const text = Buffer.concat(chunks).toString('utf8');
  try {
    return JSON.parse(text);
  } catch {
    return { raw: text };
  }
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.statusCode = status;
  res.setHeader('content-type', 'application/json');
  res.end(JSON.stringify(body));
}

async function closeServer(server: Server): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
}
