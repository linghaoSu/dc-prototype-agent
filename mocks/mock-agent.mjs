#!/usr/bin/env node
/**
 * mock-agent.mjs — pretends to be one of OD's supported agent CLIs
 * (claude / codex / cursor-agent) by streaming a
 * pre-recorded session in that CLI's native stdout protocol. Zero LLM
 * tokens.
 *
 * Usage (driven by the wrappers in bin/, not directly):
 *   ./mock-agent.mjs --as codex [--no-delay] [--report-file <path>]
 *
 * Recording selection — see lib/recording-picker.mjs. The wrappers
 * announce the picked trace id on stderr.
 *
 * Trace data: ./recordings/<trace-id>.jsonl (anonymized exports from
 * Langfuse). Index: ./recordings/index.json.
 */

import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, normalize, resolve, sep } from 'node:path';

import { pickRecording, readRecording } from './lib/recording-picker.mjs';
import { renderAsCodex }       from './lib/format-codex.mjs';
import { renderAsClaude }      from './lib/format-claude.mjs';
import { renderAsCursorAgent } from './lib/format-cursor-agent.mjs';

function parseArgs(argv) {
  const opts = { as: null, noDelay: false, reportFile: null, positionals: [] };
  const flagsWithValue = new Set(['--as', '--agent', '--report-file', '-p', '--output-format', '--model', '-r']);
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--as' || a === '--agent') { opts.as = argv[++i]; continue; }
    if (a === '--no-delay')              { opts.noDelay = true; continue; }
    if (a === '--report-file')           { opts.reportFile = argv[++i]; continue; }
    if (flagsWithValue.has(a))           { i++; continue; }
    if (a.startsWith('-')) continue;     // Unknown flag — silently skip (model/permission flags etc.)
    // Anything left is a positional argument for the selected CLI.
    opts.positionals.push(a);
  }
  if (process.env.OD_MOCKS_NO_DELAY === '1') opts.noDelay = true;
  // Fall through to REPORT_FILE env when --report-file wasn't supplied.
  // Some harnesses (e.g. the agent-pr-explore orchestrator) set
  // REPORT_FILE as env but expect the agent to write there
  // autonomously — real claude/codex do via their Write tool, but
  // the mock needs to project the recording's final assistant text to
  // that path so the harness sees a report.
  if (!opts.reportFile && process.env.REPORT_FILE) {
    opts.reportFile = process.env.REPORT_FILE;
  }
  return opts;
}

// `GIT_` joins the set for F14c: the isolation lane proves the subject's git
// can never prompt or find a credential (GIT_ASKPASS / GIT_TERMINAL_PROMPT).
const ENV_DUMP_KEY_RE = /^(OD_|ANTHROPIC_|CLAUDE_|CODEX_|OPENAI_|GIT_|HOME$)/;

// F14c T7-b (`git-push-inside-subject`): when `OD_MOCKS_GIT_PUSH_PROBE=<url>`
// is set, the mock behaves like an agent that tries to push from its cwd —
// first as-is (a GitLab clone work tree has no .git: "not a git repository"),
// then after `git init && git remote add x <url>`. Both must fail without a
// prompt (GIT_ASKPASS is the exit-1 stub) and without a credential reaching
// the remote. Results ride in the env-dump JSON under `gitPushProbe`.
function gitPushProbeIfRequested() {
  const url = process.env.OD_MOCKS_GIT_PUSH_PROBE;
  // Only a run on a GitLab-backed project carries OD_GITLAB_PROJECT_PATH; every
  // other run in the lane (cancel ladder, idle) must stay byte-identical.
  if (!url || !process.env.OD_GITLAB_PROJECT_PATH) return null;
  const run = (args, cwd = process.cwd()) => {
    const r = spawnSync('git', args, { cwd, encoding: 'utf8', timeout: 20_000, env: process.env, stdio: ['ignore', 'pipe', 'pipe'] });
    return { status: r.status, error: r.error ? String(r.error.message) : null, out: `${r.stdout ?? ''}${r.stderr ?? ''}`.slice(0, 2000) };
  };
  const bare = run(['push', url, 'HEAD']);
  // Re-init with a real commit so the push reaches the remote's credential step
  // (not a local "src refspec" refusal), then remove the planted .git so the
  // work tree is handed back exactly as the daemon materialized it.
  const init = run(['init', '-q']);
  const remote = run(['remote', 'add', 'x', url]);
  const ident = ['-c', 'user.name=probe', '-c', 'user.email=probe@example.test'];
  run([...ident, 'add', '-A']);
  run([...ident, 'commit', '-q', '--allow-empty', '-m', 'probe']);
  const withRemote = run([...ident, 'push', 'x', 'HEAD:refs/heads/od-probe']);
  try { rmSync(join(process.cwd(), '.git'), { recursive: true, force: true }); } catch { /* best effort */ }
  return { cwd: process.cwd(), bare, init, remote, withRemote };
}

/**
 * H4 e2e hook. OD_MOCKS_APPLY_WRITES=1: before replaying, materialize every
 * recorded file-write tool call (`write` / `Write` / `write_file` /
 * `create_file` with a `filePath|file_path|path` and `content`) under the cwd,
 * so a synthetic trace (see `mocks/fixtures/README.md`) can produce the files a
 * real agent would have written — a requirement-spec draft, a Flow summary.
 * Paths must stay inside the cwd. `content` may carry placeholders resolved
 * from the prompt the daemon sent, because a static recording cannot know
 * per-run facts:
 *   {{od.baseFingerprint.json}}  → `"<64 hex>"` or `null`, from the request facts block
 *   {{od.flowSourceDigest}}      → the Flow `sourceDigest` in the request facts block
 *   {{od.nodeId:<file>}}         → the id of the default-state Flow node of <file>
 */
function applyWritesIfRequested(events, prompt) {
  // OD_MOCKS_PROMPT_DUMP_DIR: keep the prompt this child received, so a test
  // can assert what the daemon composed (page skeletons, request facts).
  const promptDir = process.env.OD_MOCKS_PROMPT_DUMP_DIR;
  if (promptDir) {
    try { mkdirSync(promptDir, { recursive: true }); writeFileSync(join(promptDir, `${process.pid}-${Date.now()}.prompt.txt`), prompt ?? ''); }
    catch (err) { process.stderr.write(`mock-agent: prompt dump failed: ${err.message}\n`); }
  }
  // A child that received no prompt is a detection probe (`--version`) running
  // in the daemon's own cwd: never materialize anything for it.
  if (process.env.OD_MOCKS_APPLY_WRITES !== '1' || !prompt) return;
  const facts = promptFacts(promptText(prompt));
  const substitute = (text) => String(text)
    .replace(/\{\{od\.baseFingerprint\.json\}\}/g, facts.baseFingerprint === null ? 'null' : JSON.stringify(facts.baseFingerprint))
    .replace(/\{\{od\.flowSourceDigest\}\}/g, facts.flowSourceDigest ?? '0'.repeat(64))
    .replace(/\{\{od\.nodeId:([^}]+)\}\}/g, (_m, file) => facts.nodeIds.get(file) ?? `page=${encodeURIComponent(file)}&state=&viewport=1440x900`);
  const cwd = process.cwd();
  for (const event of events) {
    // A plain-stream agent delivers files as artifact blocks in its reply: the same placeholders apply there.
    if (event.type === 'report' && typeof event.content === 'string') { event.content = substitute(event.content); continue; }
    if (event.type !== 'tool_call' || !/^(write|write_file|create_file)$/i.test(String(event.name ?? ''))) continue;
    const input = event.input ?? {};
    const rel = input.filePath ?? input.file_path ?? input.path;
    if (typeof rel !== 'string' || typeof input.content !== 'string') continue;
    if (isAbsolute(rel) || normalize(rel).split(/[\\/]/).includes('..')) {
      process.stderr.write(`mock-agent: refusing to apply write outside cwd: ${rel}\n`);
      continue;
    }
    const target = resolve(cwd, rel);
    if (!target.startsWith(cwd + sep)) continue;
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, substitute(input.content));
    process.stderr.write(`[mock-apply] wrote ${rel}\n`);
  }
}

/**
 * The prompt as text. A stream-json runtime (claude) wraps the
 * composed prompt in one JSONL `user` message, so the facts block arrives with
 * escaped quotes; unwrap every content text block, else use the raw stdin.
 */
function promptText(prompt) {
  const parts = [];
  for (const line of prompt.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{')) continue;
    try {
      const value = JSON.parse(trimmed);
      const content = value?.message?.content;
      if (typeof content === 'string') parts.push(content);
      else if (Array.isArray(content)) for (const block of content) if (typeof block?.text === 'string') parts.push(block.text);
    } catch { /* not a JSON line */ }
  }
  return parts.length > 0 ? parts.join('\n') : prompt;
}

function promptFacts(fullPrompt) {
  const facts = { baseFingerprint: null, flowSourceDigest: null, nodeIds: new Map() };
  // The system prompt (skill body, directive) precedes the request and carries
  // example JSON with the same keys: only the request block counts.
  const marker = fullPrompt.lastIndexOf('## Requirement spec request');
  const prompt = marker >= 0 ? fullPrompt.slice(marker) : fullPrompt;
  const base = /"baseFingerprint":\s*("([0-9a-f]{64})"|null)/.exec(prompt);
  if (base && base[2]) facts.baseFingerprint = base[2];
  const digest = /"flowSourceDigest":\s*"([0-9a-f]{64})"/.exec(prompt);
  if (digest) facts.flowSourceDigest = digest[1];
  const nodeRe = /"id":\s*"(page=[^"]+)",\s*"file":\s*"([^"]+)",\s*"state":\s*(null|"[^"]*")/g;
  for (let m = nodeRe.exec(prompt); m; m = nodeRe.exec(prompt)) {
    if (m[3] === 'null' && !facts.nodeIds.has(m[2])) facts.nodeIds.set(m[2], m[1]);
  }
  return facts;
}

function dumpEnvIfRequested(agent) {
  const dir = process.env.OD_MOCKS_ENV_DUMP_DIR;
  if (!dir) return;
  const picked = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (ENV_DUMP_KEY_RE.test(key) && typeof value === 'string') picked[key] = value;
  }
  let gitPushProbe = null;
  try { gitPushProbe = gitPushProbeIfRequested(); } catch (err) { gitPushProbe = { error: String(err && err.message || err) }; }
  // P2 e2e: a provider-routed codex run gets a CODEX_HOME whose config.toml
  // names the gateway and model (no secret: the key rides in env_key's env).
  let codexConfig = null;
  if (agent === 'codex' && process.env.CODEX_HOME) {
    try { codexConfig = readFileSync(join(process.env.CODEX_HOME, 'config.toml'), 'utf8'); } catch { codexConfig = null; }
  }
  try {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `${agent}-${process.pid}-${Date.now()}.json`), JSON.stringify({ agent, pid: process.pid, argv: process.argv.slice(2), env: picked, ...(gitPushProbe ? { gitPushProbe } : {}), ...(codexConfig !== null ? { codexConfig } : {}) }, null, 2));
  } catch (err) {
    process.stderr.write(`mock-agent: env dump failed: ${err.message}\n`);
  }
}

/**
 * F15 e2e hook. OD_MOCKS_ROTATE_AUTH: for `codex`, rewrite `$CODEX_HOME/auth.json`
 * before replaying — `1` bumps `last_refresh` and the access token (what a
 * real CLI does after an OAuth refresh); `invalid` writes `{}` (shape break →
 * the daemon's `invalid` write-back outcome). Never touches other agents.
 */
function rotateAuthIfRequested(agent) {
  const mode = process.env.OD_MOCKS_ROTATE_AUTH;
  if (!mode || agent !== 'codex') return;
  const home = process.env.CODEX_HOME;
  if (!home) return;
  const file = join(home, 'auth.json');
  try {
    if (mode === 'invalid') {
      writeFileSync(file, '{}');
      return;
    }
    let current = {};
    try { current = JSON.parse(readFileSync(file, 'utf8')); } catch { current = {}; }
    const tokens = current && typeof current.tokens === 'object' && current.tokens ? current.tokens : {};
    const next = { ...current, tokens: { ...tokens, access_token: `${tokens.access_token ?? 'eyJ'}-rotated-${Date.now()}` }, last_refresh: new Date().toISOString() };
    writeFileSync(file, JSON.stringify(next));
  } catch (err) {
    process.stderr.write(`mock-agent: auth rotate failed: ${err.message}\n`);
  }
}

function failAuthIfRequested(agent) {
  const bad = process.env.OD_MOCKS_FAIL_AUTH_IF_KEY;
  if (!bad || process.env.ANTHROPIC_API_KEY !== bad) return false;
  const message = 'Invalid API key · Please run /login';
  if (agent === 'claude' || agent === 'amp') {
    process.stdout.write(JSON.stringify({ type: 'system', subtype: 'init', model: null, session_id: 'mock-auth-failure' }) + '\n');
    process.stdout.write(JSON.stringify({
      type: 'result', subtype: 'error_during_execution', is_error: true, num_turns: 0, duration_ms: 1, duration_api_ms: 1,
      errors: [message], usage: { input_tokens: 0, output_tokens: 0 }, total_cost_usd: 0,
    }) + '\n');
  } else {
    process.stderr.write(`${message}\n`);
  }
  process.exitCode = 1;
  return true;
}

/**
 * P1 e2e hook. OD_MOCKS_HOLD_FILE=<path>: while that file exists the mock
 * stays alive before replaying (polling, capped at 120 s), so a test can act
 * on a run that is still running (revoke its credential, stop it) and then
 * release it by deleting the file. Runs started without the file replay at once;
 * a child that received no prompt (a detection probe) never holds.
 */
async function holdIfRequested(prompt) {
  const file = process.env.OD_MOCKS_HOLD_FILE;
  if (!file || !prompt) return;
  const deadline = Date.now() + 120_000;
  while (existsSync(file) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 100));
}

function failUsage(message) {
  process.stderr.write(`mock-agent: ${message}\n`);
  process.exit(2);
}

async function readStdinIfPiped() {
  if (process.stdin.isTTY) return '';
  return new Promise(resolve => {
    let acc = '';
    process.stdin.setEncoding('utf-8');
    process.stdin.on('data', c => { acc += c; });
    process.stdin.on('end',  () => resolve(acc));
    process.stdin.on('error', () => resolve(acc));
    // Safety timeout in case the parent never closes stdin (PTY).
    setTimeout(() => resolve(acc), 1500);
  });
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (!opts.as) {
    failUsage(
      '--as <agent> required\n' +
      '  supported: claude | codex | cursor-agent\n',
    );
  }

  const prompt = await readStdinIfPiped();
  const picked = await pickRecording({ prompt });
  if (!picked) {
    process.stderr.write(
      'mock-agent: no recordings on disk yet.\n' +
      'The recording corpus is hosted on Cloudflare R2 (see mocks/manifest.json)\n' +
      'and is fetched on demand. Run:\n' +
      '\n' +
      '  bash mocks/scripts/fetch-recordings.sh             # all 179 (~30s, 4.5MB)\n' +
      '  bash mocks/scripts/fetch-recordings.sh --agent claude   # subset\n' +
      '\n' +
      'Or set OD_MOCKS_RECORDINGS_DIR if you stashed them elsewhere.\n',
    );
    process.exit(3);
  }

  process.stderr.write(
    `[mock-${opts.as}] picked ${picked.traceId.slice(0, 8)}… via ${picked.method}` +
    (picked.pool ? ` (pool="${picked.pool}")` : '') +
    '\n',
  );

  const events = await readRecording(picked.path);
  const renderOpts = { noDelay: opts.noDelay, reportFile: opts.reportFile };

  // F11c e2e hooks. OD_MOCKS_ENV_DUMP_DIR: record the credential-shaped env
  // this child was spawned with (the only way a test can prove WHICH key a
  // run injected without scraping the daemon). OD_MOCKS_FAIL_AUTH_IF_KEY:
  // emit the recorded "invalid api key" auth failure when ANTHROPIC_API_KEY
  // equals the given value, so a provider-rejected key can be simulated.
  dumpEnvIfRequested(opts.as);
  rotateAuthIfRequested(opts.as);
  if (failAuthIfRequested(opts.as)) return;
  await holdIfRequested(prompt);
  applyWritesIfRequested(events, prompt);

  switch (opts.as) {
    case 'codex':        await renderAsCodex(events, renderOpts);       break;
    case 'claude':       await renderAsClaude(events, renderOpts);      break;
    case 'cursor-agent': await renderAsCursorAgent(events, renderOpts); break;
    default:
      failUsage(`unknown agent "${opts.as}"`);
  }
}

main().catch(err => {
  process.stderr.write(`mock-agent: ${err.message}\n`);
  process.exit(1);
});
