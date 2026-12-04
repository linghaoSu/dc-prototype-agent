# agent-protocol

Subprocess protocol helpers for the agent CLIs the daemon drives. The shipped
agents are Codex, Claude and Cursor (`docs/next/agent-access.md`); the ACP,
pi RPC and DeepSeek Harness profile adapters that used to live here were
removed with their agents on 2026-11-18.

- `core/` — `createJsonLineStream`, the JSON-line transport primitive.
- `codex-app-server/` — Codex over the JSON-RPC `app-server` transport
  (session, thread cleanup, frame normalization back to the `exec --json`
  shapes the shared Codex parser understands).

`index.ts` re-exports `core/`; daemon code imports `codex-app-server/` directly.
