// Host fact (agent image interpreters): which interpreters an agent's shell can
// call without probing. One source for the legacy classic/slim composers and
// both OD Next stable-context paths; API/BYOK runs have no shell and never
// render it. The daemon fills it only from the Kubernetes isolation preflight,
// which asks the agent image itself, so it is absent on desktop and process
// runs where the user's machine decides what is installed.

export const AGENT_RUNTIME_ENVIRONMENT_CONTEXT_NAME = 'agent-runtime-environment';

export interface AgentRuntimeInterpreter {
  /** Language, as shown to the model. */
  name: 'Python' | 'Node.js';
  /** Commands on PATH that start this interpreter, in preference order. */
  commands: string[];
  /** Exact version reported by the interpreter, e.g. `3.13.5`. */
  version: string;
}

export interface AgentRuntimeEnvironment {
  interpreters: AgentRuntimeInterpreter[];
}

const COMMAND = /^[a-z][a-z0-9.]*$/;
const VERSION = /^[0-9]+\.[0-9]+\.[0-9]+$/;

/** Null when nothing verified is known; malformed entries are dropped, never quoted. */
export function renderAgentRuntimeEnvironmentFacts(env: AgentRuntimeEnvironment | null | undefined): string | null {
  const interpreters = (env?.interpreters ?? []).filter((entry) =>
    (entry.name === 'Python' || entry.name === 'Node.js')
    && VERSION.test(entry.version)
    && entry.commands.length > 0
    && entry.commands.every((command) => COMMAND.test(command)));
  if (interpreters.length === 0) return null;
  const lines = interpreters.map((entry) => {
    const commands = entry.commands.map((command) => `\`${command}\``);
    const how = commands.length === 1 ? commands[0] : `${commands.slice(0, -1).join(', ')} and ${commands.at(-1)} (the same interpreter)`;
    const odNote = entry.name === 'Node.js' ? '; the OD CLI still runs as `"$OD_NODE_BIN" "$OD_BIN" …`' : '';
    return `- ${entry.name} ${entry.version} — ${how}${odNote}.`;
  });
  return `## Agent runtime environment

Your shell commands run in the Design Loom agent image. These interpreters are installed and on PATH; call them directly instead of probing with \`command -v\`, \`which\` or \`--version\` first:

${lines.join('\n')}`;
}
