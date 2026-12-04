/**
 * P4 — read-only usage tap on proxied provider responses.
 *
 * The Copilot proxy forwards bytes untouched; this tap observes the same bytes
 * and keeps only the response's `model` and `usage` counters. Nothing else is
 * retained: a line or JSON body is parsed and dropped, and bodies above the
 * caps are ignored rather than buffered. Recognized shapes:
 *
 * - JSON bodies (`/v1/messages`, `/chat/completions`, `/responses`): `usage`, `model`.
 * - Anthropic SSE: `message_start.message.{usage,model}` then `message_delta.usage`.
 * - OpenAI chat SSE: the final chunk's `usage` (with `stream_options.include_usage`).
 * - OpenAI responses SSE: `response.completed.response.{usage,model}`.
 */
import { StringDecoder } from 'node:string_decoder';

export interface ProviderUsageReport {
  model: string | null;
  /** Provider-reported counters, merged across the response's frames. Empty when none were reported. */
  usage: Record<string, unknown>;
}

const MAX_JSON_BYTES = 4 * 1024 * 1024;
const MAX_LINE_BYTES = 1024 * 1024;

const record = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;

export interface UsageTap {
  push(chunk: Buffer): void;
  finish(): ProviderUsageReport;
}

export function createUsageTap(contentType: string | null): UsageTap {
  const sse = (contentType ?? '').toLowerCase().includes('text/event-stream');
  let model: string | null = null;
  const usage: Record<string, unknown> = {};
  const absorb = (frame: unknown) => {
    const root = record(frame);
    if (!root) return;
    for (const holder of [root, record(root.message), record(root.response)]) {
      if (!holder) continue;
      if (typeof holder.model === 'string' && holder.model.trim()) model = holder.model.trim().slice(0, 240);
      const counters = record(holder.usage);
      if (counters) for (const [key, value] of Object.entries(counters)) {
        // Anthropic's message_delta repeats some counters as null; keep the earlier number.
        if (value !== null && value !== undefined) usage[key] = value;
      }
    }
  };
  const parse = (text: string) => {
    try { absorb(JSON.parse(text)); } catch { /* not JSON: nothing to account */ }
  };
  let json: Buffer[] = [];
  let jsonBytes = 0;
  let line = '';
  let lineTooLong = false;
  const decoder = new StringDecoder('utf8');
  const consumeLine = (raw: string) => {
    const trimmed = raw.replace(/\r$/u, '');
    if (!trimmed.startsWith('data:')) return;
    const payload = trimmed.slice(5).trim();
    if (payload && payload !== '[DONE]') parse(payload);
  };
  return {
    push(chunk) {
      if (!sse) {
        if (jsonBytes > MAX_JSON_BYTES) return;
        jsonBytes += chunk.length;
        if (jsonBytes > MAX_JSON_BYTES) { json = []; return; }
        json.push(chunk);
        return;
      }
      const text = decoder.write(chunk);
      let start = 0;
      for (let at = text.indexOf('\n'); at !== -1; at = text.indexOf('\n', start)) {
        const piece = text.slice(start, at);
        if (!lineTooLong) consumeLine(line + piece);
        line = '';
        lineTooLong = false;
        start = at + 1;
      }
      if (lineTooLong) return;
      line += text.slice(start);
      if (line.length > MAX_LINE_BYTES) { line = ''; lineTooLong = true; }
    },
    finish() {
      if (sse) {
        line += decoder.end();
        if (line && !lineTooLong) consumeLine(line);
        line = '';
      } else if (json.length) {
        parse(Buffer.concat(json).toString('utf8'));
        json = [];
      }
      return { model, usage: { ...usage } };
    },
  };
}
