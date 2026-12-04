# `mocks/` — replay-based mock CLIs and protocol fixtures

A PATH-overlay replay harness for the three shipped agent CLIs (`claude`,
`codex`, `cursor-agent`; see `docs/next/agent-access.md`) that replays
pre-recorded sessions in each CLI's native stdout protocol. **Zero LLM tokens.**

Recordings are agent-agnostic: any trace renders as any of the three CLIs.
Some prose and examples below still name removed agents (OpenCode etc.) from
before the 2026-11-18 reduction; read them as the recording workflow, not as a
supported CLI.

Used by:

- **E2E tests** in `apps/daemon/tests/` — run the full chat-server
  pipeline against a known agent trace, assert UI events / artifacts.
- **Local self-tests during development** — iterate on `routes/chat.ts`,
  `runtimes/claude-stream.ts`, `runtimes/json-event-stream.ts` parser changes without
  burning provider budget.
- **Demo / onboarding** — show what a 17-tool `claude` editing session
  looks like end-to-end, offline.
- **Regression harness** — replay the same trace before and after a
  charter / parser change; diff the events the daemon surfaces.

The recordings are anonymized exports from open-design's Langfuse
project (179 traces across 9 agents and 5+ skills as of this commit).

---

## tl;dr

```bash
# First-time setup — pull the recording corpus from R2 (~30s, 4.5MB):
bash mocks/scripts/fetch-recordings.sh
# Subsequent runs hit the local cache (sha256-verified, instant).

# Make the mock CLIs override the real ones for this shell:
export PATH="$PWD/mocks/bin:$PATH"

# Pick any recording to play back (8-char prefix OK):
export OD_MOCKS_TRACE=04097377

# Speed up replay (skip inter-event sleeps):
export OD_MOCKS_NO_DELAY=1

# Now anything that spawns opencode/claude/codex gets the recording:
echo "any prompt body" | opencode run
echo "any prompt"     | claude -p --output-format=stream-json
echo "any prompt"     | codex exec
```

The mock binaries are bash wrappers that exec
`node mocks/mock-agent.mjs --as <agent>`. Anything fed to stdin is
discarded by the renderer but used by the recording picker (see hash
mode below).

## Recordings live on R2, not in this repo

The 179-recording corpus (~4.5 MB) is hosted on Cloudflare R2 at
`open-design-mocks` and fetched **on demand** — `pnpm install` does NOT
pull them, and the repo stays small. Recordings only land in
`mocks/recordings/` when:

1. You run `bash mocks/scripts/fetch-recordings.sh` directly, OR
2. `bash mocks/scripts/smoke-test.sh` runs and the dir is empty (auto-
   fetch fallback), OR
3. A mock binary spawn finds no data — it errors with a pointer at the
   fetch script (no silent failure).

This is by design: contributors who don't touch agent code don't pay
the fetch cost. CI jobs that DO touch agent code (`apps/daemon/tests/`
parser changes, etc.) run the fetch as a quick pre-step and cache
`mocks/recordings/` between runs.

```bash
# Fetch everything (parallel, sha256-verified, idempotent):
bash mocks/scripts/fetch-recordings.sh

# Fetch a subset:
bash mocks/scripts/fetch-recordings.sh --agent claude       # 57 claude traces
bash mocks/scripts/fetch-recordings.sh --outcome failed     # 35 failed-path traces
bash mocks/scripts/fetch-recordings.sh --skill agent-browser

# Override cache location (e.g. share across multiple OD checkouts):
OD_MOCKS_CACHE_DIR=~/.cache/od-mocks bash mocks/scripts/fetch-recordings.sh
```

Manifest at `mocks/manifest.json` is the committed source of truth —
it lists every recording's `trace_id`, `sha256`, `bytes`, `agent`,
`outcome`, `skills`, `multi_turn`, plus histograms over the corpus.
Tooling reads this; you don't have to.

### Provenance per recording

Beyond identity (`trace_id`, `sha256`), each manifest entry carries
fixture-trust signals so consumers can decide whether the recording
is still meaningful as the real CLIs evolve:

| Field | Meaning |
|---|---|
| `captured_at` | ISO 8601 timestamp of the original session — populated for all 179 current entries |
| `cli_version` | The CLI version the trace was captured against (e.g. `"claude-code 1.0.65"`) — populated only on traces the harvester writes it to, null otherwise |
| `protocol_version` | Stream-format version (`"claude-stream-json/v1"`, `"opencode/json-event-stream"`) — populated by harvester |
| `anonymization_version` | Which anonymizer pass scrubbed the recording — populated by harvester |

For now most of these are null on the existing 179 — the harvester in
[nexu-io/agent-pr-explore][harvester] is the next thing to teach to
write them. Once a recording's `cli_version` falls behind the actual
CLI by more than one minor version, treat it as a candidate for
re-harvest.

### Golden daemon-event snapshots

`mocks/golden/<trace>.events.json` holds the exact event sequence the
OD daemon emits when fed each (mock CLI → handler) pipeline. Diffed
on every `pnpm --filter @open-design/daemon test` run by
`apps/daemon/tests/mocks-golden.test.ts`.

A parser refactor that semantically changes events (drops a field,
renames `sessionId`, stops emitting `turn_end`) fails the diff loudly.
After an intentional parser change, regenerate:

```bash
MOCKS_GOLDEN_UPDATE=1 pnpm --filter @open-design/daemon test mocks-golden
git diff mocks/golden/    # eyeball the new shapes
git add mocks/golden/ && git commit -m "mocks: refresh goldens for <parser change>"
```

Per-spawn volatile fields (currently just claude's generated
`sessionId`) are stripped to `"<normalized>"` so the snapshot stays
stable. See `mocks/golden/README.md` for the coverage rationale.

### Real-CLI contract check

The mocks catch parser regressions against the recordings; they do
**not** catch the recordings themselves drifting away from the live
agent CLIs. For that, `mocks/scripts/contract-check.sh` spawns a real
CLI alongside the mock with a fixed prompt and prints a side-by-side
event-type distribution.

This is human-driven and costs real LLM tokens — run on a real-CLI
release or before a parser refactor, not on a cron. Full doc:
[`docs/MOCKS-CONTRACT-CHECK.md`](../docs/MOCKS-CONTRACT-CHECK.md).

---

## What gets emitted

The table records the daemon contract alongside known legacy or obsolete
replay gaps:

| CLI | OD streamFormat | Parser source |
|---|---|---|
| `codex`           | `json-event-stream` (codex kind)        | `runtimes/json-event-stream.ts:handleCodexEvent`      |
| `claude`          | `claude-stream-json`                    | `runtimes/claude-stream.ts:createClaudeStreamHandler` |
| `cursor-agent`    | `json-event-stream` (cursor-agent kind) | `runtimes/json-event-stream.ts:handleCursorEvent`     |

> **Note on `cursor-agent`**: OD's parser does NOT recognize tool-call
> events — only init / assistant text / usage. The renderer therefore emits
> only the final assistant text wrapped in the expected init/text/usage
> envelope. Tool calls present in the source recording are silently dropped.
> The retained `gemini` parser and renderer recognize `stream-json` tool_use /
> tool_result frames and replay recorded tool calls through that envelope.

> **Note on live ACP agents** (`devin` / `hermes` / `kilo` / `kimi` / `kiro` /
> `vibe`): These do NOT stream stdout — they speak JSON-RPC v2 over stdio.
> OD's daemon sends `initialize` → `session/new` → (optional `session/set_model`)
> → `session/prompt`; the mock responds in order, streams text via
> `session/update` notifications carrying `agent_message_chunk` parts,
> then responds to the prompt request with usage stats. Live agents may also
> send `tool_call` / `tool_call_update` notifications; the daemon maps completed
> artifact-write calls to canonical `tool_use` / `tool_result` events. The
> current generic ACP mock emits only message-chunk text, so it does not cover
> that part of the live contract.

> **Note on `kimi`**: Open Design's registered runtime now launches `kimi acp`
> and uses ACP JSON-RPC. The current `mocks/bin/kimi` replay wrapper still
> models the retired prompt-mode stream-json contract; do not treat it as live
> Kimi contract coverage until the wrapper and its smoke test are migrated.

Each tool call from the recording is rendered with the original input
arguments and tool output. The agents' assistant text is rendered as
the final message.

---

## Recording selection

Driven by env vars, in priority order:

| Env | Behavior |
|---|---|
| `OD_MOCKS_TRACE=<id>` | Always play this trace. 8-char prefix OK. |
| `OD_MOCKS_BY_PROMPT_HASH=1` + stdin prompt | Deterministic by `sha256(prompt) % len(all)`. Same prompt → same trace. Useful for "stable answer per question" tests. |
| `OD_MOCKS_POOL=<tag>` | Random within the tag pool. Examples: `agent:claude`, `skill:agent-browser`, `outcome:failed`. |
| `OD_MOCKS_SEED=<str>` | Makes "random" picks reproducible across runs. |
| `OD_MOCKS_NO_DELAY=1` | Skip inter-event waits. |
| `OD_MOCKS_RECORDINGS_DIR=<path>` | Override the recordings dir. |
| `OD_MOCKS_ENV_DUMP_DIR=<dir>` | Before rendering, write `<dir>/<agent>-<pid>-<ts>.json` with the child's `OD_*` / `ANTHROPIC_*` / `CLAUDE_*` / `CODEX_*` / `OPENAI_*` / `GIT_*` / `HOME` / `OPENCODE_TEST_HOME` env, plus `codexConfig` (the text of `$CODEX_HOME/config.toml`, when present, for a `codex` child). Lets an e2e spec prove WHICH credential a run injected (F11c) and that the subject's git askpass is the no-credentials stub (F14c). |
| `OD_MOCKS_GIT_PUSH_PROBE=<url>` | With `OD_MOCKS_ENV_DUMP_DIR`, and only when the run carries `OD_GITLAB_PROJECT_PATH` (a GitLab-backed project): before rendering, run `git push <url> HEAD` from the cwd, then `git init && git remote add x <url> && git push x HEAD`, and record both results under `gitPushProbe` in the dump. F14c T7-b: proves a GitLab clone work tree is "not a git repository" to the subject and that no push can obtain a credential (askpass exit 1, `GIT_TERMINAL_PROMPT=0`). |
| `OD_MOCKS_ROTATE_AUTH=1` / `=invalid` | `codex` only: before replaying, rewrite `$CODEX_HOME/auth.json` — `1` bumps `tokens.access_token` and `last_refresh` (what the real CLI does after an OAuth refresh, F15 write-back); `invalid` writes `{}` (shape break → `login_writeback` outcome `invalid`). |
| `OD_MOCKS_FAIL_AUTH_IF_KEY=<value>` | When `ANTHROPIC_API_KEY` equals `<value>`, emit the recorded "Invalid API key" auth-failure frame (claude: `result` with `is_error`) and exit 1 instead of playing the trace. Simulates a provider-rejected key (F11d SECRET_INVALID). |
| `OD_MOCKS_APPLY_WRITES=1` | Materialize the recording's `write` / `write_file` / `create_file` tool calls under the child's cwd (never outside it; probes with no prompt write nothing), with `{{od.baseFingerprint.json}}` / `{{od.flowSourceDigest}}` / `{{od.nodeId:<file>}}` resolved from the prompt. For the synthetic traces in `mocks/fixtures/` (H4 requirement-spec runs). |
| `OD_MOCKS_PROMPT_DUMP_DIR=<dir>` | Write the prompt the child read to `<dir>/<pid>-<ts>.prompt.txt`, so a test can assert what the daemon composed. |
| `OD_MOCKS_HOLD_FILE=<path>` | After the env dump, stay alive while `<path>` exists (polled every 100 ms, capped at 120 s), then play the trace. Lets an e2e spec act on a run that is still running (credential revocation stops it) and release it by deleting the file. |

If none are set, a uniformly random recording is played each invocation.

The mock binary announces the picked trace id on stderr:

```
[mock-opencode] picked 04097377… via fixed
```

This line is invisible to OD's stdout parser but useful for "wait, why
did my test get the FAQ-fix trace?" debugging.

---

## Recording catalog

The recordings live as one JSONL file per Langfuse trace under
`recordings/`. Each file starts with a `meta` event carrying:

```json
{
  "type": "meta",
  "source": {"provider": "langfuse", "trace_id": "...", "project_id": "..."},
  "agent": "claude" | "codex" | "opencode" | "gemini" | "cursor-agent" | "qwen" | "copilot" | "deepseek" | "antigravity",
  "model": "...",
  "outcome": "succeeded" | "failed" | "errored" | "interrupted",
  "duration_ms": 33620,
  "tool_call_count": 17,
  "error_count": 0,
  "total_tokens": 12345,
  "tags": ["agent:claude", "skill:agent-browser", "open-design", ...],
  "user_input": "...",
  "session_id": "..."
}
```

Subsequent events are `tool_call`, `tool_result`, and `report` (the
final assistant text).

### Indexed metadata

`mocks/manifest.json` is a flat manifest with one entry per recording
plus histograms over all recordings, committed to the repo. It's also
mirrored to R2 alongside the .jsonl files so consumers can fetch the
current catalog without cloning. Query with `jq`:

```bash
# All multi-turn claude sessions about HTML editing
jq '.entries[] | select(.agent=="claude" and .multi_turn==true)' \
  mocks/manifest.json | head -50

# Failed codex traces (negative-path tests)
jq '.entries[] | select(.agent=="codex" and .outcome=="failed") | .trace_id' \
  mocks/manifest.json

# Agent-browser skill, sorted by tool count desc
jq '[.entries[] | select(.skills | index("agent-browser"))] | sort_by(-.tool_count)' \
  mocks/manifest.json
```

### Headline stats (current dataset)

| Dimension | Distribution |
|---|---|
| Agents | claude 57 · opencode 41 · codex 38 · gemini 25 · cursor-agent 11 · qwen/copilot/deepseek 2 each · antigravity 1 |
| Outcomes | succeeded 144 · failed 35 |
| Skills | default 71 · ad-creative 50 · algorithmic-art 30 · agent-browser 22 · video-hyperframes 2 · magazine-web-ppt / brainstorming / data-report / penpot-flutter 1 each |
| Multi-turn | 124 traces tied to a session with ≥2 turns |
| Artifact | 18 traces produce `<artifact>` output |

---

## Anonymization

User-specific data has been scrubbed from every recording:

- `/Users/<name>/…`, `/home/<name>/…`, `C:\Users\<name>\…`
  → `${HOME}/…` / `%USERPROFILE%\…`
- Project UUIDs → stable `proj-001`, `proj-002`, … per recording
- meta tag `project:<uuid>` rewritten too

The anonymizer is idempotent. Tool input/output payloads (HTML, code,
etc.) are preserved verbatim — they're templated UI without cell-level
PII; if a future audit finds otherwise, add specific scrubs in the
harvester repo (see "Adding more recordings" below) and re-run.

---

## Adding more recordings

Local maintainer flow — the .jsonl never enters the repo. Only the
manifest delta (≈200 B per entry) gets committed.

### Step 1 — produce an anonymized .jsonl

The harvester that produced the current 179-trace set lives in a
separate repo, [nexu-io/agent-pr-explore][harvester]. See its README
for how to authenticate against your trace store, filter by skill /
agent / outcome, and anonymize the result. Output is one
`<trace-id>.jsonl` file per recording.

[harvester]: https://github.com/nexu-io/agent-pr-explore

### Step 2 — one-shot upload + manifest update

```bash
# prereq, once: wrangler login (OAuth, no token to manage)
bash mocks/scripts/upload-recording.sh /path/to/<trace-id>.jsonl
```

The script validates the file, prints the manifest entry it will add,
uploads the .jsonl to R2, rewrites `mocks/manifest.json` locally, then
uploads the updated manifest to R2 too (so consumers see the new entry
without waiting for the next git push).

### Step 3 — commit the manifest delta

```bash
git add mocks/manifest.json
git commit -m "mocks: add recording <trace-id>"
git push     # or open a PR — your call
```

The only thing in the commit is a ~200-byte JSON edit listing the new
entry's `trace_id`, `sha256`, `bytes`, `agent`, `outcome`, `skills`,
etc. The .jsonl itself stays in R2.

### Trust model

- **R2 write is wrangler-OAuth gated.** Maintainers do `wrangler login`
  once. The bucket is on the powerformer Cloudflare account (pinned in
  the script). No long-lived tokens in repo secrets, no Action to
  hijack — just account access.
- **Repo stays small forever.** No .jsonl files ever land in git; the
  manifest grows by ~200 B per recording.
- **Read stays public.** Anyone can fetch via the r2.dev URL — see
  [Recordings live on R2, not in this repo](#recordings-live-on-r2-not-in-this-repo).

### Removing a recording

```bash
# 1. delete from R2
export CLOUDFLARE_ACCOUNT_ID=64ad4569ffd912432d6b86d5656484c4
wrangler r2 object delete open-design-mocks/recordings/v1/<trace-id>.jsonl --remote
# 2. drop the entry from manifest.json (edit by hand, or use `jq`)
# 3. re-upload manifest
wrangler r2 object put open-design-mocks/recordings/v1/manifest.json \
  --file mocks/manifest.json --remote
# 4. git add mocks/manifest.json && git commit && git push
```

There's no automation for delete because (a) it's rare and (b) you
want a human to think about whether removing a recording would
invalidate any test fixtures that pin it via `OD_MOCKS_TRACE=<id>`.

---

## Usage from OD's test code

### From a test (Vitest / Jest)

```ts
import { spawn } from 'node:child_process';
import { join } from 'node:path';

const MOCK_BIN = join(__dirname, '../../mocks/bin');

it('parses an opencode session with 4 tool calls into 4 UI events', async () => {
  const child = spawn('opencode', ['run'], {
    env: {
      ...process.env,
      PATH: `${MOCK_BIN}:${process.env.PATH}`,
      OD_MOCKS_TRACE: '06a9324a',   // 4-tool claude session
      OD_MOCKS_NO_DELAY: '1',
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  child.stdin.write('test prompt');
  child.stdin.end();
  // ... assert events parsed from child.stdout
});
```

### From a manual playback

```bash
# See what claude's 17-tool "delete v2" session emits to OD:
export PATH=$(git rev-parse --show-toplevel)/mocks/bin:$PATH
export OD_MOCKS_TRACE=04097377
export OD_MOCKS_NO_DELAY=1
echo "anything" | claude -p --output-format=stream-json | jq .type | uniq -c
```

---

## Files

```
mocks/
├── README.md                 ← you are here
├── mock-agent.mjs                ← entry; routes --as <agent> to format renderer
├── lib/
│   ├── recording-picker.mjs      ← env-driven trace selection
│   ├── format-opencode.mjs       ← matches handleOpenCodeEvent
│   ├── format-codex.mjs          ← matches handleCodexEvent
│   ├── format-claude.mjs         ← matches createClaudeStreamHandler
│   ├── format-gemini.mjs         ← matches handleGeminiEvent
│   ├── format-cursor-agent.mjs   ← matches handleCursorEvent
│   ├── format-acp.mjs            ← JSON-RPC server matching attachAcpSession
│   ├── format-kimi.mjs           ← retained obsolete Kimi stream-json renderer
│   └── format-plain.mjs          ← raw stdout (deepseek/qwen/grok)
├── bin/
│   ├── amp  claude  codex  opencode  opencode-cli
│   ├── gemini    cursor-agent
│   ├── deepseek  qwen    grok
│   └── devin hermes kilo kimi kiro kiro-cli vibe vibe-acp
├── manifest.json                 ← committed: 179 entries' metadata + sha256 + provenance + R2 storage hints
├── golden/                       ← committed: daemon-event regression snapshots
│   ├── README.md
│   └── *.events.json             ← 3 representative traces (claude/codex/opencode)
├── scripts/
│   ├── smoke-test.sh             ← protocol smoke matrix; auto-fetches recordings if empty
│   ├── fetch-recordings.sh       ← pull from R2 (parallel, sha256-verified, idempotent)
│   ├── upload-recording.sh       ← maintainer-local: validate + wrangler put + manifest update
│   ├── contract-check.sh         ← real-CLI vs mock protocol drift check (manual)
│   └── lib/
│       └── manifest-utils.mjs    ← shared sha256 / meta-parse / manifest-rebuild logic
└── recordings/                   ← populated at runtime, gitignored .jsonl
    └── .gitignore                ← recordings come via fetch
```

No external dependencies. Pure node:`fs`/`crypto`/`child_process`. Works
under any Node ≥18.

---

## Limitations

- `copilot`, `qoder`, `pi` (the niche `copilot-stream-json` /
  `qoder-stream-json` / `pi-rpc` formats) are recorded but not yet
  rendered as their native protocols — they fall back to the plain
  renderer for now. If you need them, add a `format-<agent>.mjs`
  following the same pattern as `format-codex.mjs`; the parsers are
  in `apps/daemon/src/copilot-stream.ts`,
  `apps/daemon/src/runtimes/qoder-stream.ts`, and
  `apps/daemon/src/agent-protocol/pi-rpc/session.ts`.
- The mock does not honor CLI flags that change semantics (`--model`,
  `--permission-mode`, `--allowed-tools`). They're silently ignored.

---

## Provenance / safety

All recordings come from open-design's own Langfuse project (the
`open-design` project under the `powerformer` org). Users opted into
telemetry when they installed the desktop client. The anonymizer
removed user-identifying paths and project UUIDs before checking in.

If you find a recording that includes content that should be redacted,
follow the [Removing a recording](#removing-a-recording) flow above.
