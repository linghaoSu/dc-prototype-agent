# `mocks/fixtures/` — synthetic, committed recordings

Unlike `mocks/recordings/` (the anonymized Langfuse corpus, fetched from R2),
the traces here are **hand-written** and checked in. They exist for daemon
features whose acceptance needs an agent that writes specific files with
run-dependent values, which no real recording can replay faithfully.

Select them with `OD_MOCKS_RECORDINGS_DIR=<repo>/mocks/fixtures/<set>` plus
`OD_MOCKS_TRACE=<file name without .jsonl>`, and turn on
`OD_MOCKS_APPLY_WRITES=1` so the recorded `write` tool calls are materialized
under the child's cwd (paths must stay inside it). `content` may use the
placeholders `mock-agent.mjs` resolves from the prompt the daemon sent:

| Placeholder | Resolves to |
|---|---|
| `{{od.baseFingerprint.json}}` | `"<64 hex>"` or `null` from the request facts block |
| `{{od.flowSourceDigest}}` | the Flow `sourceDigest` in the request facts block |
| `{{od.nodeId:<file>}}` | the default-state Flow node id of `<file>` |

`OD_MOCKS_PROMPT_DUMP_DIR=<dir>` additionally writes the prompt the child read
to `<dir>/<pid>-<ts>.prompt.txt`.

## `spec/` — requirement spec 2.0 (H4 slice B)

Three agent-agnostic traces (replayed as `cursor-agent`) against the two-page fixture in
`apps/daemon/tests/project-spec/fixture.ts` (`pages/order-list.html`,
`pages/approve.html`), driven by `apps/daemon/tests/project-spec/spec-run.test.ts`:

- `h4-spec-full` — a full generation: writes `od-spec/draft.json` (meta, two
  screens, flow + 13 sections) and `docs/project.flow-summary.json`.
- `h4-spec-sections` — a section regeneration after `approve-note-input` was
  renamed `note-input`: writes only `screen.order-list.{fields,annotations,rules}`.
  (A `write` tool call's content and a `report`'s text both take the placeholders.)
- `h4-spec-sections-partial` — the rejection path: `fields` cites an element
  that does not exist, `rules` is fine, `purpose` was not requested.

They are not in `mocks/manifest.json` and never uploaded to R2.
