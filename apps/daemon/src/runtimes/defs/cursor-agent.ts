import { DEFAULT_MODEL_OPTION } from './shared.js';
import { agentCapabilitiesFor } from '../capabilities.js';
import type { RuntimeAgentDef } from '../types.js';
import type { RuntimeModelOption } from '../types.js';

export function parseCursorAgentModels(stdout: string): RuntimeModelOption[] | null {
  const lines = String(stdout || '')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith('#'));
  if (lines.length === 0) return null;

  const out = [DEFAULT_MODEL_OPTION];
  const seen = new Set<string>([DEFAULT_MODEL_OPTION.id]);
  for (const line of lines) {
    if (/^(available models|models)$/i.test(line)) continue;

    const match = line.match(/^([A-Za-z0-9][A-Za-z0-9._/:@-]*)(?:\s+-\s+(.+))?$/);
    if (!match) continue;
    const id = match[1];
    if (!id || seen.has(id)) continue;
    seen.add(id);

    const label = match[2]?.trim() || id;
    out.push({ id, label });
  }

  return out.length > 1 ? out : null;
}

export const cursorAgentDef = {
    id: 'cursor-agent',
    name: 'Cursor Agent',
    bin: 'cursor-agent',
    versionArgs: ['--version'],
    helpArgs: ['--help'],
    capabilityFlags: {
      // Flag string -> capability key. After probing `--help`, detection sets
      // `agentCapabilities['cursor-agent'][key] = true` for each substring it
      // finds. `--trust` is only honored in `-p`/headless mode and only exists
      // on newer cursor-agent builds; older installs reject it with
      // "unknown option '--trust'" and exit 1, which kills Test and task
      // execution (issue #4461). Gate on the probe like claude/codebuddy do.
      '--trust': 'trust',
      // `--sandbox <enabled|disabled>`: the Pod is the sandbox, so Cursor's own
      // is turned off where the build has the flag (as fe-agent does).
      '--sandbox': 'sandbox',
    },
    // Hidden global switches (absent from `--help`; present in CLI 2026.11.17):
    // probed as `cursor-agent <switch> --version`, which exits 0 on a build
    // that knows the switch and fails with "unknown option" on one that does
    // not, so a different image build never kills runs with an unknown flag.
    hiddenCapabilityFlags: {
      probeArgsPrefix: [],
      flags: {},
      switches: {
        '--disable-auto-update': 'disableAutoUpdate',
        '--disable-indexing': 'disableIndexing',
      },
      switchProbeArgs: ['--version'],
    },
    // `cursor-agent models` prints account-bound model ids per line. When
    // the user isn't authed it prints "No models available for this
    // account." — that's not a model list, so we detect it and fall back.
    listModels: {
      args: ['models'],
      timeoutMs: 5000,
      parse: (stdout) => {
        const trimmed = String(stdout || '').trim();
        if (!trimmed || /no models available/i.test(trimmed)) return null;
        return parseCursorAgentModels(trimmed);
      },
    },
    fallbackModels: [
      DEFAULT_MODEL_OPTION,
      { id: 'auto', label: 'auto' },
      { id: 'sonnet-4', label: 'sonnet-4' },
      { id: 'sonnet-4-thinking', label: 'sonnet-4-thinking' },
      { id: 'gpt-5', label: 'gpt-5' },
    ],
    // Cursor Agent does not use `-` as a "read prompt from stdin" sentinel.
    // Passing it makes the CLI treat the dash as the literal user prompt,
    // which then surfaces as "your message only contains '-'". Keep stdin
    // piped for prompt delivery, but do not append a fake prompt arg.
    buildArgs: (
      _prompt,
      _imagePaths,
      _extra,
      options = {},
      runtimeContext = {},
    ) => {
      const caps = agentCapabilitiesFor('cursor-agent') || {};
      const args = [];
      // The agent image is immutable; never let a run try to self-update.
      if (caps.disableAutoUpdate) args.push('--disable-auto-update');
      // Never upload the project to Cursor's repository service
      // (repo42.cursor.sh, "codebase synchronization"); the egress allow-list
      // does not include that host either, so a build without the switch
      // still cannot reach it.
      if (caps.disableIndexing) args.push('--disable-indexing');
      args.push(
        '--print',
        '--output-format',
        'stream-json',
        '--stream-partial-output',
        '--force',
      );
      // `--trust` grants workspace trust in headless runs, but only newer
      // cursor-agent builds accept it; older ones exit 1 with "unknown option"
      // (issue #4461). Pass it only when the `--help` probe saw it.
      if (caps.trust) {
        args.push('--trust');
      }
      if (caps.sandbox) {
        args.push('--sandbox', 'disabled');
      }
      if (runtimeContext.cwd) {
        args.push('--workspace', runtimeContext.cwd);
      }
      if (options.model && options.model !== 'default') {
        args.push('--model', options.model);
      }
      return args;
    },
    promptViaStdin: true,
    streamFormat: 'json-event-stream',
    eventParser: 'cursor-agent',
    // `cursor-agent models` is the auth check: it exits 1 when neither a login
    // nor CURSOR_API_KEY works. `status` is a repository-status command that
    // exits 0 when logged out and ignores CURSOR_API_KEY (verified against CLI
    // 2026.11.17; fe-agent made the same fix).
    authProbe: { args: ['models'], timeoutMs: 10000 },
} satisfies RuntimeAgentDef;
