// Shared pieces of the multi-user credential-routing e2e specs
// (`tests/auth/multi-user-credential-routing*.test.ts`): a hermetic mock
// recording, the mock CLI's env dumps (OD_MOCKS_ENV_DUMP_DIR), and the small
// response readers both specs use. Vitest-free: plain helpers only.

import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export type MockEnvDump = { agent: string; pid: number; argv: string[]; env: Record<string, string>; codexConfig?: string };
export type SseEvent = { event: string; data: any };

/** Response body as JSON (null when empty; `{ raw }` when not JSON). */
export async function readJsonBody(response: Response): Promise<any> {
  const text = await response.text();
  try {
    return text ? JSON.parse(text) : null;
  } catch {
    return { raw: text };
  }
}

/** Parse a run's `/events` SSE text into `{event, data}` frames. */
export function parseSseEvents(text: string): SseEvent[] {
  return text.split('\n\n').map((frame) => {
    const event = frame.split('\n').find((line) => line.startsWith('event:'))?.slice('event:'.length).trim() ?? '';
    const dataLine = frame.split('\n').filter((line) => line.startsWith('data:')).map((line) => line.slice('data:'.length).trim()).join('\n');
    let data: any = null;
    try {
      data = dataLine ? JSON.parse(dataLine) : null;
    } catch {
      data = dataLine;
    }
    return { event, data };
  }).filter((entry) => entry.event);
}

/** Env dumps of RUN children only (agent detection probes `--version` / `--help` too). */
export async function readRunEnvDumps(dir: string, agent: 'claude' | 'codex'): Promise<MockEnvDump[]> {
  let names: string[] = [];
  try {
    names = await readdir(dir);
  } catch {
    return [];
  }
  const all = await Promise.all(names.filter((n) => n.endsWith('.json')).sort().map(async (n) => JSON.parse(await readFile(join(dir, n), 'utf8')) as MockEnvDump));
  return all.filter((d) => d.agent === agent && (agent === 'claude' ? d.argv.includes('--input-format') : d.argv.includes('exec')));
}

export async function resetEnvDumps(dir: string): Promise<void> {
  await rm(dir, { recursive: true, force: true });
  await mkdir(dir, { recursive: true });
}

/**
 * Write a one-report trace the claude and codex mock renderers both replay
 * (mocks/README.md format) under `dir`, so a spec needs no recordings download.
 */
export async function writeMockRecording(dir: string, traceId: string): Promise<void> {
  await mkdir(dir, { recursive: true });
  const lines = [
    { type: 'meta', source: { provider: 'e2e', trace_id: traceId }, agent: 'claude', model: 'mock', outcome: 'succeeded', duration_ms: 10, tool_call_count: 0, error_count: 0, total_tokens: 8, tags: ['e2e'], user_input: 'credential routing', timestamp: '2026-10-31T00:00:00.000Z', session_id: traceId },
    { type: 'report', content: 'Done.' },
  ];
  await writeFile(join(dir, `${traceId}.jsonl`), lines.map((line) => JSON.stringify(line)).join('\n') + '\n');
}
