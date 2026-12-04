import {
  COPILOT_DEVICE_POLL_PATH,
  COPILOT_DEVICE_START_PATH,
  CUSTOM_PROVIDER_METHODS,
  CUSTOM_PROVIDER_SAVE_PATH,
  CUSTOM_PROVIDER_TEST_PATH,
  providerModelMappingPath,
  providerModelsPath,
  type CopilotDevicePollResponse,
  type CopilotDeviceStartResponse,
  type CustomProviderMethod,
  type ProviderModelCatalog,
} from '@open-design/contracts';
import { DESIGN_LOOM_PRODUCT } from '@open-design/release';

const od = DESIGN_LOOM_PRODUCT.cliName;

export const PROVIDER_CLI_HELP = `Usage:
  ${od} provider copilot login [--name <name>] [--json]
  ${od} provider models <credentialId> [--refresh] [--json]
  ${od} provider map <bindingId> --model <id> [--json]                         (codex binding)
  ${od} provider map <bindingId> --model <id> [--haiku <id>] [--sonnet <id>] [--opus <id>] [--json]   (claude binding)
  ${od} provider map <bindingId> --show [--json]
  ${od} provider custom test --method <${CUSTOM_PROVIDER_METHODS.join('|')}> --endpoint <url> --key-file <path|-> [--json]
  ${od} provider custom save --method <…> --endpoint <url> --key-file <path|-> [--name <name>] [--json]

GitHub Copilot and custom OpenAI/Anthropic-compatible gateways for Codex and
Claude Code, through the same daemon API as the web settings.

copilot login   Prints a GitHub device code, then polls until you authorize it
                in the browser. Creates a copilot credential you own (od credential list).
models          Lists the models one of your credentials can use (Copilot: with account facts).
map             Shows or sets the model mapping stored on a Runner binding
                (od credential bindings lists their ids; the runner comes from the
                binding). Every slot must be in the credential's catalog; an
                unreadable catalog saves with a warning.
custom test     Reads the gateway's model catalog; nothing is stored. The endpoint
                includes its version path (e.g. https://gw.example/v1).
custom save     Tests, then creates a custom-provider credential; the API key is never shown again.

A new credential is used by runs only once bound: od credential bind <id> --scope … --runner codex|claude.

Options:
  --json                Machine-readable output.
  --daemon-url <url>    Override the daemon HTTP base.`;

export interface ProviderCliDeps {
  baseUrl: (flags: Record<string, string>) => Promise<string>;
  readFile: (pathOrDash: string) => string | Promise<string>;
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  stdout?: (text: string) => void;
  stderr?: (text: string) => void;
}

const VALUE_FLAGS = new Set(['--daemon-url', '--runner', '--model', '--haiku', '--sonnet', '--opus', '--method', '--endpoint', '--key-file', '--name']);
const BOOL_FLAGS = new Set(['--json', '--refresh', '--show']);

export async function runProviderCli(args: string[], deps: ProviderCliDeps): Promise<number> {
  const out = deps.stdout ?? ((s: string) => process.stdout.write(s));
  const err = deps.stderr ?? ((s: string) => process.stderr.write(s));
  const doFetch = deps.fetch ?? fetch;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  if (args.includes('--help') || args.includes('-h') || args.length === 0) {
    out(`${PROVIDER_CLI_HELP}\n`);
    return args.length === 0 ? 2 : 0;
  }
  const flags: Record<string, string> = {};
  const bools = new Set<string>();
  const positional: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (BOOL_FLAGS.has(arg)) bools.add(arg.slice(2));
    else if (VALUE_FLAGS.has(arg) && args[i + 1] !== undefined && (args[i + 1] === '-' || !args[i + 1]!.startsWith('--'))) flags[arg.slice(2)] = args[++i]!;
    else if (arg.startsWith('-')) { err(`Unknown option ${arg}\n${PROVIDER_CLI_HELP}\n`); return 2; }
    else positional.push(arg);
  }
  const json = bools.has('json');
  const usage = () => { err(`${PROVIDER_CLI_HELP}\n`); return 2; };

  const request = async (method: 'GET' | 'POST' | 'PUT', path: string, body?: unknown): Promise<{ ok: boolean; status: number; body: any }> => {
    const base = await deps.baseUrl(flags);
    const response = await doFetch(base + path, {
      method,
      headers: body === undefined ? {} : { 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      redirect: 'error',
    });
    let parsed: unknown = null;
    try { parsed = await response.json(); } catch { parsed = null; }
    return { ok: response.ok, status: response.status, body: parsed };
  };
  const failWith = (result: { status: number; body: any }) => {
    const message = result.body?.error?.message ?? `HTTP ${result.status}`;
    err(json ? `${JSON.stringify(result.body)}\n` : `${message}\n`);
    return 1;
  };
  const printCatalog = (catalog: ProviderModelCatalog) => {
    if (catalog.account) {
      const a = catalog.account;
      out(`Account: ${a.login ?? 'unknown'}  sku=${a.sku ?? 'unknown'}  token-based billing=${a.tokenBasedBilling === null ? 'unknown' : a.tokenBasedBilling ? 'yes' : 'no'}\n`);
    }
    for (const model of catalog.models) {
      const endpoints = model.supportedEndpoints.length ? `  [${model.supportedEndpoints.join(', ')}]` : '';
      out(`${model.id}${model.name ? `\t${model.name}` : ''}${endpoints}\n`);
    }
  };

  const [group, command, target] = positional;
  try {
    if (group === 'copilot' && command === 'login' && positional.length === 2) {
      const started = await request('POST', COPILOT_DEVICE_START_PATH, {});
      if (!started.ok) return failWith(started);
      const flow = started.body as CopilotDeviceStartResponse;
      if (json) out(`${JSON.stringify({ event: 'device_code', userCode: flow.userCode, verificationUri: flow.verificationUri, expiresIn: flow.expiresIn })}\n`);
      else out(`Open ${flow.verificationUri} and enter code ${flow.userCode} (expires in ${Math.round(flow.expiresIn / 60)} min). Waiting…\n`);
      let interval = flow.interval;
      const deadline = Date.now() + flow.expiresIn * 1000 + 10_000;
      while (Date.now() < deadline) {
        await sleep(interval * 1000);
        const polled = await request('POST', COPILOT_DEVICE_POLL_PATH, { flowId: flow.flowId, ...(flags.name ? { name: flags.name } : {}) });
        if (!polled.ok) return failWith(polled);
        const result = polled.body as CopilotDevicePollResponse;
        if (result.status === 'pending') { interval = result.interval; continue; }
        if (result.status === 'authorized') {
          if (json) out(`${JSON.stringify({ event: 'authorized', ...result })}\n`);
          else out(`Authorized as ${result.login ?? 'GitHub user'}. Credential: ${result.credentialId}\nBind it to use it: ${od} credential bind ${result.credentialId} --scope … --runner codex|claude\n`);
          return 0;
        }
        if (json) out(`${JSON.stringify({ event: result.status })}\n`);
        else err(result.status === 'denied' ? 'Authorization was cancelled on GitHub.\n' : 'The code expired; run login again.\n');
        return 1;
      }
      err('The code expired; run login again.\n');
      return 1;
    }

    if (group === 'models' && command && positional.length === 2) {
      const result = await request('GET', `${providerModelsPath(command)}${bools.has('refresh') ? '?refresh=1' : ''}`);
      if (!result.ok) return failWith(result);
      if (json) out(`${JSON.stringify(result.body, null, 2)}\n`);
      else printCatalog(result.body as ProviderModelCatalog);
      return 0;
    }

    if (group === 'map' && command && positional.length === 2) {
      if (flags.runner !== undefined && flags.runner !== 'codex' && flags.runner !== 'claude') return usage();
      if (!bools.has('show') && !flags.model) return usage();
      const path = providerModelMappingPath(command);
      // The runner is the binding's own; one read tells which slot set applies.
      let result = await request('GET', path);
      if (result.ok && !bools.has('show')) {
        const runner = result.body.runner as 'codex' | 'claude';
        if (flags.runner && flags.runner !== runner) { err(`This binding is for ${runner}.\n`); return 2; }
        if (runner === 'codex' && (flags.haiku || flags.sonnet || flags.opus)) { err('Codex has a single model slot.\n'); return 2; }
        const mapping = runner === 'codex'
          ? { model: flags.model }
          : {
            ANTHROPIC_MODEL: flags.model,
            ...(flags.haiku ? { ANTHROPIC_DEFAULT_HAIKU_MODEL: flags.haiku } : {}),
            ...(flags.sonnet ? { ANTHROPIC_DEFAULT_SONNET_MODEL: flags.sonnet } : {}),
            ...(flags.opus ? { ANTHROPIC_DEFAULT_OPUS_MODEL: flags.opus } : {}),
          };
        result = await request('PUT', path, { mapping });
      }
      if (!result.ok) return failWith(result);
      if (json) out(`${JSON.stringify(result.body, null, 2)}\n`);
      else {
        for (const [slot, model] of Object.entries(result.body.effective as Record<string, string>)) out(`${slot}=${model}\n`);
        if (result.body.warning) err(`${result.body.warning}\n`);
      }
      return 0;
    }

    if (group === 'custom' && (command === 'test' || command === 'save') && positional.length === 2 && target === undefined) {
      const method = flags.method as CustomProviderMethod;
      if (!CUSTOM_PROVIDER_METHODS.includes(method) || !flags.endpoint || !flags['key-file']) return usage();
      const apiKey = String(await deps.readFile(flags['key-file'])).trim();
      if (!apiKey) { err('The key file is empty.\n'); return 2; }
      const result = await request('POST', command === 'test' ? CUSTOM_PROVIDER_TEST_PATH : CUSTOM_PROVIDER_SAVE_PATH, { method, endpoint: flags.endpoint, apiKey, ...(command === 'save' && flags.name ? { name: flags.name } : {}) });
      if (!result.ok) return failWith(result);
      if (json) out(`${JSON.stringify(result.body, null, 2)}\n`);
      else if (!result.body.ok) err(`Test failed: ${result.body.error}\n`);
      else {
        out(`${result.body.endpoint} (${result.body.method}): ${result.body.models.length} model(s)\n`);
        for (const model of result.body.models as Array<{ id: string }>) out(`  ${model.id}\n`);
        if (result.body.credentialId) out(`Credential: ${result.body.credentialId}\nBind it to use it: ${od} credential bind ${result.body.credentialId} --scope … --runner codex|claude\n`);
      }
      return result.body.ok ? 0 : 1;
    }
  } catch {
    err('Provider request failed; check the daemon and your sign-in.\n');
    return 1;
  }
  return usage();
}
