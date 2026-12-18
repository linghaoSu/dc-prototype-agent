import { DEFAULT_MODEL_OPTION } from './shared.js';
import type { RuntimeAgentDef, RuntimeModelOption } from '../types.js';

/**
 * Parse `agy models` stdout.
 * Example lines:
 *   Fetching available models...
 *   gemini-4-neon-high	Gemini 4 Neon (High)
 *   gemini-4-carbon-medium	Gemini 4 Carbon (Medium)
 */
export function parseAntigravityModels(stdout: string): RuntimeModelOption[] | null {
  const lines = String(stdout || '')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith('#'));
  if (lines.length === 0) return null;

  const out: RuntimeModelOption[] = [DEFAULT_MODEL_OPTION];
  const seen = new Set<string>([DEFAULT_MODEL_OPTION.id]);
  for (const line of lines) {
    if (/^(fetching available models|available models|models|error:)/i.test(line)) continue;
    const match = line.match(/^([A-Za-z0-9][A-Za-z0-9._/:@-]*)(?:\t+|\s{2,}|\s+-\s+)(.+)$/)
      ?? line.match(/^([A-Za-z0-9][A-Za-z0-9._/:@-]*)$/);
    if (!match) continue;
    const id = match[1];
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const label = match[2]?.trim() || id;
    out.push({ id, label });
  }

  return out.length > 1 ? out : null;
}

export const antigravityAgentDef = {
  id: 'antigravity',
  name: 'Antigravity',
  bin: 'agy',
  versionArgs: ['--version'],
  helpArgs: ['--help'],
  authProbe: {
    args: ['login', '--status'],
    timeoutMs: 5000,
  },
  listModels: {
    args: ['models'],
    timeoutMs: 8000,
    parse: (stdout) => {
      const trimmed = String(stdout || '').trim();
      if (!trimmed || /not signed in|authentication required/i.test(trimmed)) return null;
      return parseAntigravityModels(trimmed);
    },
  },
  fallbackModels: [
    DEFAULT_MODEL_OPTION,
    { id: 'gemini-4-neon-medium', label: 'Gemini 4 Neon (Medium)' },
    { id: 'gemini-4-neon-high', label: 'Gemini 4 Neon (High)' },
    { id: 'gemini-4-carbon-medium', label: 'Gemini 4 Carbon (Medium)' },
    { id: 'gemini-4-hydrogen-medium', label: 'Gemini 4 Hydrogen (Medium)' },
  ],
  buildArgs: (
    _prompt,
    _imagePaths,
    extraAllowedDirs = [],
    options = {},
    runtimeContext = {},
  ) => {
    const args = [
      '--no-server',
      '--output-format',
      'stream-json',
      '--dangerously-skip-permissions',
    ];
    if (runtimeContext.resumeSessionId) {
      args.push('--conversation', runtimeContext.resumeSessionId);
    }
    if (runtimeContext.agentLogFilePath) {
      args.push('--log-file', runtimeContext.agentLogFilePath);
    }
    for (const dir of extraAllowedDirs) {
      if (typeof dir === 'string' && dir.trim()) {
        args.push('--add-dir', dir.trim());
      }
    }
    if (options.model && options.model !== 'default') {
      args.push('--model', options.model);
    }
    return args;
  },
  promptViaStdin: true,
  streamFormat: 'json-event-stream',
  eventParser: 'antigravity',
  resumesSessionViaCli: true,
  capturesSessionIdFromStream: true,
} satisfies RuntimeAgentDef;
